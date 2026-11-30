import type { Database } from "bun:sqlite"
import type { Attachment, EventBodies, StoredEvent, StoredEventType } from "./types.ts"

// The event log: the add-only record of everything that happened in a
// session. It is the truth; a request to the model is rebuilt from it. A
// session's events are only ever taken away all at once, when the session
// is deleted for good.
export type EventLog = {
  append<Type extends StoredEventType>(session: string, type: Type, body: EventBodies[Type]): StoredEvent
  // A session's events, in order: all of them, or with `after`, those
  // numbered after it. A log is only ever added to, so one who has read it
  // up to an event reads on from there, and has the whole of it.
  events(session: string, after?: number): StoredEvent[]
  // A session's latest event of any of the types given, or undefined when
  // it has none, found through the index of events by type, without
  // reading the rest of its log.
  last(session: string, types: readonly [StoredEventType, ...StoredEventType[]]): StoredEvent | undefined
  // Up to `limit` of a session's events, the latest of those numbered below
  // `before`, in order, as many as fit in `bytes`, each measured as it is
  // sent, as JSON, but always at least one; and whether there are earlier
  // ones. Only those, and the one before them, are read.
  page(session: string, before: number, limit: number, bytes: number): { events: StoredEvent[]; earlier: boolean }
  // A session's events numbered after `after`, in order, as many as fit in
  // `bytes`, each measured as it is sent, as JSON, but always at least one;
  // their size; and whether more follow. Only those, and the one after
  // them, are read.
  after(session: string, after: number, bytes: number): { events: StoredEvent[]; bytes: number; more: boolean }
  // The number of a session's last event, 0 when it has none, and whether
  // its last turn has started and not ended, read without reading its events.
  latest(session: string): { seq: number; turnRunning: boolean }
  // The sessions whose last turn started and never ended, as when Evie
  // stopped in the middle of it.
  cutOff(): string[]
  // Takes away every event of a session, which is being deleted.
  remove(session: string): void
  // The files attached to a session's messages, oldest first, read from
  // its messages that have any, not from the rest of its log.
  attached(session: string): Attachment[]
}

type EventRow = { session: string; seq: number; type: string; body: string; time: number }

// The events that are not activity in a session, as an SQL condition on a
// row of the event table named `event`: the owner settling it or bringing
// it back, naming it, and moving it, with the note that tells the model of
// the move, which is the event straight after it.
export const NOT_ACTIVITY = `(event.type IN ('settled', 'named', 'moved') OR (event.type = 'note' AND EXISTS (SELECT 1 FROM event AS move WHERE move.session = event.session AND move.seq = event.seq - 1 AND move.type = 'moved')))`

// The number of a session's latest event of any of the types given, as an
// SQL expression, or 0 when it has none. `session` is the SQL that gives
// the session's id. Each type is looked up on its own, through the index of
// events by type, where a session's events of one type are in order, so its
// latest is found in one step however long the log is. Asked for several
// types at once, as `type IN (...) ORDER BY seq DESC LIMIT 1`, SQLite reads
// the log back from its end until it meets one of them.
export function latestOf(session: string, types: readonly [StoredEventType, ...StoredEventType[]]): string {
  const each = types.map((type) => `COALESCE((SELECT MAX(latest.seq) FROM event AS latest WHERE latest.session = ${session} AND latest.type = '${type}'), 0)`)
  // With one value, SQL's MAX is the other MAX, which takes a column's.
  return each.length === 1 ? each[0]! : `MAX(${each.join(", ")})`
}

