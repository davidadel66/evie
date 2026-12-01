import { createStreamPacer, type NextFrame } from "../../src/client/stream-pacer.ts"
import type { Commands, EventBodies, Evie, EvieEvent, StoredEvent } from "../../src/core/types.ts"
import type { Connection } from "./connection.ts"
import type { Model } from "./models.ts"
import { commandIn, type MenuItem } from "./composer.ts"
import { afterTurn, doneInFlight, editQueued, leaveQueue, NO_QUEUE, queueMessage, reachedSession, releaseQueue, removeQueued, saveQueued, sendFailed, sendQueuedNow, stopEditing, type Queue, type Queued } from "./queue.ts"
import type { Pending, View } from "./transcript.ts"
import { heard } from "./work-log.ts"

// The conversation of the session open in the web app's middle column,
// apart from its screen, which is told it and redrawn as it changes. The
// session is opened by its id, which joins it as it stands; then its latest
// page of history is read, and earlier pages when the owner scrolls up to
// them. Its events are followed as they come, and the network client
// catches up on those missed while the line was down, passing on none twice.

export type ConversationState = Required<Omit<View, "folder">> & {
  // Whether the session has been opened and its latest page read.
  opened: boolean
  // Whether the page before the earliest read is being read.
  readingEarlier: boolean
  // True from when the owner asks to stop the turn until it has ended.
  stopping: boolean
  // The questions waiting for the owner's answer, oldest first.
  waiting: EventBodies["question"][]
  // The commands being run, by name, in the order they were run.
  running: readonly string[]
  // A message sent for the box that could not be sent, given back to it
  // with why, and with its files, as a draft's first message is: see `send`.
  givenBack: GivenBack | undefined
  // The model the session uses, and how full its conversation is, once
  // they have been read; read again as the conversation changes.
  model: string | undefined
  context: { size: number; compactsAt: number } | undefined
  // Why the session could not be opened, or a page of it read, in words
  // for the owner, or undefined. What failed is tried again when the line
  // comes back after a drop, or when the owner asks: nothing else tries it
  // again, so that a failure cannot repeat itself without end.
  problem: string | undefined
  // The session's project, by its id, or null for none, once opened; kept
  // current as the session is moved.
  project: string | null | undefined
  // The messages the owner queued while evie works, each sent as a turn of
  // its own once the turn before it has finished (see queue.ts).
  queue: Queue
}

export type GivenBack = { text: string; problem: string; files?: readonly Outgoing[] }

// A file attached to a message on its way: the file, and once the server
// has it, where it is kept. A send that fails part way leaves `path` set on
// the files the server took, so that sending them again does not send them
// twice.
export type Outgoing = { file: File; path?: string }

export type Conversation = {
  // The conversation now. It is the same object until it changes.
  state(): ConversationState
  // Calls the listener each time it changes, until the function returned is called.
  subscribe(listener: () => void): () => void
  // Reads the page before the earliest event read, when there is one, it is
  // not being read already, and nothing that failed waits to be tried again.
  readEarlier(): void
  // Tries again what failed: opening the session, or reading a page of it.
  tryAgain(): void
  // Sends the owner's message, which starts a turn, or while evie is
  // working steers the turn in progress: the turn takes it in at its next
  // step, as the terminal's does. It is shown as pending until the session
  // has it. Gives back why it could not be sent, in words for the owner, or
  // nothing. Sent while the line is down, it is sent once the line is back.
  // With `giveBack`, for a message sent on the box's behalf, one that cannot
  // be sent is given back for the box to take (`takeGivenBack`). `files`
  // are attached to it: each is sent to the server first, and a file it
  // refuses stops the message, saying why.
  send(text: string, options?: { giveBack?: true; files?: readonly Outgoing[] }): Promise<string | undefined>
  // The message given back, once, with why it could not be sent.
  takeGivenBack(): GivenBack | undefined
  // Stops the turn in progress, as Ctrl-C does in the terminal. The
  // conversation says it is stopping until the turn has ended.
  stop(): void
  // Answers a question waiting, with one of its choices, or the owner's own
  // words when it takes them, or null to refuse it. Gives back why the
  // server would not take it, in words for the owner, or nothing. The
  // question stops waiting when its answer comes, from here or elsewhere.
  answer(id: string, choice: string | null): Promise<string | undefined>
  // Runs a command, such as /compact, with what was typed after its name.
  // What it says, or why it failed, is shown as a quiet note where it was
  // run, and kept nowhere, as in the terminal.
  run(name: string, args: string): Promise<void>
  // Switches the session's model, from its next request. Gives back why
  // not, in words for the owner, or nothing.
  setModel(model: string): Promise<string | undefined>
  // The commands and skills that can be run in the session, and the models
  // its provider offers. Fail, saying why, when they cannot be listed.
  listCommands(): Promise<MenuItem[]>
  listModels(): Promise<Model[]>
  // Queues a message while evie works, to be sent as a turn of its own
  // once the turn running has finished, rather than steering it, one at a
  // time, as queue.ts says. A message queued is the page's until it is
  // sent: the page keeps it, held, when the session is closed, and the
  // session's conversation opened again has it.
  queue(text: string, files: readonly Outgoing[]): void
  // Takes a queued message off the queue.
  unqueue(key: number): void
  // Sends a queued message at once, as `send` does: into the turn running,
  // or as a turn of its own. Gives back why it could not be sent, when it
  // goes back to the front of the queue, which is held.
  sendQueuedNow(key: number): Promise<string | undefined>
  // Marks a queued message as being edited in the box, which keeps its
  // place and is not sent meanwhile; then saves it with its new words and
  // files, or leaves it as it was.
  editQueued(key: number): void
  saveQueued(key: number, text: string, files: readonly Outgoing[]): void
  stopEditing(): void
  // The owner left the session: an edit is given up, and the queue held,
  // so that nothing is sent while the owner cannot see it.
  leave(): void
  // Stops following the session. It stays open in evie.
  close(): void
  // The files of the session's project the owner can mention with @. Fails,
  // saying why, in a session with no project.
  listFiles(): Promise<Commands["list_files"]["output"]>
}

