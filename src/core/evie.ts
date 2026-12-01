import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import { createTurnChanges, readBranch, readBranchSides, readUncommitted, readUncommittedSides } from "./changes.ts"
import { createDashboardRunner, type DashboardRunnerOptions } from "./dashboard-runner.ts"
import { readDashboards } from "./dashboards.ts"
import { createHost, type HookRunner } from "./host.ts"
import { createInbox } from "./inbox.ts"
import { createJobs, EndNotKnown, readOutput } from "./jobs.ts"
import { createEventLog } from "./log.ts"
import { triggerSize } from "./compaction.ts"
import { createLoop, type Loop } from "./loop.ts"
import { readGitStatus } from "./git-status.ts"
import { openOnThisComputer } from "./open-folder.ts"
import { branchOf, createProjects, inGit, keepEvieOutOfGit, makeProject } from "./projects.ts"
import { createQuestions } from "./questions.ts"
import { createAttachments } from "./attachments.ts"
import { listProjectFiles } from "./project-files.ts"
import { readUsage } from "./usage.ts"
import { readProjectInstructions, writeProjectInstructions } from "./instructions.ts"
import { countStorage, deleteStorage, listStorage, readStorage, storageFileAt } from "./storage.ts"
import { makeDataFolder, openStore } from "./store.ts"
import { createSummaries, nameOf } from "./summaries.ts"
import { MESSAGE_LIMIT, MESSAGE_TOO_LONG, PAGE_BYTES, type Ask, type Children, type Commands, type Core, type EvieEvent, type Host, type JobRecord, type JobWork, type Plugin, type Project, type ProjectSettings, type Provider, type SettingsEditor } from "./types.ts"

type Cut = "none" | "asking" | "working"
type Opened = Commands["open_session"]["output"]

export type EvieOptions = {
  // Settings from the environment. `EVIE_HOME` names the data folder.
  env: Record<string, string | undefined>
  // The model sessions start with, unless their project sets its own.
  model?: string
  // The longest a reply may be, in tokens, unless a project sets its own.
  maxTokens?: number
  // Where a model can be set, named when none is. It is only used in that message.
  settingsFile?: string
  // When a long conversation is compacted: a ceiling in tokens, and limits
  // for models whose own limit the provider does not know.
  compaction?: { ceiling?: number; limits?: Record<string, number> }
  // The global plugins, in order. They are part of every project and of the
  // general session.
  plugins: readonly Plugin[]
  // What a project has on top of the global plugins: its own, added after
  // them for that project only, and any global ones it switches off. It is
  // called the first time a session opens in the project, and can ask the
  // owner a question, such as whether to trust the project.
  projectSettings?: (project: Project, context: { ask: Ask }) => ProjectSettings | readonly Plugin[] | Promise<ProjectSettings | readonly Plugin[]>
  // Trusts a project's own settings, by its folder, as the owner answering
  // yes to whether to trust them does. A project `new_project` makes is
  // trusted this way.
  trust?: (folder: string) => Promise<void>
  // What carries out the settings commands, which fail without it.
  settings?: SettingsEditor
  // Where a project's `.evie/` folder syncs, by its own settings, which
  // count only once it is trusted: undefined when they set nothing, or it
  // is not trusted. A list of projects says which are backed up by it.
  syncSetting?: (project: Project) => Promise<"private" | "none" | undefined>
  // A project's `dashboards` list, by its own settings, read each time it is
  // asked: undefined when they set none, or the project is not trusted.
  dashboardsSetting?: (project: Project) => Promise<unknown>
  // How long a live dashboard's app may go unasked for before it is
  // stopped, and how many may run at once.
  liveDashboards?: Pick<DashboardRunnerOptions, "idleMinutes" | "mostRunning">
  // How often, in milliseconds, sessions are looked at for any that a week
  // of quiet has settled, to send their summaries: nothing happens in a
  // session to tell of it. Once an hour when left out, which is for tests to change.
  quietCheckEvery?: number
  // What opens a project's folder on this computer: its file manager when
  // left out, which is for tests to change.
  openFolder?: (folder: string) => Promise<void>
  // Names in Evie's own environment, besides the keys its plugins read,
  // that the commands it starts are not given, such as the token a client
  // connects with, which the program that starts Evie knows the name of.
  withhold?: readonly string[]
}

// How long reading how full a conversation is waits for a model's limit to
// be looked up before answering without it.
const LOOK_UP_WITHIN = 2000

// A name a slash can reach, as the terminal reads one: a letter, then
// letters, digits, dashes and underscores.
const NAME = "[A-Za-z][\\w-]*"

// What a plugin's function gives back, or nothing when it fails, whether
// it throws or its promise does.
async function answer<T>(asked: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await asked()
  } catch {
    return undefined
  }
}

// How many events a page of a session's history holds, unless it asks for
// another number, and the most it can ask for.
const PAGE = 50
const LONGEST_PAGE = 500

// What the model is told when a turn a restart cut off is carried on, and
// when it is not. A turn is carried on only when it was cut off within the
// last hour, as by a restart, an update or a crash, which come back within
// seconds: older work is not started again by itself. It is carried on
// after at most three restarts, in five minutes for the owner's session
// and on one task for a subagent, so that a turn that itself stops the
// server cannot keep it restarting.
const RESTARTED =
  "evie's server restarted while you were working, and your turn was cut short. Carry on from where you left off. A " +
  "command or other action you started may have finished, or may still be running: before you repeat one that " +
  "changes something, check that it did not take effect and is not still running, and if you cannot tell, say so " +
  "rather than repeat it."
const STOPPED_ASKING =
  "evie's server restarted while this turn was waiting for an answer to a question, so the turn was stopped and the " +
  "question went unanswered. It is left for the owner to carry on."
const STOPPED_UNTRUSTED =
  "evie's server restarted while you were working, and this project's own settings file has not yet been trusted or " +
  "refused, so the turn was left stopped rather than carried on without it. The owner can carry on with `evie -c` in " +
  "the project, which asks about the file first."
const STOPPED_LONG_AGO =
  "evie's server restarted while you were working, and this turn was cut off more than an hour ago, so it was left " +
  "stopped rather than carried on now. It is left for the owner to carry on."
const CUT_OFF_WITHIN = 60 * 60_000
const STOPPED_AGAIN =
  "evie's server restarted while you were working, and this turn had already been carried on after three restarts, " +
  "so it was left stopped, in case it is what stops the server."
const MOST_RESTARTS = 3
const RESTARTS_WINDOW = 5 * 60_000

// Sets plugins up together, for a project or for the general session, as
// Evie does for each, with the core's own command beside theirs, and gives
// back their host and the provider sessions there use. Fails, saying why,
// when they cannot be set up together, as when two register a tool of the
// same name, or none registers a provider.
export async function setUpPlugins(plugins: readonly Plugin[], project: Project | null, withhold: readonly string[] = []): Promise<{ host: Host; hooks: HookRunner; provider: Provider }> {
  const { host, hooks } = await createHost(plugins, project, withhold)
  host.commands.add({
    name: "compact",
    description: "Replace the older part of the conversation with a summary, to save room.",
    run: (_args, context) => context.compact(),
  })
  const provider = host.providers.list()[0]
  if (!provider) throw new Error("No provider is registered. Load a plugin that registers one.")
  return { host, hooks, provider }
}

// What the model is told when the owner moves its session: the project and
// folder it now works in, and where the files named before the move are.
// Said of a session that opens with no project because the folder or the
// project it was opened by is no project's.
const NO_PROJECT = "This session belongs to no project."

function movedNote(from: Project | null, to: Project | null): string {
  const moved = from === null ? `into the project "${to!.name}"` : to === null ? `out of the project "${from.name}"` : `from the project "${from.name}" into the project "${to.name}"`
  const now =
    to === null
      ? "It is now in no project, so there is no project folder: give full paths to files and folders."
      : `You are now working in it: its folder is ${to.folder}, and a relative path is taken from there.`
  const before = from === null ? "" : ` Files named earlier in this conversation are still in the old folder, ${from.folder}.`
  return `The owner moved this session ${moved}. ${now}${before}`
}

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)).replace(/\.*$/, ".")

// The longest a session's name can be, in characters: a name is a few words.
const LONGEST_NAME = 80

// A session's name as it is kept: on one line, with no spaces at its ends.
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

// Where all of Evie's state lives. Moving Evie is copying this folder.
export function dataFolder(env: Record<string, string | undefined>): string {
  return env.EVIE_HOME || join(homedir(), ".evie")
}

