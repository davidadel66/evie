import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readDashboards } from "../src/core/dashboards.ts"
import { dashboards } from "../src/plugins/dashboards.ts"
import { changeOwnSettings } from "../src/settings-files.ts"
import { say, startEvie, stored } from "./support/harness.ts"
import { scriptedProvider, type ScriptedReply } from "./support/scripted-provider.ts"

// The dashboard tool: evie puts a page it built in a workspace's tabs, by
// writing the entry in the project's settings file, checked as the web UI
// will read it.

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(options: { trusted?: boolean; project?: boolean } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const script: ScriptedReply[] = []
  // The settings file is changed as evie's own settings code changes it.
  const plugin = dashboards({ dataFolder: home, trusted: () => options.trusted !== false, change: (folder, change) => changeOwnSettings(folder, home, change) })
  const run = await startEvie([scriptedProvider(script).plugin, plugin], { home })
  cleanups.push(run.stop)
  const folder = await realpath(run.projectFolder)
  // Has the model call the tool, in a session, and gives back what the tool said, as the model reads it.
  async function call(input: Record<string, unknown>, session = run.session) {
    script.push({ text: [], calls: [{ name: "dashboard", input }] }, { text: ["Done."] })
    await say(run, "Put it in a tab", session)
    return stored(run.events).findLast((event) => event.type === "tool_result")!.body.text
  }
  // Has the model make several calls in one step, which run at the same time.
  async function callAtOnce(inputs: Record<string, unknown>[]) {
    script.push({ text: [], calls: inputs.map((input) => ({ name: "dashboard", input })) }, { text: ["Done."] })
    await say(run, "Put them in tabs")
    return stored(run.events).flatMap((event) => (event.type === "tool_result" ? [event.body.text] : [])).slice(-inputs.length)
  }
  const put = async (name: string, text = "<!doctype html><title>A page</title>") => {
    await mkdir(join(folder, name, ".."), { recursive: true })
    await writeFile(join(folder, name), text)
  }
  const settingsFile = join(folder, ".evie", "evie.json")
  const settings = async () => JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>
  // The workspace's tabs, as the web UI is given them.
  const tabs = async () => readDashboards((await settings()).dashboards, folder, home)
  return { run, home, folder, call, callAtOnce, put, settingsFile, settings, tabs }
}

test("a page in the workspace's .evie folder is put in its tabs, and what else its settings file holds is kept", async () => {
  const { call, put, settingsFile, settings, tabs } = await start()
  await put(".evie/dashboards/health/index.html")
  await writeFile(settingsFile, `${JSON.stringify({ sync: "private" }, null, 2)}\n`)

  const said = await call({ name: "Health", path: ".evie/dashboards/health/index.html" })

  expect(said).toBe(
    'Added the tab "Health" to this workspace. It shows .evie/dashboards/health/index.html as the file is each time the tab is opened, ' +
      "so to change what the owner sees, change the file. The owner sees the new tab when they open or reload the workspace.",
  )
  expect(await settings()).toEqual({ sync: "private", dashboards: [{ name: "Health", path: "dashboards/health/index.html" }] })
  expect(await tabs()).toEqual([{ id: "health", name: "Health", kind: "static", path: "dashboards/health/index.html" }])
})

test("a page outside the .evie folder, or one that is not there, is not added, and the model is told where a dashboard's page lives", async () => {
  const { call, put, folder, settingsFile } = await start()
  await put("dashboard/index.html")
  await mkdir(join(folder, ".evie"), { recursive: true })

  const WHERE =
    "A dashboard's page lives in the project's .evie folder, with the files it needs beside it: build it in .evie/dashboards/<name>/, " +
    "with relative paths between its files, and call dashboard again with its path."
  expect(await call({ name: "Health", path: "dashboard/index.html" })).toBe(`Not done: dashboard/index.html is not in the project's .evie folder. ${WHERE}`)
  // A link out of .evie is taken for the file it leads to.
  await symlink(join(folder, "dashboard"), join(folder, ".evie", "linked"))
  expect(await call({ name: "Health", path: ".evie/linked/index.html" })).toBe(`Not done: .evie/linked/index.html is not in the project's .evie folder. ${WHERE}`)
  // A page that is not there yet says so, and where to build it.
  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html" })).toBe(`Not done: there is no file .evie/dashboards/health/index.html. ${WHERE}`)
  expect(await Bun.file(settingsFile).exists()).toBe(false)
})

