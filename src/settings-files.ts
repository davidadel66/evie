import { lstat, mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { dataFolder } from "./core/evie.ts"
import { storageFolder } from "./core/storage.ts"
import type { Ask, Plugin, Project, ProjectSettings } from "./core/types.ts"
import { hostInAddress } from "./server/wire.ts"
import { ask } from "./plugins/ask.ts"
import { browser } from "./plugins/browser.ts"
import { files, type FilesOptions } from "./plugins/files/index.ts"
import { guard } from "./plugins/guard.ts"
import { instructions } from "./plugins/instructions.ts"
import { jobs } from "./plugins/jobs.ts"
import { models } from "./plugins/models/index.ts"
import { github } from "./plugins/github.ts"
import { naming } from "./plugins/naming.ts"
import { openrouter } from "./plugins/openrouter.ts"
import { MODES, permissions, type Mode, type Rule } from "./plugins/permissions/index.ts"
import { shell } from "./plugins/shell.ts"
import { show } from "./plugins/show/index.ts"
import { skills } from "./plugins/skills.ts"
import { subagents } from "./plugins/subagents.ts"
import { sync } from "./plugins/sync.ts"
import { undo } from "./plugins/undo.ts"
import { web } from "./plugins/web.ts"
import { dashboards } from "./plugins/dashboards.ts"
import { youtube } from "./plugins/youtube.ts"
import { replaceFile, type Settings } from "./settings.ts"

// Evie's settings files: which model to use, how long a reply may be, and
// which plugins to load. Keys are not kept here; they come from the
// environment, or the `.env` file beside this one.
//
// The global file is `evie.json` in the data folder. It applies to every
// project. A project can have a file of its own at `.evie/evie.json` in its
// folder, which can set that project's model and reply limit, add plugins
// for that project only, and switch off a global one.
//
//   { "model": "some/model", "maxTokens": 64000,
//     "plugins": ["files", { "use": "shell" }, "/path/to/my-plugin.ts"],
//     "trust": ["/path/to/a/project"] }
//
// A built-in plugin's options are given as `{ "use": ..., "options": ... }`,
// such as the model that names sessions:
// `{ "use": "naming", "options": { "model": "anthropic/claude-haiku-5.5" } }`.
//
// A project's own file can also say where its `.evie/` folder syncs:
// `"sync": "private"` backs it up to a private repository, through the sync
// plugin, and `"none"` keeps it on this computer.
//
// A setting in the environment, `EVIE_MODEL` or `EVIE_MAX_TOKENS`, wins over
// both files, so one run can be pointed at another model.
//
// `server` in the global file says where `evie serve` listens, and which web
// pages besides its own may connect:
//
//   { "server": { "host": "127.0.0.1", "port": 3843, "origins": ["http://localhost:5173"] } }
//
// A project's own file lists its workspace's dashboards under "dashboards".
// `liveDashboards` in the global file says how long the app of a live one
// may go unused, in minutes, before it is stopped, and how many may run at
// once: `{ "liveDashboards": { "idleMinutes": 10, "mostRunning": 3 } }`.
//
// A plugin is a built-in one, named, or a file, given by its path. A plugin
// file is code that runs with Evie's full permissions, and switching a plugin
// off can remove a protection such as the guard. So a project's settings file
// is used only when the global file lists that project under "trust".
// Otherwise it is ignored as a whole, and opening someone else's repository
// can neither run their code nor change what Evie loads.
//
// The first time a project with a settings file is opened, the owner is
// asked whether to trust it. The answer is remembered in the global file:
// under "trust" for a yes and "untrusted" for a no. A question that could
// not be put, or was not answered, is a no for now and is asked again.

export type SettingsFiles = {
  // The global settings file, whether or not it exists yet.
  file: string
  // The model sessions start with, when one is set.
  model?: string
  // The longest a reply may be, when a limit is set.
  maxTokens?: number
  // When a long conversation is compacted, when the settings say.
  compaction?: { ceiling?: number; limits?: Record<string, number> }
  // The global plugins, in the order listed.
  plugins: Plugin[]
  // What a project adds and switches off.
  projectSettings(project: Project, context?: { ask: Ask }): Promise<ProjectSettings>
  // Trusts a project, by its folder, as answering yes to the question does.
  trust(folder: string): Promise<void>
  // Stops trusting a project, by its folder, as answering no does.
  untrust(folder: string): Promise<void>
  // The model a project's own settings file sets, read each time it is
  // asked; undefined when it sets none, or the project is not trusted.
  modelSetting(project: Project): Promise<string | undefined>
  // Sets the model in a trusted project's own settings file, or with null
  // takes it out, leaving the rest of the file as it is; the file is made
  // when there is none. Its sessions start with it once the server starts
  // again. Refused, saying why, for a project that is not trusted, for a
  // `.evie` folder evie does not keep files in (a link, or one inside its
  // data folder), and for a settings file that is a link.
  setModel(project: Project, model: string | null): Promise<void>
  // Forgets a project's folder, as its project is removed from evie: takes
  // it off "trust" and "untrusted", so that a project made there again is
  // asked about afresh, and drops the permission rules kept for it.
  forget(folder: string): Promise<void>
  // The global plugins as the global file listed them when it was read,
  // each by the name or the path it is given by, the ones under
  // "addPlugins" last.
  listed: string[]
  // The global file as it is now: the plugins it lists, so named, the ones
  // under "addPlugins" among them, and the project folders it trusts.
  now(): Promise<{ plugins: string[]; added: string[]; trust: string[] }>
  // Adds a plugin file to "addPlugins", by its path, or takes one off it.
  // The list of plugins, or the built-in one when the file gives none, is
  // left as it is. Checking that the server would start with the plugin is
  // for the caller.
  addPlugin(path: string): Promise<void>
  removePlugin(path: string): Promise<void>
  // Where the project's `.evie/` folder syncs, by its own settings file,
  // read each time it is asked; undefined when the file sets nothing, or
  // the project is not trusted.
  syncSetting(project: Project): Promise<Sync | undefined>
  // A project's `dashboards` list, by its own settings file, read each time
  // it is asked, as it is: undefined when the file sets none, or the project
  // is not trusted.
  dashboardsSetting(project: Project): Promise<unknown>
  // How long a live dashboard's app may go unasked for, in minutes, before
  // it is stopped, and how many may run at once, when the global file says.
  liveDashboards?: { idleMinutes?: number; mostRunning?: number }
}

// A project's own settings file, in its `.evie` folder.
const ownSettingsFile = (folder: string) => join(folder, ".evie", "evie.json")

// "private" backs a project's `.evie/` folder up to a private repository of
// its own; "none" keeps it on this computer.
export type Sync = "private" | "none"
const SYNCS: Sync[] = ["private", "none"]

type Entry = string | { use: string; options?: Record<string, unknown> }
type SettingsFile = {
  model?: string
  maxTokens?: number
  // The size, in tokens, at which a conversation is compacted.
  compactAt?: number
  // What a model can read, for a model whose limit is not known or is wrong.
  contextLimits?: Record<string, number>
  plugins?: Entry[]
  // Plugins loaded after the list, which is left as it is: plugin files, by
  // their paths, as the settings window adds them, and built-in plugins not
  // loaded by default, such as youtube, by their names.
  addPlugins?: string[]
  // How freely Evie may act: the mode sessions start in, the rules, and the
  // owner's remembered "always" answers for each project. A project's own
  // file can set `mode` and `rules`.
  permissions?: { mode?: Mode; rules?: Rule[]; projects?: Record<string, Rule[]> }
  trust?: string[]
  // Projects the owner chose not to trust, so they are not asked again.
  untrusted?: string[]
  disable?: string[]
  server?: { host?: string; port?: number; origins?: string[] }
  sync?: Sync
  // A project's dashboards. Each entry is checked as it is read, so that a
  // wrong one is shown on its own tab and breaks nothing else.
  dashboards?: unknown
  liveDashboards?: { idleMinutes?: number; mostRunning?: number }
}

// What a built-in plugin is made from: its options from the settings file,
// and the things only Evie knows. The API key is never taken from options.
// `ownPermissions` is the mode and rules of the project a plugin is being
// loaded for, when its own settings file gives them.
type Context = {
  env: Settings
  home: string
  globalFile: string
  permissions: NonNullable<SettingsFile["permissions"]>
  ownPermissions?: { mode?: Mode; rules?: Rule[] }
  // Whether the owner has trusted a project, by its folder.
  trusted(folder: string): boolean
  // Where a trusted project's `.evie/` folder syncs.
  syncSetting(project: Project): Promise<Sync | undefined>
}
const BUILT_IN: Record<string, (options: Record<string, unknown>, context: Context) => Plugin> = {
  files: (options) => files(options as FilesOptions),
  shell: () => shell(),
  jobs: () => jobs(),
  guard: (_options, context) => guard({ dataFolder: context.home }),
  permissions: (_options, context) => permissionsFor(context, context.ownPermissions ?? {}),
  undo: (_options, context) => undo({ dataFolder: context.home }),
  models: () => models(),
  ask: () => ask(),
  subagents: (_options, context) => subagents({ dataFolder: context.home, trusted: context.trusted }),
  skills: (_options, context) => skills({ dataFolder: context.home, trusted: context.trusted }),
  instructions: (_options, context) => instructions({ dataFolder: context.home }),
  web: (_options, context) => web({ env: context.env }),
  sync: (_options, context) => sync({ dataFolder: context.home, setting: context.syncSetting }),
  naming: (options) => naming(typeof options.model === "string" && options.model.trim() !== "" ? { model: options.model.trim() } : {}),
  show: (_options, context) => show({ dataFolder: context.home }),
  dashboards: (_options, context) => dashboards({ dataFolder: context.home, trusted: context.trusted, change: (folder, change) => changeOwnSettings(folder, context.home, change) }),
  browser: (_options, context) => browser({ dataFolder: context.home }),
  github: () => github(),
  openrouter: (_options, context) => openrouter({ env: context.env }),
  // Not loaded by default, since it needs a program the owner installs.
  youtube: (_options, context) => youtube({ dataFolder: context.home }),
}
// `browser` needs a browser on the computer too, but it is loaded by
// default: Chrome is on most computers, and without one its tool says how
// to get one.
// `undo` comes after `permissions`, so a call that is refused is not recorded.
const DEFAULT: Entry[] = ["files", "shell", "jobs", "permissions", "undo", "models", "ask", "subagents", "skills", "instructions", "web", "sync", "naming", "show", "dashboards", "browser", "github", "openrouter"]

// The permissions plugin as the settings describe it. A project's own mode
// wins over the global one, and its rules come after the global ones.
function permissionsFor(context: Context, own: { mode?: Mode; rules?: Rule[] }): Plugin {
  const mode = own.mode ?? context.permissions.mode
  return permissions({
    dataFolder: context.home,
    ...(mode !== undefined && { mode }),
    rules: [...(context.permissions.rules ?? []), ...(own.rules ?? [])],
    remembered: context.permissions.projects ?? {},
    remember: (project, rules) =>
      update(context.globalFile, (settings) => {
        const kept = ((settings.permissions ??= {}).projects ??= {})
        kept[project] = [...(kept[project] ?? []), ...rules]
      }),
  })
}
const TRUST = "Yes, trust this project"
const DO_NOT_TRUST = "No, ignore its settings file"

// `adding` are plugin files to load after the ones the global file lists,
// as if it listed them under "addPlugins", to check that the server would
// start with them.
export async function loadSettingsFiles(options: { env: Settings; adding?: string[] }): Promise<SettingsFiles> {
  const home = dataFolder(options.env)
  const globalFile = join(home, "evie.json")
  const global = (await readSettingsFile(globalFile)) ?? {}
  const folders = (list: string[] | undefined) => new Set((list ?? []).map((folder) => resolve(expandHome(folder))))
  const trusted = folders(global.trust)
  const untrusted = folders(global.untrusted)
  // Read each time it is asked, so a change to it holds from the next sync.
  async function syncSetting(project: Project): Promise<Sync | undefined> {
    if (!trusted.has(project.folder)) return undefined
    return (await readSettingsFile(ownSettingsFile(project.folder)))?.sync
  }
  async function dashboardsSetting(project: Project): Promise<unknown> {
    if (!trusted.has(project.folder)) return undefined
    return (await readSettingsFile(ownSettingsFile(project.folder)))?.dashboards
  }
  // Asked each time it matters, since a project can be trusted while Evie runs.
  const context: Context = { env: options.env, home, globalFile, permissions: global.permissions ?? {}, trusted: (folder) => trusted.has(folder), syncSetting }

  const added = [...(global.addPlugins ?? []), ...(options.adding ?? [])]
  if (options.adding) checkSettings({ ...global, addPlugins: added }, globalFile)
  const listedFirst = (global.plugins ?? DEFAULT).map(nameOf)
  const twice = added.find((entry, at) => listedFirst.includes(entry) || added.indexOf(entry) !== at)
  if (twice !== undefined) throw new Error(`"${twice}" is under "addPlugins" in ${globalFile}, but it is loaded already. Take it off "addPlugins".`)
  const plugins: Plugin[] = []
  for (const entry of [...(global.plugins ?? DEFAULT), ...added]) plugins.push(await load(entry, home, context))

  // The environment wins over both files.
  const fromEnv = {
    model: options.env.EVIE_MODEL?.trim() || undefined,
    maxTokens: wholeNumber(options.env.EVIE_MAX_TOKENS),
  }
  const model = fromEnv.model ?? global.model
  const maxTokens = fromEnv.maxTokens ?? global.maxTokens

  return {
    file: globalFile,
    listed: [...(global.plugins ?? DEFAULT).map(nameOf), ...(global.addPlugins ?? [])],
    async now() {
      const settings = (await readSettingsFile(globalFile)) ?? {}
      const added = settings.addPlugins ?? []
      return { plugins: [...(settings.plugins ?? DEFAULT).map(nameOf), ...added], added, trust: [...folders(settings.trust)] }
    },
    addPlugin: (path) =>
      update(globalFile, (settings) => {
        const listed = [...(settings.plugins ?? DEFAULT).map(nameOf), ...(settings.addPlugins ?? [])]
        if (listed.includes(path)) throw new Error(`"${path}" is in the list of plugins in ${globalFile} already.`)
        settings.addPlugins = [...(settings.addPlugins ?? []), path]
      }),
    removePlugin: (path) =>
      update(globalFile, (settings) => {
        if (!settings.addPlugins?.includes(path)) {
          throw new Error(`"${path}" was not added from the settings window, so it is left as it is. It is taken off "plugins" in ${globalFile} by hand.`)
        }
        settings.addPlugins = settings.addPlugins.filter((added) => added !== path)
        if (settings.addPlugins.length === 0) delete settings.addPlugins
      }),
    async untrust(folder) {
      await remember(globalFile, "untrusted", folder)
      untrusted.add(folder)
      trusted.delete(folder)
    },
    async modelSetting(project) {
      if (!trusted.has(project.folder)) return undefined
      return (await readSettingsFile(ownSettingsFile(project.folder)))?.model
    },
    async setModel(project, model) {
      if (!trusted.has(project.folder)) {
        throw new Error(`${project.name} is not trusted, so its own settings file, where its model is kept, is not used. Trust it first, then set its model.`)
      }
      const evie = storageFolder(project.folder, home)
      if (evie === undefined) {
        throw new Error(
          `${project.name}'s .evie folder is not one evie keeps files in (it is a link, or is inside evie's data folder), so its model cannot be saved there. Make .evie an ordinary folder of the project's own.`,
        )
      }
      const file = join(evie, "evie.json")
      if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) throw new Error(`${file} is a link, which evie does not write through. Make it an ordinary file, then set the model again.`)
      await mkdir(evie, { recursive: true })
      await update(file, (settings) => {
        if (model === null) delete settings.model
        else settings.model = model
      })
    },
    async forget(folder) {
      await update(globalFile, (settings) => {
        const kept = (listed: string[] | undefined) => listed?.filter((each) => resolve(expandHome(each)) !== folder)
        for (const list of ["trust", "untrusted"] as const) {
          const left = kept(settings[list])
          if (left === undefined) continue
          if (left.length > 0) settings[list] = left
          else delete settings[list]
        }
        const permissions = settings.permissions
        if (permissions?.projects !== undefined && Object.hasOwn(permissions.projects, folder)) {
          delete permissions.projects[folder]
          if (Object.keys(permissions.projects).length === 0) delete permissions.projects
          if (Object.keys(permissions).length === 0) delete settings.permissions
        }
      })
      trusted.delete(folder)
      untrusted.delete(folder)
      // The permissions plugin sets each project up from the rules read when
      // evie started, so a project made at this folder again before it starts
      // again would have them back.
      if (context.permissions.projects !== undefined) delete context.permissions.projects[folder]
    },
    ...(model !== undefined && { model }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...((global.compactAt !== undefined || global.contextLimits !== undefined) && {
      compaction: {
        ...(global.compactAt !== undefined && { ceiling: global.compactAt }),
        ...(global.contextLimits !== undefined && { limits: global.contextLimits }),
      },
    }),
    plugins,
    async trust(folder) {
      await remember(globalFile, "trust", folder)
      trusted.add(folder)
      untrusted.delete(folder)
    },
    syncSetting,
    dashboardsSetting,
    ...(global.liveDashboards !== undefined && { liveDashboards: global.liveDashboards }),
    async projectSettings(project, asking) {
      const projectFile = ownSettingsFile(project.folder)
      const own = await readSettingsFile(projectFile)
      if (!own) return { plugins: [], disable: [], notices: [] }

      // A project that is on neither list is asked about, once.
      if (!trusted.has(project.folder) && !untrusted.has(project.folder) && asking) {
        const answer = await asking.ask({
          text:
            `This project has a settings file of its own, ${projectFile}. It can load plugins, which are code that ` +
            `runs with your full permissions, and it can switch off protections such as the guard. It can also have its ` +
            `.evie folder backed up to a private repository on your GitHub account. Use it?`,
          choices: [TRUST, DO_NOT_TRUST],
          kind: "permission",
        })
        // Written down first: an answer that could not be saved does not count.
        if (answer === TRUST) {
          await remember(globalFile, "trust", project.folder)
          trusted.add(project.folder)
        }
        if (answer === DO_NOT_TRUST) {
          await remember(globalFile, "untrusted", project.folder)
          untrusted.add(project.folder)
        }
      }

      if (!trusted.has(project.folder)) {
        const how = untrusted.has(project.folder)
          ? `move "${project.folder}" from "untrusted" to "trust" in ${globalFile}`
          : `add "${project.folder}" to "trust" in ${globalFile}`
        return {
          plugins: [],
          disable: [],
          notices: [
            `This project has a settings file of its own, ${projectFile}, which was ignored because the project is ` +
              `not trusted. To use it, ${how}.`,
          ],
          // On neither list: the owner has not decided, so this is for now,
          // and the next session in the project asks again.
          ...(!untrusted.has(project.folder) && { forNow: true as const }),
        }
      }

      const added: Plugin[] = []
      const disable = [...(own.disable ?? [])]
      for (const entry of own.plugins ?? []) {
        const plugin = await load(entry, project.folder, { ...context, ...(own.permissions && { ownPermissions: own.permissions }) })
        // Listing a plugin that is already global replaces it for this
        // project, with the options given here.
        if (plugins.some((global) => global.name === plugin.name)) disable.push(plugin.name)
        added.push(plugin)
      }
      // A project's own mode and rules: the permissions plugin is set up
      // again for this project with them added.
      // Unless the project lists the plugin itself, or switches it off.
      if (own.permissions && !disable.includes("permissions")) {
        if (plugins.some((global) => global.name === "permissions")) disable.push("permissions")
        added.push(permissionsFor(context, own.permissions))
        // Undo has to stay after permissions, so that it keeps no copy for a
        // call that is refused, and takes its copy after any question.
        if (plugins.some((global) => global.name === "undo") && !disable.includes("undo") && !added.some((plugin) => plugin.name === "undo")) {
          disable.push("undo")
          added.push(undo({ dataFolder: context.home }))
        }
      }
      const ownModel = fromEnv.model ? undefined : own.model
      const ownLimit = fromEnv.maxTokens ? undefined : own.maxTokens
      return {
        plugins: added,
        disable,
        notices: [],
        ...(ownModel !== undefined && { model: ownModel }),
        ...(ownLimit !== undefined && { maxTokens: ownLimit }),
      }
    },
  }
}

// Changes the global settings file. The file is read again first, so nothing
// written to it since Evie started is lost, and replaced in one step, so it
// is never left half written. Changes are made one at a time. A change that
// throws, or leaves settings that would not pass the checks the file passes
// when it is read, is not written.
let saving: Promise<void> = Promise.resolve()
function update(file: string, change: (settings: SettingsFile) => void | Promise<void>): Promise<void> {
  const saved = saving.then(async () => {
    const settings: SettingsFile = (await readSettingsFile(file)) ?? {}
    await change(settings)
    checkSettings(settings, file)
    await replaceFile(file, `${JSON.stringify(settings, null, 2)}\n`)
  })
  saving = saved.catch(() => {})
  return saved
}

// Changes a project's own settings file, `.evie/evie.json`, as `update`
// changes any settings file: read again first, checked, and replaced in one
// step, one change at a time. It is for a part of evie that keeps something
// of the project's there, as the dashboard tool keeps its tabs. Refused,
// saying why, for a project whose `.evie` folder evie keeps no files in,
// and for a settings file that is a link, which evie does not write through.
export async function changeOwnSettings(folder: string, home: string, change: (settings: SettingsFile) => void | Promise<void>): Promise<void> {
  const evie = storageFolder(folder, home)
  if (evie === undefined) throw new Error("This project's .evie folder is not one evie keeps files in (it is a link, or is inside evie's data folder), so its settings cannot be changed.")
  const file = join(evie, "evie.json")
  if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) throw new Error("This project's settings file, .evie/evie.json, is a link, which evie does not write through.")
  // The folder is made only once the change has gone through, so that one
  // that is refused leaves nothing behind.
  await update(file, async (settings) => {
    await change(settings)
    await mkdir(evie, { recursive: true })
  })
}

