/** Shows a ticket's progress in its Linear session: queued, started, stuck, its pull request and that one's CI, each once per change. */
import { stableUuid, type ActivityContent, type LinearClient } from './linear-api.ts'
import { SOURCE, attempt, oneLine, pullLabel, type Round } from './linear.ts'
import type { Checks, SourceContext, Ticket, TicketCursor, TicketStage, Trigger } from './types.ts'

export const PROGRESS_KEYS = { cursor: 'linear-stage-cursor', tickets: 'linear-progress' }
const PAGE = 500
const ANSWER_LIMIT = 200
/** Someone who saw the question writes later than this; less can be a message from before it, by a clock that is ahead. */
const ANSWER_AFTER_MS = 5000
const SOURCE_NAMES: Record<string, string> = { github: 'GitHub', signal: 'Signal', feishu: 'Feishu' }
/** How long a question waits before each reminder of it. */
const REMIND_AFTER_MS = [4 * 3_600_000, 24 * 3_600_000]
const RETRY_MAX_MS = 5 * 60_000
/** The first retry comes with the next round; from then on the wait doubles. */
const retryDelay = (failures: number) => failures < 2 ? 0 : Math.min(10_000 * 2 ** (failures - 1), RETRY_MAX_MS)

type Shown = 'queued' | 'working' | 'asking' | 'stuck' | 'review'
/** `question` is the last one asked in Linear, `settled` with the time its answer came in `waits` since when it is shown as open and `reminded` the number of reminders due so far. `since` and `step` number the activities; `asked` is the shared activity this Source last asked a question with. `pulls` lists the Threads announced as opened, `checks` the commit and CI outcome announced, by Thread. */
export interface Progress { since: string; step: number; stage?: TicketStage; shown?: Shown; started?: boolean; pulls: string[]; checks: Record<string, string>; question?: { id: string; at: string; session?: string; settled?: string; waits?: string; reminded?: number }; retry?: { seed: string; count: number; at: string }; asked?: string }

function shownFor(stage: TicketStage | undefined, position: number): Shown | undefined {
  if (position > 0) return 'queued'
  if (stage?.stage === 'working' && !stage.action) return 'working'
  if (stage?.stage !== 'person') return undefined
  if (stage.action === 'answer') return 'asking'
  if (stage.action === 'review') return 'review'
  return stage.action === 'blocked' || stage.action === 'failed' ? 'stuck' : undefined
}

/** What a change to `shown` says; a question and a result are dsh-superagent's own messages, but a question with a default did not ask the session for input. */
function changeText(progress: Progress, shown: Shown, position: number, attention: Ticket['attention']): ActivityContent | undefined {
  if (shown === 'queued') return { type: 'thought', body: `Queued, position ${position}.` }
  if (shown === 'working') return { type: 'thought', body: progress.started ? 'Working again.' : 'Started.' }
  if (shown === 'asking' && attention?.default) return { type: 'elicitation', body: `The worker finished with its default and now waits for your answer: ${attention.question}\n\nIts default: ${attention.default}` }
  if (shown !== 'stuck') return undefined
  const state = progress.stage?.stage === 'person' && progress.stage.action === 'failed' ? 'has failed' : 'is blocked'
  return { type: 'error', body: `The worker ${state} and waits for a person. Write in this session to let it go on.` }
}

/** The activity that asks a question whose default the worker finished with, one per wait, shared with dsh-superagent's own message so that Linear stores only one of them. */
export function defaultQuestionActivity(ticket: Ticket): string | undefined {
  const { attention } = ticket, reported = latestReport(ticket)
  return attention?.id && attention.default && reported ? stableUuid(`question:${ticket.id}:${attention.id}:${reported}`) : undefined
}

/** The Linear session of the message that raised the ticket's question, when it came from one. */
function askedIn(ctx: SourceContext, ticket: Ticket): string | undefined {
  const channel = ticket.attention?.triggerId ? ctx.triggers.get(ticket.attention.triggerId)?.channel : undefined
  return channel?.source === SOURCE ? channel.address.session : undefined
}