test("a name that already has a tab changes that tab, and the other tabs stay as they are, in their order", async () => {
  const { call, put, tabs } = await start()
  await put(".evie/dashboards/health/index.html")
  await put(".evie/dashboards/health/v2.html")
  await put(".evie/dashboards/money/index.html")
  await call({ name: "Health", path: ".evie/dashboards/health/index.html" })
  await call({ name: "Money", path: ".evie/dashboards/money/index.html" })

  const said = await call({ name: "health", path: ".evie/dashboards/health/v2.html" })

  expect(said).toStartWith('Changed the tab "health" of this workspace. It shows .evie/dashboards/health/v2.html')
  expect(await tabs()).toEqual([
    { id: "health", name: "health", kind: "static", path: "dashboards/health/v2.html" },
    { id: "money", name: "Money", kind: "static", path: "dashboards/money/index.html" },
  ])
})

test("a tab is taken away by its name, its files are left, and a name with no tab says which there are", async () => {
  const { call, put, folder, tabs } = await start()
  await put(".evie/dashboards/health/index.html")
  await call({ name: "Health", path: ".evie/dashboards/health/index.html" })

  expect(await call({ name: "Money", remove: true })).toBe('Not done: there is no tab named "Money". Its tabs are: "Health".')
  expect(await call({ name: "Health", remove: true })).toBe('Took the tab "Health" away. Its files are where they were.')
  expect(await tabs()).toEqual([])
  expect(await Bun.file(join(folder, ".evie/dashboards/health/index.html")).exists()).toBe(true)
  expect(await call({ name: "Health", remove: true })).toBe('Not done: there is no tab named "Health". This workspace has no tabs of its own.')
})

test("an app on this computer is put in the tabs with the command that starts it, and an address elsewhere is not", async () => {
  const { call, tabs } = await start()

  expect(await call({ name: "Kitchen", url: "http://127.0.0.1:5173", start: "bun run dev" })).toBe(
    'Added the tab "Kitchen" to this workspace. It shows the app at http://127.0.0.1:5173, which evie starts with "bun run dev" when the tab is opened. ' +
      "The owner sees the new tab when they open or reload the workspace.",
  )
  expect(await tabs()).toEqual([{ id: "kitchen", name: "Kitchen", kind: "live", url: "http://127.0.0.1:5173", start: "bun run dev" }])

  expect(await call({ name: "News", url: "https://example.com" })).toBe(
    'Not done: "https://example.com" is not an address on this computer. A live dashboard\'s "url" starts with http://127.0.0.1, http://localhost or http://[::1].',
  )
  expect((await tabs()).map((tab) => tab.name)).toEqual(["Kitchen"])
})

test("a call that gives both a page and an app, neither, a command with a page, or no name, says what to give", async () => {
  const { call, put } = await start()
  await put(".evie/dashboards/health/index.html")
  const both = "Not done: give `path`, for a page in the project's .evie folder, or `url`, for an app on this computer, and not both."

  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html", url: "http://localhost:3000" })).toBe(both)
  expect(await call({ name: "Health" })).toBe(both)
  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html", start: "bun run dev" })).toBe("Not done: `start` goes with `url`, for an app. A page given by `path` needs nothing started.")
  expect(await call({ name: " " })).toBe('Not done: `name` is the tab\'s name, as the owner sees it, such as "Health".')
})

test("a file that is not an HTML page is not added, since a tab can only open a page", async () => {
  const { call, put, settingsFile } = await start()
  await put(".evie/notes.md", "# Notes\n")

  expect(await call({ name: "Notes", path: ".evie/notes.md" })).toBe(
    "Not done: .evie/notes.md is not an HTML page. A tab shows a page whose name ends in .html: build one, in .evie/dashboards/<name>/, and call dashboard again with its path.",
  )
  expect(await Bun.file(settingsFile).exists()).toBe(false)
})

test("a call that is not done leaves no .evie folder behind in a project that had none", async () => {
  const { call, folder } = await start()

  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html" })).toStartWith("Not done: there is no file")
  expect(await call({ name: "News", url: "https://example.com" })).toStartWith("Not done:")
  expect(await Bun.file(join(folder, ".evie")).exists()).toBe(false)
  expect(await realpath(join(folder, ".evie")).catch(() => "none")).toBe("none")
})

