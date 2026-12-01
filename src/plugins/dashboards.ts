import { isAbsolute, relative, resolve, sep } from "node:path"
import { readDashboards } from "../core/dashboards.ts"
import { dataFolder } from "../core/evie.ts"
import { realNow, storageFolder } from "../core/storage.ts"
import type { Plugin, Tool } from "../core/types.ts"

// The built-in dashboards plugin. It adds one tool, dashboard, with which
// evie puts a dashboard it built in its workspace's tabs, where the owner
// opens it in the web UI, or takes one away.
//
// A workspace's dashboards are the `dashboards` list in its project's
// `.evie/evie.json`, which the core reads (core/dashboards.ts). The tool
// changes one entry of that list and nothing else in the file. The same
// file can add plugins and switch off the guard, so the model is given this
// instead of a reason to edit it by hand. An entry is checked first, as the
// web UI will read it, and one that would not work is not written: the tool
// says what to fix.
//
// The file is changed through what is passed in as `change`, which is how
// evie's own settings code changes it, so that the tool and the owner's
// settings window never write over each other.
//
// How a dashboard should be built and look is not said here. That is the
// owner's own, for a skill of theirs.

export type DashboardsOptions = {
  // Changes a project's own settings file, by the project's folder: the
  // file is read again, `change` is given what it holds to alter, and it is
  // replaced in one step. A `change` that throws leaves the file as it was.
  // Throws, saying why, when the file cannot be read as settings or cannot
  // be written.
  change: (folder: string, change: (settings: { dashboards?: unknown }) => void | Promise<void>) => Promise<void>
  // The folder evie keeps its state in. Defaults to the usual place.
  dataFolder?: string
  // Whether the owner has trusted a project, by its folder. A project's
  // dashboards are shown only when they have. Defaults to yes.
  trusted?: (folder: string) => boolean
}

// A tab as the settings file keeps it: a page, by its path inside `.evie`, or an app.
type Tab = { name: string; path: string } | { name: string; url: string; start?: string }

// What is wrong with a call, in words for the model. Thrown inside a change
// to the settings file, it leaves the file as it was.
class NotDone extends Error {}

const given = (value: unknown) => (typeof value === "string" ? value.trim() : "")
// A name as it is kept and compared: with single spaces, so that two that look the same are one tab.
const named = (value: unknown) => given(value).split(/\s+/).join(" ")
const nameOf = (listed: unknown) => (typeof listed === "object" && listed !== null ? named((listed as { name?: unknown }).name) : "")

