// The shapes shared across the core. Everything a plugin or a client touches
// is defined here.

// ---- Events -----------------------------------------------------------------

// What each stored event carries. The event log holds these and nothing else.
export type EventBodies = {
  turn_start: Record<string, never>
  // A message from the owner, with the files attached to it, when it has any.
  user_message: { text: string; attachments?: Attachment[] }
  // The model's reply: its text and any tool calls it asked for.
  // `interrupted` marks a reply that was cut short by a cancel. `usage` is
  // the size of the request and the reply, as the provider counted them.
  assistant_message: { text: string; toolCalls?: ToolCall[]; interrupted?: true; usage?: Usage }
  // The text the model reads for one tool call, and the tool's `details`,
  // when it gave any, which only clients read, and the pictures it made,
  // when it made any (see ToolOutput).
  tool_result: { callId: string; name: string; text: string; details?: Json; images?: Attachment[] }
  turn_end: { reason: "completed" | "error" | "cancelled"; error?: string }
  // The owner switched model. It applies from the next model request.
  model_changed: { model: string }
  // The conversation before `keepFrom` was replaced by a summary. From here
  // on a request is built from the summary and the events from `keepFrom`
  // onwards. `files` are the files the summarised part worked with.
  compaction: { summary: string; keepFrom: number; files: string[] }
  // Evie asked the owner something. `id` ties the answer to it.
  // `asker` is the session that asked, when it is not this one: a subagent,
  // whose questions are put to the owner in the session that started it.
  question: { id: string; asker?: string } & Question
  // The answer. `choice` is null when the question was refused: the turn was
  // cancelled, Evie closed, or the session's client cannot show questions.
  answer: { id: string; choice: string | null }
  // Something the model is told that neither it nor the owner said, such as
  // that the owner undid its changes. It is shown to the model in place.
  note: { text: string }
  // The owner set the session aside, or with false brought it back. It is
  // not activity in the session, and the model is not shown it.
  settled: { settled: boolean }
  // The session was given a name, as a list of sessions shows it, by the
  // owner or by a plugin that names sessions. The latest is its name. A
  // plugin names a session only while it has no name, so the owner's is
  // never replaced. It is not activity in the session, and the model is not
  // shown it.
  named: { name: string }
  // The git branch the session's project is on, read as each turn starts
  // and as it ends, and written once git has answered, among the turn's
  // events or just after its end, when it is not the one the session last
  // recorded since it was last moved, if it was: the branch the session
  // works on, as a list of sessions shows it. With no `branch`, the project
  // is on none, as with a commit checked out by itself, or git could not
  // say. The model is not shown it.
  branch: { branch?: string }
  // The owner moved the session from one project to another, by their ids,
  // or with null into or out of none. It is followed by a note telling the
  // model where it now works. Neither is activity in the session.
  moved: { from: string | null; to: string | null }
}

// Something Evie asks the owner, with the answers to choose from. With
// `freeText` the owner may also answer in their own words. A question of
// `kind` "permission" asks whether Evie may do something: its first choice
// lets it, and its last refuses. A client may show it as such, as the web
// app shows it in place in the conversation.
export type Question = { text: string; choices: string[]; freeText?: true; kind?: "permission" }

// Asks the owner and waits for the answer. It returns the choice, or null
// when the question was refused, which is to be treated as a no.
export type Ask = (question: Question) => Promise<string | null>

// A file the owner attached to a message, as evie keeps it: its full path,
// in the project's `.evie/attachments/` folder or, for a session with no
// project, in the data folder's; the name it was attached by; its type,
// such as "image/png"; and its size, in bytes. A picture a tool made is
// recorded with its result in the same shape, where the tool kept it.
export type Attachment = { path: string; name: string; type: string; size: number }

// What keeps the files attached to messages, for the server to take them
// in over HTTP and to show them. `save` keeps a file attached in a session
// and gives back what a message records of it: in its project's `.evie/`
// folder, under the day, or with no project in the data folder, under the
// session. What the file is comes from its bytes. A name taken already
// gets a number, so no file is replaced. It refuses a name that is not a
// plain file name, and a file larger than the limit. `refusal` says why a
// file of that name cannot be attached in the session, before anything is
// read of it, or nothing. `open` finds a file recorded on one of the
// session's messages, to show it, or nothing when there is none such.
export type Attachments = {
  save(session: string, name: string, bytes: Uint8Array): Promise<Attachment>
  refusal(session: string, name: string): string | undefined
  open(session: string, path: string): Promise<{ file: string; type: string } | undefined>
}

// How much of a session's events one reply holds, as a catch-up's page or
// a page of history: about 1 MB, as JSON. A client on a slow line hears from
// the server once a reply has arrived whole, so each comes in good time; it
// asks for the next page from the last event of this one.
export const PAGE_BYTES = 1024 * 1024

// The most text a message to evie can hold, in bytes: 1 MB, about 250,000
// tokens, more than most models read in one message. A longer one would
// outlast a slow line's wait as one message, so it is refused, saying to
// attach it as a file, which can be larger and which the model reads by
// its path. A client checks it before sending, and the core again.
export const MESSAGE_LIMIT = 1024 * 1024
export const MESSAGE_TOO_LONG =
  "This message is longer than the 1 MB a message can hold. Attach the text as a file instead: a file attached can be up to 10 MB, and evie reads it from there."

// What finds a file of a project's Storage for the server to give to the
// page, as the show tool's files are drawn and Storage opens them: by its
// path inside the project's `.evie` folder, as Storage names it. `open`
// gives where the file really is, or nothing for a file that is not there,
// or is outside the `.evie` folder or through a link out of it, or in its
// own git repository. Which files are given, and as what, the server decides.
export type StorageFiles = {
  open(project: string, path: string): Promise<string | undefined>
}

// The largest file that can be attached: 10 MB, as T3 Code allows for an
// image. A client checks it before sending, and the server again.
export const ATTACHMENT_LIMIT = 10 * 1024 * 1024

// The most files of a project that are listed for @, so that a folder of a
// great many is listed quickly.
export const FILE_LISTING_LIMIT = 10_000

export type StoredEventType = keyof EventBodies

// One row of the event log. `seq` counts up from 1 within a session.
export type StoredEvent = {
  [Type in StoredEventType]: {
    type: Type
    session: string
    seq: number
    time: number
    body: EventBodies[Type]
  }
}[StoredEventType]

// A piece of the model's reply as it streams. Sent to clients, never stored:
// the complete reply is stored as one `assistant_message`.
export type DeltaEvent = { type: "assistant_delta"; session: string; text: string }

// A job started or ended. Sent to clients, never stored.
export type JobEvent = { type: "job"; session: string; job: Job }

export type EvieEvent = StoredEvent | DeltaEvent | JobEvent | SummaryEvent | DeletedEvent

// ---- Sessions in a list ---------------------------------------------------------

// Where a session stands, as a list of sessions shows it: `needs_you` while
// a question in it waits for the owner; `working` while a turn or a
// background job of its own runs; `settled` when neither, and the owner set
// it aside by hand after its last activity, or a week has passed without
// any, counted from when the owner last brought it back by hand if that was
// later; `active` otherwise, idle but recent. It is worked out from the log
// and from what is running each time it is asked for, and never stored.
export type SessionState = "needs_you" | "working" | "active" | "settled"