const FRESH: ConversationState = {
  opened: false,
  readingEarlier: false,
  stopping: false,
  waiting: [],
  running: [],
  givenBack: undefined,
  model: undefined,
  context: undefined,
  problem: undefined,
  events: [],
  earlier: false,
  replySoFar: "",
  turnRunning: false,
  jobs: [],
  pending: [],
  notes: [],
  project: undefined,
  queue: NO_QUEUE,
}

// The queues of sessions whose conversation was closed with messages in
// them, held, until it is opened again in this page.
const keptQueues = new Map<string, Queue>()

// Waits for the page's next frame, the moment before the browser draws it,
// and calls `apply` then; gives back a way to stop waiting. A tab that is
// hidden draws no frames, so it waits until the tab is shown again. Away
// from a browser, as in tests, a frame is taken to come every 16 ms.
export type { NextFrame }

// The browser's frames and page visibility, which Bun has none of outside a page.
const browser = globalThis as {
  requestAnimationFrame?(apply: () => void): number
  cancelAnimationFrame?(frame: number): void
  document?: {
    visibilityState?: string
    addEventListener(type: string, listener: () => void): void
    removeEventListener(type: string, listener: () => void): void
  }
}
const nextFrame: NextFrame =
  browser.requestAnimationFrame !== undefined
    ? (apply) => {
        const frame = browser.requestAnimationFrame!(() => apply())
        return () => browser.cancelAnimationFrame!(frame)
      }
    : (apply) => {
        const timer = setTimeout(apply, 16)
        return () => clearTimeout(timer)
      }

