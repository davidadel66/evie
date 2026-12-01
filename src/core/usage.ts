import type { Database } from "bun:sqlite"
import type { ProjectUsage, UsagePeriod } from "./types.ts"

// What a workspace has used: its sessions' replies, summed from the event
// log, which is the truth. Each reply the model made is an `assistant_message`
// event whose body carries the provider's token counts and, from the time
// evie began recording it, the cost. Nothing is kept apart from the log, so
// there is nothing to fall out of step with it. A subagent is a session of
// the same project, so it counts. A session moved to another project counts
// where it is now, with all its replies.

const DAY = 24 * 60 * 60 * 1000

// The start of today on this computer's clock.
function midnight(now: number): number {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return start.getTime()
}

// One reply's counts, as its event's body gives them: each is a number, or
// null when the reply has none of it, as an older reply has no cost.
type Reply = { session: string; time: number; input: unknown; output: unknown; cached: unknown; cost: unknown }

// A count as it is added up: the number, or nothing for a reply that has none of it.
const numberOf = (value: unknown) => (typeof value === "number" ? value : 0)

export function readUsage(db: Database, project: string, now = Date.now()): ProjectUsage {
  const since = { today: midnight(now), week: now - 7 * DAY, month: now - 30 * DAY, all: 0 }
  // The project's replies that carry counts are read once, and each is added
  // to every period it falls in. Read once for each period, every reply's
  // body, which holds all the reply said, was taken apart four times.
  const replies = db
    .query<Reply, [string]>(
      `SELECT event.session AS session, event.time AS time,
         json_extract(event.body, '$.usage.inputTokens') AS input,
         json_extract(event.body, '$.usage.outputTokens') AS output,
         json_extract(event.body, '$.usage.cachedTokens') AS cached,
         json_extract(event.body, '$.usage.cost') AS cost
       FROM session JOIN event ON event.session = session.id
       WHERE session.project = ? AND event.type = 'assistant_message'
         AND json_extract(event.body, '$.usage') IS NOT NULL`,
    )
    .all(project)
  const period = (from: number): UsagePeriod => {
    const used: UsagePeriod = { sessions: 0, replies: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cost: 0, unpriced: 0 }
    const sessions = new Set<string>()
    for (const reply of replies) {
      if (reply.time < from) continue
      sessions.add(reply.session)
      used.replies += 1
      used.inputTokens += numberOf(reply.input)
      used.outputTokens += numberOf(reply.output)
      used.cachedTokens += numberOf(reply.cached)
      used.cost += numberOf(reply.cost)
      if (reply.cost === null) used.unpriced += 1
    }
    return { ...used, sessions: sessions.size }
  }
  return { today: period(since.today), week: period(since.week), month: period(since.month), all: period(since.all) }
}