const latestReport = (ticket: Ticket) => (ticket.assignments ?? []).flatMap(({ report }) => report ? [report.at] : []).sort().at(-1)
/** Remembers a new question asked in Linear, with the time of the report that asked it. */
function noteQuestion(ctx: SourceContext, ticket: Ticket, progress: Progress): boolean {
  const { attention } = ticket
  if (!attention?.id || attention.id === progress.question?.id) return false
  const at = latestReport(ticket)
  const raised = attention.triggerId ? ctx.triggers.get(attention.triggerId)?.channel : undefined
  if (!at || (raised && raised.source !== SOURCE)) return false
  const session = askedIn(ctx, ticket)
  progress.question = { id: attention.id, at, ...session ? { session } : {} }
  return true
}
/** What a person wrote in a message, with the names of its attachments; a delegated Issue brings its description but no comment. */
function wrote({ source, meta, text }: Trigger): string {
  if (source === SOURCE) return typeof meta.comment === 'string' ? meta.comment : meta.kind === 'session' || meta.kind === 'chain' ? '' : text
  if (source !== 'signal') return text
  const said = text.split('\n\n> quoted: ')[0]!.replace(/^\[attachment signal:.*$/gm, '')
  const attachments = Array.isArray(meta.attachments) ? meta.attachments as { filename?: string }[] : []
  return [said, ...attachments.map(({ filename }) => `[attachment ${filename?.trim() || 'unnamed'}]`)].join(' ')
}
/** The first message a person sent the ticket after its question; a stop or a comment on a pull request it follows is none. */
function answerTo(ctx: SourceContext, ticket: Ticket, asked: string): { source: string; text: string; at: string } | undefined {
  const followed = (ticket.follows ?? []).map(follow => follow.thread)
  for (const input of ticket.inputs ?? []) {
    if (input.kind !== 'trigger' || !input.human || input.context || input.at <= asked) continue
    const trigger = ctx.triggers.get(input.triggerId ?? '')
    if (!trigger || Date.parse(trigger.at) - Date.parse(asked) < ANSWER_AFTER_MS || trigger.meta.signal === 'stop') continue
    const text = oneLine(wrote(trigger), ANSWER_LIMIT)
    if (text && !trigger.threads.some(thread => followed.includes(`${thread.source}:${thread.id}`))) return { source: trigger.source, text, at: input.at }
  }
  return undefined
}
const answeredText = ({ source, text }: { source: string; text: string }) => `The question was answered in ${SOURCE_NAMES[source] ?? source}: ${text}`

const isChecks = (value: unknown): value is Checks => {
  const checks = value as Partial<Checks> | null | undefined
  return typeof checks?.head === 'string' && [checks.total, checks.failed, checks.running].every(Number.isInteger)
}
/** The CI of a pull request's head once every check finished; nothing while one runs or none has started. */
function finishedChecks(ctx: SourceContext, thread: string): Checks | undefined {
  const checks = ctx.threads.get(thread)?.meta.checks
  return isChecks(checks) && checks.total > 0 && checks.running === 0 ? checks : undefined
}
const outcome = (checks: Checks) => `${checks.head}:${checks.failed ? 'failed' : 'passed'}`
const openPulls = (ticket: Ticket) => (ticket.follows ?? []).filter(follow => follow.own && !follow.closed).map(follow => follow.thread)

/** Takes a ticket from before the first round as shown at its `stage`, so an update does not announce old news. */
function alreadyShown(ctx: SourceContext, ticket: Ticket, since: string, stage: TicketStage | undefined, position: number): Progress {
  const pulls = openPulls(ticket)
  const checks = pulls.flatMap(thread => { const done = finishedChecks(ctx, thread); return done ? [[thread, outcome(done)] as const] : [] })
  return { since, step: 0, ...stage ? { stage } : {}, shown: shownFor(stage, position) ?? 'working', started: true, pulls, checks: Object.fromEntries(checks) }
}

export async function showProgress(ctx: SourceContext, client: LinearClient, round: Round, signal: AbortSignal): Promise<void> {
  if (!ctx.tickets.changed) return
  const now = new Date().toISOString()
  const originOf = (ticket: Ticket) => {
    const origin = ctx.triggers.get(ticket.origin.triggerId)
    return origin?.source === SOURCE && origin.meta.session ? origin : undefined
  }
  const all = structuredClone(ctx.state.get<Record<string, Progress>>(PROGRESS_KEYS.tickets) ?? {})
  let cursor = ctx.state.get<TicketCursor>(PROGRESS_KEYS.cursor)
  const first = !cursor
  cursor ??= { at: '', id: '' }
  for (let more = true; more;) {
    const { items, next } = ctx.tickets.changed(cursor, PAGE)
    for (const { ticket, stage } of items) {
      if (stage.stage === 'ended') delete all[ticket.id]
      else if (originOf(ticket)) all[ticket.id] = { ...all[ticket.id] ?? { since: now, step: 0, pulls: [], checks: {} }, stage }
    }
    cursor = next
    more = items.length === PAGE
  }
  const queue = ctx.tickets.queue?.() ?? []
  if (first) {
    for (const ticket of ctx.tickets.open()) if (originOf(ticket)) all[ticket.id] = alreadyShown(ctx, ticket, now, all[ticket.id]?.stage, queue.indexOf(ticket.id) + 1)
  }
  const save = () => { ctx.state.set(PROGRESS_KEYS.tickets, structuredClone(all)) }
  save()
  ctx.state.set(PROGRESS_KEYS.cursor, cursor)

  for (const [id, progress] of Object.entries(all)) {
    if (signal.aborted) return
    const ticket = ctx.tickets.get(id)
    const origin = ticket && originOf(ticket)
    if (!ticket || ticket.ended || !origin) { delete all[id]; save(); continue }
    const session = String(origin.meta.session)
    const post = async (seed: string, content: ActivityContent, ephemeral = false, target = session, settles?: string, activity = stableUuid(`progress:${id}:${seed}`)): Promise<boolean> => {
      if (content.type !== 'elicitation') {
        // Read again before each post, as a question may have gone out since the round began.
        const attention = ctx.tickets.get(id)?.attention
        if (attention && !attention.default && !(settles && attention.id === settles)) return false
        if (progress.retry?.seed === seed && Date.now() < Date.parse(progress.retry.at)) { round.followFailed++; return false }
      }
      const posted = await attempt(ctx, round, id, `progress:${seed}`, `showing progress in session ${target}`,
        () => client.activity(target, activity, content, ephemeral, signal))
      if (!posted) {
        const count = (progress.retry?.seed === seed ? progress.retry.count : 0) + 1
        progress.retry = { seed, count, at: new Date(Date.now() + retryDelay(count)).toISOString() }
        save()
      }
      return posted
    }

    if (noteQuestion(ctx, ticket, progress)) save()
    const { question } = progress
    if (question && !question.settled) {
      const answer = answerTo(ctx, ticket, question.at)
      if (answer && answer.source !== SOURCE) {
        const type = progress.stage?.stage === 'idle' || (progress.stage?.stage === 'person' && progress.stage.action === 'review') ? 'response' : 'thought'
        if (!await post(`answered:${question.id}:${question.at}`, { type, body: answeredText(answer) }, false, question.session, question.id)) continue
      }
      if (answer || ticket.attention?.id !== question.id) { question.settled = answer?.at ?? question.at; save() }
    }

    const position = queue.indexOf(id) + 1
    const shown = shownFor(progress.stage, position)
    const settled = shown === 'asking' && progress.question?.id === ticket.attention?.id ? progress.question?.settled : undefined
    const reported = latestReport(ticket)
    // The worker reported after the answer and left the question open.
    const reopened = settled !== undefined && reported !== undefined && reported > settled
    if (shown && (shown !== progress.shown || reopened)) {
      const content: ActivityContent | undefined = settled && !reopened ? undefined
        : reopened && ticket.attention && !ticket.attention.default ? { type: 'elicitation', body: `The worker still waits for your answer: ${ticket.attention.question}` }
        : changeText(progress, shown, position, ticket.attention)
      const asks = content?.type === 'elicitation' ? defaultQuestionActivity(ticket) : undefined
      const activity = asks !== progress.asked ? asks : undefined
      if (content && !await post(`${progress.since}:${progress.step}:${shown}`, content, shown === 'queued', shown === 'asking' ? askedIn(ctx, ticket) : undefined, undefined, activity)) continue
      if (asks) progress.asked = asks
      if (reopened && question) progress.question = { id: question.id, at: reported, ...question.session ? { session: question.session } : {} }
      progress.shown = shown
      progress.step++
      if (shown !== 'queued') progress.started = true
      save()
    }
    const open = progress.question
    if (progress.shown === 'asking' && open && !open.settled && ticket.attention?.id === open.id) {
      if (!open.waits) { open.waits = now; save() }
      const waited = Date.now() - Date.parse(open.waits)
      const due = REMIND_AFTER_MS.filter(after => waited >= after).length
      if (due > (open.reminded ?? 0)) {
        if (!await post(`remind:${open.id}:${open.at}:${due}`, { type: 'elicitation', body: `Reminder: the worker still waits for your answer: ${ticket.attention.question}` }, false, open.session)) continue
        open.reminded = due
        save()
      }
    }
    // Linear takes a session's state from its last activity: news must not cover a question, nor reopen a finished turn.
    if (!progress.stage || progress.shown === 'asking' || progress.shown === 'stuck') continue
    const type = progress.shown === 'review' || progress.stage.stage === 'idle' ? 'response' : 'thought'
    // News while no worker runs finishes the turn in the session, so the next start has to be said.
    const finishTurn = () => { if (type === 'response') progress.shown = 'review' }
    for (const thread of openPulls(ticket)) {
      const url = ctx.threads.get(thread)?.meta.url
      const label = pullLabel(ctx, ticket, origin, thread)
      if (typeof url !== 'string' || !url || !label) continue
      if (!progress.pulls.includes(thread)) {
        if (!await post(`pull:${thread}`, { type, body: `Opened [${label}](${url}).` })) break
        progress.pulls.push(thread)
        finishTurn()
        save()
      }
      const checks = finishedChecks(ctx, thread)
      if (!checks || progress.checks[thread] === outcome(checks)) continue
      const result = checks.failed ? `failed: ${checks.failed} of ${checks.total} checks` : 'passed'
      if (!await post(`checks:${thread}:${progress.since}:${progress.step}:${outcome(checks)}`, { type, body: `CI on [${label}](${url}) at ${checks.head.slice(0, 7)} ${result}.` })) break
      progress.checks[thread] = outcome(checks)
      progress.step++
      finishTurn()
      save()
    }
  }
}