// Adds a project folder to one of the two lists, and takes it off the other.
function remember(file: string, list: "trust" | "untrusted", folder: string): Promise<void> {
  return update(file, (settings) => {
    const other = list === "trust" ? "untrusted" : "trust"
    settings[list] = [...new Set([...(settings[list] ?? []), folder])]
    if (settings[other]) settings[other] = settings[other].filter((listed) => resolve(expandHome(listed)) !== folder)
  })
}

// ---- The server -----------------------------------------------------------------------------

// Where the server listens, the web pages besides its own that may connect
// to it, and the address a client on this computer connects to.
export type ServerSettings = { host: string; port: number; origins: string[]; address: string }

// The server listens on this computer only, unless the settings say
// otherwise. 3843 spells EVIE on a phone's keypad.
const SERVER_HOST = "127.0.0.1"
const SERVER_PORT = 3843

// The server's settings, from the global settings file. A client connects to
// `EVIE_SERVER` from the environment when it is set, as another device
// reaching this one does; an address given without `http://` is taken to
// have it, and one that names no port is taken to be on Evie's own.
export async function loadServerSettings(options: { env: Settings }): Promise<ServerSettings> {
  const global = (await readSettingsFile(join(dataFolder(options.env), "evie.json"))) ?? {}
  const host = global.server?.host ?? SERVER_HOST
  const port = global.server?.port ?? SERVER_PORT
  const given = options.env.EVIE_SERVER?.trim()
  const address = given ? (given.includes("://") ? given : `http://${given}`) : `http://${hostInAddress(host)}:${port}`
  if (given && !isWebAddress(address)) throw new Error(`EVIE_SERVER is not the address of a server, such as http://my-mac.local:3843: "${given}".`)
  return { host, port, origins: global.server?.origins ?? [], address: withEviePort(address) }
}