// One line of a list of sessions. `project` is the id of its project, null
// for a general session. `name` is the latest it was given, or until it is
// given one, the opening words of its first message, null until it has one.
// `lastActive` is the time of its latest stored event, settling, naming and
// moving aside, or when it was made if it has none. `branch` is the git
// branch it last recorded its project on, as a turn started or ended, and
// none until it has recorded one, when its project was last on none, or
// since it was moved.
export type SessionSummary = { session: string; project: string | null; name: string | null; state: SessionState; lastActive: number; branch?: string }

// A session's summary, sent when it is first listed and whenever its
// state, name, latest activity or branch changes, after the event that
// changed it.
// Sent to clients, never stored. Evie's server sends it to every client,
// whatever sessions it has open, so that each can keep a list of sessions.
export type SummaryEvent = { type: "summary" } & SessionSummary

// A session was deleted for good, with its subagents. Sent to clients,
// never stored, and like a summary to every client, so that each can drop
// it from its list of sessions.
export type DeletedEvent = { type: "deleted"; session: string }

// ---- The request to a model ---------------------------------------------------

// One request from the model to run a tool. `arguments` is the input as the
// model wrote it: JSON text that has not been checked yet.
export type ToolCall = { id: string; name: string; arguments: string }

// `images` go with an owner's message to a model that takes images, after
// its text, each as its type, such as "image/png", and its bytes in base64.
export type Message =
  | { role: "user"; text: string; images?: Image[] }
  | { role: "assistant"; text: string; toolCalls?: ToolCall[] }
  | { role: "tool"; callId: string; text: string }

export type Image = { type: string; data: string }

export type ToolDefinition = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type Request = {
  model: string
  // The system prompt. The core sets none; a plugin adds it in a hook.
  system?: string
  // The longest the reply may be, in tokens, when the settings give a limit.
  maxTokens?: number
  // Text that ends the reply the moment the model writes it. The core uses
  // it for the opening of its own notes, which only it may write.
  stop?: string[]
  messages: Message[]
  tools: ToolDefinition[]
}

// ---- Providers ----------------------------------------------------------------

// The size of a request and its reply, in tokens, as the provider counted
// them. `cachedTokens` is how much of the request the provider read from its
// prompt cache, which is charged at a fraction of the usual price, and
// `cacheWriteTokens` how much it stored there for next time. Both are part
// of `inputTokens`, and are given only when the provider reports them.
// `cost` is what the request was charged, in US dollars, when the provider
// says; replies made before evie recorded it, and providers that do not
// say, have none.
export type Usage = { inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number; cost?: number }

// What a provider streams back: pieces of text as they are written, each
// tool call once it is complete, and one finish chunk at the end. A request
// that fails is not thrown: it ends with a finish chunk whose reason is
// "error".
export type Chunk =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  // "length" is a reply cut off at its length limit. "tool_call_as_text" is
  // one with no tool call whose text holds the model's own markup for one:
  // the server that ran the model did not turn it into a real call.
  | { type: "finish"; reason: "stop" | "tool_calls" | "length" | "tool_call_as_text"; usage?: Usage }
  // `tooLong` marks a request refused for being more than the model can read.
  // `refused` marks one refused as bad or too large, as for an image in it
  // the model cannot take.
  | { type: "finish"; reason: "error"; error: string; usage?: Usage; tooLong?: true; refused?: true }

// How the core reaches a model: a request and the turn's cancel signal go in,
// a stream of chunks comes out.
export type Provider = {
  name: string
  stream(request: Request, signal: AbortSignal): AsyncIterable<Chunk>
  // How many tokens a model can read in one request, when the provider knows.
  contextLimit?(model: string): Promise<number | undefined>
  // The models the provider offers, each by the id a request names it by
  // and the name it is shown by. Fails, saying why, when they cannot be listed.
  models?(): Promise<{ id: string; name: string }[]>
  // Whether a model can be sent images, or nothing when that cannot be
  // told now, as when the provider's list of models cannot be read.
  // Without it, or when it says no or fails, the model is told where each
  // image is kept instead.
  takesImages?(model: string): Promise<boolean | undefined>
}

// ---- Jobs ---------------------------------------------------------------------

// Work that carries on after the tool call that started it has returned.
// `id` counts up within a session. `outputFile` is where the work may write
// what it prints; the model can read it there.
export type Job = {
  id: string
  session: string
  kind: string
  title: string
  // "unknown" is for work that has ended, but no one can tell how, as for a
  // command that went while no Evie was running without leaving its status.
  status: "running" | "finished" | "failed" | "stopped" | "unknown"
  started: number
  ended?: number
  outputFile: string
  // The session doing the work, for a round of a subagent's: a client can
  // read its conversation with `read_history`.
  subagent?: string
}

// What a tool hands over when it puts work in the background.
export type JobWork = {
  // What sort of work it is, such as "shell".
  kind: string
  // A few words to list it by, such as the command.
  title: string
  // Settles when the work ends, with what the model should be told about
  // how it went. Rejecting means the work failed, and rejecting with an
  // `EndNotKnown` that it ended in a way no one can tell.
  done: Promise<string>
  // Stops the work. `done` must settle soon after.
  stop(): void
  // What the job's record keeps for the work's plugin, to pick the work up
  // again after Evie restarts, such as the id of a subagent.
  keep?: Record<string, unknown>
  // The session doing the work, when it is a subagent's round of work.
  subagent?: string
  // Called once, when the work becomes a job, with a way to tell the model
  // something while the work still goes on, and the job it has become. A
  // subagent's round uses it to pass on what the subagent reports each time
  // it goes idle with work of its own still running.
  reports?(tell: (text: string) => void, job: Job): void
}

// A job number taken for work a tool call waits on, before it is a job: its
// output file and its record are there from the start, so that if Evie
// restarts while the call waits, the next start finds the work and makes it
// a job then. `start` makes it a job now; `release` gives the number and the
// files back when the work ended within its call.
export type ReservedJob = {
  id: string
  outputFile: string
  // Adds to what the record keeps for the work's plugin, such as the id of
  // the process doing it.
  keep(data: Record<string, unknown>): void
  start(work: JobWork): Job
  release(): void
}

// What is kept of a job in a file beside its output, so that a later run of
// Evie can find it again: written when it starts, and again when it changes.
export type JobRecord = {
  id: string
  session: string
  kind: string
  title: string
  started: number
  outputFile: string
  // The tool call it belongs to. While `inCall` is set, that call is still
  // waiting on the work, which is not yet a job.
  call?: string
  inCall?: true
  status: Job["status"]
  ended?: number
  // Whether the model has been told how it ended, or knows.
  told: boolean
  // What the work last told the model while it still ran, once that is in
  // the log, so that the same thing is not told again when the work is
  // picked up after a restart.
  reported?: string
  // What the work's plugin keeps, to pick it up again.
  keep: Record<string, unknown>
}

// How a plugin picks up a job of its own kind that an earlier run of Evie
// left, given the job's record: the work it returns is watched as any job's
// is. `context` is the job's session's, as its tools are given it.
export type JobKind = {
  // The kind, as the plugin's work names it.
  name: string
  resume(job: JobRecord, context: { children: Children }): JobWork
}