export function createEventLog(db: Database): EventLog {
  const nextSeq = db.query<{ seq: number }, [string]>(
    "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM event WHERE session = ?",
  )
  const insert = db.query("INSERT INTO event (session, seq, type, body, time) VALUES (?, ?, ?, ?, ?)")
  const select = db.query<EventRow, [string]>(
    "SELECT session, seq, type, body, time FROM event WHERE session = ? ORDER BY seq",
  )

  // Read back from `before` through the log's key, so only the page is read,
  // and made afresh each time, as `AFTER` is.
  const BEFORE = "SELECT session, seq, type, body, time FROM event WHERE session = ? AND seq < ? ORDER BY seq DESC LIMIT ?"
  // Read row by row, and left once the page is full. It is made afresh
  // each time: Bun 1.4.0 refuses to read again through a statement whose
  // last reading was left part way ("bad parameter or other API misuse").
  const AFTER = "SELECT session, seq, type, body, time FROM event WHERE session = ? AND seq > ? ORDER BY seq"
  // Read whole each time, so it is kept, where the pages' statements are not.
  const selectSince = db.query<EventRow, [string, number]>(AFTER)
  const lastSeq = db.query<{ seq: number }, [string]>("SELECT COALESCE(MAX(seq), 0) AS seq FROM event WHERE session = ?")
  const lastTurn = db.query<{ type: string }, [string]>(`SELECT type FROM event WHERE session = ?1 AND seq = ${latestOf("?1", ["turn_start", "turn_end"])}`)
  const lastTurns = db.query<{ id: string }, []>(
    `SELECT id FROM session WHERE (SELECT type FROM event WHERE event.session = session.id AND event.seq = ${latestOf("session.id", ["turn_start", "turn_end"])}) = 'turn_start'`,
  )
  const removeAll = db.query("DELETE FROM event WHERE session = ?")
  const withAttachments = db.query<{ body: string }, [string]>(
    `SELECT body FROM event WHERE session = ? AND type = 'user_message' AND body LIKE '%"attachments":%' ORDER BY seq`,
  )
  const fromRow = (row: EventRow) =>
    ({
      session: row.session,
      seq: row.seq,
      type: row.type,
      body: JSON.parse(row.body),
      time: row.time,
    }) as StoredEvent

  const appendRow = db.transaction((session: string, type: string, body: string, time: number): number => {
    const seq = nextSeq.get(session)?.seq ?? 1
    insert.run(session, seq, type, body, time)
    return seq
  })

  return {
    append(session, type, body) {
      const time = Date.now()
      const seq = appendRow(session, type, JSON.stringify(body), time)
      return { session, seq, type, body, time } as StoredEvent
    },

    events(session, after) {
      return (after === undefined ? select.all(session) : selectSince.all(session, after)).map(fromRow)
    },

    last(session, types) {
      // One statement for each set of types asked for, which the database keeps.
      const row = db.query<EventRow, [string]>(`SELECT session, seq, type, body, time FROM event WHERE session = ?1 AND seq = ${latestOf("?1", types)}`).get(session)
      return row ? fromRow(row) : undefined
    },

    page(session, before, limit, bytes) {
      const events: StoredEvent[] = []
      let size = 0
      const selectBefore = db.prepare<EventRow, [string, number, number]>(BEFORE)
      try {
        // One more than the page is read, to tell whether there are earlier ones.
        for (const row of selectBefore.iterate(session, before, limit + 1)) {
          const event = fromRow(row)
          // With the comma that comes before it in a list.
          const more = Buffer.byteLength(JSON.stringify(event)) + 1
          if (events.length === limit || (events.length > 0 && size + more > bytes)) return { events: events.reverse(), earlier: true }
          events.push(event)
          size += more
        }
        return { events: events.reverse(), earlier: false }
      } finally {
        selectBefore.finalize()
      }
    },

    after(session, after, bytes) {
      const events: StoredEvent[] = []
      let size = 0
      const selectAfter = db.prepare<EventRow, [string, number]>(AFTER)
      try {
        for (const row of selectAfter.iterate(session, after)) {
          const event = fromRow(row)
          // With the comma that comes before it in a list.
          const more = Buffer.byteLength(JSON.stringify(event)) + 1
          if (events.length > 0 && size + more > bytes) return { events, bytes: size, more: true }
          events.push(event)
          size += more
        }
        return { events, bytes: size, more: false }
      } finally {
        selectAfter.finalize()
      }
    },

    latest(session) {
      return { seq: lastSeq.get(session)?.seq ?? 0, turnRunning: lastTurn.get(session)?.type === "turn_start" }
    },

    attached(session) {
      return withAttachments.all(session).flatMap((row) => (JSON.parse(row.body) as EventBodies["user_message"]).attachments ?? [])
    },

    cutOff() {
      return lastTurns.all().map((row) => row.id)
    },

    remove(session) {
      removeAll.run(session)
    },
  }
}
