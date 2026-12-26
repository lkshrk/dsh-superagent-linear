/** A small Linear GraphQL client for an agent app: client-credentials token, agent sessions, prompts and activities. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

/** Every app token of the agent app is requested with this exact scope; another scope string revokes the app's other tokens. */
export const SCOPE = 'read,write,app:assignable,app:mentionable'
const TOKEN_SKEW_MS = 60 * 60_000
const TIMEOUT_MS = 30_000
/** Linear keeps at most 1,000 tokens per app and evicts the least recently used, so this client mints at most one per 15 minutes. */
export const MINT_INTERVAL_MS = 15 * 60_000
export const ENDPOINTS: Endpoints = { tokenUrl: 'https://api.linear.app/oauth/token', apiUrl: 'https://api.linear.app/graphql' }

export class LinearError extends Error {
  constructor(message: string, readonly status?: number, readonly codes: readonly string[] = []) { super(message) }
  /** Linear reports a missing or deleted entity, such as an archived session, this way; a retry cannot succeed. */
  get gone(): boolean { return this.codes.some(code => /not.?found/i.test(code)) || /entity not found|could not find/i.test(this.message) }
  get unauthenticated(): boolean { return this.status === 401 || this.codes.some(code => /authenticat/i.test(code)) }
  get throttled(): boolean { return this.codes.includes('MINT_THROTTLED') || this.codes.includes('RATELIMITED') }
  /** The API refused an argument, such as a page cursor it no longer knows ("Argument Validation Error", INVALID_INPUT). */
  get invalidInput(): boolean {
    return this.status !== undefined && this.status < 500 && (this.codes.some(code => /invalid.?input/i.test(code)) || /argument validation|pagination cursor/i.test(this.message))
  }
}

export interface Credentials { clientIdFile: string; clientSecretFile: string }
export interface Endpoints { tokenUrl: string; apiUrl: string }
type Fetch = typeof fetch