// ---- Subagents ----------------------------------------------------------------

// A subagent that has gone idle: its last reply, how its last turn ended,
// and the background jobs of its own that are still running. One of those
// ending wakes it for a turn no one asked for.
export type SubagentIdle = { reply: string; ended: "completed" | "error" | "cancelled"; error?: string; running: { id: string; title: string }[] }

// How a tool starts and talks to subagents. A subagent is a child session:
// a conversation of its own, with an empty start, running the same loop in
// the same project. Each is known by the id of its session.
export type Children = {
  // Starts a subagent and sends it its first message. `model` is the model
  // it uses; without one it uses the model this session is using. Fails in
  // a session that is itself a subagent: subagents do not start subagents.
  // With `agent`, it is one of the owner's named agents, which hooks are
  // told. With `readOnly`, it is held to reading for as long as it lives.
  start(input: { text: string; model?: string; agent?: string; readOnly?: boolean }): Promise<string>
  // Sends a further message to one of this session's subagents. It keeps
  // its conversation, whether it is still working or has finished.
  send(child: string, text: string): Promise<void>
  // Settles when the subagent next goes idle: its turn has ended and no
  // message is waiting for it.
  whenIdle(child: string): Promise<SubagentIdle>
  // For a subagent that is idle while jobs of its own still run: settles
  // with true when it starts a turn, as when one of them ends or it is sent
  // a message, and with false when none is left running and it is still idle.
  whenWoken(child: string): Promise<boolean>
  // Whether the subagent is working now.
  busy(child: string): boolean
  // Stops what the subagent is doing.
  stop(child: string): void
  // The subagent's name, as a list of subagents gives it: the opening words
  // of its task. Null for a session that is not one of this session's
  // subagents.
  name(child: string): string | null
}

// ---- Tools --------------------------------------------------------------------

// What a tool is given when it runs.
export type ToolContext = {
  // The turn's cancel signal.
  signal: AbortSignal
  // The id of the tool call being run.
  callId: string
  // The session the call is made in, for a tool that keeps something for
  // it, as the show tool keeps the files it shows in a session with no
  // project.
  session: string
  // The folder of the session's project, or null in the general session,
  // which has no project.
  folder: string | null
  // Asks the owner a question and waits for the answer.
  ask: Ask
  // The session's background jobs. `start` hands work over to carry on
  // after this call returns: when it ends the model is told, and is woken
  // to deal with the result if the session is idle. `reserve` is for work
  // the call waits on that may become a job, named by the call it belongs to.
  jobs: {
    start(work: JobWork): Job
    reserve(work: { kind: string; title: string; call: string }): ReservedJob
    list(): Job[]
    stop(id: string): Job | undefined
    // For a tool that is waiting on work it could hand over: calls `asked`
    // when the owner asks for whatever the turn is waiting on to go to the
    // background. Returns a function that ends the listening, to be called
    // when the wait is over.
    whileWaiting(asked: () => void): () => void
  }
  // This session's subagents.
  children: Children
}

// Plain JSON, as the log keeps it.
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

// What a tool gives back: the text the model reads; or that text with
// `details`, plain JSON that the log keeps beside the text for clients to
// read, such as the files the show tool showed, and that is never sent to
// the model; and with `images`, the full paths of pictures the tool made
// and kept, such as a screenshot, each a PNG, JPEG, GIF or WebP file at
// its path as it really is, with no link on the way, as `realpath` gives. A
// model that takes images is shown them after the step's results, as an
// owner's attached images are shown; any other is told where they are.
export type ToolOutput = string | { text: string; details?: Json; images?: string[] }

// Every tool has this one shape, built in or added by someone else. `run`
// returns the text the model will read, with any details for clients. A failure the model can act on is
// returned as that text, worded so the model knows what to do next; `run`
// throws only for a bug.
export type Tool = ToolDefinition & {
  run(input: Record<string, unknown>, context: ToolContext): Promise<ToolOutput>
  // Which end of its output the model is shown when there is too much to
  // show it all: the start, as for a file the model reads on from, or the
  // end, as for a command, whose errors and summary come last. The start
  // when not given. The full output is saved either way.
  longOutput?: "start" | "end"
}

// ---- Plugins ------------------------------------------------------------------

// A list a plugin can add to. Entries keep the order they were added in.
export type Registry<Entry> = {
  add(entry: Entry): void
  list(): readonly Entry[]
}

// ---- Model profiles and commands -------------------------------------------------

// What one family of models is given. Models differ in which tools they
// handle well and how they read a prompt; a profile holds those differences.
export type ModelProfile = {
  name: string
  // The profile covers every model whose name starts with this. When several
  // profiles cover a model, the one with the longest prefix is used; the
  // empty prefix covers every model.
  prefix: string
  // The system prompt for these models.
  prompt: string
  // The tools for changing files that these models are given. A tool that
  // some profile lists and this one does not is left out for these models.
  fileTools: string[]
}

// What a command is given when the owner runs it.
export type SlashContext = {
  session: string
  project: Project | null
  // The model the session is using now.
  model: string
  // Switches the session's model, from its next request.
  setModel(model: string): void
  // Replaces the older part of the conversation with a summary now, and
  // returns a sentence saying what happened.
  compact(): Promise<string>
  // Whether a turn is in progress in the session.
  busy: boolean
  // Tells the model something, by adding a note to the conversation. The
  // model reads it with its next request. During a turn the note is added
  // at the next step, so it never lands between a tool call and its result.
  tell(text: string): void
  // The session's background jobs, to list them and to stop one.
  // `background` asks whatever the turn is waiting on to move to the
  // background, and returns how many things were asked.
  jobs: { list(): Job[]; stop(id: string): Job | undefined; background(): number }
  // The name the owner typed, which differs from the command's own when the
  // command covers it.
  invokedAs: string
  // Sends a message to the session as if the owner had typed it, which
  // starts a turn. It settles once the message is on its way, or fails,
  // saying why it could not be sent.
  send(text: string): Promise<void>
}

// A command the owner types in a client, starting with a slash. It runs at
// once, without a model turn, and returns the text to show.
export type SlashCommand = {
  name: string
  description: string
  run(args: string, context: SlashContext): string | Promise<string>
  // Other names this command answers to, asked about when the owner types a
  // name that is no command's own. It lets a plugin offer names that are
  // not known until then, such as one for each of the owner's skills. A
  // command's own name always wins over a name another command covers.
  covers?(name: string): boolean | Promise<boolean>
  // The names it covers, with what each does, for a client to list beside
  // the commands, such as in a menu. `kind` is a word for what they are,
  // such as "skill".
  names?(): Promise<readonly { name: string; description: string; kind?: string }[]>
  // A note to put in the conversation just ahead of the owner's message
  // when the message mentions, with a slash at the start of a word, one of
  // the names `names` lists, or nothing: the skills plugin gives the
  // instructions of the skill mentioned, as in "then follow /release".
  mentioned?(name: string): Promise<string | undefined>
  // The words its input can be, when it is one of a set, for a client to
  // offer after the command's name, as /mode offers its three modes.
  choices?: readonly SlashChoice[]
}

// One of the words a command's input can be, with what it does.
export type SlashChoice = { name: string; description: string }

// ---- Changes ------------------------------------------------------------------