// `frame` waits for the next frame, which the reply's pieces are revealed
// at by the pacer; tests pass one that draws frames when told.
export function openConversation(connection: Connection, session: string, frame: NextFrame = nextFrame): Conversation {
  let state: ConversationState = { ...FRESH, queue: keptQueues.get(session) ?? NO_QUEUE }
  keptQueues.delete(session)
  const listeners = new Set<() => void>()
  // The reply's pieces come in uneven bursts from the model, faster than
  // the screen is drawn, and each change draws the conversation again.
  // The pacer smooths them out at one slice per frame, keeping the rhythm
  // calm while catching up on larger bursts.
  //
  // When a plain final reply finishes on the server (`assistant_message`
  // with no tool calls and not interrupted) while buffered text is still
  // gliding out, we hold that event (and the following completed `turn_end`)
  // until the pacer finishes draining, so short or fast replies still glide
  // smoothly instead of popping onto the screen all at once. Any other
  // session event, stop, new message, or hidden tab snaps immediately.
  type NonDeltaEvent = Exclude<EvieEvent, { type: "summary" | "deleted" | "assistant_delta" }>
  let heldEnd: NonDeltaEvent[] = []
  const tabHidden = () => browser.document?.visibilityState === "hidden"
  function set(next: Partial<ConversationState>) {
    state = { ...state, ...next }
    for (const listener of [...listeners]) listener()
  }
  function setWithBuffered(next: Partial<ConversationState>) {
    const pieces = pacer.take()
    set({ ...(pieces !== "" && { replySoFar: state.replySoFar + pieces }), ...next })
  }
  function flushHeld() {
    if (heldEnd.length === 0) return
    const queued = heldEnd
    heldEnd = []
    for (const event of queued) applyEvent(event)
  }
  const pacer = createStreamPacer({
    frame,
    emit(piece) {
      if (heldEnd.length > 0 && !pacer.pending()) return flushHeld()
      set({ replySoFar: state.replySoFar + piece })
    },
  })
  const onVisibility = () => {
    if (tabHidden()) flushHeld()
  }
  browser.document?.addEventListener("visibilitychange", onVisibility)

  // The client the session is open on. A connection made again after the
  // browser was signed out is a new client, on which it is opened again.
  let on: Evie | undefined
  let unhear = () => {}
  // What failed, to be tried again.
  let failed: (() => void) | undefined
  function fail(problem: string, again: () => void) {
    failed = again
    set({ problem })
  }
  // The number of the session's last event as it was opened: its latest
  // page is read up to it, and every event after it comes as it happens.
  // Settles once the message sent last has been sent, or could not be.
  let inOrder: Promise<void> = Promise.resolve()
  let lastSeq = 0
  // Whether the session stands here as it does in evie: opened and read
  // after a join, or after the line came back, until which nothing is let
  // go from the queue; the number of the last turn end the queue was told
  // of; and the last event known as a message was let go, after which its
  // arriving shows it reached the session.
  let settled = false
  let turnEndTold = 0
  let letGoAfter = 0

  async function join(evie: Evie) {
    unhear()
    pacer.clear()
    heldEnd = []
    on = evie
    failed = undefined
    settled = false
    // What the owner sent and the session has not taken in yet is still on
    // its way, what was said in this page is still where it was said, and
    // what was queued is still queued.
    set({ ...FRESH, pending: state.pending, notes: state.notes, givenBack: state.givenBack, queue: state.queue })
    // Until the open is answered, the session's events are in its answer:
    // the server holds back those that come after it until it is sent. A
    // question and its answer are not held back, since the open can wait on
    // one, such as whether to trust the session's project: they are kept as
    // they come, so that a question the open waits on is shown.
    let joined = false
    unhear = evie.subscribe((event) => {
      // Not a session's line in the list, nor its deletion, which the list follows.
      if (on !== evie || event.type === "summary" || event.type === "deleted" || event.session !== session) return
      if (joined) hear(event)
      else if (event.type === "question" || event.type === "answer") set({ events: merged(state.events, [event]), waiting: waitingAfter(state.waiting, event) })
    })
    // Opened as a client that shows questions, so that one waits for an
    // answer, from here or from a terminal, and is not refused.
    let opened
    try {
      opened = await evie.send({ type: "open_session", session, questions: true })
    } catch (cause) {
      if (on === evie) fail(`This session could not be opened: ${wordsOf(cause)}`, () => void join(evie))
      return
    }
    if (on !== evie) return
    joined = true
    lastSeq = opened.lastSeq
    // The questions it is waiting on, and any asked as it opened, which the answer leaves out once answered.
    const asked = [...opened.openQuestions, ...state.waiting.filter((question) => !opened.openQuestions.some((open) => open.id === question.id))]
    const answered = new Set(state.events.flatMap((event) => (event.type === "answer" ? [event.body.id] : [])))
    set({ replySoFar: opened.replySoFar ?? "", turnRunning: opened.turnRunning, jobs: opened.jobs, waiting: asked.filter((question) => !answered.has(question.id)), project: opened.project?.id ?? null })
    measure(evie)
    await readLatest(evie)
  }

  async function readLatest(evie: Evie) {
    try {
      const page = await evie.send({ type: "read_history", session, before: lastSeq + 1 })
      if (on !== evie) return
      set({ opened: true, events: merged(page.events, state.events), earlier: page.earlier })
      settle(page.events)
    } catch (cause) {
      if (on === evie) fail(`The conversation could not be read: ${wordsOf(cause)}`, () => void readLatest(evie))
    }
  }

  // Once the line is back after a drop, the session is opened again and its
  // latest page read, as it stands now, before anything is let go from the
  // queue: the client passes on what was missed by itself, in order, but a
  // turn's end among it says nothing of a turn started after it.
  async function reopen(evie: Evie) {
    try {
      const opened = await evie.send({ type: "open_session", session, questions: true })
      const page = await evie.send({ type: "read_history", session, before: opened.lastSeq + 1 })
      if (on !== evie || connection.state().status !== "connected") return
      flushHeld()
      setWithBuffered({ events: merged(state.events, page.events), turnRunning: opened.turnRunning })
      settle(page.events)
    } catch {
      // Tried again when the line next comes back.
    }
  }

  // The session read as it stands: the queue is told how the last turn it
  // was not told of ended, as when it ended while the line was down, and a
  // message in flight that the session has is no longer; then it may go on.
  function settle(events: readonly StoredEvent[]) {
    let queue = state.queue
    const inFlight = queue.inFlight
    if (inFlight !== undefined && events.some((event) => event.type === "user_message" && event.seq > letGoAfter && event.body.text === inFlight.text)) queue = reachedSession(queue, inFlight.text)
    const end = events.findLast((event) => event.type === "turn_end")
    if (end?.type === "turn_end" && end.seq > turnEndTold) {
      turnEndTold = end.seq
      if (end.body.reason !== "completed") queue = afterTurn(queue, end.body.reason).queue
    }
    set({ queue })
    settled = true
    release()
  }

  function readEarlier(evie: Evie, before: number) {
    set({ readingEarlier: true })
    evie.send({ type: "read_history", session, before }).then(
      (page) => on === evie && set({ readingEarlier: false, events: merged(page.events, state.events), earlier: page.earlier }),
      (cause: unknown) => {
        if (on !== evie) return
        set({ readingEarlier: false })
        fail(`The earlier conversation could not be read: ${wordsOf(cause)}`, () => readEarlier(evie, before))
      },
    )
  }

  // The model and how full the conversation is are read one request at a
  // time: asked for again while one is out, they are read once more after
  // it, on the client the session is open on then, so that none applied is
  // older than one applied before it. One that cannot be read leaves what
  // was read before, until the next.
  let measuring = false
  let measureAgain = false
  function measure(evie: Evie) {
    if (measuring) {
      measureAgain = true
      return
    }
    measuring = true
    evie
      .send({ type: "read_context", session })
      .then(
        (read: Commands["read_context"]["output"]) => on === evie && set({ model: read.model, context: { size: read.size, compactsAt: read.compactsAt } }),
        () => {},
      )
      .finally(() => {
        measuring = false
        if (!measureAgain || on === undefined) return
        measureAgain = false
        measure(on)
      })
  }

  // A note said in this page, at the time of the session's last event.
  let notesSaid = 0
  function note(text: string) {
    notesSaid += 1
    set({ notes: [...state.notes, { key: `said${notesSaid}`, time: state.events.at(-1)?.time ?? -Infinity, text }] })
  }

  function tryAgain() {
    const again = failed
    failed = undefined
    set({ problem: undefined })
    again?.()
  }

  // An event of the session, as it comes. The reply being written is
  // stored whole once it is done, or ends with its turn or a compaction.
  // Its pieces arrive in uneven bursts and are paced onto the screen by
  // `pacer`, one slice per frame, so the conversation draws at most once
  // a frame while streaming smoothly. A plain final reply holds its stored
  // `assistant_message` and `turn_end` until the pacer drains so fast
  // replies still glide out smoothly.
  function hear(event: Exclude<EvieEvent, { type: "summary" | "deleted" }>) {
    if (event.type === "assistant_delta") {
      if (heldEnd.length > 0) flushHeld()
      pacer.push(event.text)
      return
    }
    if (event.type === "assistant_message") {
      const plainFinal = !event.body.interrupted && !(event.body.toolCalls && event.body.toolCalls.length > 0)
      if (plainFinal && pacer.pending() && !tabHidden()) {
        heldEnd.push(event)
        return
      }
    }
    if (event.type === "turn_end" && heldEnd.length > 0 && event.body.reason === "completed" && pacer.pending() && !tabHidden()) {
      heldEnd.push(event)
      return
    }
    flushHeld()
    applyEvent(event)
  }

  function applyEvent(event: NonDeltaEvent) {
    // A stored event, as it comes, tells how far the server's clock is from this page's.
    if ("time" in event) heard(event.time)
    if (event.type === "job") return setWithBuffered({ jobs: [...state.jobs.filter((job) => job.id !== event.job.id), event.job] })
    const ends = event.type === "assistant_message" || event.type === "turn_end" || event.type === "compaction"
    // What changes the conversation's size or model has them read again.
    if (MEASURED.has(event.type) && on !== undefined) measure(on)
    setWithBuffered({
      events: merged(state.events, [event]),
      ...(event.type === "model_changed" && { model: event.body.model }),
      ...(event.type === "moved" && { project: event.body.to }),
      ...(event.type === "user_message" && { pending: withoutMessage(state.pending, event.body.text) }),
      ...((event.type === "question" || event.type === "answer") && { waiting: waitingAfter(state.waiting, event) }),
      ...(ends && { replySoFar: "" }),
      ...(event.type === "turn_start" && { turnRunning: true }),
      ...(event.type === "turn_end" && { turnRunning: false, stopping: false }),
      ...(event.type === "user_message" && { queue: reachedSession(state.queue, event.body.text) }),
    })
    // A turn's end the queue has not been told of, while the session stands
    // as read: one stopped, or failed, holds it; then it may go on, a
    // moment later, so that a message another page sent at the same time
    // has started its turn first.
    if (event.type === "turn_end" && settled && event.seq > turnEndTold) {
      turnEndTold = event.seq
      if (event.body.reason !== "completed") set({ queue: afterTurn(state.queue, event.body.reason).queue })
      releaseSoon()
    }
  }

  // The queue as it is after a change, and the message it lets go, sent:
  // on its way before the queue is told, so that it is never in neither.
  function applyQueue(after: { queue: Queue; send?: Queued }) {
    if (after.send !== undefined) {
      letGoAfter = state.events.at(-1)?.seq ?? 0
      void sendQueued(after.send)
    }
    set({ queue: after.queue })
  }

  // A message from the queue, sent: one that is a command, with no files,
  // is run, as one typed would be. One that could not be sent goes back to
  // the front of the queue, which is held, and a note says why.
  async function sendQueued(item: Queued): Promise<string | undefined> {
    const command = item.files.length === 0 ? commandIn(item.text) : undefined
    if (command !== undefined) {
      await api.run(command.name, command.args)
      set({ queue: doneInFlight(state.queue) })
      releaseSoon()
      return undefined
    }
    const problem = await api.send(item.text, { files: item.files })
    if (problem !== undefined) {
      set({ queue: sendFailed(state.queue, item) })
      note(`The queued message could not be sent: ${problem}`)
    }
    return problem
  }
  // The first message of the queue let go, when it may go on.
  function release() {
    applyQueue(releaseQueue(state.queue, { turnRunning: state.turnRunning, opened: settled }))
  }
  let releasing: ReturnType<typeof setTimeout> | undefined
  function releaseSoon() {
    clearTimeout(releasing)
    releasing = setTimeout(release, SETTLE)
  }

  // Opened once connected, and on the new client after signing in again.
  // When the line is back after a drop, what failed is tried again.
  let status = connection.state().status
  function follow() {
    const now = connection.state()
    const back = now.status === "connected" && status !== "connected"
    status = now.status
    // While the line is down, the session may change unseen.
    if (now.status !== "connected") return void (settled = false)
    if (now.evie !== on) void join(now.evie)
    else if (back && failed !== undefined) tryAgain()
    else if (back) void reopen(now.evie)
  }
  const unfollow = connection.subscribe(follow)
  follow()

  const api: Conversation = {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    readEarlier() {
      const first = state.events[0]?.seq
      if (on === undefined || first === undefined || !state.opened || !state.earlier || state.readingEarlier || failed !== undefined) return
      readEarlier(on, first)
    },
    tryAgain,
    async send(text, options) {
      flushHeld()
      const files = options?.files ?? []
      const shown: Pending = { text, ...(files.length > 0 && { files: files.map((each) => each.file) }) }
      const failed = (problem: string) => {
        set({ pending: state.pending.filter((each) => each !== shown), ...(options?.giveBack && { givenBack: { text, problem, ...(files.length > 0 && { files }) } }) })
        return problem
      }
      const evie = on
      if (evie === undefined) return failed(NOT_CONNECTED)
      set({ pending: [...state.pending, shown] })
      // Messages go in the order they were sent, though one waits on its files.
      const before = inOrder
      let done = () => {}
      inOrder = new Promise<void>((resolve) => (done = resolve))
      const upload = async () => {
        for (const each of files) if (each.path === undefined) each.path = (await connection.upload(session, each.file)).path
      }
      const message = () => evie.send({ type: "send_message", session, text, ...(files.length > 0 && { attachments: files.map((each) => each.path!) }) })
      try {
        // Files the server took on an earlier try, kept as they were then.
        const keptBefore = files.filter((each) => each.path !== undefined)
        await upload()
        await before
        try {
          await message()
        } catch (cause) {
          // A file kept on an earlier try but since gone, as when the
          // session moved, is sent again from the box, once.
          if (keptBefore.length === 0 || !NO_LONGER_KEPT.test(wordsOf(cause))) throw cause
          for (const each of keptBefore) delete each.path
          await upload()
          await message()
        }
        return undefined
      } catch (cause) {
        return failed(wordsOf(cause))
      } finally {
        await before
        done()
      }
    },
    takeGivenBack() {
      const given = state.givenBack
      if (given !== undefined) set({ givenBack: undefined })
      return given
    },
    stop() {
      flushHeld()
      if (on === undefined || !state.turnRunning) return
      set({ stopping: true })
      // A stop that cannot be sent leaves the turn running, and the owner can ask again.
      on.send({ type: "cancel", session }).catch(() => set({ stopping: false }))
    },
    async answer(id, choice) {
      if (on === undefined) return NOT_CONNECTED
      try {
        await on.send({ type: "answer_question", session, id, choice })
        return undefined
      } catch (cause) {
        return wordsOf(cause)
      }
    },
    async run(name, args) {
      if (on === undefined) return note(NOT_CONNECTED)
      set({ running: [...state.running, name] })
      try {
        note((await on.send({ type: "run_command", session, name, args })).text)
      } catch (cause) {
        note(wordsOf(cause))
      } finally {
        set({ running: without(state.running, name) })
      }
    },
    async setModel(model) {
      if (on === undefined) return NOT_CONNECTED
      try {
        await on.send({ type: "set_model", session, model })
        return undefined
      } catch (cause) {
        return wordsOf(cause)
      }
    },
    async listCommands() {
      if (on === undefined) throw new Error(NOT_CONNECTED)
      return on.send({ type: "list_commands", session })
    },
    async listModels() {
      if (on === undefined) throw new Error(NOT_CONNECTED)
      return on.send({ type: "list_models", session })
    },
    close() {
      unfollow()
      unhear()
      on = undefined
      clearTimeout(releasing)
      browser.document?.removeEventListener("visibilitychange", onVisibility)
      // Pieces not applied yet are of a conversation no longer shown.
      pacer.clear()
      heldEnd = []
      // What is still queued is kept, held, for when the session is opened again.
      if (state.queue.items.length > 0) keptQueues.set(session, { ...leaveQueue(state.queue), inFlight: undefined })
    },
    async listFiles() {
      if (on === undefined) throw new Error(NOT_CONNECTED)
      if (state.project === undefined) throw new Error("The session is still opening. Try again once it has opened.")
      if (state.project === null) throw new Error("This session is in no project, so it has no files to mention.")
      return on.send({ type: "list_files", project: state.project })
    },
    queue(text, files) {
      set({ queue: queueMessage(state.queue, text, files) })
    },
    unqueue(key) {
      set({ queue: removeQueued(state.queue, key) })
    },
    async sendQueuedNow(key) {
      const now = sendQueuedNow(state.queue, key)
      if (now === undefined) return undefined
      letGoAfter = state.events.at(-1)?.seq ?? 0
      const sending = sendQueued(now.send)
      set({ queue: now.queue })
      return sending
    },
    editQueued(key) {
      set({ queue: editQueued(state.queue, key) })
    },
    saveQueued(key, text, files) {
      set({ queue: saveQueued(state.queue, key, text, files) })
      releaseSoon()
    },
    stopEditing() {
      set({ queue: stopEditing(state.queue) })
      releaseSoon()
    },
    leave() {
      set({ queue: leaveQueue(state.queue) })
    },
  }
  return api
}