/** A deterministic UUID in v4 layout from `seed`: Linear accepts client ids only in that layout, so a retried create reuses its id. */
export function stableUuid(seed: string): string {
  const bytes = createHash('sha256').update(`dsh-superagent-linear:${seed}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const User = z.looseObject({ id: z.string(), name: z.string().nullish() })
const Team = z.looseObject({ id: z.string(), key: z.string() })
const Creator = z.looseObject({ id: z.string(), app: z.boolean().nullish() })
const Label = z.looseObject({ name: z.string(), parent: z.looseObject({ name: z.string() }).nullish() })
const Issue = z.looseObject({ id: z.string(), identifier: z.string(), title: z.string(), description: z.string().nullish(), url: z.string(), team: Team,
  creator: Creator.nullish(),
  delegate: z.looseObject({ id: z.string() }).nullish(), project: z.looseObject({ id: z.string(), name: z.string().nullish() }).nullish(),
  labels: z.looseObject({ nodes: z.array(Label) }).nullish(), state: z.looseObject({ type: z.string() }).nullish() })
export const SessionSchema = z.looseObject({
  id: z.string(), createdAt: z.string(), url: z.string().nullish(), creator: User.nullish(), appUser: User.nullish(),
  comment: z.looseObject({ id: z.string(), body: z.string().nullish(), user: User.extend({ app: z.boolean().nullish() }).nullish(),
    botActor: z.looseObject({ type: z.string() }).nullish() }).nullish(), issue: Issue.nullish(),
})
export type Session = z.infer<typeof SessionSchema>
export const PromptSchema = z.looseObject({
  id: z.string(), createdAt: z.string(), signal: z.string().nullish(), content: z.looseObject({ body: z.string().nullish() }),
  user: User.nullish(), agentSession: z.looseObject({ id: z.string(), issue: Issue.nullish() }),
})
export type Prompt = z.infer<typeof PromptSchema>
const PageInfo = z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() })
const Page = z.looseObject({ nodes: z.array(z.unknown()), pageInfo: PageInfo })

/** Linear multiplies a connection's cost by its page size, 50 by default; both polls read 25 Issues every round. */
const LABELS_FIRST = 20
const ISSUE_FIELDS = `id identifier title description url creator { id app } team { id key } delegate { id } project { id name } labels(first: ${LABELS_FIRST}) { nodes { name parent { name } } }`
const ISSUE_LABELS = `query IssueLabels($id: String!, $after: String) { issue(id: $id) {
  labels(first: 50, after: $after) { nodes { name parent { name } } pageInfo { hasNextPage endCursor } } } }`
const SESSIONS = `query($after: String) { agentSessions(first: 25, after: $after, orderBy: createdAt) {
  nodes { id createdAt url creator { id name } appUser { id name } comment { id body user { id name app } botActor { type name } } issue { ${ISSUE_FIELDS} } }
  pageInfo { hasNextPage endCursor } } }`
const PROMPTS = `query($since: DateTimeOrDuration!, $after: String) {
  agentActivities(first: 25, after: $after, orderBy: createdAt, filter: { type: { eq: "prompt" }, createdAt: { gt: $since } }) {
  nodes { id createdAt signal content { ... on AgentActivityPromptContent { body } } user { id name } agentSession { id issue { ${ISSUE_FIELDS} } } }
  pageInfo { hasNextPage endCursor } } }`
const VIEWER = 'query { viewer { id } }'
const TEAMS = 'query($after: String) { teams(first: 100, after: $after) { nodes { id key } pageInfo { hasNextPage endCursor } } }'
const TEAMS_TTL_MS = 10 * 60_000
export const READ_PAGES = 10
const ACTIVITY = 'query($id: String!) { agentActivity(id: $id) { id } }'
const CREATE_ACTIVITY = `mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`
const ADD_URLS = `mutation($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }`
const ISSUE_STATE = `query($id: String!) { issue(id: $id) { state { type } team { states { nodes { id type position } } } } }`
const ISSUES = 'query($ids: [ID!]) { issues(first: 50, filter: { id: { in: $ids } }) { nodes { id delegate { id } state { type } completedAt canceledAt } } }'
const HISTORY = `query RemovalHistory($id: String!) { issue(id: $id) { history(first: 50) { nodes { id createdAt actor { id name app } botActor { type } fromDelegate { id } toDelegate { id } } } } }`
const DELEGATION_HISTORY = `query DelegationHistory($id: String!) { issue(id: $id) { history(first: 50) { nodes { id createdAt actor { id name app } botActor { type } toDelegate { id } } } } }`
const DELEGATED_ISSUES = `query DelegatedIssues($viewer: ID!, $since: DateTimeOrDuration!, $after: String) {
  issues(first: 50, after: $after, filter: { delegate: { id: { eq: $viewer } }, updatedAt: { gt: $since } }) { nodes { id } pageInfo { hasNextPage endCursor } } }`
const SET_STATE = `mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }`
const ISSUE_CONTEXT = `query IssueContext($id: String!) { issue(id: $id) { parent { id identifier title url description creator { id app } }
  children(first: 30) { nodes { identifier title state { type } } pageInfo { hasNextPage } } } }`
const IssueContextSchema = z.looseObject({
  parent: z.looseObject({ id: z.string(), identifier: z.string(), title: z.string(), url: z.string(), description: z.string().nullish(), creator: Creator.nullish() }).nullish(),
  children: z.looseObject({ nodes: z.array(z.looseObject({ identifier: z.string(), title: z.string(), state: z.looseObject({ type: z.string() }).nullish() })),
    pageInfo: z.looseObject({ hasNextPage: z.boolean() }) }),
})
export type IssueContext = z.infer<typeof IssueContextSchema>
const EPIC_CHECK = 'query EpicCheck($id: String!) { issue(id: $id) { children(first: 30) { nodes { state { type } } pageInfo { hasNextPage } } } }'
const CHAIN_READ = `query ChainRead($id: String!) { issue(id: $id) { id identifier state { type } delegate { id }
  children(first: 30) { nodes { id identifier title state { type } assignee { id } subIssueSortOrder
    inverseRelations(first: 20) { nodes { type issue { id identifier state { type } parent { id } } } pageInfo { hasNextPage } } }
  pageInfo { hasNextPage } } } }`
const CHAIN_CHILD = `query ChainChild($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} state { type } } }`
const CHAIN_SESSION = `mutation ChainSession($issueId: String!) { agentSessionCreateOnIssue(input: { issueId: $issueId }) {
  success agentSession { id url createdAt } } }`
const State = z.looseObject({ type: z.string() }).nullish()
const SubIssuesSchema = z.looseObject({ nodes: z.array(z.looseObject({ state: State })), pageInfo: z.looseObject({ hasNextPage: z.boolean() }) })
export type SubIssues = z.infer<typeof SubIssuesSchema>
const ChainSchema = z.looseObject({ id: z.string(), identifier: z.string(), state: State, delegate: z.looseObject({ id: z.string() }).nullish(),
  children: z.looseObject({ nodes: z.array(z.looseObject({ id: z.string(), identifier: z.string(), title: z.string(), state: State,
    assignee: z.looseObject({ id: z.string() }).nullish(), subIssueSortOrder: z.number().nullish(), inverseRelations: z.looseObject({ nodes: z.array(z.looseObject({ type: z.string(),
      issue: z.looseObject({ id: z.string(), identifier: z.string(), state: State, parent: z.looseObject({ id: z.string() }).nullish() }).nullish() })),
    pageInfo: z.looseObject({ hasNextPage: z.boolean() }) }) })), pageInfo: z.looseObject({ hasNextPage: z.boolean() }) }),
})
export type Chain = z.infer<typeof ChainSchema>
export type Issue = z.infer<typeof Issue>

/** An Issue's delegate, and when it closed (moved to a completed or canceled state), if it is closed. */
export interface IssueStatus { delegate: string | null; closedAt?: string }
/** `person` is set when the history shows that a person made the change: no app and no automation. */
export interface Undelegation { id: string; at: string; actor?: { id: string; name?: string | null }; person?: true }
export interface Delegation { id: string; at: string; person?: { id: string; name?: string | null } }
/** Items read after a time, oldest first; `next` is set when older items after that time are still unread. */
export interface Read<T> { items: T[]; unreadable: number; next?: string }
export interface ActivityContent { type: 'thought' | 'elicitation' | 'response' | 'error'; body: string }

/** Which error paths a read can take part of its data with; the nodes they name come back null. */
type PartialOk = (path: unknown[]) => boolean
const anyNested: PartialOk = () => true
const underComment: PartialOk = path => path[0] === 'agentSessions' && path[1] === 'nodes' && path[3] === 'comment'

export class LinearClient {
  private token?: { value: string; expires: number }
  private minted?: { at: number; refused: string }
  private limitedUntil = 0
  private viewerId?: string
  private teamList?: { items: { id: string; key: string }[]; until: number }
  constructor(private readonly credentials: () => Credentials, private readonly endpoints: Endpoints = ENDPOINTS, private readonly fetcher: Fetch = fetch) {}

  /** Requests an app token with the fixed scope; the request body is written out by hand so the scope reaches Linear byte for byte. */
  private async mint(signal?: AbortSignal): Promise<string> {
    const wait = this.minted ? this.minted.at + MINT_INTERVAL_MS - Date.now() : 0
    if (this.minted && wait > 0) {
      throw new LinearError(`${this.minted.refused} ${Math.round((Date.now() - this.minted.at) / 60_000)} min ago; the next token request waits ${Math.ceil(wait / 60_000)} min`, 401, ['MINT_THROTTLED'])
    }
    const { clientIdFile, clientSecretFile } = this.credentials()
    let id: string, secret: string
    try {
      id = readFileSync(clientIdFile, 'utf8').trim()
      secret = readFileSync(clientSecretFile, 'utf8').trim()
    } catch { throw new LinearError('The Linear app credential files are not readable; the next round tries again') }
    let response: Response
    try {
      response = await this.fetcher(this.endpoints.tokenUrl, { method: 'POST', signal: withTimeout(signal),
        headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=client_credentials&scope=${SCOPE}` })
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof Error && error.name === 'TimeoutError') {
        this.minted = { at: Date.now(), refused: `The Linear token endpoint did not answer within ${TIMEOUT_MS / 1000} s` }
        throw new LinearError(this.minted.refused)
      }
      throw new LinearError(`The Linear token endpoint was not reachable (${String(error)}); the next round tries again`)
    }
    this.minted = { at: Date.now(), refused: `The Linear token endpoint answered ${response.status}` }
    if (!response.ok) throw new LinearError(`The Linear token endpoint answered ${response.status}`, response.status)
    const body = z.looseObject({ access_token: z.string().min(1), expires_in: z.number().optional() }).safeParse(await response.json().catch(() => undefined))
    if (!body.success) { this.minted.refused = 'The Linear token endpoint answered without a token'; throw new LinearError(this.minted.refused, response.status) }
    this.minted.refused = 'Linear refused the token minted'
    this.token = { value: body.data.access_token, expires: Date.now() + (body.data.expires_in ?? 30 * 86_400) * 1000 - TOKEN_SKEW_MS }
    return body.data.access_token
  }
  private async bearer(signal?: AbortSignal): Promise<string> {
    return this.token && Date.now() < this.token.expires ? this.token.value : await this.mint(signal)
  }

  /** Runs a GraphQL request, minting a new token once when Linear no longer accepts the cached one. */
  async request<T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal, partial?: PartialOk): Promise<T> {
    try { return await this.once<T>(query, variables, signal, partial) }
    catch (error) {
      if (!(error instanceof LinearError) || !error.unauthenticated) throw error
      this.token = undefined
      return await this.once<T>(query, variables, signal, partial)
    }
  }
  private async once<T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal, partial?: PartialOk): Promise<T> {
    if (Date.now() < this.limitedUntil) throw new LinearError(`Linear's rate limit holds requests until ${new Date(this.limitedUntil).toISOString()}`, 429, ['RATELIMITED'])
    const token = await this.bearer(signal)
    const response = await this.fetcher(this.endpoints.apiUrl, { method: 'POST', signal: withTimeout(signal),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) })
    const body = await response.json().catch(() => ({})) as { data?: T; errors?: { message?: string; path?: unknown; extensions?: { code?: string; type?: string } }[] }
    const codes = (body.errors ?? []).flatMap(error => [error.extensions?.code, error.extensions?.type].filter((code): code is string => !!code))
    if (response.status === 429 || codes.includes('RATELIMITED')) {
      const reset = Number(response.headers.get('x-ratelimit-requests-reset') ?? response.headers.get('x-ratelimit-endpoint-requests-reset'))
      this.limitedUntil = Number.isFinite(reset) && reset > Date.now() ? Math.min(reset, Date.now() + 3_600_000) : Date.now() + 60_000
      throw new LinearError('Linear rate-limited this app', response.status, [...new Set([...codes, 'RATELIMITED'])])
    }
    if (!response.ok) throw new LinearError(body.errors?.[0]?.message ?? `Linear answered ${response.status}`, response.status, codes)
    if (body.errors?.length) {
      const message = body.errors.map(error => error.message ?? 'error').join('; ')
      const usable = !!partial && body.data !== null && typeof body.data === 'object'
        && body.errors.every(error => Array.isArray(error.path) && error.path.length > 1 && partial(error.path))
      if (!usable) throw new LinearError(message, response.status, codes)
      console.log(`dsh-superagent-linear: Linear answered in part: ${message}`)
    }
    if (body.data === undefined) throw new LinearError('Linear answered without data', response.status)
    return body.data
  }

  /** The app user the token acts as, whose own sessions and activities never become Triggers. */
  async viewer(signal?: AbortSignal): Promise<string> {
    this.viewerId ??= z.object({ viewer: z.object({ id: z.string() }) }).parse(await this.request(VIEWER, {}, signal)).viewer.id
    return this.viewerId
  }
  /** The workspace's teams the token can see, read again every ten minutes, to resolve configured keys and report unknown ones. */
  async teams(signal?: AbortSignal): Promise<{ id: string; key: string }[]> {
    if (this.teamList && Date.now() < this.teamList.until) return this.teamList.items
    const items: { id: string; key: string }[] = []
    let after: string | undefined
    for (let pages = 0; pages < 10; pages++) {
      const page = Page.parse((await this.request<Record<string, unknown>>(TEAMS, { after }, signal)).teams)
      for (const node of page.nodes) { const team = Team.safeParse(node); if (team.success) items.push({ id: team.data.id, key: team.data.key }) }
      if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break
      after = page.pageInfo.endCursor
    }
    this.teamList = { items, until: Date.now() + TEAMS_TTL_MS }
    return items
  }
  /** Sessions created after `since`, oldest first, with the number of nodes that did not parse; `after` continues an earlier read. */
  async sessions(since: string, signal?: AbortSignal, after?: string): Promise<Read<Session>> {
    return await this.collect(SESSIONS, {}, 'agentSessions', SessionSchema, since, signal, after, underComment)
  }
  /** Prompts people wrote into sessions after `since`, oldest first. */
  async prompts(since: string, signal?: AbortSignal, after?: string): Promise<Read<Prompt>> {
    return await this.collect(PROMPTS, { since }, 'agentActivities', PromptSchema, since, signal, after)
  }
  /**
   * Reads pages newest first, as Linear sorts by default, until one reaches `since` or none follows; a page that comes oldest
   * first is read to its end instead, so either direction finds every item after `since`.
   */
  private async collect<S extends z.ZodType<{ createdAt: string }>>(query: string, variables: Record<string, unknown>, field: string, schema: S,
    since: string, signal?: AbortSignal, from?: string, partial?: PartialOk): Promise<Read<z.infer<S>>> {
    const items: z.infer<S>[] = []
    let unreadable = 0, after = from, next: string | undefined
    for (let pages = 0; pages < READ_PAGES; pages++) {
      const page = Page.parse((await this.request<Record<string, unknown>>(query, { ...variables, after }, signal, partial))[field])
      let reached = false
      const dates = page.nodes.map(node => Date.parse(String((node as { createdAt?: unknown }).createdAt ?? '')))
      const ascending = dates.length > 1 && dates[0]! < dates.at(-1)!
      for (const node of page.nodes) {
        const parsed = schema.safeParse(node)
        if (!parsed.success) { unreadable++; continue }
        if (Date.parse(parsed.data.createdAt) > Date.parse(since)) items.push(parsed.data)
        else if (!ascending) reached = true
      }
      if (reached || !page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break
      after = page.pageInfo.endCursor
      if (pages === READ_PAGES - 1 && !ascending) next = after
    }
    return { items: items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), unreadable, ...next ? { next } : {} }
  }
  /** Publishes an activity once per `id`: a create that failed after Linear stored it is found again by its id. With `goesOn`, a response keeps the turn open. */
  async activity(session: string, id: string, content: ActivityContent, ephemeral = false, signal?: AbortSignal, goesOn = false): Promise<void> {
    const input = { id, agentSessionId: session, content, ...ephemeral ? { ephemeral } : {}, ...goesOn ? { signal: 'continue' } : {} }
    try { await this.request(CREATE_ACTIVITY, { input }, signal) }
    catch (error) {
      if (error instanceof LinearError && error.gone) throw error
      const found = await this.request<{ agentActivity?: { id: string } | null }>(ACTIVITY, { id }, signal).catch(() => undefined)
      if (!found?.agentActivity) throw error
    }
  }
  /** Adds links, such as the ticket's pull request, to the session's external links. */
  async addLinks(session: string, links: { label: string; url: string }[], signal?: AbortSignal): Promise<void> {
    await this.request(ADD_URLS, { id: session, input: { addedExternalUrls: links } }, signal)
  }
  /** Each Issue's delegate and close, 50 Issues a request; a chunk that cannot be read is left out. */
  async issues(ids: string[], signal?: AbortSignal): Promise<Map<string, IssueStatus>> {
    const issues = new Map<string, IssueStatus>()
    const schema = z.object({ issues: z.object({ nodes: z.array(z.object({ id: z.string(), delegate: z.object({ id: z.string() }).nullish(),
      state: z.object({ type: z.string() }).nullish(), completedAt: z.string().nullish(), canceledAt: z.string().nullish() })) }) })
    for (let start = 0; start < ids.length; start += 50) {
      try {
        const data = schema.parse(await this.request(ISSUES, { ids: ids.slice(start, start + 50) }, signal))
        for (const node of data.issues.nodes) {
          const closed = node.state?.type === 'completed' || node.state?.type === 'canceled'
          issues.set(node.id, { delegate: node.delegate?.id ?? null,
            ...closed ? { closedAt: (node.state!.type === 'completed' ? node.completedAt : node.canceledAt) ?? new Date().toISOString() } : {} })
        }
      } catch (error) { if (signal?.aborted) throw error }
    }
    return issues
  }
  /** The newest of the issue's last 50 changes, made at or after `since`, that took its delegation away from `agent`. */
  async undelegation(issue: string, agent: string, since: string, signal?: AbortSignal): Promise<Undelegation | undefined> {
    const entry = z.looseObject({ id: z.string(), createdAt: z.string(), actor: z.looseObject({ id: z.string(), name: z.string().nullish(), app: z.boolean().nullish() }).nullish(),
      botActor: z.looseObject({ type: z.string().nullish() }).nullish(), fromDelegate: z.object({ id: z.string() }).nullish(),
      toDelegate: z.object({ id: z.string() }).nullish() })
    const data = z.object({ issue: z.object({ history: z.object({ nodes: z.array(entry) }) }) }).parse(await this.request(HISTORY, { id: issue }, signal))
    const change = data.issue.history.nodes
      .filter(node => node.fromDelegate?.id === agent && node.toDelegate?.id !== agent && Date.parse(node.createdAt) >= Date.parse(since))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
    const person = change?.actor?.app === false && !change.botActor && change.actor.id !== agent
    return change && { id: change.id, at: change.createdAt, ...change.actor ? { actor: { id: change.actor.id, name: change.actor.name } } : {}, ...person ? { person } : {} }
  }
  /** The Issues delegated to `agent` that changed after `since`; throws rather than return part of them. */
  async delegatedIssues(agent: string, since: string, signal?: AbortSignal): Promise<string[]> {
    const ids: string[] = []
    let after: string | undefined
    for (let pages = 0; pages < 10; pages++) {
      const page = z.object({ issues: z.object({ nodes: z.array(z.object({ id: z.string() })), pageInfo: PageInfo }) })
        .parse(await this.request(DELEGATED_ISSUES, { viewer: agent, since, after }, signal)).issues
      ids.push(...page.nodes.map(node => node.id))
      if (!page.pageInfo.hasNextPage) return ids
      if (!page.pageInfo.endCursor) break
      after = page.pageInfo.endCursor
    }
    throw new LinearError('Too many Issues delegated to the app changed at once')
  }
  /** The newest of the issue's last 50 changes, made at or after `since`, that delegated it to `agent`, with its actor when that is a person other than `agent`. */
  async delegation(issue: string, agent: string, since: string, signal?: AbortSignal): Promise<Delegation | undefined> {
    const entry = z.looseObject({ id: z.string(), createdAt: z.string(), actor: z.looseObject({ id: z.string(), name: z.string().nullish(), app: z.boolean().nullish() }).nullish(),
      botActor: z.looseObject({ type: z.string().nullish() }).nullish(), toDelegate: z.object({ id: z.string() }).nullish() })
    const data = z.object({ issue: z.object({ history: z.object({ nodes: z.array(entry) }) }) }).parse(await this.request(DELEGATION_HISTORY, { id: issue }, signal))
    const change = data.issue.history.nodes.filter(node => node.toDelegate?.id === agent && Date.parse(node.createdAt) >= Date.parse(since)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
    if (!change) return undefined
    const { actor } = change
    const person = actor && actor.app === false && !change.botActor && actor.id !== agent
    return { id: change.id, at: change.createdAt, ...person ? { person: { id: actor.id, name: actor.name } } : {} }
  }
  async issueContext(issue: string, signal?: AbortSignal): Promise<IssueContext> {
    return z.object({ issue: IssueContextSchema }).parse(await this.request(ISSUE_CONTEXT, { id: issue }, signal, anyNested)).issue
  }
  /** The states of the issue's first 30 sub-issues, and whether there are more. */
  async subIssues(issue: string, signal?: AbortSignal): Promise<SubIssues> {
    return z.object({ issue: z.object({ children: SubIssuesSchema }) }).parse(await this.request(EPIC_CHECK, { id: issue }, signal)).issue.children
  }
  /** An epic's delegate and state, and its sub-issues with their states, order and blockers. */
  async chainRead(epic: string, signal?: AbortSignal): Promise<Chain> {
    return z.object({ issue: ChainSchema }).parse(await this.request(CHAIN_READ, { id: epic }, signal)).issue
  }
  async issue(id: string, signal?: AbortSignal): Promise<Issue> {
    return await this.withAllLabels(z.object({ issue: Issue }).parse(await this.request(CHAIN_CHILD, { id }, signal)).issue, signal)
  }
  /** The issue with every label: one that came with a full page of them is read again, as its Repo label may be missing. */
  async withAllLabels(issue: Issue, signal?: AbortSignal): Promise<Issue> {
    if ((issue.labels?.nodes.length ?? 0) < LABELS_FIRST) return issue
    const schema = z.object({ issue: z.object({ labels: z.object({ nodes: z.array(Label), pageInfo: PageInfo }) }) })
    const nodes: z.infer<typeof Label>[] = []
    let after: string | undefined
    for (let pages = 0; pages < READ_PAGES; pages++) {
      const { labels } = schema.parse(await this.request(ISSUE_LABELS, { id: issue.id, ...after ? { after } : {} }, signal)).issue
      nodes.push(...labels.nodes)
      if (!labels.pageInfo.hasNextPage) return { ...issue, labels: { nodes } }
      after = labels.pageInfo.endCursor ?? undefined
    }
    throw new LinearError(`${issue.identifier} has too many labels to read`)
  }
  /** Opens a new agent session on the issue in the app's name; no delegation needed. */
  async createSession(issue: string, signal?: AbortSignal): Promise<{ id: string; url?: string | null; createdAt: string }> {
    const data = z.object({ agentSessionCreateOnIssue: z.object({ success: z.boolean(),
      agentSession: z.looseObject({ id: z.string(), url: z.string().nullish(), createdAt: z.string() }).nullish() }) })
      .parse(await this.request(CHAIN_SESSION, { issueId: issue }, signal)).agentSessionCreateOnIssue
    if (!data.success || !data.agentSession) throw new LinearError('Linear did not create the agent session')
    return data.agentSession
  }
  /** Moves the issue to its team's first completed state unless it is completed or canceled already. */
  async complete(issue: string, signal?: AbortSignal): Promise<boolean> {
    const data = z.object({ issue: z.object({ state: z.object({ type: z.string() }),
      team: z.object({ states: z.object({ nodes: z.array(z.object({ id: z.string(), type: z.string(), position: z.number() })) }) }) }) })
      .parse(await this.request(ISSUE_STATE, { id: issue }, signal))
    if (data.issue.state.type === 'completed' || data.issue.state.type === 'canceled') return false
    const done = data.issue.team.states.nodes.filter(state => state.type === 'completed').sort((a, b) => a.position - b.position)[0]
    if (!done) return false
    await this.request(SET_STATE, { id: issue, state: done.id }, signal)
    return true
  }
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS)
}