// An address a browser or the client can reach: one that starts with
// http:// or https://.
const isWebAddress = (text: string) => URL.canParse(text) && ["http:", "https:"].includes(new URL(text).protocol)

// An http address that names no port, such as http://my-mac.local, with
// Evie's own port added. The port is looked for in the text, since a URL
// drops one that is the scheme's own, such as :80. An https address is left
// as it is: Evie serves plain HTTP, so https is something in front of it, on
// the usual port.
function withEviePort(address: string): string {
  const url = new URL(address)
  const authority = /^[^:]+:\/\/([^/?#]*)/.exec(address)?.[1]?.replace(/^.*@/, "") ?? ""
  if (url.protocol !== "http:" || /:\d+$/.test(authority)) return address
  url.port = String(SERVER_PORT)
  return url.href.replace(/\/$/, "")
}

// ---- Loading one plugin -----------------------------------------------------------------

async function load(entry: Entry, baseFolder: string, context: Context): Promise<Plugin> {
  const name = nameOf(entry)
  const options = typeof entry === "string" ? {} : (entry.options ?? {})

  if (Object.hasOwn(BUILT_IN, name)) return BUILT_IN[name]!(options, context)

  if (!looksLikePath(name)) {
    throw new Error(`There is no built-in plugin named "${name}". The built-in plugins are: ${Object.keys(BUILT_IN).join(", ")}.`)
  }

  const expanded = expandHome(name)
  const file = isAbsolute(expanded) ? expanded : resolve(baseFolder, expanded)
  let module: { default?: unknown }
  try {
    module = await import(pathToFileURL(file).href)
  } catch (cause) {
    throw new Error(`The plugin "${name}" could not be loaded: ${cause instanceof Error ? cause.message : String(cause)}`)
  }

  // A plugin file exports a plugin, or a function that makes one from its options.
  const exported = typeof module.default === "function" ? await module.default(options) : module.default
  if (!isPlugin(exported)) {
    throw new Error(
      `The file ${file} does not export a plugin. Its default export must be an object with a name and a setup ` +
        `function, or a function that returns one.`,
    )
  }
  return exported
}

const wholeNumber = (text: string | undefined) => {
  const value = Number(text)
  return Number.isInteger(value) && value > 0 ? value : undefined
}
// The name or path a plugin is given by in a list of plugins.
const nameOf = (entry: Entry) => (typeof entry === "string" ? entry : entry.use)
const looksLikePath = (name: string) => /[/\\]|^[.~]|\.(ts|js|mjs)$/.test(name)
const expandHome = (path: string) => path.replace(/^~(?=\/|$)/, homedir())
const isPlugin = (value: unknown): value is Plugin =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Plugin).name === "string" &&
  typeof (value as Plugin).setup === "function"

// ---- Reading a settings file ---------------------------------------------------------------

async function readSettingsFile(file: string): Promise<SettingsFile | undefined> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (cause) {
    // A file that is not there is fine. One that is there and cannot be read
    // is a problem to report, not to pass over.
    if ((cause as { code?: string }).code === "ENOENT") return undefined
    throw new Error(`${file} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`${file} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  return checkSettings(parsed, file)
}

// The settings a file holds, once they have been checked to be what Evie
// can use; otherwise what is wrong, in words that name the file.
function checkSettings(parsed: unknown, file: string): SettingsFile {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${file} must hold one JSON object.`)
  const settings = parsed as Record<string, unknown>

  const listOf = (key: string, ok: (item: unknown) => boolean, what: string) => {
    const value = settings[key]
    if (value === undefined) return
    if (!Array.isArray(value) || !value.every(ok)) throw new Error(`In ${file}, "${key}" must be a list of ${what}.`)
  }
  const isEntry = (item: unknown) =>
    typeof item === "string" || (typeof item === "object" && item !== null && typeof (item as { use?: unknown }).use === "string")
  listOf("plugins", isEntry, 'plugin names, paths, or { "use": ..., "options": ... } entries')
  listOf("addPlugins", (item) => typeof item === "string" && (looksLikePath(item) || Object.hasOwn(BUILT_IN, item)), "paths to plugin files, or names of built-in plugins")
  listOf("trust", (item) => typeof item === "string", "project folders")
  listOf("untrusted", (item) => typeof item === "string", "project folders")
  listOf("disable", (item) => typeof item === "string", "plugin names")
  if (settings.model !== undefined && (typeof settings.model !== "string" || settings.model.trim() === "")) {
    throw new Error(`In ${file}, "model" must be the name of a model.`)
  }
  const positive = (value: unknown) => Number.isInteger(value) && (value as number) > 0
  for (const key of ["maxTokens", "compactAt"]) {
    if (settings[key] !== undefined && !positive(settings[key])) throw new Error(`In ${file}, "${key}" must be a whole number above zero.`)
  }
  const limits = settings.contextLimits
  if (limits !== undefined && (typeof limits !== "object" || limits === null || Array.isArray(limits) || !Object.values(limits).every(positive))) {
    throw new Error(`In ${file}, "contextLimits" must give a whole number above zero for each model name.`)
  }
  if (settings.sync !== undefined && !SYNCS.includes(settings.sync as Sync)) {
    throw new Error(`In ${file}, "sync" must be "private", to back up the project's .evie folder to a private repository, or "none".`)
  }
  checkPermissions(settings.permissions, file)
  checkServer(settings.server, file)
  checkLiveDashboards(settings.liveDashboards, file)
  return settings as SettingsFile
}

// The longest a live dashboard's app may go unused: a week. A minute is
// the shortest, since an open tab asks for its app every 30 seconds.
const MOST_IDLE_MINUTES = 7 * 24 * 60

function checkLiveDashboards(value: unknown, file: string): void {
  if (value === undefined) return
  const wrong = (): never => {
    throw new Error(
      `In ${file}, "liveDashboards" must be { "idleMinutes": <whole minutes, from 1 to ${MOST_IDLE_MINUTES}>, "mostRunning": <a whole number above zero> }, either one left out for its default.`,
    )
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return wrong()
  const { idleMinutes, mostRunning } = value as Record<string, unknown>
  if (idleMinutes !== undefined && !(Number.isInteger(idleMinutes) && (idleMinutes as number) >= 1 && (idleMinutes as number) <= MOST_IDLE_MINUTES)) wrong()
  if (mostRunning !== undefined && !(Number.isInteger(mostRunning) && (mostRunning as number) > 0)) wrong()
}

function checkServer(value: unknown, file: string): void {
  if (value === undefined) return
  const wrong = (what: string): never => {
    throw new Error(`In ${file}, "server" ${what}`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return wrong("must be an object.")
  const { host, port, origins } = value as Record<string, unknown>
  if (host !== undefined && (typeof host !== "string" || host.trim() === "")) wrong('has a "host" that is not an address, such as "127.0.0.1".')
  if (port !== undefined && !(Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535)) {
    wrong('has a "port" that is not a whole number from 1 to 65535.')
  }
  const isPage = (origin: unknown) => typeof origin === "string" && isWebAddress(origin)
  if (origins !== undefined && !(Array.isArray(origins) && origins.every(isPage))) {
    wrong('has "origins" that are not a list of web addresses, such as "http://localhost:5173".')
  }
}

function checkPermissions(value: unknown, file: string): void {
  if (value === undefined) return
  const wrong = (what: string): never => {
    throw new Error(`In ${file}, "permissions" ${what}`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return wrong("must be an object.")
  const { mode, rules, projects } = value as Record<string, unknown>
  if (mode !== undefined && !MODES.includes(mode as Mode)) wrong(`has a "mode" that is not one of: ${MODES.join(", ")}.`)
  const isRule = (rule: unknown) => {
    if (typeof rule !== "object" || rule === null) return false
    const { action, match, effect, exact } = rule as Record<string, unknown>
    const known = typeof action === "string" && action !== "" && (match === undefined || typeof match === "string") && ["allow", "deny", "ask"].includes(effect as string)
    return known && (exact === undefined || typeof exact === "boolean")
  }
  const isRules = (list: unknown) => Array.isArray(list) && list.every(isRule)
  const shape = 'Each rule is { "action": ..., "match": ..., "effect": "allow", "deny" or "ask" }, and may say "exact": true.'
  if (rules !== undefined && !isRules(rules)) wrong(`has "rules" that are not a list of rules. ${shape}`)
  if (projects !== undefined && (typeof projects !== "object" || projects === null || Array.isArray(projects) || !Object.values(projects).every(isRules))) {
    wrong(`has "projects" that do not give a list of rules for each project folder. ${shape}`)
  }
}