// A way to read a conversation apart from the words of the reply being
// written, for what does not draw them: it gives the same object while only
// those words change, so that what reads it is not drawn again for each
// frame of a reply streaming in, and works out nothing again from the
// events stored. Of the reply it says only whether one is being written:
// its `replySoFar` is then `BEING_WRITTEN`, and what draws the reply reads
// the words themselves as they come. With no reply being written, it is the
// conversation as it is.
export const BEING_WRITTEN = "…"
export function apartFromReply(conversation: Pick<Conversation, "state">): () => ConversationState {
  let from: ConversationState | undefined
  let apart: ConversationState | undefined
  return () => {
    const now = conversation.state()
    if (now === from) return apart!
    from = now
    const next = now.replySoFar === "" ? now : { ...now, replySoFar: BEING_WRITTEN }
    if (apart === undefined || (Object.keys(next) as (keyof ConversationState)[]).some((key) => apart![key] !== next[key])) apart = next
    return apart
  }
}

// Two runs of a session's events as one, in order, each event once.
export function merged(...runs: readonly (readonly StoredEvent[])[]): StoredEvent[] {
  const bySeq = new Map<number, StoredEvent>()
  for (const run of runs) for (const event of run) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

// The events that change how big the conversation is, or its model.
const MEASURED = new Set<StoredEvent["type"]>(["user_message", "assistant_message", "tool_result", "note", "compaction", "model_changed", "turn_end"])

// The questions waiting once a question has been asked, or answered.
function waitingAfter(waiting: readonly EventBodies["question"][], event: Extract<StoredEvent, { type: "question" | "answer" }>): EventBodies["question"][] {
  if (event.type === "answer") return waiting.filter((question) => question.id !== event.body.id)
  return waiting.some((question) => question.id === event.body.id) ? [...waiting] : [...waiting, event.body]
}

// The owner's messages on their way, less the first that says `text`.
function withoutMessage(pending: readonly Pending[], text: string): Pending[] {
  const at = pending.findIndex((each) => each.text === text)
  return at === -1 ? [...pending] : [...pending.slice(0, at), ...pending.slice(at + 1)]
}

// A list less the first that is `item`.
function without(list: readonly string[], item: string): string[] {
  const at = list.indexOf(item)
  return at === -1 ? [...list] : [...list.slice(0, at), ...list.slice(at + 1)]
}

// How the server says a file named by a message is no longer one kept for
// its session.
const NO_LONGER_KEPT = /is not a file kept for this session/

const NOT_CONNECTED = "Not connected to evie's server yet. Wait until it is connected, and send it again."

// How long after a turn's end the queue waits before it lets a message go,
// in milliseconds, so that a message sent from another page at the same
// moment has started its turn, and the queue's waits for it.
const SETTLE = 250
const wordsOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

// ---- A draft of a new session ----------------------------------------------------

// A draft as the page shows it: the first message, from when it is sent
// until the session has started or could not; the questions asked as the
// session opens, such as whether to trust its project, oldest first; why it
// could not start, in words for the owner; and the model the session will
// use, the one picked here or, once read, the one a new session starts with.
export type DraftState = { starting: string | undefined; waiting: EventBodies["question"][]; problem: string | undefined; model: string | undefined }

export type Draft = {
  state(): DraftState
  subscribe(listener: () => void): () => void
  // Starts the session, in the draft's project or in none, with its first
  // message: opens it on the server, and once its conversation has been
  // read, calls `moved` with its id, for the page to move to it, then sends
  // the message, which the conversation shows as on its way. The
  // conversation is handed over for the page to take (`takeStarted`). A
  // draft closed meanwhile sends the message without moving the page.
  // Gives back the session's id, or why it could not start, when the
  // message is the owner's again.
  // `files` are attached to the message.
  start(text: string, moved: (session: string) => void, files?: readonly Outgoing[]): Promise<{ session: string } | { problem: string }>
  // Answers a question asked as the session opens, as a conversation does.
  answer(id: string, choice: string | null): Promise<string | undefined>
  // The models a new session's provider offers, and the one picked for the
  // session, which is switched to as it opens, before its first message.
  listModels(): Promise<Model[]>
  pick(model: string): void
  close(): void
  // The files of the draft's project the owner can mention with @. Fails,
  // saying why, for a draft in no project.
  listFiles(): Promise<Commands["list_files"]["output"]>
}

// The conversations of sessions this page started from a draft, until the
// page takes them to show; and the project each was started in, kept for
// as long as the page is open, so that the page can show the session
// before the list has it.
const handedOver = new Map<string, Conversation>()
const startedIn = new Map<string, string | null>()

// The conversation of a session this page has just started, once only.
export function takeStarted(session: string): Conversation | undefined {
  const conversation = handedOver.get(session)
  handedOver.delete(session)
  return conversation
}

// The project a session this page started is in, or null for none, or
// undefined for a session it did not start.
export const startedHere = (session: string): string | null | undefined => startedIn.get(session)

// `listed` says whether a session is in the page's list. A question asked
// while the draft's session opens comes before the server says which
// session it is: one from a session the list does not have is the draft's,
// since every other session the page has open is in the list, and the
// server sends the questions of sessions no client has open only while
// this one is opening.
export function openDraft(connection: Connection, project: string | null, options: { listed(session: string): boolean }): Draft {
  let state: DraftState = { starting: undefined, waiting: [], problem: undefined, model: undefined }
  const listeners = new Set<() => void>()
  function set(next: Partial<DraftState>) {
    state = { ...state, ...next }
    for (const listener of [...listeners]) listener()
  }
  // The session being started, once a question has said which it is.
  let asking: string | undefined
  let unhear = () => {}
  let closed = false
  // The client of the last connection made, which a command sent while the
  // line is down waits on until it is back.
  let client: Evie | undefined
  // The model picked here, if one has been.
  let picked: string | undefined
  const follow = () => {
    const now = connection.state()
    if (now.status === "signed out") client = undefined
    if (now.status !== "connected" || now.evie === client) return
    client = now.evie
    // The model a new session there would start with, to show until one is picked.
    client.send({ type: "read_context", ...(project !== null && { project }) }).then(
      (read) => picked === undefined && !closed && set({ model: read.model }),
      () => {},
    )
  }
  const unfollow = connection.subscribe(follow)
  follow()

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    async start(text, moved, files = []) {
      const evie = client
      if (evie === undefined) return { problem: NOT_CONNECTED }
      // A question of an earlier try's session, which could not start, is not this one's.
      asking = undefined
      set({ starting: text, waiting: [], problem: undefined })
      unhear()
      unhear = evie.subscribe((event) => {
        if (event.type !== "question" && event.type !== "answer") return
        if (asking === undefined && event.type === "question" && !options.listed(event.session)) asking = event.session
        if (event.session === asking) set({ waiting: waitingAfter(state.waiting, event) })
      })
      const failed = (problem: string) => {
        unhear()
        asking = undefined
        set({ starting: undefined, waiting: [], problem })
        return { problem }
      }
      let session: string
      try {
        ;({ session } = await evie.send({ type: "open_session", ...(project !== null && { project }), questions: true }))
      } catch (cause) {
        return failed(`The session could not be started: ${wordsOf(cause)}`)
      }
      unhear()
      set({ waiting: [] })
      // The model picked here is the session's from its first request.
      if (picked !== undefined) {
        try {
          await evie.send({ type: "set_model", session, model: picked })
        } catch (cause) {
          return failed(`The session started, but its model could not be switched to ${picked}: ${wordsOf(cause)}`)
        }
      }
      startedIn.set(session, project)
      const conversation = openConversation(connection, session)
      // Read before the page moves to it, so that it shows the session read.
      await new Promise<void>((resolve) => {
        const stop = conversation.subscribe(() => {
          const read = conversation.state()
          if (!read.opened && read.problem === undefined) return
          stop()
          resolve()
        })
      })
      // Left meanwhile, as when the owner selected another session, the
      // page stays where the owner went, and the message is sent all the
      // same, so that nothing is lost: the session is in the list once it is.
      if (closed) {
        void conversation.send(text, { files }).finally(() => conversation.close())
        return { session }
      }
      handedOver.set(session, conversation)
      moved(session)
      set({ starting: undefined })
      // Sent once the page has moved, so that the list, which the message
      // adds the session to, never shows it beside the draft. One that cannot
      // be sent goes back to the session's box, so that nothing is lost.
      void conversation.send(text, { giveBack: true, files })
      return { session }
    },
    async answer(id, choice) {
      if (client === undefined || asking === undefined) return NOT_CONNECTED
      try {
        await client.send({ type: "answer_question", session: asking, id, choice })
        return undefined
      } catch (cause) {
        return wordsOf(cause)
      }
    },
    async listModels() {
      if (client === undefined) throw new Error(NOT_CONNECTED)
      return client.send({ type: "list_models" })
    },
    pick(model) {
      picked = model
      set({ model })
    },
    async listFiles() {
      if (client === undefined) throw new Error(NOT_CONNECTED)
      if (project === null) throw new Error("This session is in no project, so it has no files to mention.")
      return client.send({ type: "list_files", project })
    },
    close() {
      closed = true
      unhear()
      unfollow()
    },
  }
}

// ---- One conversation, held by every part of the page that shows it --------------

// A session's conversation is followed once on a connection however many
// parts of the page show it, such as the middle column, its message box and
// the project card, which can go on showing a session while the middle
// column reads one of its subagents. Each holds it while it shows it; once
// none does, it is closed. One this page has just started from a draft is
// opened already, and is the one held.
const held = new WeakMap<Connection, Map<string, { conversation: Conversation; holders: number }>>()

export function holdConversation(connection: Connection, session: string): { conversation: Conversation; release(): void } {
  const open = held.get(connection) ?? held.set(connection, new Map()).get(connection)!
  const entry = open.get(session) ?? { conversation: takeStarted(session) ?? openConversation(connection, session), holders: 0 }
  open.set(session, entry)
  entry.holders += 1
  let released = false
  return {
    conversation: entry.conversation,
    release() {
      if (released) return
      released = true
      entry.holders -= 1
      if (entry.holders > 0) return
      open.delete(session)
      entry.conversation.close()
    },
  }
}