// What a plugin knows of the files a session's turns changed, such as undo
// from the copies it keeps. `turns` gives each turn that changed any, by
// its number in the session, counted from 1, oldest first, with the full
// paths of the files it changed, and reads none of them. `files` gives one
// turn's files, with what each held before the turn and what it left.
export type ChangeKeeper = {
  name: string
  turns(session: string): Promise<KeptTurn[]>
  files(session: string, turn: number): Promise<KeptFile[]>
}
export type KeptTurn = { turn: number; paths: string[] }
// A file's contents, as a diff is made from them: its bytes; null when
// there was no file; undefined when they are not known, as when the file
// has changed since and no copy of what a turn left is kept; or
// `{ tooLarge: true }` for one larger than a diff shows, which is not read.
export type Contents = Uint8Array | null | undefined | { tooLarge: true }

// A file a turn changed, by its full path: what it held before the turn,
// and what the turn left in it.
export type KeptFile = { path: string; before: Contents; after: Contents }

// A file as a list of changes shows it: its path, from the project's
// folder when it is inside it; whether it was added, removed or changed;
// and how many lines were added and removed. One that is `binary`, or
// `tooLarge` to show, has no diff. One that is binary, too large to
// compare at all, past the most files one comparison reads (`tooMany`) or
// the time it may take (`tooSlow`), `filtered`, or whose contents before
// or after are `unknown`, as a submodule's are, counts no lines.
export type ChangedFile = {
  path: string
  status: "added" | "removed" | "changed"
  added: number
  removed: number
  binary?: true
  tooLarge?: true
  unknown?: true
  // A git submodule moved to another commit: nothing inside it is compared.
  submodule?: true
  // Past the most files one comparison reads: listed, and not read.
  tooMany?: true
  // Past the time one comparison may take: listed, and not compared.
  tooSlow?: true
  // One git turns with a filter, as git-lfs does: its contents in git and
  // in the folder differ by the filter, which is not run, so it is not compared.
  filtered?: true
  // A file git found renamed: the path it had before, from which it is
  // compared. Only the git comparisons find renames.
  from?: string
}

// With its diff, when it has one: its hunks as a unified diff writes them,
// each change with three unchanged lines around it, from the first `@@`
// line, without the lines that name the files. Empty for a file renamed
// and not changed. The whole file, to show the lines between the hunks, is
// read apart, with `read_file_sides`.
export type FileDiff = ChangedFile & { patch?: string }

// A turn that changed files: its number in the session, counted from 1;
// the numbers of its `turn_start` event and, once it has ended, its
// `turn_end` event; when it ended, or while it runs, when it started; and
// what it changed.
export type TurnChanges = { turn: number; start: number; end?: number; time: number; files: ChangedFile[] }

// A branch's pull request, as a plugin reads it: its number, title,
// state, address and base branch, and its checks, each by its name, how it
// stands, and where its details are. An address is only ever an https link.
export type PullRequest = {
  number: number
  title: string
  state: "open" | "draft" | "merged" | "closed"
  url?: string
  base: string
  checks: { name: string; state: "passed" | "failed" | "running" | "waiting" | "cancelled" | "skipped" | "neutral"; url?: string }[]
}

// A plugin that reads the pull request of the branch a folder is on, such
// as the github plugin. `read` gives null when the branch has none, and
// fails, saying why, when it could not be read, or cannot be where the
// folder is, as with no gh signed in, so that the two are told apart.
export type PullRequestReader = {
  name: string
  read(folder: string): Promise<PullRequest | null>
}

// How a project's git branch stands, as the web app's session details
// read it, after T3 Code's git status: what its git button offers, and
// what its Changes row sums.
export type GitStatus = {
  // The branch the folder is on, left out on none, as with a commit
  // checked out by itself.
  branch?: string
  // Whether the folder holds work not yet committed: changes git sees,
  // staged or not, and files it neither tracks nor ignores.
  uncommitted: boolean
  // Whether the repository has a remote to push to.
  remote: boolean
  // How many commits the branch is ahead of its upstream and behind it,
  // left out when it has none, or the one it had has gone.
  upstream?: { ahead: number; behind: number }
  // With no upstream, how many of the branch's commits no remote branch
  // has, which pushing it would send, as for a main branch the remote has
  // never had. Left out with an upstream, or no remote.
  unpushed?: number
  // The repository's main branch, the one its remote names as its own, or
  // else main or master; whether the folder is on it; and how many commits
  // the branch has that it does not, as the remote has it when it has it.
  // Left out when there is none.
  main?: { name: string; on: boolean; ahead: number }
  // The lines the Changes row sums, as `read_changes` counts them: on a
  // branch, from where it left the branch it is compared with, which
  // `against` names, to the files as they are now; on the main branch, or
  // when there is none to compare with, the work not yet committed, with
  // `against` null. `unavailable` says, in the diff's words, why a branch
  // cannot be compared with the branch it is compared with, as when there
  // is no such branch, and nothing is counted.
  changes: { against: string | null; added: number; removed: number; unavailable?: string }
  // The repository's own branches, the latest committed to first, at most
  // twenty, for the owner to ask evie to switch to.
  branches: string[]
}

// ---- Hooks --------------------------------------------------------------------

// What every hook is told about the moment it runs in.
export type HookContext = {
  session: string
  // The session's project, or null in the general session.
  project: Project | null
  // The session's events so far.
  events: readonly StoredEvent[]
  // The turn's cancel signal.
  signal: AbortSignal
  // Asks the owner a question and waits for the answer.
  ask: Ask
  // The session that started this one as a subagent, when one did.
  parent?: string
  // For a subagent: the named agent it was started as, when it was one,
  // and whether it is held to reading only.
  agent?: string
  readOnly?: true
  // Names the session, as a list of sessions shows it, for a plugin that
  // names sessions. It can be called at any time, as when a name written in
  // the background arrives. It does nothing once the session has a name,
  // the owner's or one given before, or has been deleted, or Evie has closed.
  name(text: string): void
}

// A tool call after its input has been checked and repaired.
export type CheckedToolCall = { id: string; name: string; input: Record<string, unknown> }

// The named moments in the loop where a plugin's code runs. Hooks run in the
// order their plugins are listed. A hook may be asynchronous.
export type Hooks = {
  // After a request is built and before it is sent. Return a changed request,
  // or nothing to leave it as it is. The tools left in the request are the
  // only ones the model can call in that step.
  before_request(request: Request, context: HookContext): Request | void | Promise<Request | void>
  // Before a tool runs. Return `{ deny: reason }` to stop it: the tool does
  // not run and the reason is its result. Return nothing to allow it.
  before_tool(call: CheckedToolCall, context: HookContext): { deny: string } | void | Promise<{ deny: string } | void>
  // After a tool has run. Return changed result text, or nothing to leave it.
  after_tool(call: CheckedToolCall, text: string, context: HookContext): string | void | Promise<string | void>
  // After a session has been deleted for good: a plugin that keeps files
  // for a session in the data folder removes this one's. It is told of
  // each of the session's subagents too, which are deleted with it. The
  // global plugins are told, and those of each project the session ran in
  // whose plugins are set up already: none is set up just to be told.
  session_deleted(session: string): void | Promise<void>
}

