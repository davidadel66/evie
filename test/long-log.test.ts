import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import type { Plugin } from "../src/index.ts"
import { createEventLog } from "../src/core/log.ts"
import { say, startEvie, stored } from "./support/harness.ts"
import { scriptedProvider } from "./support/scripted-provider.ts"

// A session with a long log: what a turn in it costs. The log is the truth,
// and a request is built from it, but it is read once for a turn, not again
// at every step and for every tool call.

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// A tool that says back what it is given.
const echo: Plugin = {
  name: "echo",
  setup(host) {
    host.tools.add({ name: "echo", description: "Says it back.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, run: async (input) => String(input.text) })
  },
}

// Writes a long conversation straight into a session's log, as turns that
// have ended: steps of a reply with a tool call, and the tool's result.
// It has been compacted, as a conversation that long has, so that the part
// still sent to the model is short, while the log holds all of it.
function writeLongLog(home: string, session: string, events: number) {
  const db = new Database(join(home, "evie.db"))
  const add = db.query("INSERT INTO event (session, seq, type, body, time) VALUES (?, ?, ?, ?, ?)")
  const words = "what the tool said, a line of it at a time, as a command's output is. ".repeat(8)
  db.transaction(() => {
    let seq = 0
    const write = (type: string, body: unknown) => add.run(session, ++seq, type, JSON.stringify(body), Date.now())
    write("turn_start", {})
    write("user_message", { text: "Carry on." })
    while (seq < events - 3) {
      write("assistant_message", { text: "", toolCalls: [{ id: `earlier-${seq}`, name: "echo", arguments: JSON.stringify({ text: "again" }) }] })
      write("tool_result", { callId: `earlier-${seq - 1}`, name: "echo", text: words })
    }
    write("assistant_message", { text: "Done for now." })
    write("turn_end", { reason: "completed" })
    write("compaction", { summary: "The same thing was done many times over.", keepFrom: seq - 2, files: [] })
  })()
  db.close()
}

test("a turn in a session with a long log reads the log once, not at every step: ten steps cost less than ten reads of the whole log", async () => {
  const STEPS = 10
  const first = await startEvie([scriptedProvider([]).plugin])
  await first.evie.close()
  cleanups.push(first.stop)
  writeLongLog(first.home, first.session, 30_000)

  // What one read of the whole log costs here: the quickest of several.
  const db = new Database(join(first.home, "evie.db"))
  const log = createEventLog(db)
  let oneRead = Infinity
  for (let tries = 0; tries < 5; tries++) {
    const from = performance.now()
    log.events(first.session)
    oneRead = Math.min(oneRead, performance.now() - from)
  }
  db.close()

  const model = scriptedProvider([...Array.from({ length: STEPS }, (_, step) => ({ text: [], calls: [{ name: "echo", input: { text: `step ${step + 1}` } }] })), { text: ["All ten done."] }])
  const again = await startEvie([model.plugin, echo], { home: first.home, projectFolder: first.projectFolder })
  cleanups.push(async () => again.evie.close())
  await again.evie.send({ type: "open_session", session: first.session })
  const from = performance.now()
  await say(again, "Do ten things.", first.session)
  const turn = performance.now() - from

  // The turn went as any other: each step's call ran, and it ended with the reply.
  const written = stored(again.events).filter((event) => event.session === first.session)
  expect(written.flatMap((event) => (event.type === "tool_result" ? [event.body.text] : []))).toEqual(Array.from({ length: STEPS }, (_, step) => `step ${step + 1}`))
  expect(written.at(-1)).toMatchObject({ type: "turn_end", body: { reason: "completed" } })
  expect(written.findLast((event) => event.type === "assistant_message")).toMatchObject({ body: { text: "All ten done." } })
  // Read afresh for the request, for each hook and for the branch, the log
  // was read more than fifty times in these ten steps.
  expect(turn).toBeLessThan(oneRead * STEPS)
})