test("names that differ only in their spacing or their capitals are one tab", async () => {
  const { call, put, tabs } = await start()
  await put(".evie/dashboards/health/index.html")
  await call({ name: "My Health", path: ".evie/dashboards/health/index.html" })

  expect(await call({ name: " my   health ", path: ".evie/dashboards/health/index.html" })).toStartWith('Changed the tab "my health" of this workspace.')
  expect((await tabs()).map((tab) => tab.name)).toEqual(["my health"])
})

test("a settings file that cannot be read as settings is left as it is", async () => {
  const { call, put, settingsFile } = await start()
  await put(".evie/dashboards/health/index.html")
  await writeFile(settingsFile, "{ not json")

  const said = await call({ name: "Health", path: ".evie/dashboards/health/index.html" })
  expect(said).toStartWith(`Not done: ${settingsFile} is not valid JSON`)
  expect(said).toEndWith(". The settings file was left as it is. Tell the owner, who can fix it.")
  expect(await readFile(settingsFile, "utf8")).toBe("{ not json")
})

test("a settings file that is a link is not written through", async () => {
  const { call, put, folder, settingsFile } = await start()
  await put(".evie/dashboards/health/index.html")
  await writeFile(join(folder, "shared.json"), "{}\n")
  await symlink(join(folder, "shared.json"), settingsFile)

  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html" })).toBe(
    "Not done: This project's settings file, .evie/evie.json, is a link, which evie does not write through. The settings file was left as it is. Tell the owner, who can fix it.",
  )
  expect(await readFile(join(folder, "shared.json"), "utf8")).toBe("{}\n")
})

test("a tab that is changed keeps what else its entry holds, such as the id that is its address", async () => {
  const { call, put, settingsFile, settings, tabs } = await start()
  await put(".evie/dashboards/health/index.html")
  await put(".evie/dashboards/health/v2.html")
  await writeFile(settingsFile, JSON.stringify({ dashboards: [{ id: "hq", name: "Health", path: "dashboards/health/index.html", note: "mine" }] }))

  await call({ name: "Health", path: ".evie/dashboards/health/v2.html" })
  expect((await settings()).dashboards).toEqual([{ id: "hq", name: "Health", path: "dashboards/health/v2.html", note: "mine" }])
  expect(await tabs()).toEqual([{ id: "hq", name: "Health", kind: "static", path: "dashboards/health/v2.html" }])

  // From a page to an app: the page's path goes, and the id stays.
  await call({ name: "Health", url: "http://localhost:8931" })
  expect((await settings()).dashboards).toEqual([{ id: "hq", name: "Health", url: "http://localhost:8931", note: "mine" }])
})

test("tabs added at the same time are all kept", async () => {
  const { callAtOnce, put, tabs } = await start()
  for (const name of ["a", "b", "c", "d"]) await put(`.evie/dashboards/${name}/index.html`)

  const said = await callAtOnce(["a", "b", "c", "d"].map((name) => ({ name, path: `.evie/dashboards/${name}/index.html` })))

  expect(said.every((each) => each.startsWith("Added the tab"))).toBe(true)
  expect((await tabs()).map((tab) => tab.name).toSorted()).toEqual(["a", "b", "c", "d"])
})

test("in a project the owner has not trusted, the tab is written and the model is told it is not shown yet", async () => {
  const { call, put, tabs } = await start({ trusted: false })
  await put(".evie/dashboards/health/index.html")

  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html" })).toBe(
    'Added the tab "Health" to this workspace. It shows .evie/dashboards/health/index.html as the file is each time the tab is opened, ' +
      "so to change what the owner sees, change the file. This project's settings are not trusted yet, so the owner does not see its tabs: " +
      "tell them, and that they can trust the project in evie's settings.",
  )
  expect((await tabs()).map((tab) => tab.name)).toEqual(["Health"])
})

test("in a session with no project there is no workspace to give a dashboard", async () => {
  const { run, call } = await start()
  const general = await run.evie.send({ type: "open_session" })

  expect(await call({ name: "Health", path: ".evie/dashboards/health/index.html" }, general.session)).toBe(
    "Not done: a dashboard belongs to a workspace, and this session has no project. Work in a project's session to give it one.",
  )
})