// The only way a plugin adds anything to Evie. Each project has a host of its
// own, so what a plugin adds for one project is not seen in another.
export type Host = {
  // The project this host is for, or null for the general session.
  project: Project | null
  tools: Registry<Tool>
  providers: Registry<Provider>
  profiles: Registry<ModelProfile>
  commands: Registry<SlashCommand>
  jobKinds: Registry<JobKind>
  // What keeps the files each turn changed, so that a client can show them
  // as diffs: undo, from the copies it keeps. The first one added is used.
  changes: Registry<ChangeKeeper>
  // What reads the pull request of a project's branch: the github plugin,
  // with the GitHub CLI. The first one added is used.
  pullRequests: Registry<PullRequestReader>
  // The names in Evie's own environment that hold a secret of Evie's, which
  // a command Evie starts is not given: each key a plugin here says it
  // reads (`keys`), and any the program that started Evie names, such as
  // the token a client connects with.
  withheld: readonly string[]
  // Attaches a function to a hook.
  on<Name extends keyof Hooks>(name: Name, handler: Hooks[Name]): void
}

export type Plugin = {
  name: string
  setup(host: Host): void | Promise<void>
  // For a plugin with work of its own over time, such as a backup every
  // hour: called once, when Evie is sure to be the only one running, as the
  // server is once it listens, with every project and a signal that fires
  // when Evie stops. Only the global plugins are started.
  start?(context: { projects: readonly Project[]; signal: AbortSignal }): void
  // The keys the plugin reads from the data folder's `.env` file, each with
  // what it is for in one line, for the owner to set in a settings window.
  keys?: readonly Key[]
}

// A key a plugin reads, such as OPENROUTER_API_KEY, and what it is for.
export type Key = { name: string; about: string }

// What one project has of its own, on top of the global settings.
export type ProjectSettings = {
  // The model sessions in this project start with, when the project sets one.
  model?: string
  // The longest a reply may be in this project, when the project sets one.
  maxTokens?: number
  // The project's own plugins, set up after the global ones.
  plugins: readonly Plugin[]
  // Global plugins switched off for this project, by name.
  disable?: readonly string[]
  // Things the owner should be told when a session opens in the project.
  notices?: readonly string[]
  // These settings hold for now only, as when the owner has not yet said
  // whether to trust the project. They are not kept: the next session that
  // opens in the project asks for them again.
  forNow?: true
}

// ---- Projects -----------------------------------------------------------------

// A project is a record with its own id. Its folder is where its files are,
// and can change; the id is what memory, data and sessions are kept under.
export type Project = { id: string; name: string; folder: string }

// A project as a list of projects shows it: with the git branch its folder
// is on, read when the list is asked for, and left out when the folder is
// not the top of a git repository or is on no branch; and `git`, whether
// its folder is in a git work tree at all, at its top or below it, left out
// when git could not tell in time. `fromHome` is the folder written from
// the home folder of the computer evie runs on, as `~/code/recipe-box`,
// left out when the folder is not inside it. `icon` and `colour` are the ones the
// owner picked for it, left out until picked. `syncs` says whether its
// `.evie/` folder is backed up to a private repository: the project is
// trusted, its own settings say `"sync": "private"`, and the sync plugin is
// loaded. It is left out when Evie was not told where projects sync, as
// when it was started without its settings files.
export type ListedProject = Project & { branch?: string; git?: boolean; fromHome?: string; icon?: string; colour?: ProjectColour; syncs?: boolean }

// The six colours a project can be drawn in, by their names in the web UI's
// design system, where each is a muted earthy tone.
export type ProjectColour = "moss" | "mustard" | "maroon" | "rust" | "slate" | "plum"

// What was used in one stretch of time, as `read_usage` gives it. `cost` adds
// up only the replies that have one; `unpriced` is how many replies in the
// stretch have none, such as those made before evie recorded it, so a client
// can say the cost is short by them.
export type UsagePeriod = { sessions: number; replies: number; inputTokens: number; outputTokens: number; cachedTokens: number; cost: number; unpriced: number }
export type ProjectUsage = { today: UsagePeriod; week: UsagePeriod; month: UsagePeriod; all: UsagePeriod }

// A project's instructions, as `read_instructions` gives them. `repo` is the
// repository's file the model is given: its name in the project folder, its
// text, and whether the text was cut at the size limit. `ignored` names a
// later file that also has text, which is not used: `CLAUDE.md` beside an
// `AGENTS.md`. `notes` are the owner's own, written whole. `canWrite` is
// false when notes cannot be kept for this project.
export type ProjectInstructions = {
  repo?: { name: string; text: string; cut: boolean }
  ignored: string[]
  notes: string
  canWrite: boolean
}

// ---- Storage --------------------------------------------------------------------

// One thing in a project's `.evie/` folder, as a workspace's Storage lists
// it: its name; its path inside that folder, with slashes, as a list of a
// folder or a read of a file takes it; whether it is a file or a folder; a
// file's size, in bytes; and when it last changed, in milliseconds since
// 1970, as other times are given.
export type StorageEntry =
  | { name: string; path: string; kind: "file"; size: number; changed: number }
  | { name: string; path: string; kind: "folder"; changed: number }

// One file of a project's `.evie/` folder, as Storage shows it: as text, or
// as an image, its bytes in base64 with their type, such as "image/png".
export type StorageFile = { path: string; size: number; changed: number } & (
  | { kind: "text"; text: string }
  | { kind: "image"; type: string; data: string }
)

// ---- Dashboards -----------------------------------------------------------------

// One of a workspace's dashboards, as its project's `.evie/evie.json` lists
// it: a static HTML file inside `.evie/`, a live app on this computer with
// the command that starts it, or an entry that cannot be used, with why.
export type DashboardEntry =
  | { id: string; name: string; kind: "static"; path: string }
  | { id: string; name: string; kind: "live"; url: string; start?: string }
  | { id: string; name: string; kind: "invalid"; error: string }

// What opening a live dashboard gives: where its page is, and whether its
// app had to be started for it, or why it could not be opened, with the end
// of what its app printed.
export type DashboardOpened =
  | { status: "ready"; url: string; started: boolean }
  | { status: "not_running" | "stopped" | "failed"; message: string; log?: string }

// A workspace's live dashboards, which the server opens for the page and
// reaches through its proxy.
export type LiveDashboards = {
  // Makes sure a live dashboard's app answers. Its `url` is the app's own
  // address, on this computer. To "open" it, as its tab does once, starts
  // its app if need be. To "keep" it, as its open tab does again and again,
  // keeps the app from being stopped as idle, and starts nothing: an app
  // that has stopped is said to be "stopped".
  open(project: string, id: string, how: "open" | "keep"): Promise<DashboardOpened>
  // A live dashboard's address, while its project is trusted and lists it;
  // otherwise undefined. Asked each time the proxy is used.
  address(project: string, id: string): Promise<string | undefined>
}

// ---- Settings -------------------------------------------------------------------

