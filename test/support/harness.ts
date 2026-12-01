import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createEvie, type Evie, type EvieEvent, type EvieOptions, type Plugin, type Project, type StoredEvent } from "../../src/index.ts"

export type Run = Awaited<ReturnType<typeof startEvie>>

// Starts Evie the way a client would and collects every event the client is
// sent. Each run gets its own temporary data folder, unless one is passed in
// to stand for Evie being started again, and a temporary project folder with
// one session already open in it.
export async function startEvie(
  plugins: Plugin[],
  options: {
    model?: string
    home?: string
    // A project folder to use, to stand for Evie being started again in the same project.
    projectFolder?: string
    projectSettings?: NonNullable<EvieOptions["projectSettings"]>
    trust?: NonNullable<EvieOptions["trust"]>
    dashboardsSetting?: NonNullable<EvieOptions["dashboardsSetting"]>
    settings?: NonNullable<EvieOptions["settings"]>
    syncSetting?: NonNullable<EvieOptions["syncSetting"]>
    compaction?: NonNullable<EvieOptions["compaction"]>
    quietCheckEvery?: number
    // Settings from the environment besides the data folder, such as HOME.
    env?: Record<string, string>
    // What opens a project's folder, in place of the computer's own.
    openFolder?: NonNullable<EvieOptions["openFolder"]>
    // Open the session as a client that shows questions and answers them.
    questions?: boolean
    // Names in the environment that commands are started without, besides the plugins' keys.
    withhold?: readonly string[]
  } = {},
) {
  const home = options.home ?? (await mkdtemp(join(tmpdir(), "evie-home-")))
  const projectFolder = options.projectFolder ?? (await mkdtemp(join(tmpdir(), "evie-project-")))
  const remove = async () => {
    if (!options.home) await rm(home, { recursive: true, force: true })
    if (!options.projectFolder) await rm(projectFolder, { recursive: true, force: true })
  }
  const evie = await createEvie({
    env: { ...options.env, EVIE_HOME: home },
    model: options.model ?? "test/model",
    plugins,
    ...(options.projectSettings && { projectSettings: options.projectSettings }),
    ...(options.trust && { trust: options.trust }),
    ...(options.dashboardsSetting && { dashboardsSetting: options.dashboardsSetting }),
    ...(options.settings && { settings: options.settings }),
    ...(options.syncSetting && { syncSetting: options.syncSetting }),
    ...(options.compaction && { compaction: options.compaction }),
    ...(options.quietCheckEvery !== undefined && { quietCheckEvery: options.quietCheckEvery }),
    ...(options.openFolder && { openFolder: options.openFolder }),
    ...(options.withhold && { withhold: options.withhold }),
  }).catch(async (error) => {
    await remove()
    throw error
  })
  const events: EvieEvent[] = []
  evie.subscribe((event) => events.push(event))
  const { session, project } = await evie.send({ type: "open_session", folder: projectFolder, ...(options.questions && { questions: true }) })
  return {
    evie,
    events,
    home,
    projectFolder,
    session,
    project,
    async stop() {
      await evie.close()
      await remove()
    },
  }
}

// Sends a message to a session, with any files attached to it, by their
// paths, and waits until the turn it starts has ended.
export async function say(run: { evie: Evie; session: string }, text: string, session = run.session, attachments?: string[]) {
  const ended = new Promise<void>((resolve) => {
    const stop = run.evie.subscribe((event) => {
      if (event.type === "turn_end" && event.session === session) {
        stop()
        resolve()
      }
    })
  })
  await run.evie.send({ type: "send_message", session, text, ...(attachments && { attachments }) })
  await ended
}

// The events that are kept in the log, leaving out the ones only sent to clients.
export const stored = (events: EvieEvent[]) => events.filter((event): event is StoredEvent => "seq" in event)

// Resolves with the next event the client is sent that matches.
export function nextEvent<Type extends EvieEvent["type"]>(run: { evie: Evie }, type: Type) {
  return new Promise<Extract<EvieEvent, { type: Type }>>((resolve) => {
    const stop = run.evie.subscribe((event) => {
      if (event.type !== type) return
      stop()
      resolve(event as Extract<EvieEvent, { type: Type }>)
    })
  })
}

// Registers a project at a folder, as it really is, in the database of the
// data folder `home`, as an earlier evie could before it refused to make a
// project at a folder that is, holds or is inside its data folder, such as
// the home folder. For a test of what still keeps such a project away from
// evie's own files.
export function registeredEarlier(home: string, folder: string): Project {
  const project: Project = { id: crypto.randomUUID(), name: basename(folder), folder }
  const db = new Database(join(home, "evie.db"))
  try {
    db.query("INSERT INTO project (id, name, folder, created) VALUES (?, ?, ?, ?)").run(project.id, project.name, project.folder, Date.now())
  } finally {
    db.close()
  }
  return project
}

// Makes a session in a project, by its id, in the database of the data
// folder `home`, as an earlier evie could have in a project registered as
// above. Gives back the session's id.
export function sessionMadeEarlier(home: string, project: string): string {
  const session = crypto.randomUUID()
  const db = new Database(join(home, "evie.db"))
  try {
    db.query("INSERT INTO session (id, project, created, parent, agent, read_only) VALUES (?, ?, ?, NULL, NULL, 0)").run(session, project, Date.now())
  } finally {
    db.close()
  }
  return session
}