export function dashboards(options: DashboardsOptions): Plugin {
  const home = options.dataFolder ?? dataFolder({})
  const trusted = options.trusted ?? (() => true)

  const tool: Tool = {
    name: "dashboard",
    description:
      "Put a dashboard in this workspace's tabs, where the owner opens it in evie whenever they like: a page you built for " +
      "them to come back to, such as a tracker or a report. Give the tab's `name` and one of two things. `path` is an HTML " +
      "file inside the project's .evie folder: build the page in .evie/dashboards/<name>/, with the files it needs beside " +
      "it and relative paths to them. It is shown in a sealed frame that reaches nothing outside that folder: nothing loads " +
      "from the internet, so every script, style, font and picture has to be a file there, and the page cannot keep anything " +
      "in the browser, such as localStorage. `url` " +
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
      const name = named(input.name)
      if (name === "") return 'Not done: `name` is the tab\'s name, as the owner sees it, such as "Health".'
      // When the owner will see a change. A project's tabs are shown only once they have trusted it.
      const seen = (what: string) =>
        trusted(folder)
          ? `The owner sees ${what} when they open or reload the workspace.`
          : "This project's settings are not trusted yet, so the owner does not see its tabs: tell them, and that they can trust the project in evie's settings."

      let done = ""
      try {
        await options.change(folder, async (settings) => {
          const listed = settings.dashboards ?? []
          if (!Array.isArray(listed)) throw new NotDone('Not done: in this project\'s settings file, .evie/evie.json, "dashboards" is not a list, so it was left as it is. Tell the owner, who can fix it.')
          const at = listed.findIndex((each) => nameOf(each).toLowerCase() === name.toLowerCase())

          if (input.remove === true) {
            if (at === -1) throw new NotDone(`Not done: there is no tab named "${name}". ${namesOf(listed)}`)
            settings.dashboards = listed.toSpliced(at, 1)
            done = `Took the tab "${name}" away. Its files are where they were.${trusted(folder) ? "" : ` ${seen("")}`}`
            return
          }

          const tab = tabFor(name, input, folder, home)
          // Checked as the web UI will read it, so that a tab that would only say what is wrong with it is never added.
          const [read] = await readDashboards([tab], folder, home)
          if (read?.kind === "invalid") throw new NotDone(`Not done: ${read.error}`)
          // A tab that is changed keeps what else its entry holds, such as an id of its own, which is its address.
          const { path: _path, url: _url, start: _start, ...kept } = at === -1 || typeof listed[at] !== "object" ? {} : (listed[at] as Record<string, unknown>)
          settings.dashboards = at === -1 ? [...listed, tab] : listed.with(at, { ...kept, ...tab })

          const shows =
            "path" in tab
              ? `It shows .evie/${tab.path} as the file is each time the tab is opened, so to change what the owner sees, change the file.`
              : `It shows the app at ${tab.url}${tab.start === undefined ? ", which has to be running" : `, which evie starts with "${tab.start}" when the tab is opened`}.`
          done = `${at === -1 ? "Added" : "Changed"} the tab "${name}" ${at === -1 ? "to" : "of"} this workspace. ${shows} ${seen(at === -1 ? "the new tab" : "the change")}`
        })
      } catch (cause) {
        if (cause instanceof NotDone) return cause.message
        // The settings file could not be read as settings, or could not be written.
        return `Not done: ${(cause instanceof Error ? cause.message : String(cause)).replace(/\.$/, "")}. The settings file was left as it is. Tell the owner, who can fix it.`
      }
      return done
    },
  }

  return {
    name: "dashboards",
    setup(host) {
      host.tools.add(tool)
    },
  }
}

// The tab a call asks for, as the settings file keeps it.
function tabFor(name: string, input: Record<string, unknown>, folder: string, home: string): Tab {
  const [path, url, start] = [given(input.path), given(input.url), given(input.start)]
  if ((path === "") === (url === "")) throw new NotDone("Not done: give `path`, for a page in the project's .evie folder, or `url`, for an app on this computer, and not both.")
  if (url !== "") return { name, url, ...(start !== "" && { start }) }
  if (start !== "") throw new NotDone("Not done: `start` goes with `url`, for an app. A page given by `path` needs nothing started.")

  const where = "A dashboard's page lives in the project's .evie folder, with the files it needs beside it: build it in .evie/dashboards/<name>/, with relative paths between its files, and call dashboard again with its path."
  const evie = storageFolder(folder, home)
  if (evie === undefined) throw new NotDone("Not done: this project's .evie folder is not one evie keeps files in, so it cannot hold a dashboard. Tell the owner.")
  // The file as it really is, so that a path is taken for what it leads to, whatever its spelling.
  const file = realNow(isAbsolute(path) ? path : resolve(folder, path))
  if (file === undefined) throw new NotDone(`Not done: there is no file ${path}. ${where}`)
  // The settings file keeps a page by its path inside .evie.
  const inside = relative(evie, file)
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new NotDone(`Not done: ${path} is not in the project's .evie folder. ${where}`)
  // The web UI opens a tab's file as a page, and only a page.
  if (!/\.html?$/i.test(file)) {
    throw new NotDone(`Not done: ${path} is not an HTML page. A tab shows a page whose name ends in .html: build one, in .evie/dashboards/<name>/, and call dashboard again with its path.`)
  }
  return { name, path: inside.split(sep).join("/") }
}

const namesOf = (listed: readonly unknown[]) => {
  const names = listed.map(nameOf).filter((name) => name !== "")
  return names.length === 0 ? "This workspace has no tabs of its own." : `Its tabs are: ${names.map((name) => `"${name}"`).join(", ")}.`
}