// The settings the owner changes from a client's settings window, as they
// stand in the data folder's files. `keys` are the keys the loaded plugins
// read from the `.env` file, with what each is for, then any other the file
// sets; each says only whether the file sets it (`inFile`) and whether the
// server's own environment does (`environment`), which wins over the file,
// never its value. `keysPrivate` says only the owner's user can read the
// file, or there is none yet. `plugins` are the ones `evie.json` lists,
// each by the name or path it is given by, with whether it is `listed`
// there now, whether it was `loaded` when the server started, and whether
// it was `added` from a settings window, under "addPlugins", which only
// such a window takes off. `instructions` is the text of the owner's
// instruction file, empty when there is none. `projects` are every
// project, each with whether its own settings are trusted. A setting that
// is `pending` has been changed, and the change applies once the server
// starts again; `restart` says that some change waits for that. `started`
// is when this server started, which names it to `restart_server`.
export type SettingsView = {
  keys: { name: string; about?: string; inFile: boolean; environment: boolean; pending: boolean }[]
  keysPrivate: boolean
  plugins: { name: string; listed: boolean; loaded: boolean; added: boolean }[]
  instructions: string
  // Each project, whether its own settings file is trusted, and the model
  // that file sets, when it sets one and is trusted. `pending` is true when
  // either was changed since the server started, which its sessions see
  // once it starts again.
  projects: (Project & { trusted: boolean; pending: boolean; model?: string })[]
  // The model sessions start with unless their project sets its own, as the
  // server started with it, when one is set. `environment` is true when
  // EVIE_MODEL set it, which wins over a project's own model too.
  model: { name?: string; environment: boolean }
  restart: boolean
  started: number
}

// One change to the settings: a key set to a value, or cleared with null;
// a plugin file added, by its path, or one so added taken off again; the
// owner's instruction file saved; a project, by its id, trusted or not; or
// a trusted project's own model set, or cleared with null.
export type SettingsChange =
  | { key: string; value: string | null }
  | { addPlugin: string }
  | { removePlugin: string }
  | { instructions: string }
  | { project: string; trusted: boolean }
  | { project: string; model: string | null }

// What carries out the settings commands, given to the core by the program
// that runs it, which knows its settings files and how to start the server
// again. `projects` are every project there is.
export type SettingsEditor = {
  read(projects: readonly Project[]): Promise<SettingsView>
  // Makes the change, once it has been checked as the files are when Evie
  // starts; one that would not pass is refused, saying why, and nothing is
  // written.
  change(change: SettingsChange, projects: readonly Project[]): Promise<void>
  // Starts the server again, when `started` is this server's.
  restart(started: number): Promise<void>
  // Forgets a project's folder, as its project is removed from evie: takes
  // it off the trusted and untrusted lists, and drops the permission rules
  // kept for it.
  forget(folder: string): Promise<void>
}

// ---- The client interface -------------------------------------------------------