// Starts the core and returns the client interface: send a command, and
// subscribe to events. A client never reaches the core any other way.
//
// Evie is not started in a project. A client opens a session, which belongs
// to a project or to none, and one Evie serves every open session.
export async function createEvie(options: EvieOptions): Promise<Core> {
  // Each project has a plugin host of its own, built the first time a session
  // opens in it: the global plugins, then the project's own. The general
  // session's host has the global plugins alone, and is built now, so that a
  // problem with them stops Evie at start.
  type Scope = {
    host: Host
    hooks: HookRunner
    provider: Provider
    notices: string[]
    // The project's own model and reply limit, when it sets them.
    model?: string
    maxTokens?: number
    // Built from settings that hold for now only, so not kept.
    forNow?: true
  }
  const scopes = new Map<string | null, Promise<Scope>>()
  // The sets built and kept, as they are once built, by project id, or
  // null for the general session's, which is built as Evie starts.
  const built = new Map<string | null, Scope>()

  async function buildScope(project: Project | null, ask: Ask): Promise<Scope> {
    const given = project && options.projectSettings ? await options.projectSettings(project, { ask }) : []
    const own: ProjectSettings = "plugins" in given ? given : { plugins: given }
    const kept = options.plugins.filter((plugin) => !own.disable?.includes(plugin.name))
    // A key is in Evie's environment whichever plugins a project uses, so
    // the keys of every global plugin are kept from its commands, those of
    // one it switches off too.
    const withhold = [...(options.withhold ?? []), ...options.plugins.flatMap((plugin) => (plugin.keys ?? []).map((key) => key.name))]
    const { host, hooks, provider } = await setUpPlugins([...kept, ...own.plugins], project, withhold)
    return {
      host,
      hooks,
      provider,
      notices: [...(own.notices ?? [])],
      ...(own.model !== undefined && { model: own.model }),
      ...(own.maxTokens !== undefined && { maxTokens: own.maxTokens }),
      ...(own.forNow && { forNow: true as const }),
    }
  }

  // `ask` is used only when the scope is built now, by the session that is
  // opening the project for the first time.
  function scopeFor(given: Project | null, ask: Ask): Promise<Scope> {
    // A project at a folder that can never be one, which an earlier evie
    // made, is set up as no project: its settings file, which can be evie's
    // own, is never read as the project's.
    const project = given !== null && projects.refusal(given) !== undefined ? null : given
    const key = project?.id ?? null
    let scope = scopes.get(key)
    if (!scope) {
      scope = buildScope(project, ask)
      scopes.set(key, scope)
      // A set that failed to build is forgotten, so the next session tries
      // again. So is one built from settings that hold for now only, such as
      // while the owner has not said whether to trust the project, so the
      // next session asks again. A session already open keeps the set it has.
      scope.then(
        (made) => (made.forNow ? scopes.delete(key) : built.set(key, made)),
        () => scopes.delete(key),
      )
    }
    return scope
  }

  await scopeFor(null, async () => null)

  const home = dataFolder(options.env)
  await makeDataFolder(home)
  const db = openStore(join(home, "evie.db"))
  const log = createEventLog(db)
  const inbox = createInbox(db)
  const projects = createProjects(db, home)

  // The model a session is using, as `currentModel` tells it from the
  // session's events: the last one it was switched to, read from the log
  // alone, without the rest of it, or the one it started with.
  const modelOf = (session: string, startedWith: string) => {
    const switched = log.last(session, ["model_changed"])
    return switched?.type === "model_changed" ? switched.body.model : startedWith
  }

  const listeners = new Set<(event: EvieEvent) => void>()
  const deliver = (event: EvieEvent) => {
    for (const listener of [...listeners]) {
      // A client that throws while handling an event must not break the turn.
      try {
        listener(event)
      } catch {}
    }
  }
  // Every event goes out this way. Then the summary of its session, if the
  // event changed it. A piece of a reply cannot, and is sent too often to look.
  const emit = (event: EvieEvent) => {
    deliver(event)
    if (closed || event.type === "assistant_delta" || event.type === "summary") return
    // The event has been sent, and a stored one stored, so a summary that
    // cannot be worked out, as while the database is busy, must not break
    // the turn. It is skipped, and the next change sends one.
    try {
      summaries.changed(event.session)
    } catch {}
  }

  const questions = createQuestions({ log, emit })
  const attachments = createAttachments({ home, projectOf: (session) => projects.projectOf(session), attached: (session) => log.attached(session) })
  let closed = false
  // Fires when Evie stops, for the work plugins started.
  const stopping = new AbortController()
  // Job output goes beside the tool output that was too long to show.
  const jobs = createJobs({
    outputFolder: join(home, "tool-output"),
    emit,
    tell: (session, text, wake, kept) => sessions.get(session)?.loop.tell(text, wake, kept),
  })
  const dashboardApps = createDashboardRunner({ logFolder: join(home, "dashboard-logs"), ...options.liveDashboards })

  // Each session open in this process: its turn loop, its project and that
  // project's plugin host. `canAnswer` says whether its client shows questions.
  // `parent` is the session that started this one as a subagent, and
  // `children` are its own subagents, as its tools are given them; `child`
  // opens one of them, if it is not open yet.
  type Open = { loop: Loop; project: Project | null; host: Host; notices: string[]; model: string; canAnswer: boolean; parent?: string; children: Children; child(id: string): Open }
  const sessions = new Map<string, Open>()

  const summaries = createSummaries({
    db,
    asking: (session) => questions.waiting(session).length > 0,
    open: (session) => sessions.has(session),
    jobRunning: (session) => jobs.list(session).some((job) => job.status === "running"),
    emit: deliver,
  })
  // It is no reason on its own to keep the process running. A look that
  // fails, as while the database is busy, must not stop Evie: the next tries again.
  const quietCheck = setInterval(() => {
    try {
      summaries.look()
    } catch {}
  }, options.quietCheckEvery ?? 60 * 60_000).unref()

  // Starts the turn loop of a session and lists the session as open. Used
  // for a session a client opens and for a subagent alike: they differ only
  // in who is asked when the session has a question.
  function startLoop(given: { session: string; project: Project | null; scope: Scope; model: string; canAnswer: boolean; parent?: string }): Open {
    const { session, project, scope, model, parent } = given
    const as = parent === undefined ? { readOnly: false } : projects.startedAs(session)
    const maxTokens = scope.maxTokens ?? options.maxTokens
    const { children, child } = childrenOf(session, project, scope)
    const opened: Open = { project, host: scope.host, notices: scope.notices, model, canAnswer: given.canAnswer, children, child, ...(parent !== undefined && { parent }) } as Open
    opened.loop = createLoop({
      session,
      project,
      outputFolder: join(home, "tool-output"),
      model,
      ...(maxTokens !== undefined && { maxTokens }),
      ...(options.compaction && { compaction: options.compaction }),
      log,
      inbox,
      host: scope.host,
      hooks: scope.hooks,
      provider: scope.provider,
      atomically: (work) => db.transaction(work)(),
      emit,
      // A subagent has no client of its own. What it needs to ask is put to
      // the owner in the session that started it, marked as coming from it.
      ask: (question, signal) =>
        parent === undefined
          ? questions.ask(session, question, { canAnswer: opened.canAnswer, signal })
          : questions.ask(parent, { ...question, text: `A subagent asks: ${question.text}` }, { canAnswer: sessions.get(parent)?.canAnswer ?? false, signal, asker: session }),
      jobs: {
        start: (work) => jobs.start(session, work),
        reserve: (work) => jobs.reserve(session, work),
        list: () => jobs.list(session),
        stop: (id) => jobs.stop(session, id, "model"),
        whileWaiting: (asked) => jobs.whileWaiting(session, asked),
      },
      children,
      name: (text) => nameByEvie(session, text),
      image: (attachment) => attachments.image(attachment),
      ...(parent !== undefined && { parent }),
      ...(as.agent !== undefined && { agent: as.agent }),
      ...(as.readOnly && { readOnly: true }),
    })
    sessions.set(session, opened)
    return opened
  }

  // A session's subagents, as its tools are given them, and what opens one.
  function childrenOf(session: string, project: Project | null, scope: Scope): { children: Children; child(id: string): Open } {
    // One of this session's subagents, opened again if Evie has been
    // stopped since it was started.
    const child = (id: string): Open => {
      if (projects.parentOf(id) !== session) throw new Error(`"${id}" is not a subagent of this session.`)
      const open = sessions.get(id)
      if (open) return open
      const left = settleLeft(id)
      // It carries on with the model it was given, which its log records.
      const parentModel = modelOf(session, sessions.get(session)!.model)
      const opened = startLoop({ session: id, project, scope, model: modelOf(id, parentModel), canAnswer: false, parent: session })
      carryOn(id, opened, left)
      return opened
    }
    const send = (id: string, text: string) => {
      const { loop } = child(id)
      inbox.add(id, { text })
      loop.wake()
    }
    const children: Children = {
      async start(input) {
        if (closed) throw new Error("evie is closing.")
        if (projects.parentOf(session) !== undefined) throw new Error("A subagent cannot start subagents of its own.")
        const model = input.model?.trim() || modelOf(session, sessions.get(session)!.model)
        const id = projects.createSession(project, session, {
          ...(input.agent !== undefined && { agent: input.agent }),
          ...(input.readOnly && { readOnly: true }),
        })
        // Recorded in its log, so that it keeps this model if it is opened again later.
        log.append(id, "model_changed", { model })
        startLoop({ session: id, project, scope, model, canAnswer: false, parent: session })
        send(id, input.text)
        return id
      },
      async send(id, text) {
        if (closed) throw new Error("evie is closing.")
        send(id, text)
      },
      async whenIdle(id) {
        const { loop } = child(id)
        // A subagent is idle when its turn has ended, whether or not
        // background jobs of its own are still running, so that what it
        // reports can be passed on then, as in OpenCode. Waiting for its
        // jobs too kept one that had left a server running from ever reporting.
        do await loop.idle()
        while (loop.busy())
        // Its report is what it said in full in its last turn, not something from an earlier round.
        const events = log.events(id)
        const lastTurn = events.slice(events.findLastIndex((event) => event.type === "turn_start"))
        const ended = lastTurn.findLast((event) => event.type === "turn_end")
        const said = lastTurn.findLast((event) => event.type === "assistant_message" && !event.body.interrupted && event.body.text.trim() !== "")
        return {
          reply: said?.type === "assistant_message" ? said.body.text : "",
          ended: ended?.type === "turn_end" ? ended.body.reason : "error",
          ...(ended?.type === "turn_end" && ended.body.error !== undefined && { error: ended.body.error }),
          // One it has stopped itself is on its way down, and is not left running.
          running: jobs.outstanding(id).map((job) => ({ id: job.id, title: job.title })),
        }
      },
      async whenWoken(id) {
        const { loop } = child(id)
        // A job that ends by itself wakes the subagent as it ends, so one
        // that is idle with none left running was not woken by them: they
        // were stopped. Looked at again after each thing that happens,
        // since the loop can be stirred without a turn starting.
        while (!loop.busy()) {
          if (jobs.outstanding(id).length === 0) return false
          await Promise.race([loop.woken(), jobs.whenEnded(id)])
        }
        return true
      },
      busy: (id) => sessions.get(id)?.loop.busy() ?? false,
      // Stopping is stopping: messages it had not yet read are dropped, so
      // that it does not carry on with them by itself, and the background
      // jobs it started are stopped with it. Left running, one would wake
      // it for another turn when it ended, and one that never ends, such
      // as a server, would keep its work from ever being over.
      stop: (id) => {
        const { loop } = child(id)
        inbox.take(id)
        loop.cancel()
        // It is told of each, so that it knows if it is given more work.
        jobs.stopAllIn(id, "you were stopped")
        // A tool call the cancel cut short can still hand a command over as
        // a job while its turn winds down. Those are stopped once it has.
        void loop.idle().then(
          () => jobs.stopAllIn(id, "you were stopped"),
          () => {},
        )
      },
      name: (id) => {
        const found = projects.subagentsOf(session).find((each) => each.id === id)
        return found === undefined ? null : nameOf(found.task)
      },
    }
    return { children, child }
  }

  // `resuming` is for a session opened to pick up work left in it, with no
  // client yet: its questions wait for the owner, though one asked while it
  // opens, which no client could be shown, is refused.
  async function openSession(input: Commands["open_session"]["input"], resuming = false): Promise<Commands["open_session"]["output"]> {
    if (input.project !== undefined && input.folder !== undefined) {
      throw new Error("Open a session with a project or a folder, not both.")
    }
    if (input.folder !== undefined && typeof input.folder !== "string") throw new Error("`folder` is the path of a folder, and must be text.")
    if (input.session !== undefined && (input.project !== undefined || input.folder !== undefined || input.continue === true)) {
      throw new Error("Open a session by its id alone, without a project, a folder or `continue`.")
    }
    if (input.after !== undefined && input.session === undefined) {
      throw new Error("`after` is the number of the last event seen in a session, so it is given only with `session`.")
    }
    let project: Project | null = null
    // Why the folder given, or the project's, is no project's, as for evie's
    // data folder or a folder holding it, such as the home folder: said
    // once, as the session opens, which belongs to no project. A project an
    // earlier evie made at such a folder is no project now, whichever way
    // it is opened, and nothing of it is deleted.
    let refused: string[] = []
    const usable = (found: Project | null) => {
      const why = found === null ? undefined : projects.refusal(found)
      if (why === undefined) return found
      refused = [`${why} ${NO_PROJECT}`]
      return null
    }
    if (input.session !== undefined) {
      const found = projects.projectOf(input.session)
      if (found === undefined) throw new Error(`There is no session with the id "${input.session}".`)
      // A subagent runs as part of the session that started it, which asks
      // its questions and opens it again when needed.
      const parent = projects.parentOf(input.session)
      if (parent !== undefined) throw new Error(`The session "${input.session}" is a subagent's. Open the session that started it, "${parent}", instead.`)
      project = usable(found)
    } else if (input.project !== undefined) {
      const found = projects.get(input.project)
      if (!found) throw new Error(`There is no project with the id "${input.project}".`)
      project = usable(found)
    } else if (input.folder !== undefined) {
      const found = projects.forFolder(input.folder)
      if ("refused" in found) refused = [`${found.refused} ${NO_PROJECT}`]
      else project = found
    }
    // Checked each time, so a folder that has become a repository since is covered too.
    if (project) keepEvieOutOfGit(project.folder)

    // Continuing: the session used last in this project, when there is one,
    // or the one named, which is opened in its own project the same way.
    // A folder or project that is no project's has no last session of its
    // own: carrying on the last one with no project would pick up one from
    // anywhere, so a new one is started.
    const last = input.session ?? (input.continue && refused.length === 0 ? projects.lastSession(project) : undefined)
    // A new session is created only once it is needed: when the project's
    // settings ask a question, or when everything else has gone well.
    let session = last
    // A new session is opening from the moment it is made.
    const sessionId = () => {
      if (session === undefined) markOpening((session = projects.createSession(project)), 1)
      return session
    }
    const canAnswer = input.questions === true

    // A session still open in this process, such as one another client left
    // running, is joined as it is. Its project's plugins were set up when it
    // opened, so nothing is set up or asked about again.
    const alreadyOpen = () => (last === undefined ? undefined : sessions.get(last))
    const join = (id: string, open: Open) => {
      open.canAnswer ||= canAnswer
      return whereItIs(id, input.after, { project, resumed: true, notices: [...refused, ...open.notices] })
    }
    const openBefore = alreadyOpen()
    if (last !== undefined && openBefore && !closed) return join(last, openBefore)
    if (last !== undefined) markOpening(last, 1)
    try {
      const scope = await scopeFor(project, (question) => questions.ask(sessionId(), question, { canAnswer }))
      if (closed) throw new Error("evie was closed while the session was opening.")
      const { notices } = scope
      // A project's own model wins over the global one.
      const model = scope.model ?? options.model
      if (!model) {
        const where = options.settingsFile ? `Add "model" to ${options.settingsFile}` : "Set a model"
        throw new Error(`No model is set. ${where}, with a name from https://openrouter.ai/models.`)
      }

      // From here to the session being listed as open nothing waits, so two
      // clients continuing the same session at once cannot both start it.
      const openAfter = alreadyOpen()
      if (last !== undefined && openAfter) return join(last, openAfter)
      const left = last !== undefined ? settleLeft(last) : undefined
      // Picked up in a project whose own settings the owner has not yet
      // trusted or refused, the session would run without them. It is left
      // closed off instead, with its jobs left for when the owner opens it.
      if (resuming && scope.forNow && left) {
        if (left.cut !== "none") emit(log.append(sessionId(), "note", { text: STOPPED_UNTRUSTED }))
        return whereItIs(sessionId(), undefined, { project, resumed: true, notices })
      }

      const opened = startLoop({ session: sessionId(), project, scope, model, canAnswer: canAnswer || resuming })
      if (left) carryOn(sessionId(), opened, left)
      return whereItIs(sessionId(), input.after, { project, resumed: last !== undefined, notices: [...refused, ...notices] })
    } finally {
      if (session !== undefined) markOpening(session, -1)
    }
  }

  // The sessions being opened now, each with how many opens of it are under
  // way: a session is set up in its project as it stands when it is opened,
  // so it is not moved or deleted meanwhile.
  const opening = new Map<string, number>()
  function markOpening(session: string, by: 1 | -1) {
    const count = (opening.get(session) ?? 0) + by
    if (count > 0) opening.set(session, count)
    else opening.delete(session)
  }

  // Where a session that is being opened stands: whether a turn is running
  // in it, as in one another client left running, the questions it is still
  // waiting on, its jobs, and the reply being written. A turn is running
  // when the log's last turn has not ended. `rest` is the rest of the reply
  // to an open.
  //
  // With `after`, the events after that number too, as many as fit in a
  // catch-up's page with everything else the reply carries, all of it
  // counted. An event larger than a page goes in a page of its own, so that
  // every page moves the client on. Only the page's own events are read.
  // A page that more follow says so, and leaves out the questions waiting
  // and the reply so far, which the client takes from the last page.
  //
  // All of it is read in one step, with nothing waited for in between, so it
  // describes a single moment: every event emitted later is sent as it happens.
  function whereItIs(session: string, after: number | undefined, rest: Pick<Opened, "project" | "resumed" | "notices">): Opened {
    const latest = log.latest(session)
    const replySoFar = sessions.get(session)?.loop.replySoFar() ?? ""
    const standing = { session, ...rest, turnRunning: latest.turnRunning, lastSeq: latest.seq, jobs: jobs.list(session) }
    const last = { openQuestions: questions.waiting(session), ...(replySoFar !== "" && { replySoFar }) }
    if (after === undefined) return { ...standing, ...last }
    const room = PAGE_BYTES - Buffer.byteLength(JSON.stringify({ ...standing, ...last, events: [], more: true }))
    const page = log.after(session, after, room)
    if (!page.more && (page.bytes <= room || page.events.length === 0)) return { ...standing, ...last, events: page.events }
    return { ...standing, openQuestions: [], events: page.events, more: true }
  }

  // What an earlier run of Evie left in a session that is opening in this
  // process for the first time: the records of its jobs not yet dealt with,
  // and the calls of a turn it cut off that were waiting on one of them.
  // `cut` says whether it ended with a turn cut off, and if so whether the
  // turn was waiting for an answer to a question.
  // `cutAt` is when the turn's last event was written.
  type Left = { records: JobRecord[]; cut: Cut; cutAt: number }

  // Closes off a turn the session's last run cut off, before the session
  // opens, so the conversation is one a model will accept again. A call that
  // was waiting on work that may become a job, such as a command, is told
  // the work carries on as a job.
  function settleLeft(session: string): Left {
    const records = jobs.left(session)
    const waitedOn = new Map(records.flatMap((record) => (record.inCall && record.call !== undefined ? [[record.call, record]] : [])))
    const { given, cut, cutAt } = settleUnfinished(session, (call) => {
      const record = waitedOn.get(call)
      return (
        record &&
        `evie restarted while this was running, so it was moved to the background, where it carries on as job ${record.id}, ` +
          `and its output is being written to ${record.outputFile}. You will be told when it ends, with its output. Do not start another copy while it is running.`
      )
    })
    // Its call has been told so: it is a job now, whenever it is taken back.
    for (const record of records) if (record.inCall && given.has(record.call ?? "")) jobs.handedOver(record)
    return { records, cut, cutAt }
  }

  // Once the session is open: a turn cut off is carried on, with a note,
  // unless it was waiting for an answer or has been carried on too often;
  // its jobs left are taken back, each picked up by the plugin of its kind;
  // and a message that was waiting when Evie last stopped is answered.
  function carryOn(session: string, opened: Open, { records, cut, cutAt }: Left): void {
    // A turn left stopped is the owner's to carry on, so the jobs taken back
    // with it are told of when they end without starting a turn.
    let leftStopped = cut === "asking"
    if (cut === "asking") opened.loop.tell(STOPPED_ASKING)
    if (cut === "working") {
      const recent = Date.now() - cutAt <= CUT_OFF_WITHIN
      const again = recent && restartsOf(session) < MOST_RESTARTS
      opened.loop.tell(!recent ? STOPPED_LONG_AGO : again ? RESTARTED : STOPPED_AGAIN, again)
      leftStopped = !again
    }
    for (const record of records) {
      // Work a call was waiting on that ended within its call never became a job.
      if (record.inCall) {
        jobs.release(record)
        continue
      }
      const kind = opened.host.jobKinds.list().find((each) => each.name === record.kind)
      let work: JobWork
      try {
        work = kind ? kind.resume(record, { children: opened.children }) : lost(record, `no plugin loaded now picks up work of the kind "${record.kind}".`)
      } catch (cause) {
        work = lost(record, cause instanceof Error ? cause.message : String(cause))
      }
      jobs.adopt(record, work, !leftStopped)
    }
    // A turn carried on takes the message in itself.
    if (!opened.loop.busy()) opened.loop.wake()
  }

  // How many times a session's turns have been carried on after a restart:
  // in the last five minutes, or for a subagent, since its task was given.
  function restartsOf(session: string): number {
    const events = log.events(session)
    const counted =
      projects.parentOf(session) === undefined
        ? events.filter((event) => event.time >= Date.now() - RESTARTS_WINDOW)
        : events.slice(events.findLastIndex((event) => event.type === "user_message") + 1)
    return counted.filter((event) => event.type === "note" && event.body.text === RESTARTED).length
  }

  // Work left that cannot be picked up again.
  const lost = (record: JobRecord, why: string): JobWork => ({
    kind: record.kind,
    title: record.title,
    done: Promise.reject(
      new EndNotKnown(`evie restarted while it was running, and could not pick it up again: ${why.replace(/\.*$/, ".")} Check whether it took effect, and run it again only if it did not.`),
    ),
    stop: () => {},
  })

  // If Evie was stopped in the middle of a turn, the log ends with a turn
  // that never finished, and perhaps tool calls with no result or a question
  // with no answer. This closes them off, so the conversation is one a model
  // will accept again and no question is left looking open. `resultOf` gives
  // a call's result when there is more to say than that it has none.
  // Returns the calls given such a result, and how the turn was cut off.
  function settleUnfinished(session: string, resultOf: (call: string) => string | undefined): { given: Set<string>; cut: Cut; cutAt: number } {
    const before = log.events(session)
    // The questions this session asked: in its own log, or for a subagent,
    // in the log of the session that started it. Its subagents' questions
    // in its log are closed with its own, since nothing may be left to
    // close them: a subagent picked up later still tells it was waiting by
    // an answer that came after its last event.
    const parent = projects.parentOf(session)
    const own = parent === undefined ? questionsIn(session, (asker) => asker === undefined) : questionsIn(parent, (asker) => asker === session)
    const theirs = parent === undefined ? questionsIn(session, (asker) => asker !== undefined) : []
    for (const { where, id, answered } of [...own, ...theirs]) if (answered === undefined) emit(log.append(where, "answer", { id, choice: null }))
    const given = new Set<string>()
    const events = log.events(session)
    const started = events.findLastIndex((event) => event.type === "turn_start")
    if (started === -1) return { given, cut: "none", cutAt: 0 }
    const turn = events.slice(started)
    if (turn.some((event) => event.type === "turn_end")) return { given, cut: "none", cutAt: 0 }
    // Its last event before any written here.
    const cutAt = before.at(-1)!.time
    const asking = own.some(({ time, answered }) => time >= events[started]!.time && (answered === undefined || answered > cutAt))

    const done = new Set(turn.flatMap((event) => (event.type === "tool_result" ? [event.body.callId] : [])))
    const asked = turn.flatMap((event) => (event.type === "assistant_message" ? (event.body.toolCalls ?? []) : []))
    const closing = db.transaction(() => [
      ...asked
        .filter((call) => !done.has(call.id))
        .map((call) => {
          const text = resultOf(call.id)
          if (text !== undefined) given.add(call.id)
          return log.append(session, "tool_result", { callId: call.id, name: call.name, text: text ?? "evie stopped before this tool finished, so it has no result." })
        }),
      log.append(session, "turn_end", { reason: "error", error: "evie stopped while this turn was running." }),
    ])()
    for (const event of closing) emit(event)
    return { given, cut: asking ? "asking" : "working", cutAt }
  }

  // The questions in a session's log whose asker matches, each with when it
  // was answered, if it has been.
  function questionsIn(where: string, askedBy: (asker: string | undefined) => boolean) {
    const events = log.events(where)
    const answers = new Map(events.flatMap((event) => (event.type === "answer" ? [[event.body.id, event.time] as const] : [])))
    return events.flatMap((event) =>
      event.type === "question" && askedBy(event.body.asker) ? [{ where, id: event.body.id, time: event.time, answered: answers.get(event.body.id) }] : [],
    )
  }

  function open(session: string): Open {
    const found = sessions.get(session)
    if (!found) throw new Error(`The session "${session}" is not open.`)
    return found
  }

  // Here and in the commands that follow, a field read as text is checked to
  // be text, since a client that is not type-checked can send anything, and
  // what is stored is read back as text.
  //
  // A skill the message names with a slash, as "then follow /release"
  // names the skill release, goes into the conversation just ahead of it.
  function sendMessage(input: Commands["send_message"]["input"]): void | Promise<void> {
    if (typeof input.text !== "string") throw new Error("`text` is the message, and must be text.")
    if (Buffer.byteLength(input.text) > MESSAGE_LIMIT) throw new Error(MESSAGE_TOO_LONG)
    open(input.session)
    const attached = attachments.check(input.session, input.attachments)
    // The session is looked up again here, since while a skill was read it
    // may have been moved, which gives it a new loop, or closed.
    const add = (notes: readonly string[]) => {
      const { loop } = open(input.session)
      for (const note of notes) loop.tell(note)
      inbox.add(input.session, { text: input.text, ...(attached !== undefined && { attachments: attached }) })
      loop.wake()
    }
    const names = mentionsIn(input.text)
    if (names.length === 0) return afterEarlier(input.session, () => add([]))
    return afterEarlier(input.session, async () => add(await notesFor(input.session, names)))
  }

  // What each session's latest message or note on its way settles with.
  const onTheirWay = new Map<string, Promise<unknown>>()

  // Runs `work` once what was sent to the session before it has been added,
  // so that a message naming a skill, which takes a moment to read, is not
  // overtaken by the next one: at once, when nothing is on its way and the
  // work does not wait on anything itself.
  function afterEarlier(session: string, work: () => void | Promise<void>): void | Promise<void> {
    const before = onTheirWay.get(session)
    const done = before === undefined ? work() : before.then(work)
    if (!(done instanceof Promise)) return
    const settled = done.catch(() => undefined)
    onTheirWay.set(session, settled)
    void settled.then(() => onTheirWay.get(session) === settled && onTheirWay.delete(session))
    return done
  }

  // The names a message gives with a slash at the start of a word, each
  // once: release in "then follow /release.", but not a path, such as
  // /tmp/notes.
  function mentionsIn(text: string): string[] {
    const mention = new RegExp(`(?<=^|\\s)/(${NAME})(?=$|[\\s.,;:!?)'"])`, "g")
    return [...new Set(Array.from(text.matchAll(mention), (found) => found[1]!))]
  }

  // The notes the commands give for the names a message mentions that they
  // list, such as a skill's instructions for its name. A command's own name
  // gives none: a slash in the middle of a message runs no command. A name
  // whose command fails to answer is left as words in the message, which
  // the model can still act on.
  async function notesFor(session: string, names: readonly string[]): Promise<string[]> {
    const commands = open(session).host.commands.list()
    const unused = new Set(names.filter((name) => !commands.some((command) => command.name === name)))
    const notes: string[] = []
    for (const command of commands) {
      if (command.mentioned === undefined || unused.size === 0) continue
      const listed = await answer(() => command.names?.())
      for (const { name } of listed ?? []) {
        if (!unused.delete(name)) continue
        const note = await answer(() => command.mentioned!(name))
        if (note !== undefined) notes.push(note)
      }
    }
    return notes
  }

  // The switch is written to the log, and the next request reads it from there.
  function setModel(input: Commands["set_model"]["input"]): void {
    if (typeof input.model !== "string") throw new Error("`model` is the name of a model, and must be text.")
    open(input.session)
    const model = input.model.trim()
    if (model === "") throw new Error("Give the name of a model, as listed at https://openrouter.ai/models.")
    emit(log.append(input.session, "model_changed", { model }))
  }

  // A name for a session from a plugin that names sessions. It is written
  // only while the session has none, so that the owner's is never replaced
  // and a session is not renamed by itself as it goes on.
  function nameByEvie(session: string, text: string): void {
    if (closed || typeof text !== "string" || projects.projectOf(session) === undefined) return
    const name = oneLine(text)
    if (name === "" || log.last(session, ["named"]) !== undefined) return
    emit(log.append(session, "named", { name }))
  }

  // Written to the log, where the session's state is read from. Any session
  // can be settled, open or not, but not a subagent's, which is not listed,
  // and not while it is working or waiting for an answer.
  function settleSession(input: Commands["settle_session"]["input"]): void {
    listedSession(input.session, "Settle")
    if (typeof input.settled !== "boolean") throw new Error("`settled` is true to settle the session, or false to bring it back.")
    // What goes on in it next is activity, which would make it active again.
    const state = summaries.state(input.session)
    if (input.settled && (state === "working" || state === "needs_you")) {
      throw new Error("This session is working, or waiting for an answer to a question. Wait until it has finished, then settle it.")
    }
    emit(log.append(input.session, "settled", { settled: input.settled }))
  }

  function renameSession(input: Commands["rename_session"]["input"]): void {
    listedSession(input.session, "Rename")
    if (typeof input.name !== "string") throw new Error("`name` is the session's new name, and must be text.")
    const name = oneLine(input.name)
    if (name === "") throw new Error("A session's name cannot be blank. Give it a name of a few words.")
    if (name.length > LONGEST_NAME) throw new Error(`A session's name can be at most ${LONGEST_NAME} characters, and this one has ${name.length}. Give it a shorter name.`)
    emit(log.append(input.session, "named", { name }))
  }

  async function moveSession(input: Commands["move_session"]["input"]): Promise<void> {
    listedSession(input.session, "Move")
    if (input.project !== null && typeof input.project !== "string") {
      throw new Error("`project` is the id of the project to move the session into, or null to move it out of its project.")
    }
    const to = input.project === null ? null : (projects.get(input.project) ?? null)
    if (input.project !== null && to === null) throw new Error(`There is no project with the id "${input.project}".`)
    const refused = to === null ? undefined : projects.refusal(to)
    if (refused !== undefined) throw new Error(`${refused} A session cannot be moved into it.`)
    const from = projects.projectOf(input.session)!
    if (from?.id === to?.id) return
    refuseWhileRunning(input.session, "moved")
    // An open session runs on in the new project from its next turn, so the
    // project's plugins are set up first, as opening a session there would,
    // which can ask whether to trust them.
    const open = sessions.get(input.session)
    let scope: Scope | undefined
    if (open) {
      if (to) keepEvieOutOfGit(to.folder)
      scope = await scopeFor(to, (question) => questions.ask(input.session, question, { canAnswer: open.canAnswer }))
      if (closed) throw new Error("evie was closed while the session was being moved.")
      const now = projects.projectOf(input.session)
      if (now === undefined) throw new Error("This session was deleted while it was being moved.")
      if (now?.id !== from?.id) throw new Error("This session was moved elsewhere while it was being moved. Look at where it is now, and move it again.")
      refuseWhileRunning(input.session, "moved")
    }
    // The session's loop, and its subagents', are let go: idle, they stop
    // at once. A subagent opens again in the new project when it is next
    // used. An open session's new loop takes the old one's place in the same
    // step, with nothing waited for in between, so that it is never without
    // one: a message or an open that comes as the move is told of finds it.
    const family = [input.session, ...subagentsOf(input.session)]
    const stopped = family.flatMap((id) => {
      const each = sessions.get(id)
      sessions.delete(id)
      return each ? [each.loop.stop()] : []
    })
    const moved = { from: from?.id ?? null, to: to?.id ?? null }
    const written = db.transaction(() => {
      projects.move(input.session, moved.to)
      return family.flatMap((id) => [log.append(id, "moved", moved), log.append(id, "note", { text: movedNote(from, to) })])
    })()
    if (open && scope) {
      // It starts with the new project's model, as it would if it were opened there.
      const model = scope.model ?? options.model ?? open.model
      startLoop({ session: input.session, project: to, scope, model, canAnswer: open.canAnswer })
    }
    for (const event of written) emit(event)
    await Promise.all(stopped)
  }

  async function deleteSession(input: Commands["delete_session"]["input"]): Promise<Commands["delete_session"]["output"]> {
    listedSession(input.session, "Delete")
    refuseWhileRunning(input.session, "deleted")
    return { leftOver: await deleteFamily(input.session) }
  }

  // Removes a project from evie: every session in it is deleted for good,
  // as `delete_session` deletes one, then the project itself, and the
  // settings forget its folder. The folder is never touched. Refused,
  // naming the session, while anything runs in one of its sessions, so that
  // nothing is deleted.
  async function removeProject(input: Commands["remove_project"]["input"]): Promise<Commands["remove_project"]["output"]> {
    const project = projectFor(input.project)
    const roots = projects.sessionsIn(project.id)
    for (const session of roots) {
      const what = opening.has(session) ? "it is opening" : runningIn(session)
      if (what !== undefined) {
        throw new Error(`${project.name} cannot be removed while one of its sessions, ${session}, is busy: ${what}. Wait until it has finished, or stop it, then try again.`)
      }
    }
    const leftOver: string[] = []
    for (const session of roots) leftOver.push(...(await deleteFamily(session)))
    projects.removeProject(project.id)
    // What was set up for it is forgotten only now: deleting its sessions
    // told its plugins.
    scopes.delete(project.id)
    built.delete(project.id)
    if (options.settings) {
      await options.settings.forget(project.folder).catch((cause) => leftOver.push(`evie's settings still name ${project.folder}, as trusted or with permission rules: ${reasonOf(cause)}`))
    }
    return { removed: roots.length, leftOver: [...new Set(leftOver)] }
  }

  // Deletes a session and its subagents' sessions for good, once it is
  // known that nothing runs in them, and gives back, a sentence each, what
  // could not be removed of the files kept for them.
  async function deleteFamily(session: string): Promise<string[]> {
    const family = [session, ...subagentsOf(session)]
    // The plugins told are those set up already for the projects it ran in:
    // the global ones, its project's, and those of any it was moved from.
    const ranIn = new Set([projects.projectOf(session)?.id ?? null, null])
    for (const event of log.events(session)) if (event.type === "moved") ranIn.add(event.body.from)
    const scopes = new Set([...ranIn].flatMap((id) => built.get(id) ?? []))
    const stopped = family.flatMap((id) => {
      const each = sessions.get(id)
      sessions.delete(id)
      return each ? [each.loop.stop()] : []
    })
    db.transaction(() => {
      for (const id of family) {
        log.remove(id)
        inbox.take(id)
        projects.remove(id)
      }
    })()
    summaries.forget(session)
    deliver({ type: "deleted", session: session })
    await Promise.all(stopped)
    // Then the files kept for them, once they are gone from the database, so
    // that a session is never left without them: the core's own, the saved
    // tool output and the jobs' records and the files attached with no
    // project, and the plugins' own, such as undo's copies. What cannot be
    // removed is said, and the delete stands.
    const leftOver: string[] = []
    for (const id of family) {
      const folder = join(home, "tool-output", id)
      await rm(folder, { recursive: true, force: true }).catch((cause) => leftOver.push(`The saved output and job records in ${folder} could not be removed: ${reasonOf(cause)}`))
      const attached = join(home, "attachments", id)
      await rm(attached, { recursive: true, force: true }).catch((cause) => leftOver.push(`The files attached in ${attached} could not be removed: ${reasonOf(cause)}`))
      for (const scope of scopes) leftOver.push(...(await scope.hooks.sessionDeleted(id)))
    }
    return [...new Set(leftOver)]
  }

  // Refuses to change a session while anything runs in it, or while it is
  // opening, which sets it up in its project as it stands.
  function refuseWhileRunning(session: string, verb: string): void {
    if (opening.has(session)) throw new Error(`This session is opening, so it cannot be ${verb} yet. Try again once it has opened.`)
    const what = runningIn(session)
    if (what !== undefined) throw new Error(`This session cannot be ${verb} while ${what}. Wait until it has finished, or stop it, then try again.`)
  }

  // What runs in a session, in words, or undefined when nothing does: a
  // question waiting for an answer, which its subagents' questions are too,
  // a turn, a background job, or a subagent at work.
  function runningIn(session: string): string | undefined {
    if (questions.waiting(session).length > 0) return "a question in it is waiting for an answer"
    if (sessions.get(session)?.loop.busy()) return "a turn is running in it"
    const job = jobs.list(session).find((each) => each.status === "running")
    if (job) return job.kind === "subagent" ? `a subagent it started is working (job ${job.id}, ${job.title})` : `its background job ${job.id} (${job.title}) is running`
    const busy = subagentsOf(session).some((child) => sessions.get(child)?.loop.busy() || jobs.list(child).some((each) => each.status === "running"))
    return busy ? "a subagent it started is working" : undefined
  }

  // The ids of the sessions a session started as subagents.
  const subagentsOf = (session: string) => projects.subagentsOf(session).map((each) => each.id)

  // Checks that a session is one the owner can act on from a list of
  // sessions: one that is there, and not a subagent's, which is not listed.
  function listedSession(session: string, verb: string): void {
    if (projects.projectOf(session) === undefined) throw new Error(`There is no session with the id "${session}".`)
    const parent = projects.parentOf(session)
    if (parent !== undefined) throw new Error(`The session "${session}" is a subagent's, which is not listed. ${verb} the session that started it, "${parent}", instead.`)
  }

  function readHistory(input: Commands["read_history"]["input"]): Commands["read_history"]["output"] {
    if (projects.projectOf(input.session) === undefined) throw new Error(`There is no session with the id "${input.session}".`)
    const limit = input.limit ?? PAGE
    if (!Number.isInteger(limit) || limit < 1 || limit > LONGEST_PAGE) throw new Error(`\`limit\` is how many events to read, a whole number from 1 to ${LONGEST_PAGE}.`)
    if (input.before !== undefined && !Number.isInteger(input.before)) throw new Error("`before` is the number of an event, and the page holds the events before it.")
    return log.page(input.session, input.before ?? Number.MAX_SAFE_INTEGER, limit, PAGE_BYTES)
  }

  // A job's output is read from its file, for the jobs this run of Evie knows.
  async function readJobOutput(input: Commands["read_job_output"]["input"]): Promise<Commands["read_job_output"]["output"]> {
    if (projects.projectOf(input.session) === undefined) throw new Error(`There is no session with the id "${input.session}".`)
    if (input.after !== undefined && (!Number.isInteger(input.after) || input.after < 0)) {
      throw new Error("`after` is where the last read ended, as its `to` gave it: a whole number of bytes, from 0.")
    }
    const job = jobs.list(input.session).find((each) => each.id === input.id)
    if (!job) throw new Error(`This session has had no job ${String(input.id)} since evie last started.`)
    try {
      return await readOutput(job.outputFile, input.after)
    } catch (cause) {
      throw new Error(`The output of job ${job.id} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  function listSubagents(input: Commands["list_subagents"]["input"]): Commands["list_subagents"]["output"] {
    if (projects.projectOf(input.session) === undefined) throw new Error(`There is no session with the id "${input.session}".`)
    return projects.subagentsOf(input.session).map(({ id, created, task }) => ({ session: id, name: nameOf(task), started: created }))
  }

  // What an open session's turns changed, from what its plugins keep of
  // them, such as undo's copies, and with git, what its project's
  // repository holds that is not committed, or on its branch.
  const turnChanges = createTurnChanges()
  async function readChanges(input: Commands["read_changes"]["input"]): Promise<Commands["read_changes"]["output"]> {
    const { host, project } = open(input.session)
    const keeper = host.changes.list()[0]
    switch (input.of) {
      case "turn":
        if (!Number.isInteger(input.turn) || input.turn < 1) throw new Error("`turn` is the number of a turn in the session, from 1.")
        return { files: await turnChanges.turn(keeper, input.session, input.turn, project) }
      case "session":
        return { files: await turnChanges.session(keeper, input.session, project) }
      case "uncommitted":
        return readUncommitted(project)
      case "branch":
        // Without a base, the branch's pull request's, when it has one.
        return readBranch(project, input.base, async () => {
          const reader = host.pullRequests.list()[0]
          return project === null || reader === undefined ? undefined : (await reader.read(project.folder).catch(() => null))?.base
        })
      default:
        throw new Error("`of` is what to compare: \"turn\", \"session\", \"uncommitted\" or \"branch\".")
    }
  }

  // One file's whole contents, before and after, as `read_changes`
  // compares it, for a client to show the lines between its changes.
  async function readFileSides(input: Commands["read_file_sides"]["input"]): Promise<Commands["read_file_sides"]["output"]> {
    const { host, project } = open(input.session)
    if (typeof input.path !== "string" || input.path === "") throw new Error("`path` is the file's path, as `read_changes` gives it.")
    const from = typeof input.from === "string" ? input.from : undefined
    const keeper = host.changes.list()[0]
    switch (input.of) {
      case "turn":
        if (!Number.isInteger(input.turn) || input.turn < 1) throw new Error("`turn` is the number of a turn in the session, from 1.")
        return turnChanges.sides(keeper, input.session, input.turn, input.path, project)
      case "session":
        return turnChanges.sides(keeper, input.session, "session", input.path, project)
      case "uncommitted":
        return readUncommittedSides(project, input.path, from)
      case "branch":
        return readBranchSides(project, input.base, input.path, from, async () => {
          const reader = host.pullRequests.list()[0]
          return project === null || reader === undefined ? undefined : (await reader.read(project.folder).catch(() => null))?.base
        })
      default:
        throw new Error("`of` is what to compare: \"turn\", \"session\", \"uncommitted\" or \"branch\".")
    }
  }

  // A folder written from the home folder, as `~/code/recipe-box`, or
  // nothing when it is not inside it.
  function fromHome(folder: string): string | undefined {
    const inside = relative(options.env.HOME || homedir(), folder)
    if (inside === "") return "~"
    return inside.startsWith("..") || isAbsolute(inside) ? undefined : `~/${inside.split(sep).join("/")}`
  }

  // Each project's branch, and whether its folder is in a git work tree,
  // are read now, from its folder, all at once.
  // Whether each is backed up is read from its settings file too: a file
  // that cannot be read says it is not.
  async function listProjects(): Promise<Commands["list_projects"]["output"]> {
    const icons = projects.icons()
    const syncing = options.plugins.some((plugin) => plugin.name === "sync")
    const setting = options.syncSetting
    const backedUp = async (project: Project) =>
      setting === undefined ? undefined : syncing && (await Promise.resolve(setting(project)).catch(() => undefined)) === "private"
    return Promise.all(
      projects.list().map(async (project) => {
        const [branch, git, syncs] = await Promise.all([branchOf(project.folder), inGit(project.folder), backedUp(project)])
        const shown = fromHome(project.folder)
        return { ...project, ...(branch !== undefined && { branch }), ...(git !== undefined && { git }), ...(shown !== undefined && { fromHome: shown }), ...icons.get(project.id), ...(syncs !== undefined && { syncs }) }
      }),
    )
  }

  async function newProject(input: Commands["new_project"]["input"]): Promise<Commands["new_project"]["output"]> {
    const { project, madeFolder, heldFiles, sync } = await makeProject(projects, input, home, options.env.HOME || homedir())
    keepEvieOutOfGit(project.folder)
    // The project is made by now. Untrusted, it still works, and its first
    // session asks whether to trust its settings file and what came with it.
    const trusted = !heldFiles && options.trust !== undefined
    if (trusted) {
      await options.trust!(project.folder).catch((cause) => {
        throw new Error(
          `The project "${project.name}" was made at ${project.folder}, but could not be trusted: ` +
            `${(cause instanceof Error ? cause.message : String(cause)).replace(/\.*$/, ".")} evie asks whether to trust it when a session first opens there.`,
        )
      })
    }
    // Backed up only when its setting counts and a plugin is there to act
    // on it: the sync plugin, known by its name.
    const syncs = trusted && sync === "private" && options.plugins.some((plugin) => plugin.name === "sync")
    return { project, madeFolder, trusted, syncs }
  }

  async function runCommand(input: Commands["run_command"]["input"]): Promise<Commands["run_command"]["output"]> {
    if (typeof input.name !== "string" || typeof input.args !== "string") {
      throw new Error("`name` is the command's name and `args` what was typed after it, and both must be text.")
    }
    const { project, host, model: startedWith, loop } = open(input.session)
    // A command's own name first, then any command that covers the name.
    let command = host.commands.list().find((candidate) => candidate.name === input.name)
    if (!command) {
      for (const candidate of host.commands.list()) {
        if (await candidate.covers?.(input.name)) {
          command = candidate
          break
        }
      }
    }
    if (!command) {
      const names = host.commands.list().map((candidate) => `/${candidate.name}`).join(", ") || "none"
      throw new Error(`There is no command "/${input.name}". The commands are: ${names}.`)
    }
    const text = await command.run(input.args, {
      session: input.session,
      project,
      model: modelOf(input.session, startedWith),
      setModel: (model) => setModel({ session: input.session, model }),
      compact: () => loop.compactNow(),
      // Read each time it is asked, since a turn can start while a command runs.
      get busy() {
        return loop.busy()
      },
      // After what is on its way to the session, so that a note is not put
      // ahead of a message sent before the command was run. One left with
      // nowhere to go, as when the session closed meanwhile, is dropped.
      tell: (note) => void afterEarlier(input.session, () => open(input.session).loop.tell(note))?.catch(() => undefined),
      invokedAs: input.name,
      send: async (text) => sendMessage({ session: input.session, text }),
      jobs: {
        list: () => jobs.list(input.session),
        stop: (id) => jobs.stop(input.session, id, "owner"),
        background: () => jobs.background(input.session),
      },
    })
    return { text }
  }

  async function readContext(input: Commands["read_context"]["input"]): Promise<Commands["read_context"]["output"]> {
    if (input.session !== undefined) {
      const { loop, model: startedWith } = open(input.session)
      const model = modelOf(input.session, startedWith)
      return { model, ...(await loop.measure(AbortSignal.timeout(LOOK_UP_WITHIN))) }
    }
    // A new session's: in a project whose own settings have been read since
    // Evie started, its model; otherwise the one sessions start with.
    const scope = (input.project !== undefined ? built.get(input.project) : undefined) ?? built.get(null)!
    const model = scope.model ?? options.model
    if (!model) throw new Error(`No model is set. ${options.settingsFile ? `Add "model" to ${options.settingsFile}` : "Set a model"}, with a name from https://openrouter.ai/models.`)
    const limit = options.compaction?.limits?.[model] ?? (await limitWithin(scope.provider, model, AbortSignal.timeout(LOOK_UP_WITHIN)))
    return { model, size: 0, compactsAt: triggerSize(limit, options.compaction?.ceiling) }
  }

  // What a model can read, as its provider looks it up, or nothing when it
  // cannot, or has not answered by the time the signal fires.
  async function limitWithin(provider: Provider, model: string, signal: AbortSignal): Promise<number | undefined> {
    const given = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }))
    return Promise.race([Promise.resolve(provider.contextLimit?.(model)).catch(() => undefined), given])
  }

  const SLASH_NAME = new RegExp(`^${NAME}$`)
  async function listCommands(input: Commands["list_commands"]["input"]): Promise<Commands["list_commands"]["output"]> {
    const { host } = open(input.session)
    const commands = host.commands.list()
    const own = new Set(commands.map((command) => command.name))
    const listed: Commands["list_commands"]["output"] = commands.map(({ name, description, choices }) => ({ name, description, ...(choices !== undefined && { choices: [...choices] }) }))
    for (const command of commands) {
      // A command whose names cannot be listed, as when a folder cannot be
      // read, is listed without them, so the others are still offered.
      const names = await Promise.resolve(command.names?.()).catch(() => undefined)
      for (const each of names ?? []) {
        // A command's own name wins over a name another covers, so the slash would not reach this one.
        if (own.has(each.name) || !SLASH_NAME.test(each.name) || listed.some((other) => other.name === each.name)) continue
        listed.push({ name: each.name, description: each.description, ...(each.kind !== undefined && { kind: each.kind }) })
      }
    }
    return listed
  }

  async function listModels(input: Commands["list_models"]["input"]): Promise<Commands["list_models"]["output"]> {
    // With no session, the general session's provider, which a new session uses unless its project adds one.
    const provider = input.session === undefined ? built.get(null)!.provider : open(input.session).host.providers.list()[0]!
    if (!provider.models) throw new Error(`This session's provider, ${provider.name}, does not list its models. Type the model's name after /model instead.`)
    return provider.models()
  }

  function editor(): SettingsEditor {
    if (!options.settings) throw new Error("This evie has no settings to change: it was started without them.")
    return options.settings
  }

  // A project, by its id, for a command that names one.
  function projectFor(id: string): Project {
    const project = typeof id === "string" ? projects.get(id) : undefined
    if (!project) throw new Error(`There is no project with the id ${JSON.stringify(id)}.`)
    return project
  }

  // A project's dashboards, from its settings as they are now, so that an
  // edit to them, or the project no longer being trusted, holds at once.
  async function dashboardsOf(project: Project) {
    return readDashboards(await options.dashboardsSetting?.(project), project.folder, home)
  }

  // A live dashboard of a project in the list, by their ids, or undefined.
  async function liveDashboard(projectId: string, id: string) {
    const project = typeof projectId === "string" ? projects.get(projectId) : undefined
    const entry = project && (await dashboardsOf(project)).find((each) => each.id === id)
    return project && entry?.kind === "live" ? { project, entry } : undefined
  }

  // Opens a session again in this process, to pick up what was left in it.
  // A subagent's is opened by the session that started it, which is opened first.
  async function reopen(session: string): Promise<void> {
    const parent = projects.parentOf(session)
    if (parent === undefined) {
      await openSession({ session }, true)
      return
    }
    await reopen(parent)
    open(parent).child(session)
  }

  return {
    attachments,
    storage: {
      async open(id, path) {
        const project = typeof id === "string" ? projects.get(id) : undefined
        return project && typeof path === "string" ? storageFileAt(project.folder, path, home) : undefined
      },
    },
    dashboards: {
      async open(projectId, id, how) {
        const found = await liveDashboard(projectId, id)
        if (found === undefined) return { status: "failed", message: `There is no live dashboard "${id}" in this workspace's .evie/evie.json now.` }
        const { project, entry } = found
        // Started without what a command of the project's sessions is started without.
        const { withheld } = (built.get(project.id) ?? built.get(null)!).host
        const app = { project: project.id, folder: project.folder, dashboard: entry.id, url: entry.url, withheld, ...(entry.start !== undefined && { start: entry.start }) }
        const opened = await dashboardApps.ensure(app, stopping.signal, how)
        return opened.ok ? { status: "ready", url: entry.url, started: opened.started } : { status: opened.status, message: opened.message, ...(opened.log !== undefined && { log: opened.log }) }
      },
      async address(projectId, id) {
        return (await liveDashboard(projectId, id))?.entry.url
      },
    },
    async send(command) {
      // Each branch returns what its command promises; the cast tells the
      // compiler so, since it cannot follow the command's type through.
      type Output = Commands[(typeof command)["type"]]["output"]
      switch (command.type) {
        case "open_session":
          return (await openSession(command)) as Output
        case "send_message":
          return sendMessage(command) as Output
        case "cancel":
          return open(command.session).loop.cancel() as Output
        case "set_model":
          return setModel(command) as Output
        case "answer_question":
          // The session may still be opening: a project can ask before it is open.
          return questions.answer(command.session, command.id, command.choice) as Output
        case "run_command":
          return (await runCommand(command)) as Output
        case "settle_session":
          return settleSession(command) as Output
        case "read_history":
          return readHistory(command) as Output
        case "list_projects":
          return (await listProjects()) as Output
        case "list_sessions":
          return summaries.list() as Output
        case "new_project":
          return (await newProject(command)) as Output
        case "read_context":
          return (await readContext(command)) as Output
        case "list_commands":
          return (await listCommands(command)) as Output
        case "list_models":
          return (await listModels(command)) as Output
        case "read_job_output":
          return (await readJobOutput(command)) as Output
        case "list_subagents":
          return listSubagents(command) as Output
        case "list_changes": {
          const { host, project } = open(command.session)
          return (await turnChanges.list(host.changes.list()[0], command.session, log.events(command.session), project, command.whole === true)) as Output
        }
        case "read_changes":
          return (await readChanges(command)) as Output
        case "read_file_sides":
          return (await readFileSides(command)) as Output
        case "read_pull_request": {
          const project = projects.get(command.project)
          if (!project) throw new Error(`There is no project with the id "${String(command.project)}".`)
          // The project's own plugins once a session has opened there, or else the global ones.
          const reader = (built.get(project.id) ?? built.get(null)!).host.pullRequests.list()[0]
          if (reader === undefined) throw new Error("No plugin reads pull requests: the github plugin is not loaded.")
          return (await reader.read(project.folder)) as Output
        }
        case "read_settings":
          return (await editor().read(projects.list())) as Output
        case "change_settings":
          await editor().change(command, projects.list())
          return (await editor().read(projects.list())) as Output
        case "restart_server":
          return (await editor().restart(command.started)) as Output
        case "rename_session":
          return renameSession(command) as Output
        case "move_session":
          return (await moveSession(command)) as Output
        case "delete_session":
          return (await deleteSession(command)) as Output
        case "remove_project":
          return (await removeProject(command)) as Output
        case "set_project_look":
          return projects.setIcon(command.project, command.icon, command.colour) as Output
        case "list_storage":
          return (await listStorage(projectFor(command.project).folder, command.folder, home)) as Output
        case "read_storage":
          return (await readStorage(projectFor(command.project).folder, command.path, home)) as Output
        case "count_storage":
          return (await countStorage(projectFor(command.project).folder, command.path, home)) as Output
        case "delete_storage":
          return (await deleteStorage(projectFor(command.project).folder, command.path, home)) as Output
        case "list_files":
          return (await listProjectFiles(projectFor(command.project).folder, { dataFolder: home })) as Output
        case "open_folder":
          return (await (options.openFolder ?? openOnThisComputer)(projectFor(command.project).folder)) as Output
        case "read_git_status":
          return (await readGitStatus(projectFor(command.project), typeof command.base === "string" ? command.base : undefined)) as Output
        case "list_dashboards":
          return { dashboards: await dashboardsOf(projectFor(command.project)) } as Output
        case "read_usage":
          return readUsage(db, projectFor(command.project).id) as Output
        case "read_instructions":
          return (await readProjectInstructions(projectFor(command.project).folder, home)) as Output
        case "write_instructions":
          return (await writeProjectInstructions(projectFor(command.project).folder, home, command.text)) as Output
        default:
          // Reached only by a client that is not type-checked.
          throw new Error(`Unknown command "${(command as { type: unknown }).type}".`)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async resumeWork() {
      const left = new Set([...log.cutOff(), ...jobs.left().map((record) => record.session)])
      // Each on its own, so that one that cannot be opened again, such as
      // one whose project has gone, does not hold up the others.
      await Promise.all([...left].map((session) => reopen(session).catch(() => {})))
      // Not a project an earlier evie made at a folder that is no project's.
      const usable = projects.list().filter((project) => projects.refusal(project) === undefined)
      for (const plugin of options.plugins) {
        try {
          plugin.start?.({ projects: usable, signal: stopping.signal })
        } catch (cause) {
          throw new Error(`The plugin "${plugin.name}" could not start its work: ${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }
    },
    async close(how = {}) {
      closed = true
      stopping.abort()
      clearInterval(quietCheck)
      if (how.restart) {
        // Nothing more is written from here: the log is left as a crash
        // would leave it, for the next start to pick up. The dashboards'
        // apps are stopped, since nothing would stop them after.
        jobs.leave()
        await dashboardApps.close()
        db.close()
        return
      }
      // A question still open is refused, which lets whatever asked it finish.
      questions.refuseAll()
      // Jobs are marked and noted as stopped by the closing first, while
      // the sessions that started them can still record it. Then the turns
      // are stopped, and then the jobs and the dashboards' apps are waited for.
      const jobsStopped = jobs.stopAll()
      const dashboardsStopped = dashboardApps.close()
      await Promise.all([...sessions.values()].map(({ loop }) => loop.stop()))
      await jobsStopped
      await dashboardsStopped
      db.close()
    },
  }
}
