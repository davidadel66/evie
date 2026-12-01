import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { readDashboards } from "../core/dashboards.ts"
import { dataFolder } from "../core/evie.ts"
import { storageFolder } from "../core/storage.ts"
import type { Plugin, Tool } from "../core/types.ts"

// The built-in dashboards plugin. It adds one tool, dashboard, with which
// evie puts a dashboard it built in its workspace's tabs, where the owner
// opens it in the web UI, or takes one away.
//
// A workspace's dashboards are the `dashboards` list in its project's
// `.evie/evie.json`, which the core reads (core/dashboards.ts). The tool
// writes one entry of that list and nothing else in the file. The same file
// can add plugins and switch off the guard, so the model is given this
// instead of a reason to edit it by hand. An entry is checked first, as the
// web UI will read it, and one that would not work is not written: the tool
// says what to fix.
//
// How a dashboard should be built and look is not said here. That is the
// owner's own, for a skill of theirs.

export type DashboardsOptions = {
  // The folder evie keeps its state in. Defaults to the usual place.
  dataFolder?: string
  // Whether the owner has trusted a project, by its folder. A project's
  // dashboards are shown only when they have. Defaults to yes.
  trusted?: (folder: string) => boolean
}

type Entry = { name: string; path?: string; url?: string; start?: string }

export function dashboards(options: DashboardsOptions = {}): Plugin {
  const home = options.dataFolder ?? dataFolder({})
  const trusted = options.trusted ?? (() => true)

  const tool: Tool = {
    name: "dashboard",
    description:
      "Put a dashboard in this workspace's tabs, where the owner opens it in evie whenever they like: a page you built for " +
      "them to come back to, such as a tracker or a report. Give the tab's `name` and one of two things. `path` is an HTML " +
      "file inside the project's .evie folder: build the page in .evie/dashboards/<name>/, with the files it needs beside " +
      "it and relative paths to them, since it is shown in a sealed frame that reaches nothing outside that folder. `url` " +
      "is the address of an app on this computer, such as http://127.0.0.1:5173, and `start` the command that starts it " +
      "in the project folder, which evie runs by itself when the tab is opened. A name that already has a tab changes that " +
      "tab. With `remove` set to true, the tab is taken away and its files are left where they are.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The tab's name, as the owner sees it, such as Health" },
        path: { type: "string", description: "The HTML file to show, inside the project's .evie folder, such as .evie/dashboards/health/index.html" },
        url: { type: "string", description: "For a live app: its address on this computer" },
        start: { type: "string", description: "For a live app: the command that starts it, such as bun run dev" },
        remove: { type: "boolean", description: "Take the tab away" },
      },
      required: ["name"],
    },
    async run(input, context) {
      const folder = context.folder
      if (folder === null) return "Not done: a dashboard belongs to a workspace, and this session has no project. Work in a project's session to give it one."
      const evie = storageFolder(folder, home)
      if (evie === undefined) return "Not done: this project's .evie folder is not one evie keeps files in, so it cannot hold a dashboard. Tell the owner."
      const name = typeof input.name === "string" ? input.name.trim() : ""
      if (name === "") return 'Not done: `name` is the tab\'s name, as the owner sees it, such as "Health".'

      const file = join(evie, "evie.json")
      const settings = await read(file)
      if (settings === undefined) return "Not done: this project's settings file, .evie/evie.json, cannot be read as settings, so it was left as it is. Tell the owner, who can fix it."
      const listed = settings.dashboards ?? []
      if (!Array.isArray(listed)) return 'Not done: in this project\'s settings file, .evie/evie.json, "dashboards" is not a list, so it was left as it is. Tell the owner, who can fix it.'
      const sameName = (each: unknown) => typeof (each as Entry | null)?.name === "string" && (each as Entry).name.trim().toLowerCase() === name.toLowerCase()
      const at = listed.findIndex(sameName)
      // Said after a change, when the tab will not be seen yet.
      const untrusted = trusted(folder) ? "" : " This project's settings are not trusted yet, so its tabs are not shown: tell the owner, who can trust it in evie's settings."

      if (input.remove === true) {
        if (at === -1) return `Not done: there is no tab named "${name}". ${namesOf(listed)}`
        await write(file, { ...settings, dashboards: listed.toSpliced(at, 1) })
        return `Took the tab "${name}" away. Its files are where they were.${untrusted}`
      }

      const made = entryFor(name, input, folder, evie)
      if (typeof made === "string") return made
      // Checked as the web UI will read it, so that a tab that would only say what is wrong with it is never added.
      const [checked] = await readDashboards([made], folder, home)
      if (checked?.kind === "invalid") return `Not done: ${checked.error}`
      await write(file, { ...settings, dashboards: at === -1 ? [...listed, made] : listed.with(at, made) })

      const shows =
        made.path !== undefined
          ? `It shows .evie/${made.path} as the file is each time the tab is opened, so to change what the owner sees, change the file.`
          : `It shows the app at ${made.url}${made.start === undefined ? ", which has to be running" : `, which evie starts with "${made.start}" when the tab is opened`}.`
      return `${at === -1 ? "Added" : "Changed"} the tab "${name}" ${at === -1 ? "to" : "of"} this workspace. ${shows} The owner sees ${at === -1 ? "the new tab" : "the change"} when they open or reload the workspace.${untrusted}`
    },
  }

  return {
    name: "dashboards",
    setup(host) {
      host.tools.add(tool)
    },
  }
}

// The entry a call asks for, as the settings file keeps it, or what is wrong with the call.
function entryFor(name: string, input: Record<string, unknown>, folder: string, evie: string): Entry | string {
  const path = typeof input.path === "string" ? input.path.trim() : ""
  const url = typeof input.url === "string" ? input.url.trim() : ""
  const start = typeof input.start === "string" ? input.start.trim() : ""
  if ((path === "") === (url === "")) {
    return "Not done: give `path`, for a page in the project's .evie folder, or `url`, for an app on this computer, and not both."
  }
  if (url !== "") return { name, url, ...(start !== "" && { start }) }
  if (start !== "") return "Not done: `start` goes with `url`, for an app. A page given by `path` needs nothing started."
  // The settings file keeps a page by its path inside .evie.
  const inside = relative(evie, isAbsolute(path) ? path : resolve(folder, path))
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return (
      `Not done: ${path} is not in the project's .evie folder. A dashboard's page lives there, with the files it needs beside it. ` +
      "Put them in .evie/dashboards/<name>/, with relative paths between them, and call dashboard again with that path."
    )
  }
  return { name, path: inside.split(sep).join("/") }
}

const namesOf = (listed: readonly unknown[]) => {
  const names = listed.flatMap((each) => (typeof (each as Entry | null)?.name === "string" ? [`"${(each as Entry).name}"`] : []))
  return names.length === 0 ? "This workspace has no tabs of its own." : `Its tabs are: ${names.join(", ")}.`
}

// A project's settings file as it is now: nothing in it when there is none
// yet, and undefined when what is there is not settings.
async function read(file: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(file, "utf8").catch((cause: { code?: string }) => (cause.code === "ENOENT" ? "{}" : undefined))
  if (text === undefined) return undefined
  try {
    const settings: unknown = JSON.parse(text)
    return typeof settings === "object" && settings !== null && !Array.isArray(settings) ? (settings as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// Written whole under another name first, so the file is never found half written.
async function write(file: string, settings: Record<string, unknown>): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true })
  await writeFile(`${file}.new`, `${JSON.stringify(settings, null, 2)}\n`)
  await rename(`${file}.new`, file)
}