// What each command takes and what it gives back.
export type Commands = {
  // Opens a session. Give a folder to work in the project that folder
  // belongs to (created the first time), or a project id, or neither for the
  // general session, which belongs to no project.
  // With `continue`, the session that was used last in that project (or
  // the last general session) is reopened, with its conversation, when there
  // is one. `resumed` says whether that happened.
  // Or give `session` to open that session by its id, in its own project.
  // With `after` as well, the session's stored events after that number are
  // returned, which is how a client catches up after its connection dropped.
  // A subagent's session is not opened by itself: its parent is.
  open_session: {
    // `questions` says that this client shows questions and sends back the
    // answers. Without it, every question in the session is refused at once.
    // A session's id is given alone, without a project, a folder or
    // `continue`; the core also refuses the mix from a client that is not
    // type-checked, though it takes `continue: false`, which asks for nothing.
    input:
      | { session: string; after?: number; questions?: boolean; project?: never; folder?: never; continue?: never }
      | { project?: string; folder?: string; continue?: boolean; questions?: boolean; session?: never; after?: never }
    // `notices` are things the owner should be told, such as a project
    // plugin that was not loaded. A session that is continued can be one
    // another client left running: `turnRunning` says whether a turn is
    // running in it, `openQuestions` are the questions it asked that are
    // still waiting for an answer, and `replySoFar` is the text of the reply
    // the model is writing in it now, when it is writing one; the rest of
    // that reply follows as events. `lastSeq` is the number of the last
    // event in the session's log as it was opened (0 when there is none):
    // every event after it is sent to the client as it happens. `jobs` are
    // the session's background jobs, the ended ones included: their events
    // are not stored, so a client that missed some learns here how each stands.
    // With `after`, the number of the last event a client saw, as when it
    // catches up after a drop, `events` are those after it, in order: as
    // many as fit in `PAGE_BYTES` with everything else the reply carries,
    // or a single event larger than that. `more` says to ask again, from the
    // page's last event, until a page comes without it. A page with `more`
    // leaves out the questions waiting (`openQuestions` is empty) and the
    // reply so far: where the session stands is read from the last page,
    // which live events follow. `jobs` come with every page.
    output: {
      session: string
      project: Project | null
      resumed: boolean
      notices: string[]
      turnRunning: boolean
      openQuestions: EventBodies["question"][]
      lastSeq: number
      jobs: Job[]
      events?: StoredEvent[]
      more?: true
      replySoFar?: string
    }
  }
  // `attachments` are the paths of files kept for the session by
  // `Attachments.save`, which the message records, each with its name,
  // what it is and its size, as read from the file; any other path is
  // refused.
  send_message: {
    input: { session: string; text: string; attachments?: string[] }
    output: void
  }
  // Stops the session's turn in progress. Does nothing when it is idle.
  cancel: {
    input: { session: string }
    output: void
  }
  // Switches the session's model, from its next model request.
  set_model: {
    input: { session: string; model: string }
    output: void
  }
  // Answers a question Evie asked in a `question` event. `choice` is one of
  // its choices, or the owner's own words when it allows that, or null to
  // refuse it.
  answer_question: {
    input: { session: string; id: string; choice: string | null }
    output: void
  }
  // Runs a command a plugin registered, such as /model, and returns the
  // text to show. No model turn is involved.
  run_command: {
    input: { session: string; name: string; args: string }
    output: { text: string }
  }
  // Sets a session aside, or with `settled: false` brings it back, as a
  // `settled` event in its log. It need not be open, but it is not settled
  // while it is working or a question in it waits. What happens in it
  // afterwards makes it active again. Brought back, it settles again after a
  // week of quiet, as it would after activity.
  settle_session: {
    input: { session: string; settled: boolean }
    output: void
  }
  // A page of a session's earlier conversation: its latest stored events
  // numbered below `before`, or its latest of all without it, in order, and
  // whether there are earlier ones, which a page with `before` set to the
  // first one's number reads. A page is 50 events unless `limit` asks for
  // another number, from 1 to 500, and stops sooner at `PAGE_BYTES` of them,
  // as a catch-up's page does, but holds at least one. The session need not
  // be open, and can be a subagent's.
  read_history: {
    input: { session: string; before?: number; limit?: number }
    output: { events: StoredEvent[]; earlier: boolean }
  }
  // Every project, by name, with the branch each is on.
  list_projects: {
    input: Record<never, never>
    output: ListedProject[]
  }
  // Makes a new project at a folder, given by its full path, or from `~/`
  // for one in the home folder of the computer Evie runs on: the folder
  // itself when it is missing, and a `.evie/evie.json` in it whose
  // `"sync": "private"` backs up the project's `.evie/` folder to a private
  // repository, or with `sync: "none"`, whose `"sync": "none"` keeps it on
  // this computer. The project is registered, named after its folder unless
  // `name` is given, and trusted, unless its `.evie/` folder already held
  // something, which its first session then asks about. `madeFolder` says
  // whether the folder was missing, `trusted` whether it is trusted, and
  // `syncs` whether its `.evie/` folder is backed up: it is trusted, and
  // the sync plugin is loaded. A
  // folder that is already a project, has Evie settings of its own, is
  // inside a git repository below its top, or is in Evie's data folder is
  // refused, and nothing is made.
  new_project: {
    input: { folder: string; name?: string; sync?: "private" | "none" }
    output: { project: Project; madeFolder: boolean; trusted: boolean; syncs: boolean }
  }
  // Every session the owner has said something in, or that has asked a
  // question, that is not a subagent's, the latest active first.
  list_sessions: {
    input: Record<never, never>
    output: SessionSummary[]
  }
  // How full an open session's conversation is: the model it uses now, the
  // conversation's size in tokens, as the loop measures it before each
  // request, and the size at which the loop compacts it by itself. With no
  // session, what a new session would start with, in a project or in none:
  // its model, an empty conversation, and where it would be compacted. A
  // project's own model is known once a session has opened there since
  // Evie started; until then it is the model sessions start with.
  read_context: {
    input: { session: string; project?: never } | { session?: never; project?: string }
    output: { model: string; size: number; compactsAt: number }
  }
  // The commands a client can run in an open session, each with what it
  // does, and after them the names commands cover that a slash can reach,
  // such as the owner's skills, with `kind` saying what they are. A command
  // whose input is one of a set has `choices`.
  list_commands: {
    input: { session: string }
    output: { name: string; description: string; kind?: string; choices?: SlashChoice[] }[]
  }
  // The models the provider of an open session offers, to switch to with
  // `set_model`, each by its id and its name; with no session, those of the
  // provider a new session would use. Fails, saying why, when the provider
  // cannot list them.
  list_models: {
    input: { session?: string }
    output: { id: string; name: string }[]
  }
  // A background job's output so far, as its work wrote it to its output
  // file: from byte `after`, where the last read ended, to the end, or
  // without it from the start. At most the last 64 KiB are given, from the
  // first character that starts in them; `from` and `to` say which bytes
  // of the file the text is, so a `from` past `after` means some were
  // skipped. A character not yet written whole is left for the next read.
  // The jobs are those `open_session` lists: the ones since Evie last started.
  // Output that cannot be read, as when its file has gone, is an error.
  read_job_output: {
    input: { session: string; id: string; after?: number }
    output: { text: string; from: number; to: number }
  }
  // The subagents a session has started, as stored, since it began, newest
  // first: each one's session, whose conversation `read_history` reads; its
  // name, the opening words of its task, as a session is named by its first
  // message; and when it was started. How each stands is in the session's
  // jobs, while this run of Evie has them.
  list_subagents: {
    input: { session: string }
    output: { session: string; name: string | null; started: number }[]
  }
  // What an open session's turns changed with Evie's file tools: each turn
  // that changed a file, oldest first; `latest`, the number of its latest
  // turn, 0 before it has one; and with `whole`, `session`, every file its
  // turns changed, from before the first change to it to the file as it is
  // now, which is worked out only when it is asked for. `kept` says
  // whether a plugin keeps the files turns change at all: without one,
  // such as undo, nothing is listed.
  list_changes: {
    input: { session: string; whole?: boolean }
    output: { kept: boolean; latest: number; turns: TurnChanges[]; session?: ChangedFile[] }
  }
  // The diff of what changed, for an open session: in one of its turns; in
  // the whole session, as `list_changes` gives it; or in its project's git
  // repository, the work not yet committed (`uncommitted`), or the branch,
  // from where it left `base` to the files as they are now, uncommitted
  // work included. `base` is a branch, the repository's own main branch
  // when it is not given, and the output names the one used. Files git
  // does not track and does not ignore count as added. What cannot be
  // compared, as in a folder that is not in a git repository, or against a
  // base that cannot be found, is `unavailable`, which says why in words.
  read_changes: {
    input:
      | { session: string; of: "turn"; turn: number }
      | { session: string; of: "session" | "uncommitted" }
      | { session: string; of: "branch"; base?: string }
    output: { files: FileDiff[]; base?: string; unavailable?: string }
  }
  // The whole of one file a comparison changed, as `read_changes` compares
  // it, before and after, for a client to show the unchanged lines between
  // its changes: `path` as `read_changes` gives it, and `from`, the path it
  // had before, for a file renamed. A side is null where there was no file.
  // A file the comparison did not change, or one that is binary, larger
  // than a diff shows, or not known, has no sides, and the answer says why.
  read_file_sides: {
    input: (
      | { session: string; of: "turn"; turn: number }
      | { session: string; of: "session" | "uncommitted" }
      | { session: string; of: "branch"; base?: string }
    ) & { path: string; from?: string }
    output: { before: string | null; after: string | null } | { unavailable: string }
  }
  // The pull request of the branch a project's folder is on, as the
  // plugin that reads them gives it, such as the github plugin with the
  // GitHub CLI. Null when the branch has none, or the folder is not in git.
  // Where pull requests cannot be read, as with no `gh` signed in, or no
  // plugin that reads them, it fails, saying why, so that a client does not
  // take it for a branch with none. Reading only: nothing is changed on GitHub.
  read_pull_request: {
    input: { project: string }
    output: PullRequest | null
  }
  // The settings, as a settings window shows them. A key's value is never
  // given, only whether it is set.
  read_settings: {
    input: Record<never, never>
    output: SettingsView
  }
  // Makes one change to the settings, written to the file it belongs in,
  // and gives back the settings as they are then. Each change is checked as
  // the files are when Evie starts: one that would not pass is refused, with
  // the same words, and nothing is written. A key's value goes to the data
  // folder's `.env` only: it is never given back, nor kept anywhere else.
  change_settings: {
    input: SettingsChange
    output: SettingsView
  }
  // Starts the server again in its restart mode, so that the work running
  // in it is picked up again, as after a crash, and every setting applies.
  // `started` is the server's, as `read_settings` gave it: a server started
  // since does nothing, so that the command, sent again after the restart,
  // does not restart it again. Refused, saying why, when the settings files
  // would stop the server starting again.
  restart_server: {
    input: { started: number }
    output: void
  }
  // Names a session, as the owner calls it, as a `named` event in its log.
  // It can be renamed at any time, open or not, but not a subagent's, which
  // is not listed. The name is kept on one line, and a blank one, or one
  // over 80 characters, is refused.
  // A name the owner gives is never replaced by one evie writes.
  rename_session: {
    input: { session: string; name: string }
    output: void
  }
  // Moves a session into a project, out of one with `project` null, or
  // between two, with its subagents, as a `moved` event in its log and a
  // note telling the model which project and folder it now works in. An
  // open session runs in the new project, with its plugins, from its next
  // turn; setting them up can ask whether to trust the project. It is
  // refused while anything runs in the session: a turn, a question waiting
  // for an answer, a background job or a subagent. Moving a session to the
  // project it is in does nothing. Not a subagent's, which moves with it.
  move_session: {
    input: { session: string; project: string | null }
    output: void
  }
  // Deletes a session for good: its events, its subagents' sessions, and
  // the files evie and its plugins keep for them in the data folder, such
  // as saved tool output, background jobs' records and undo's copies. Every
  // client is sent a `deleted` event. It is refused while anything runs in
  // the session, or while it is opening, as a move is. Not a subagent's,
  // which goes with its session. `leftOver` says, a sentence each, what
  // could not be removed once the session was gone, naming the folder or
  // the plugin; it is empty when everything went.
  delete_session: {
    input: { session: string }
    output: { leftOver: string[] }
  }
  // Removes a project from evie for good. Each of its sessions is deleted
  // as `delete_session` deletes one, with its subagents and the files kept
  // for them, and every client is sent a `deleted` event for it; then the
  // project is forgotten, and the settings take its folder off the trusted
  // and untrusted lists and drop the permission rules kept for it. The
  // project's folder, its `.evie` folder too, is never touched. Refused,
  // naming the session, while anything runs in one of its sessions or one
  // is opening, and then nothing is deleted. `removed` is how many sessions
  // were deleted, not counting subagents; `leftOver` is as for
  // `delete_session`.
  remove_project: {
    input: { project: string }
    output: { removed: number; leftOver: string[] }
  }
  // Sets how a project is drawn, as the owner picked it: `icon` is the name
  // of an icon in the Phosphor set, in lower case with dashes, such as
  // "folder" or "cooking-pot", and `colour` one of the six project colours.
  // Both are kept in Evie's database, and `list_projects` gives them from
  // then on. Which icons a client can draw is the client's: one it does not
  // have is its to draw as it chooses.
  set_project_look: {
    input: { project: string; icon: string; colour: ProjectColour }
    output: void
  }
  // What a folder in a project's `.evie/` folder holds, folders first, each
  // by name, up to 500 of them, with how many `more` it holds: `folder` is
  // its path inside the `.evie/` folder, such as "files", or the `.evie/`
  // folder itself without one. Anything a link leads out of the `.evie/`
  // folder to is left out. A folder outside it, by `..`, by a full path or
  // through a link, is refused, and so is one that is not there, and the
  // folder's own git repository, which backs it up. So is the whole of a
  // `.evie` that is itself a link, or that is, holds, or is inside evie's
  // data folder, which holds its keys.
  list_storage: {
    input: { project: string; folder?: string }
    output: { entries: StorageEntry[]; more: number }
  }
  // One file of a project's `.evie/` folder, by its path inside it: as text
  // when it is text, in UTF-8, or as an image when its ending names one
  // (.png, .jpg, .jpeg, .gif, .webp or .svg). A file larger than 1 MB is
  // not sent, and neither is one that is neither, nor a folder, nor
  // anything `list_storage` refuses.
  read_storage: {
    input: { project: string; path: string }
    output: StorageFile
  }
  // What deleting a file or folder of a project's `.evie/` folder would
  // take, by its path inside it, for the owner to see first: a file is one
  // file, a folder every file and folder in it, however deep, a link one
  // file. Refused as `delete_storage` refuses.
  count_storage: {
    input: { project: string; path: string }
    output: { files: number; folders: number }
  }
  // Deletes a file, or a folder with everything in it, from a project's
  // `.evie/` folder, by its path inside it, for good. A link is deleted
  // itself, never what it leads to. Refused, saying why, is anything
  // `list_storage` refuses, the `.evie/` folder itself, its own git
  // repository however the path reaches it, and what is not there. A
  // backup keeps what went in its history, from its next sync.
  delete_storage: {
    input: { project: string; path: string }
    output: void
  }
  // The files of a project the owner can mention with @, by their paths
  // from its folder, with slashes: in a git repository the files git lists,
  // tracked or not, but not those it ignores, and elsewhere every file, the
  // nearest first; never git's own folder, node_modules, the .evie folder,
  // evie's data folder, or a folder of keys such as .ssh. At most 10,000
  // are walked, and `more` says there were more, as when git took too long.
  list_files: {
    input: { project: string }
    output: { files: string[]; more: boolean }
  }
  // How a project's git branch stands, read from its folder now, for the
  // web app's session details: its git button and its Changes row (see
  // GitStatus). A branch's changes are counted against `base`, as the diff
  // panel is given its pull request's base, or without it, or when there
  // is no such branch, against the main branch. Null when the folder is
  // not in a git repository. Reading only: git is run as the core runs it,
  // reaching no other computer, so the upstream is as the last fetch left it.
  read_git_status: {
    input: { project: string; base?: string }
    output: GitStatus | null
  }
  // Opens a project's folder in the file manager of the computer evie runs
  // on, as T3 Code's "Open in" does. Evie's server refuses it from any
  // other device, as it refuses keys typed there.
  open_folder: {
    input: { project: string }
    output: void
  }
  // A workspace's dashboards, in the order its `.evie/evie.json` lists
  // them. None for a project whose settings are not trusted.
  list_dashboards: {
    input: { project: string }
    output: { dashboards: DashboardEntry[] }
  }
  // What a workspace has used, summed from its sessions' logs, subagents
  // included: for today (since midnight on the server's clock), the last 7
  // days, the last 30 days, and all time. Only replies in the logs are
  // counted: the summaries compaction writes and the names given to sessions
  // are not logged, so they are not.
  read_usage: {
    input: { project: string }
    output: ProjectUsage
  }
  // What a project tells the model about how to work in it: the repository's
  // own `AGENTS.md` or `CLAUDE.md` in use, which evie reads and never
  // writes, and the owner's notes for the project, kept in
  // `.evie/instructions.md`.
  read_instructions: {
    input: { project: string }
    output: ProjectInstructions
  }
  // Replaces the owner's notes for a project, from the next message on. Notes
  // with nothing but spaces remove the file. Refused when the notes are
  // longer than 32 KiB, or when the project's `.evie` folder is a link or is
  // inside evie's data folder. The repository's own file is never written.
  write_instructions: {
    input: { project: string; text: string }
    output: void
  }
}

export type Command = { [Type in keyof Commands]: { type: Type } & Commands[Type]["input"] }[keyof Commands]

// Everything a client can do: send a command, and subscribe to events. Events
// from every open session arrive on the one subscription, each naming its
// session, and so do the summaries of every session.
export type Evie = {
  send<Sent extends Command>(command: Sent): Promise<Commands[Sent["type"]]["output"]>
  subscribe(listener: (event: EvieEvent) => void): () => void
  close(): Promise<void>
}

// The core itself, as the program that runs it holds it: the client
// interface, and what only that program does.
export type Core = Omit<Evie, "close"> & {
  // The files attached to messages, which the server takes in over HTTP.
  attachments: Attachments
  // Storage's files, which the server gives to the page over HTTP.
  storage: StorageFiles
  // The live dashboards, which the server opens and reaches for the page.
  dashboards: LiveDashboards
  // Picks up the work an earlier run of Evie left in the data folder: jobs
  // still running, or that ended with no one there to tell, and turns cut
  // off. Then starts the plugins' own work over time. Called once, by the
  // server, once it is sure to be the only one.
  resumeWork(): Promise<void>
  // Stops Evie for good: turns and background jobs are stopped. With
  // `restart`, nothing is stopped and nothing more is written, so the next
  // start finds the work as it is, as it would after a crash.
  close(options?: { restart?: boolean }): Promise<void>
}
