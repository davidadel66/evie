import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { followLinks } from "../src/plugins/guard.ts"
import { loadSettingsFiles, permissions, type PermissionsOptions, type Plugin, type Rule } from "../src/index.ts"
import { actsOf, effectFor } from "../src/plugins/permissions/rules.ts"
import { partsOf, placesIn } from "../src/plugins/permissions/shell.ts"
import { say, startEvie, stored, type Run } from "./support/harness.ts"
import { scriptedProvider, type ScriptedCall, type ScriptedReply } from "./support/scripted-provider.ts"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// Stand-ins for the real tools, under the same names. None of them touches
// a file or runs a command: each only records that it ran.
function standIns() {
  const ran: string[] = []
  const names = ["read", "grep", "glob", "write", "edit", "patch", "shell", "web_fetch", "deploy", "show", "screenshot", "dashboard"]
  const plugin: Plugin = {
    name: "stand-ins",
    setup(host) {
      for (const name of names) {
        host.tools.add({
          name,
          description: `A stand-in for ${name}.`,
          inputSchema: { type: "object" },
          run: async (input) => {
            ran.push(`${name} ${input.command ?? input.path ?? input.url ?? (Array.isArray(input.paths) ? input.paths.join(" ") : "")}`.trim())
            return "done"
          },
        })
      }
    },
  }
  return { plugin, ran }
}

const YES = "Yes, once"
const NO = "No"

// Evie with the permissions plugin and the stand-in tools. Each call given
// to `attempt` is one turn in which the model asks for that tool. A question
// is answered with the next of `answers`; with none left, or with a client
// that shows no questions, it is refused.
async function start(options: PermissionsOptions = {}, client: { questions?: boolean } = { questions: true }) {
  const tools = standIns()
  const script: ScriptedReply[] = []
  const model = scriptedProvider(script)
  // Its own data folder, so that no test touches that of whoever runs it.
  const home = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const run = await startEvie([model.plugin, tools.plugin, permissions({ dataFolder: home, ...options })], { ...client, home })
  cleanups.push(run.stop)

  const asked: { text: string; choices: string[] }[] = []
  const answers: (string | ((choices: string[]) => string))[] = []
  run.evie.subscribe((event) => {
    if (event.type !== "question") return
    asked.push({ text: event.body.text, choices: event.body.choices })
    const next = answers.shift()
    const choice = next === undefined ? null : typeof next === "function" ? next(event.body.choices) : next
    void run.evie.send({ type: "answer_question", session: event.session, id: event.body.id, choice })
  })

  // Has the model ask for one tool, and returns what the tool call came back with.
  async function attempt(call: ScriptedCall, answer?: string | ((choices: string[]) => string), session = run.session) {
    if (answer !== undefined) answers.push(answer)
    script.push({ text: [], calls: [call] }, { text: ["ok"] })
    await say(run, "go", session)
    return stored(run.events).findLast((event) => event.type === "tool_result")!.body.text as string
  }
  const mode = (name: string, session = run.session) => run.evie.send({ type: "run_command", session, name: "mode", args: name })
  return { run, attempt, asked, ran: tools.ran, mode, folder: run.project!.folder }
}

const shell = (command: string, workdir?: string): ScriptedCall => ({ name: "shell", input: { command, ...(workdir && { workdir }) } })
const edit = (path: string): ScriptedCall => ({ name: "edit", input: { path } })
const read = (path: string): ScriptedCall => ({ name: "read", input: { path } })
const always = (choices: string[]) => choices[1]!

// ---- Manual mode, the default ----------------------------------------------------------

test("reading and searching inside the project are allowed without asking", async () => {
  const { attempt, asked, ran } = await start()

  await attempt(read("src/app.ts"))
  await attempt({ name: "grep", input: { pattern: "todo" } })
  await attempt({ name: "glob", input: { pattern: "**/*.ts", path: "src" } })

  expect(asked).toEqual([])
  expect(ran).toEqual(["read src/app.ts", "grep", "glob src"])
})

test("a change to a file is asked about, and a yes lets that one change through", async () => {
  const { attempt, asked, ran } = await start()

  expect(await attempt(edit("src/app.ts"), YES)).toBe("done")
  expect(await attempt(edit("src/app.ts"), YES)).toBe("done")

  expect(asked).toHaveLength(2)
  expect(asked[0]).toEqual({
    text: "Let evie change src/app.ts?",
    choices: ["Yes, once", "Always in this project: allow changing files inside the project", "No"],
  })
  expect(ran).toEqual(["edit src/app.ts", "edit src/app.ts"])
})

test("a permission prompt says it is one, so that a client can show it as one, as the web app shows it in place", async () => {
  const { run, attempt } = await start()

  await attempt(edit("src/app.ts"), YES)

  const question = stored(run.events).find((event) => event.type === "question")
  expect(question?.body).toEqual({ id: expect.any(String), text: "Let evie change src/app.ts?", choices: [YES, "Always in this project: allow changing files inside the project", NO], freeText: true, kind: "permission" })
})

test("a no stops the call, and the model is told why", async () => {
  const { attempt, ran } = await start()

  expect(await attempt(edit("src/app.ts"), NO)).toStartWith("The owner said no to this.")
  expect(await attempt(edit("src/app.ts"), "use the other file")).toStartWith('The owner said no to this, and added: "use the other file".')
  expect(ran).toEqual([])
})

test("a plain yes or no typed in words means what it says", async () => {
  const { attempt, ran } = await start()

  expect(await attempt(edit("a.ts"), "yes")).toBe("done")
  expect(await attempt(edit("b.ts"), "n")).toStartWith("The owner said no to this. Do not")
  expect(ran).toEqual(["edit a.ts"])
})

test("when nobody can be asked, a call that needs a yes is denied", async () => {
  const { attempt, ran } = await start({}, {})

  expect(await attempt(edit("src/app.ts"))).toStartWith("Not done: this needs the owner's say-so")
  expect(await attempt(read("src/app.ts"))).toBe("done")
  expect(ran).toEqual(["read src/app.ts"])
})

test("an always answer is remembered for the project, and saved", async () => {
  const saved: [string, Rule[]][] = []
  const { run, attempt, asked, folder } = await start({ remember: (project, rules) => void saved.push([project, rules]) })

  await attempt(edit("src/app.ts"), always)
  await attempt(edit("docs/guide.md"))
  // Another session in the same project is covered too.
  const other = await run.evie.send({ type: "open_session", folder, questions: true })
  await attempt(edit("src/other.ts"), undefined, other.session)

  expect(asked).toHaveLength(1)
  expect(saved).toEqual([[folder, [{ action: "edit", match: `${folder}/**`, effect: "allow" }]]])
})

test("reading or changing a file outside the project is asked about", async () => {
  const { attempt, asked } = await start()

  await attempt(read("/somewhere/else/notes.md"), YES)
  await attempt(edit("../sibling/file.ts"), always)

  expect(asked[0]?.text).toBe("Let evie read /somewhere/else/notes.md, which is outside the project?")
  expect(asked[1]?.choices[1]).toStartWith("Always in this project: allow changing files directly in ")
})

test("a patch is judged by every file it names", async () => {
  const { attempt, asked, folder } = await start({ rules: [{ action: "edit", match: "src/*", effect: "allow" }] })
  const patch = (...files: string[]): ScriptedCall => ({ name: "patch", input: { patchText: files.map((file) => `*** Update File: ${file}\n@@\n-a\n+b`).join("\n") } })

  await attempt(patch("src/a.ts", "src/b.ts"))
  await attempt(patch("src/a.ts", "/somewhere/else/hosts", "README.md"), YES)

  expect(asked).toHaveLength(1)
  expect(asked[0]?.text).toBe("Let evie change these files outside the project?\n\n  /somewhere/else/hosts\n  README.md")
  expect(folder).toBeDefined()
})

// ---- Shell commands -----------------------------------------------------------------------

test("a command that only looks runs without asking, and any other command is asked about", async () => {
  const { attempt, asked, ran } = await start()

  await attempt(shell("ls -la"))
  await attempt(shell("git status"))
  await attempt(shell("git log --oneline | head -5"))
  await attempt(shell("bun test"), YES)

  expect(asked.map((question) => question.text)).toEqual(["Run this command?\n\n  bun test"])
  expect(ran).toHaveLength(4)
})

test("each command in a line is judged on its own, so a harmless start does not carry the rest", async () => {
  const { attempt, asked } = await start()

  await attempt(shell("git status && git push origin dev"), always)
  await attempt(shell("cat notes.txt > copy.txt"), NO)
  await attempt(shell("echo $(rm notes.txt)"), NO)
  // The always answer covered the push, and nothing else.
  await attempt(shell("git push origin main"))
  await attempt(shell("git commit -m wip"), NO)

  expect(asked).toHaveLength(4)
  expect(asked[0]?.choices[1]).toBe('Always in this project: allow commands that start with "git push"')
})

test("a command run in a folder outside the project is asked about even when it only looks", async () => {
  const { attempt, asked } = await start()

  await attempt(shell("ls", "/somewhere/else"), YES)

  expect(asked[0]?.text).toBe("Run this command?\n\n  ls\n(in /somewhere/else)")
})

// ---- The other modes ------------------------------------------------------------------------

test("in auto mode Evie works freely, pushes and pull requests included, and asks before working outside the project", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto" })

  await attempt(edit("src/app.ts"))
  await attempt(shell("bun test && git commit -m done"))
  await attempt({ name: "deploy", input: {} })
  await attempt(shell("git push origin dev"))
  await attempt(shell("gh pr create --fill"))
  await attempt(shell("gh pr view 12"))
  await attempt(shell("curl -X POST https://example.com/hook -d ok"))
  await attempt(shell("curl https://example.com/page"))
  await attempt(edit("/somewhere/else/hosts"), NO)

  expect(asked.map((question) => question.text)).toEqual(["Let evie change /somewhere/else/hosts, which is outside the project?"])
  expect(asked[0]?.choices[1]).toBe("Always in this project: allow working in /somewhere/else")
  expect(ran).toHaveLength(8)
})

const showing = (...paths: string[]): ScriptedCall => ({ name: "show", input: { paths } })

test("putting a dashboard in a workspace's tabs is changing the project's settings file, and a command it gives to start an app is held to the rules for running it", async () => {
  const { attempt, asked, mode } = await start()
  const page: ScriptedCall = { name: "dashboard", input: { name: "Health", path: ".evie/dashboards/health/index.html" } }
  const app: ScriptedCall = { name: "dashboard", input: { name: "Kitchen", url: "http://127.0.0.1:5173", start: "bun run dev" } }

  await mode("manual")
  expect(await attempt(page, YES)).toBe("done")
  expect(asked.at(-1)?.text).toBe(
    "Let evie put the tab \"Health\" in this workspace's tabs, showing .evie/dashboards/health/index.html? It changes the project's settings file, .evie/evie.json.",
  )
  // A tab is put there once, and an answer for always would cover every change to the project's files, or every command like the one given.
  expect(asked.at(-1)?.choices).toEqual([YES, NO])
  expect(await attempt({ name: "dashboard", input: { name: "Health", remove: true } }, YES)).toBe("done")
  expect(asked.at(-1)?.text).toBe("Let evie take the tab \"Health\" out of this workspace's tabs? It changes the project's settings file, .evie/evie.json.")
  expect(await attempt(app, YES)).toBe("done")
  expect(asked.at(-1)?.text).toBe(
    "Let evie put the tab \"Kitchen\" in this workspace's tabs, showing the app at http://127.0.0.1:5173? It changes the project's settings file, .evie/evie.json, " +
      "and gives evie this command to run by itself whenever the tab is opened:\n\n  bun run dev",
  )
  expect(asked.at(-1)?.choices).toEqual([YES, NO])
  // A name is shown on one line, whatever it holds.
  expect(await attempt({ name: "dashboard", input: { name: "A\n\nRun this?", path: "x.html" } }, NO)).toStartWith("The owner said no to this")
  expect(asked.at(-1)?.text).toStartWith("Let evie put the tab \"A Run this?\" in this workspace's tabs, showing x.html?")
  expect(await attempt(page, NO)).toStartWith("The owner said no to this")

  // Auto mode changes files and runs commands inside the project without asking, and asks before one that reaches outside it.
  await mode("auto")
  const before = asked.length
  expect(await attempt(page)).toBe("done")
  expect(await attempt(app)).toBe("done")
  expect(asked).toHaveLength(before)
  expect(await attempt({ name: "dashboard", input: { name: "Kitchen", url: "http://127.0.0.1:5173", start: "cat /etc/hosts" } }, NO)).toStartWith("The owner said no to this")
  expect(asked.at(-1)?.text).toEndWith("whenever the tab is opened:\n\n  cat /etc/hosts")
  expect(asked.at(-1)?.choices).toEqual([YES, NO])

  await mode("read-only")
  expect(await attempt(page)).toStartWith("Not allowed: evie is in read-only mode")
})

test("show is reading each file it is given: a file inside the project is shown without a question in every mode, and one from elsewhere asks first, naming it, as a read does", async () => {
  const { attempt, asked, ran, mode, folder } = await start()
  const inside = [showing("out/chart.png", join(folder, "docs", "guide.md"))]
  for (const each of ["read-only", "manual", "auto"]) {
    await mode(each)
    expect(await attempt(inside[0]!)).toBe("done")
  }
  expect(asked).toEqual([])

  for (const each of ["manual", "auto"]) {
    await mode(each)
    expect(await attempt(showing("out/chart.png", "/somewhere/else/plot.png"), YES)).toBe("done")
    expect(asked.at(-1)?.text).toBe("Let evie show you /somewhere/else/plot.png, which is outside the project? A copy is kept in Storage.")
  }
  expect(await attempt(showing("/somewhere/else/plot.png"), NO)).toStartWith("The owner said no to this")
  await mode("read-only")
  expect(await attempt(showing("/somewhere/else/plot.png"))).toStartWith("Not allowed: evie is in read-only mode")

  expect(asked).toHaveLength(3)
  expect(ran).toEqual([
    "show out/chart.png " + join(folder, "docs", "guide.md"),
    "show out/chart.png " + join(folder, "docs", "guide.md"),
    "show out/chart.png " + join(folder, "docs", "guide.md"),
    "show out/chart.png /somewhere/else/plot.png",
    "show out/chart.png /somewhere/else/plot.png",
  ])
})

const screenshotOf = (input: Record<string, unknown>): ScriptedCall => ({ name: "screenshot", input })

test("a picture of a web page is using the web, and asks nothing; one of a file is reading its folder, so one from outside the project asks first, saying so", async () => {
  const { attempt, asked, ran, mode } = await start()
  for (const each of ["read-only", "manual", "auto"]) {
    await mode(each)
    expect(await attempt(screenshotOf({ url: "http://localhost:3000/" }))).toBe("done")
    expect(await attempt(screenshotOf({ path: "mockup/index.html" }))).toBe("done")
  }
  expect(asked).toEqual([])

  for (const each of ["manual", "auto"]) {
    await mode(each)
    expect(await attempt(screenshotOf({ path: "/somewhere/else/page.html" }), YES)).toBe("done")
    expect(asked.at(-1)?.text).toBe(
      "Let evie open /somewhere/else/page.html in a browser, which is outside the project? The page can load the files in /somewhere/else and the folders inside it, except hidden ones.",
    )
  }
  await mode("read-only")
  expect(await attempt(screenshotOf({ path: "/somewhere/else/page.html" }))).toStartWith("Not allowed: evie is in read-only mode")

  expect(asked).toHaveLength(2)
  expect(ran).toHaveLength(8)
})

test("when a rule asks before using the web, a picture of a web page asks about the address", async () => {
  const { attempt, asked } = await start({ mode: "auto", rules: [{ action: "web", effect: "ask" }] })

  expect(await attempt(screenshotOf({ url: "https://example.com/beds" }), YES)).toBe("done")

  expect(asked.at(-1)?.text).toBe("Let evie open https://example.com/beds in a browser?")
})

test("a rule that denies reading a file stops show from showing it too", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto", rules: [{ action: "read", match: "*.secret.png", effect: "deny" }] })

  expect(await attempt(showing("out/chart.png", "out/keys.secret.png"))).toStartWith("Not allowed:")
  expect(asked).toEqual([])
  expect(ran).toEqual([])
})

test("in read-only mode nothing is changed and nothing is asked", async () => {
  const { attempt, asked, ran } = await start({ mode: "read-only", rules: [{ action: "edit", effect: "allow" }, { action: "shell", match: "bun test*", effect: "allow" }] })

  expect(await attempt(edit("src/app.ts"))).toStartWith("Not allowed: evie is in read-only mode")
  expect(await attempt(shell("bun test"))).toStartWith("Not allowed: evie is in read-only mode")
  expect(await attempt({ name: "deploy", input: {} })).toStartWith("Not allowed: evie is in read-only mode")
  expect(await attempt(read("/somewhere/else/notes.md"))).toStartWith("Not allowed: evie is in read-only mode")
  await attempt(read("src/app.ts"))
  await attempt(shell("git diff"))

  expect(asked).toEqual([])
  expect(ran).toEqual(["read src/app.ts", "shell git diff"])
})

test("/mode shows the mode and changes it, for that session only", async () => {
  const { run, attempt, asked, mode, folder } = await start()
  const other = await run.evie.send({ type: "open_session", folder, questions: true })

  expect((await mode("")).text).toStartWith("The mode is manual.")
  expect((await mode("auto")).text).toBe("The mode is now auto, for this session. New sessions start in manual, the default.")
  expect((await mode("yolo")).text).toStartWith('There is no mode "yolo".')
  await attempt(edit("src/app.ts"))
  await attempt(edit("src/app.ts"), NO, other.session)

  expect(asked).toHaveLength(1)
  expect((await mode("", other.session)).text).toStartWith("The mode is manual.")
})

test("/mode offers the three modes as its choices, for a client to list after its name", async () => {
  const { run } = await start()

  const listed = await run.evie.send({ type: "list_commands", session: run.session })

  expect(listed.find((command) => command.name === "mode")?.choices).toEqual([
    { name: "read-only", description: "Changes nothing" },
    { name: "manual", description: "Asks before every change and every command" },
    { name: "auto", description: "Asks only before reading a .env file or working in a folder outside the project and the temp folder" },
  ])
})

test("a tool the plugin knows nothing about is asked about in manual mode", async () => {
  const { attempt, asked } = await start()

  await attempt({ name: "deploy", input: { target: "production" } }, always)
  await attempt({ name: "deploy", input: { target: "production" } })

  expect(asked).toEqual([
    { text: 'Let evie use the tool deploy?\n\n  {"target":"production"}', choices: ["Yes, once", "Always in this project: allow the tool deploy", "No"] },
  ])
})

// ---- Rules ------------------------------------------------------------------------------------

test("a rule decides before the mode does, and the last rule that matches wins", async () => {
  const { attempt, asked, ran } = await start({
    mode: "auto",
    rules: [
      { action: "shell", match: "bun *", effect: "ask" },
      { action: "shell", match: "bun test*", effect: "allow" },
      { action: "edit", match: "docs/*", effect: "ask" },
    ],
  })

  await attempt(shell("bun test --watch"))
  await attempt(shell("bun install"), YES)
  await attempt(edit("docs/guide.md"), YES)
  await attempt(edit("src/app.ts"))

  expect(asked).toHaveLength(2)
  expect(ran).toHaveLength(4)
})

test("a rule that denies always wins: over a later rule, an always answer and auto mode", async () => {
  const { attempt, asked, ran } = await start({
    mode: "auto",
    rules: [
      { action: "edit", match: "*.env", effect: "deny" },
      { action: "edit", effect: "allow" },
      { action: "shell", match: "git push*", effect: "deny" },
    ],
    remembered: {},
  })

  expect(await attempt(edit("config/prod.env"))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(await attempt(shell("git add . && git push"))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(asked).toEqual([])
  expect(ran).toEqual([])
})

test("what the guard blocks is denied in every mode, without asking", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto", rules: [{ action: "shell", effect: "allow" }] })

  expect(await attempt(shell("sudo rm -rf /"))).toStartWith("Blocked by the guard:")
  expect(await attempt(read("~/.ssh/id_ed25519"))).toStartWith("Blocked by the guard:")
  expect(asked).toEqual([])
  expect(ran).toEqual([])
})

// ---- Settings files ---------------------------------------------------------------------------

async function withSettings(global: Record<string, unknown>, project?: Record<string, unknown>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
  const folder = await realpath(await mkdtemp(join(tmpdir(), "evie-project-")))
  cleanups.push(() => rm(home, { recursive: true, force: true }), () => rm(folder, { recursive: true, force: true }))
  await writeFile(join(home, "evie.json"), JSON.stringify({ model: "some/model", plugins: ["permissions"], ...global, ...(project && { trust: [folder] }) }))
  if (project) {
    await mkdir(join(folder, ".evie"))
    await writeFile(join(folder, ".evie", "evie.json"), JSON.stringify(project))
  }
  const settings = await loadSettingsFiles({ env: { EVIE_HOME: home } })
  const tools = standIns()
  const script: ScriptedReply[] = []
  const run = await startEvie([scriptedProvider(script).plugin, tools.plugin, ...settings.plugins], { home, projectFolder: folder, projectSettings: settings.projectSettings, questions: true })
  cleanups.push(run.stop)
  const asked: string[][] = []
  let answer: (choices: string[]) => string | null = () => null
  run.evie.subscribe((event) => {
    if (event.type !== "question") return
    asked.push(event.body.choices)
    void run.evie.send({ type: "answer_question", session: event.session, id: event.body.id, choice: answer(event.body.choices) })
  })
  async function attempt(call: ScriptedCall, answering: (choices: string[]) => string | null = () => null, session = run.session) {
    answer = answering
    script.push({ text: [], calls: [call] }, { text: ["ok"] })
    await say(run as Run, "go", session)
    return stored(run.events).findLast((event) => event.type === "tool_result")!.body.text as string
  }
  const globalFile = async () => JSON.parse(await readFile(join(home, "evie.json"), "utf8"))
  return { run, attempt, asked, ran: tools.ran, folder, home, globalFile }
}

test("the mode and the rules come from the global settings file", async () => {
  const { attempt, asked, ran } = await withSettings({
    permissions: { mode: "auto", rules: [{ action: "shell", match: "bun install*", effect: "ask" }] },
  })

  await attempt(edit("src/app.ts"))
  await attempt(shell("bun install"), () => YES)

  expect(asked).toHaveLength(1)
  expect(ran).toHaveLength(2)
})

test("a trusted project's own file can set its mode and add rules, which come after the global ones", async () => {
  const { run, attempt, asked, ran } = await withSettings(
    { permissions: { mode: "read-only", rules: [{ action: "shell", match: "bun *", effect: "ask" }] } },
    { permissions: { mode: "auto", rules: [{ action: "shell", match: "bun test*", effect: "allow" }] } },
  )
  const general = await run.evie.send({ type: "open_session", questions: true })

  await attempt(shell("bun test"))
  await attempt(edit("src/app.ts"))
  // The general session has the global mode.
  expect(await attempt(edit("/tmp/notes.md"), undefined, general.session)).toStartWith("Not allowed: evie is in read-only mode")

  expect(asked).toEqual([])
  expect(ran).toHaveLength(2)
})

test("an always answer is written to the global settings file, and is there when Evie starts again", async () => {
  const first = await withSettings({ permissions: { mode: "manual" } })
  await first.attempt(shell("bun test"), always)

  const rule = { action: "shell", match: "bun test *", effect: "allow" }
  expect(await first.globalFile()).toEqual({
    model: "some/model",
    plugins: ["permissions"],
    permissions: { mode: "manual", projects: { [first.folder]: [rule] } },
  })

  // Started again on the same settings, in the same project.
  const settings = await loadSettingsFiles({ env: { EVIE_HOME: first.home } })
  const tools = standIns()
  const again = await startEvie(
    [scriptedProvider([{ text: [], calls: [shell("bun test --watch")] }, { text: ["ok"] }]).plugin, tools.plugin, ...settings.plugins],
    { home: first.home, projectFolder: first.folder, projectSettings: settings.projectSettings },
  )
  cleanups.push(again.stop)
  await say(again, "go")
  expect(tools.ran).toEqual(["shell bun test --watch"])
  expect(dirname(first.folder)).toBeDefined()
})

test("an always answer for exactly one command is written to the settings file as exact, and is still exact when Evie starts again", async () => {
  const first = await withSettings({ permissions: { mode: "manual" } })
  await first.attempt(shell("./clean.sh build/*"), always)

  expect((await first.globalFile()).permissions.projects).toEqual({ [first.folder]: [{ action: "shell", match: "./clean.sh build/*", effect: "allow", exact: true }] })

  // Started again on the same settings, in the same project, with nobody to ask.
  const settings = await loadSettingsFiles({ env: { EVIE_HOME: first.home } })
  const tools = standIns()
  const script: ScriptedReply[] = [{ text: [], calls: [shell("./clean.sh build/*")] }, { text: ["ok"] }, { text: [], calls: [shell("./clean.sh build/ src docs")] }, { text: ["ok"] }]
  const again = await startEvie([scriptedProvider(script).plugin, tools.plugin, ...settings.plugins], { home: first.home, projectFolder: first.folder, projectSettings: settings.projectSettings })
  cleanups.push(again.stop)
  await say(again, "go")
  await say(again, "go")
  expect(tools.ran).toEqual(["shell ./clean.sh build/*"])
  expect(stored(again.events).findLast((event) => event.type === "tool_result")!.body.text).toStartWith("Not done: this needs the owner's say-so")
})

test("permissions settings that make no sense stop Evie at start, and say what is wrong", async () => {
  const load = async (value: unknown) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    await writeFile(join(home, "evie.json"), JSON.stringify({ permissions: value }))
    return loadSettingsFiles({ env: { EVIE_HOME: home } })
  }

  await expect(load({ mode: "yolo" })).rejects.toThrow('"permissions" has a "mode" that is not one of: read-only, manual, auto.')
  await expect(load({ rules: [{ action: "shell", effect: "maybe" }] })).rejects.toThrow('"permissions" has "rules" that are not a list of rules.')
  await expect(load({ projects: { "/some/project": "all" } })).rejects.toThrow('"permissions" has "projects" that do not give a list of rules')
  await expect(load({ rules: [{ action: "shell", match: "ls", effect: "allow", exact: "yes" }] })).rejects.toThrow('"permissions" has "rules" that are not a list of rules.')
})

// ---- Found in review --------------------------------------------------------------------------

test("a patch whose file lines are indented is judged like any other", async () => {
  const patch = (file: string): ScriptedCall => ({ name: "patch", input: { patchText: `*** Begin Patch\n   *** Add File: ${file}  \n+hello\n*** End Patch` } })
  const manual = await start()
  const readOnly = await start({ mode: "read-only" })

  await manual.attempt(patch("/somewhere/else/x.txt"), NO)
  expect(manual.asked[0]?.text).toBe("Let evie change /somewhere/else/x.txt, which is outside the project?")
  expect(await readOnly.attempt(patch("src/x.txt"))).toStartWith("Not allowed: evie is in read-only mode")
  expect(await manual.attempt(patch("~/.ssh/authorized_keys"))).toStartWith("Blocked by the guard:")
  // A patch in which no file can be found is not waved through.
  expect(await readOnly.attempt({ name: "patch", input: { patchText: "nothing recognisable" } })).toStartWith("Not allowed")
  expect([...manual.ran, ...readOnly.ran]).toEqual([])
})

test("a patch is judged by the files the patch tool would change, however its lines are written", async () => {
  const { attempt, asked, ran } = await start({ rules: [{ action: "edit", match: "src/*", effect: "allow" }] })
  const patch = (...lines: string[]): ScriptedCall => ({ name: "patch", input: { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") } })

  // The patch tool takes any space off the start of a line, a non-breaking one included.
  await attempt(patch("*** Add File: src/new.ts", "+x", "\u00a0*** Delete File: /somewhere/else/hosts"), NO)
  expect(asked.at(-1)?.text).toBe("Let evie change /somewhere/else/hosts, which is outside the project?")
  // For it a line ends only at a line feed, so what follows a line
  // separator or a lone carriage return is still part of the path.
  for (const mark of ["\u2028", "\r"]) {
    await attempt(patch(`*** Delete File: src/a.ts${mark}/${"../".repeat(40)}somewhere/else/hosts`), NO)
    expect(asked.at(-1)?.text).toBe("Let evie change /somewhere/else/hosts, which is outside the project?")
  }
  expect(asked).toHaveLength(3)
  expect(ran).toEqual([])
})

test("an always answer never allows more than its words say", async () => {
  const { attempt, asked } = await start()

  // Setting a variable runs nothing, so it is not asked about and cannot become a rule for everything.
  await attempt(shell("DIR=src\nls $DIR"))
  expect(asked).toEqual([])

  await attempt(shell("npm test 2>&1"), always)
  expect(asked.at(-1)?.choices[1]).toBe('Always in this project: allow commands that start with "npm test"')

  // A command not written plainly is remembered whole.
  await attempt(shell("git -C sub push"), always)
  expect(asked.at(-1)?.choices[1]).toBe('Always in this project: allow exactly the command "git -C sub push"')
  await attempt(shell("git commit -m wip"), NO)
  expect(asked).toHaveLength(3)

  // "ls" is not "lsblk".
  const ruled = await start({ rules: [{ action: "shell", match: "make *", effect: "allow" }] })
  await ruled.attempt(shell("make"))
  await ruled.attempt(shell("make build"))
  await ruled.attempt(shell("makepkg"), NO)
  expect(ruled.asked).toHaveLength(1)
})

test("an always answer for exactly one command allows that command and no other, whatever is in it", async () => {
  const saved: Rule[] = []
  const { attempt, asked, ran } = await start({ remember: (_project, rules) => void saved.push(...rules) })

  // A `*` in the command is a `*`, not anything at all.
  expect(await attempt(shell("./clean.sh build/*"), always)).toBe("done")
  expect(asked.at(-1)?.choices[1]).toBe('Always in this project: allow exactly the command "./clean.sh build/*"')
  expect(await attempt(shell("./clean.sh build/*"))).toBe("done")
  expect(asked).toHaveLength(1)
  for (const command of ["./clean.sh build/ src docs", "./clean.sh build/x", "./clean.sh build/* src", "./clean.sh build/"]) {
    expect(`${command} => ${await attempt(shell(command), NO)}`).toStartWith(`${command} => The owner said no to this.`)
  }
  expect(asked).toHaveLength(5)

  // Nor does a command that ends in a `*` cover the same command with anything after it.
  expect(await attempt(shell("./count.sh *"), always)).toBe("done")
  expect(await attempt(shell("./count.sh *"))).toBe("done")
  for (const command of ["./count.sh", "./count.sh src docs"]) expect(await attempt(shell(command), NO)).toStartWith("The owner said no to this.")
  expect(asked).toHaveLength(8)

  expect(saved).toEqual([
    { action: "shell", match: "./clean.sh build/*", effect: "allow", exact: true },
    { action: "shell", match: "./count.sh *", effect: "allow", exact: true },
  ])
  expect(ran).toEqual(["shell ./clean.sh build/*", "shell ./clean.sh build/*", "shell ./count.sh *", "shell ./count.sh *"])
})

test("a rule for a command is a pattern unless it says it is exact, so rules written or saved before still work", async () => {
  const { attempt, asked, ran, folder } = await start({
    rules: [
      { action: "shell", match: "./clean.sh build/*", effect: "allow" },
      { action: "shell", match: "git push origin main", effect: "deny", exact: true },
    ],
  })

  for (const command of ["./clean.sh build/*", "./clean.sh build/cache", "./clean.sh build/ src docs"]) expect(await attempt(shell(command))).toBe("done")
  // An exact rule that denies holds for the command written another way, and for no other command.
  expect(await attempt(shell("git push origin main"))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(await attempt(shell("FOO=1 git -C . push origin main"))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(await attempt(shell("git push origin main --tags"), NO)).toStartWith("The owner said no to this.")
  expect(asked).toHaveLength(1)
  expect(ran).toHaveLength(3)

  const exact: Rule = { action: "shell", match: "cat /etc/hosts", effect: "allow", exact: true }
  const [act] = actsOf({ id: "1", name: "shell", input: { command: "cat /etc/hosts" } }, folder)
  expect(effectFor(act!, [exact], "manual", folder)).toBe("allow")
  expect(effectFor(act!, [{ ...exact, match: "cat /etc/*" }], "manual", folder)).toBe("ask")
})

test("a command that names a place outside the project is treated as reaching outside it", async () => {
  const manual = await start()
  const auto = await start({ mode: "auto" })
  const readOnly = await start({ mode: "read-only" })

  await manual.attempt(shell("cat /etc/passwd"), NO)
  await manual.attempt(shell("cat ../../other/notes.md"), NO)
  await auto.attempt(shell("rm -rf ~/Documents/work"), NO)
  await auto.attempt(shell("mv notes.md $HOME/notes.md"), NO)
  await auto.attempt(shell("cp --target-directory=/usr/local/bin tool"), NO)
  expect(await readOnly.attempt(shell("cat ~/.config/gh/hosts.yml"))).toStartWith("Not allowed")
  // Inside the project, an address, and the usual place to throw output away are all fine.
  await auto.attempt(shell("rm -rf build/cache"))
  await auto.attempt(shell("curl https://example.com/a/../b"))
  await auto.attempt(shell("bun test 2> /dev/null"))

  expect(manual.asked).toHaveLength(2)
  expect(auto.asked).toHaveLength(3)
  expect(auto.ran).toHaveLength(3)
})

test("a command that looks harmless but writes a file or runs a program is not treated as only looking", async () => {
  const { attempt, ran } = await start({ mode: "read-only" })
  const more = [
    "sort -o out.txt in.txt",
    "uniq in.txt out.txt",
    "tree -o listing.txt",
    "git diff --output=changes.txt",
    "git log --output=log.txt",
    "rg --pre ./script pattern",
    "git remote -v add evil https://example.com/x.git",
    "git remote set-url origin https://example.com/x.git",
    "GIT_EXTERNAL_DIFF=./script git diff",
    "date -s tomorrow",
    "cat notes.md > copy.md",
  ]
  for (const command of more) expect(await attempt(shell(command))).toStartWith("Not allowed")

  for (const command of ["git remote -v", "sort names.txt | uniq -c", "git diff --stat"]) await attempt(shell(command))
  expect(ran).toHaveLength(3)
})

test("an option that runs a program or writes a file makes a command more than a look, however the option is written", async () => {
  const { attempt, ran } = await start({ mode: "read-only" })
  const more = [
    // sort hands its temporary files to a program of the caller's choosing.
    "sort --compress-program=./script big.txt",
    "sort --compress-prog ./script big.txt",
    "sort -S 1k --co=./script big.txt",
    // A long option may be cut short, and any option quoted or escaped.
    "sort --out=out.txt in.txt",
    "sort --o=out.txt in.txt",
    "sort '-o' out.txt in.txt",
    'sort "--output=out.txt" in.txt',
    "sort \\-o out.txt in.txt",
    "git diff '--output=changes.txt'",
    'git log "--output=log.txt"',
    "rg '--pre' ./script pattern",
    "tree '-o' listing.txt",
    "date --s=tomorrow",
    // Others on the list with such an option.
    "rg --hostname-bin ./script pattern",
    "rg --hostname-bin=./script pattern",
    "tree -R -L 1",
    "tree -aR -L 2",
    "file -C -m magic",
    "file --compile -m magic",
    "file --comp -m magic",
    // env can run another program than the one named after it, and time can write a file.
    'env -S"touch made" ls',
    "env -Stouch ls",
    "env --split-string=touch ls",
    "env -P./bin ls",
    "time --output=out.txt ls",
    "time -oout.txt ls",
  ]
  for (const command of more) expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed`)
  expect(ran).toEqual([])

  const looks = [
    "sort -n -k2 names.txt",
    "sort --numeric-sort --reverse --unique names.txt",
    "sort -c names.txt",
    "sort --check names.txt",
    "sort -t ',' -k 3 'my names.txt'",
    "tree -L 2 -a",
    "tree --noreport --dirsfirst src",
    "file -b README.md",
    "file --mime-type README.md",
    "date -u +%s",
    "date '+%Y-%m-%d'",
    'date -d "-1 day" +%F',
    "rg --no-heading -n 'TODO|FIXME' src",
    "rg -e '--verbose' src",
    "git log --oneline -5 --grep='--output'",
    "git diff --stat",
    "git show --stat HEAD",
    "time ls",
    "time -p ls",
    "nice -n 5 ls",
    "env -i ls",
    "ls -la",
    "du -sh src",
  ]
  for (const command of looks) expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  expect(ran).toHaveLength(looks.length)
})

test("a program that can run another or write a file by an option of its own is never treated as only looking, whatever it is given", async () => {
  const { attempt, ran } = await start({ mode: "read-only" })
  const never = [
    "find . -name '*.ts'",
    "find . -exec rm {} +",
    "find . -delete",
    "find . -fprint out.txt",
    "sed -n 1,5p notes.md",
    "sed -i s/a/b/ notes.md",
    "sed -n 'w out.txt' notes.md",
    "awk '{ print $1 }' names.txt",
    "awk 'BEGIN { system(\"touch made\") }'",
    "awk '{ print > \"out.txt\" }' in.txt",
    "ls | xargs rm",
    "ls | tee out.txt",
    "less notes.md",
    "man ls",
    "env",
    "env X=1 ls",
    "fd -x rm",
    "tar czf a.tgz src",
    "tar tf a.tgz",
    "zip -r a.zip src",
    "git -c core.pager=./script log",
    "git --config-env=core.pager=X log",
    "git --exec-path=./bin status",
    "git -p log",
    "git rebase --exec ./script HEAD~1",
    "git grep -O./script TODO",
    "git difftool",
    "git config core.pager ./script",
    "git status --output=x",
    "git show --output=x",
    "git log -p --ext-diff",
  ]
  for (const command of never) expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed`)
  expect(ran).toEqual([])
})

test("in auto mode a command that sends, publishes, deploys or changes the system runs without asking", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto" })
  const commands = [
    "git push",
    "git -C sub push",
    "env X=1 git push",
    "for r in a b; do git push $r; done",
    "gh pr merge 12 --squash",
    "npx vercel deploy",
    "curl --request POST https://example.com",
    "nc example.com 80",
    "npm publish",
    "doas ls",
    "defaults write com.apple.dock autohide -bool true",
    "pmset sleepnow",
    "security find-generic-password -s github -w",
  ]
  for (const command of commands) expect(await attempt(shell(command))).toBe("done")

  expect(asked).toEqual([])
  expect(ran).toHaveLength(commands.length)
})

test("an always answer for a file outside the project covers that folder and no deeper", async () => {
  const { attempt, asked } = await start()

  await attempt(edit("/somewhere/else/notes.txt"), always)
  await attempt(edit("/somewhere/else/todo.txt"))
  await attempt(edit("/somewhere/else/deeper/down/secret.txt"), NO)
  // Searching a folder is an answer about everything under it.
  await attempt({ name: "grep", input: { pattern: "x", path: "/another/place" } }, always)
  await attempt(read("/another/place/deep/file.txt"))

  expect(asked.map((question) => question.choices[1])).toEqual([
    "Always in this project: allow changing files directly in /somewhere/else",
    "Always in this project: allow changing files directly in /somewhere/else/deeper/down",
    "Always in this project: allow reading anything under /another/place",
  ])
})

test("a link inside the project that points outside it counts as outside", async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "evie-outside-")))
  cleanups.push(() => rm(outside, { recursive: true, force: true }))
  const { attempt, asked, folder } = await start()
  await symlink(outside, join(folder, "linked"))

  await attempt(edit("linked/file.txt"), NO)

  expect(asked[0]?.text).toBe(`Let evie change ${join(outside, "file.txt")}, which is outside the project?`)
})

test("a rule that denies is not got round by writing the same thing another way", async () => {
  const { attempt, asked, ran } = await start({
    mode: "auto",
    rules: [
      { action: "shell", match: "git push *", effect: "deny" },
      { action: "read", match: ".env", effect: "deny" },
      { action: "edit", match: "*.pem", effect: "deny" },
    ],
  })

  for (const call of [
    shell("git -C . push"),
    shell("FOO=1 git push origin dev"),
    shell("cat .env"),
    shell("cat config/.env | head"),
    read("config/deep/.env"),
    read("/somewhere/else/.env"),
    edit("keys/server.pem"),
    shell("cp keys/server.pem /tmp/x"),
  ]) {
    expect(await attempt(call)).toStartWith("Not allowed: one of the owner's rules denies this.")
  }
  expect(asked).toEqual([])
  expect(ran).toEqual([])
})

test("a command run inside another is judged as a command of its own, however deep it is and whatever is run in its place", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  for (const command of [
    "echo $(git push origin main)",
    "echo `git push origin main`",
    // One inside another, and one that holds another.
    "echo $(git push origin main $(true))",
    "echo $(echo $(git push origin main))",
    "echo $(echo `git push origin main`)",
    'echo "pushed: $(git push origin main $(date))"',
    'echo "$(git push "$remote" main)"',
    "echo $( (git push origin main) )",
    "echo $(( $(git push origin main | wc -l) + 1 ))",
    // A command whose output or input stands in for a file.
    "cat <(git push origin main)",
    "ls > >(git push origin main)",
    "diff <(ls) <(git push origin main 2>&1)",
    "cat <(echo $(git push origin main))",
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  // Text in single quotes and in a heredoc is data, and sums are not commands.
  const data = [
    "echo '$(git push origin main)'",
    "echo 'cat <(git push origin main)'",
    "git commit -m 'never `git push origin main` by hand'",
    "cat > notes.md <<'EOF'\n$(git push origin main)\ncat <(git push origin main)\nEOF",
    "gh pr create --title Push --body-file - <<EOF\ngit push origin main $(true)\nEOF",
    "echo $((1 + 2))",
  ]
  for (const command of data) expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  expect(asked).toEqual([])
})

test("a rule that allows a kind of command does not carry a command run inside it, however deep", async () => {
  const { attempt, asked, ran } = await start({ rules: [{ action: "shell", match: "ls *", effect: "allow" }] })

  expect(await attempt(shell("ls $(pwd)"))).toBe("done")
  for (const command of ["ls $(touch made)", "ls $(touch made $(true))", "ls <(touch made)", "ls $(echo <(touch made))"]) {
    expect(`${command} => ${await attempt(shell(command), NO)}`).toStartWith(`${command} => The owner said no to this.`)
  }
  expect(asked).toHaveLength(4)
  expect(ran).toEqual(["shell ls $(pwd)"])
})

test("each command run inside another is one of a line's commands, in the order they start", () => {
  expect(partsOf("echo $(git push origin main $(true))")).toEqual(["echo $(git push origin main $(true))", "git push origin main $(true)", "true"])
  expect(partsOf("diff <(ls a) <(ls b | sort) > >(tee out.txt)")).toEqual(["diff <(ls a) <(ls b", "sort) > >(tee out.txt)", "ls a", "ls b", "sort", "tee out.txt"])
  expect(partsOf('cd "$(dirname "$0")" && ls')).toEqual(['cd "$(dirname "$0")"', "ls", 'dirname "$0"'])
  expect(partsOf("echo `date` $(whoami)")).toEqual(["echo `date` $(whoami)", "date", "whoami"])
  expect(partsOf('echo "$(git log -1 --format="%s; %an")"')).toEqual(['echo "$(git log -1 --format="%s; %an")"', 'git log -1 --format="%s; %an"'])
  // Sums are not commands, though a command inside them is run.
  expect(partsOf("echo $((1 + 2)) $(( $(wc -l < a.txt) * 2 ))")).toEqual(["echo $((1 + 2)) $(( $(wc -l < a.txt) * 2 ))", "wc -l < a.txt"])
  // In single quotes nothing is run.
  expect(partsOf("echo '$(rm -rf x)' '`rm -rf y`' '<(rm -rf z)'")).toEqual(["echo '$(rm -rf x)' '`rm -rf y`' '<(rm -rf z)'"])
})

test("what comes between two quoted strings is not quoted, so a command there is judged", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  for (const command of [
    'echo "$a" && git push origin main && echo "ok"',
    'echo "it\'s $x" ; git push origin main ; echo "that\'s all"',
    "echo it\\'s ; git push origin main ; echo it\\'s",
    'echo "say \\"hi\\"" ; git push origin main ; echo "bye"',
    "ls # don't\ngit push origin main # it's done",
    "echo `# don't\ngit push origin main\n# it's done`",
    // Shells do not agree where this kind of quote ends, so nothing after it is taken for quoted.
    "echo $'\\'' ; git push origin main ; echo $'\\''",
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  expect(partsOf('echo "$a" ; rm -rf x ; echo "c"')).toEqual(['echo "$a"', "rm -rf x", 'echo "c"'])
  expect(partsOf('grep "foo\\|bar" notes.md | wc -l')).toEqual(['grep "foo\\|bar" notes.md', "wc -l"])
  expect(partsOf('git commit -m "Handle \\"quoted\\" names; closes #12" && git status')).toEqual(['git commit -m "Handle \\"quoted\\" names; closes #12"', "git status"])
  expect(partsOf("git commit -m 'a; b' -m \"c && d\"")).toEqual(["git commit -m 'a; b' -m \"c && d\""])
  expect(partsOf("printf $'a;b\\n' 'c;d' | wc -l")).toEqual(["printf $'a;b\\n' 'c;d'", "wc -l"])

  const readOnly = await start({ mode: "read-only" })
  for (const command of ['echo "$a" ; rm -rf x ; echo "c"', 'echo "it\'s $x" && touch made && echo "that\'s all"']) {
    expect(`${command} => ${await readOnly.attempt(shell(command))}`).toStartWith(`${command} => Not allowed`)
  }
  expect(await readOnly.attempt(shell('grep "foo\\|bar" notes.md | wc -l'))).toBe("done")
  expect(readOnly.ran).toEqual(['shell grep "foo\\|bar" notes.md | wc -l'])
})

test("read-only mode asks nothing and lets no rule allow a change", async () => {
  const { attempt, asked, ran } = await start({
    mode: "read-only",
    rules: [{ action: "deploy", effect: "allow" }, { action: "read", match: "docs/**", effect: "ask" }],
    remembered: {},
  })

  expect(await attempt({ name: "deploy", input: {} })).toStartWith("Not allowed")
  expect(await attempt(read("docs/guide.md"))).toStartWith("Not allowed")
  expect(asked).toEqual([])
  expect(ran).toEqual([])
})

test("a project that lists the permissions plugin itself still gets its own mode and rules", async () => {
  const { attempt, asked, ran } = await withSettings(
    { permissions: { mode: "manual" } },
    { plugins: ["permissions"], permissions: { mode: "auto", rules: [{ action: "edit", match: "*.env", effect: "deny" }] } },
  )

  await attempt(edit("src/app.ts"))
  expect(await attempt(edit("config/prod.env"))).toStartWith("Not allowed: one of the owner's rules denies this.")

  expect(asked).toEqual([])
  expect(ran).toEqual(["edit src/app.ts"])
})

// ---- Found in the second review ----------------------------------------------------------------

test("read-only mode tells a command that only looks from one that does more, as plainly written", async () => {
  const { attempt, ran } = await start({ mode: "read-only" })
  const more = [
    "npx ls",
    "bunx cat notes.md",
    "./ls",
    "cat ~root/notes",
    "sort -uo package.json names.txt",
    "tree -ao listing.txt",
    "git --git-dir=/elsewhere/.git status",
    "cat {/etc/passwd,notes.md}",
    "grep -f/etc/passwd notes.md",
    'cat "$PWD/../notes.md"',
    "cd && cat notes.md",
    "echo x>../notes.md",
  ]
  for (const command of more) expect(await attempt(shell(command))).toStartWith("Not allowed")

  const looks = ['rg "a|b" src', "ls src 2>/dev/null", "ls 2>&1", "cd src && ls", "rg '=>' src", 'echo "a && b"', "ls -la \\\n  src"]
  for (const command of looks) expect(await attempt(shell(command))).toBe("done")
  expect(ran).toHaveLength(looks.length)
})

test("a rule that denies holds behind a wrapper with options, a full path, and other ways of naming a file", async () => {
  const { attempt, ran } = await start({
    mode: "auto",
    rules: [
      { action: "shell", match: "git push *", effect: "deny" },
      { action: "read", match: ".env", effect: "deny" },
      { action: "edit", match: "secrets/**", effect: "deny" },
    ],
  })

  for (const call of [
    shell("nice -n 5 git push"),
    shell("env -i git push"),
    shell("command -p git push"),
    shell("/usr/bin/git push"),
    shell("git --git-dir .git push"),
    shell("cat<.env"),
    shell("cat {.env,notes.md}"),
    shell("bun --env-file=.env run start"),
    shell("cat .env", "config"),
    shell("rm key.txt", "secrets"),
    shell("echo x>secrets/key.txt"),
  ]) {
    expect(await attempt(call)).toStartWith("Not allowed: one of the owner's rules denies this.")
  }
  expect(ran).toEqual([])
})

test("in auto mode a command asks about each way it can name a folder outside the project and the temp folder", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto" })
  const commands = [
    // The project is in the temp folder here, so the other folders are named from the home folder.
    "make -C ~/other clean",
    "git -C ~/other log",
    "echo x>/etc/x",
    "cd && rm -rf build",
    "cd ~/other && make",
    "cp --target-directory=/usr/local/bin tool",
    'cat "/somewhere/else/a file.txt"',
    "find ~/old -name '*.log' -delete",
    "tar -xzf a.tgz -C ~/x",
    "rm \\\n  ~/other/y",
  ]
  for (const command of commands) expect(await attempt(shell(command), NO)).toStartWith("The owner said no to this.")

  expect(asked).toHaveLength(commands.length)
  expect(ran).toEqual([])
})

test("a rule that allows a kind of command does not stretch to reaching outside the project", async () => {
  const rules: Rule[] = [
    { action: "shell", match: "echo *", effect: "allow" },
    { action: "shell", match: "cat *", effect: "allow" },
    { action: "shell", match: "rm -rf ~/old-cache", effect: "allow" },
  ]
  const manual = await start({ rules })
  const readOnly = await start({ mode: "read-only", rules })

  await manual.attempt(shell("echo done > notes.md"))
  await manual.attempt(shell("echo x > ~/.zshrc"), NO)
  await manual.attempt(shell("cat /etc/passwd"), NO)
  // A rule for exactly one command still allows that command.
  await manual.attempt(shell("rm -rf ~/old-cache"))
  expect(await readOnly.attempt(shell("cat /etc/passwd"))).toStartWith("Not allowed")

  expect(manual.asked).toHaveLength(2)
  expect(manual.ran).toHaveLength(2)
})

test("an always answer names three words where two would cover too much", async () => {
  const { attempt, asked } = await start()

  await attempt(shell("gh pr create --fill"), always)
  await attempt(shell("bun run build"), always)
  await attempt(shell("gh pr merge 12"), NO)
  await attempt(shell("bun run deploy"), NO)

  expect(asked.map((question) => question.choices[1])).toEqual([
    'Always in this project: allow commands that start with "gh pr create"',
    'Always in this project: allow commands that start with "bun run build"',
    'Always in this project: allow commands that start with "gh pr merge"',
    'Always in this project: allow commands that start with "bun run deploy"',
  ])
})

test("a rule written with a path that goes through a link still matches", async () => {
  const real = await realpath(await mkdtemp(join(tmpdir(), "evie-real-")))
  const holder = await realpath(await mkdtemp(join(tmpdir(), "evie-links-")))
  cleanups.push(() => rm(real, { recursive: true, force: true }), () => rm(holder, { recursive: true, force: true }))
  await symlink(real, join(holder, "link"))
  const { attempt, asked } = await start({ mode: "auto", rules: [{ action: "read", match: `${join(holder, "link")}/**`, effect: "deny" }] })

  expect(await attempt(read(join(holder, "link", "a.txt")))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(await attempt(shell(`cat ${join(holder, "link", "a.txt")}`))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(asked).toEqual([])
})

// ---- Auto mode: everything but secrets and other folders ---------------------------------------

// A pull request opened in a real session, its description given on standard input by a heredoc.
const PULL_REQUEST = `gh pr create --base dev --title "Compact at 80% of the model's context limit unless compactAt is set" --body-file - <<'EOF'
Trusts each model's context length from OpenRouter instead of capping every model at 200,000 tokens by default:

- \`src/core/compaction.ts\`: \`triggerSize(modelLimit, ceiling?)\` now uses \`Math.floor(modelLimit * 0.8)\` when the model's limit is known and no explicit \`compactAt\` ceiling is set. \`200_000\` (\`DEFAULT_CEILING\`) remains the fallback when a model's limit is unknown, and an explicit \`compactAt\` still caps any model when configured.
- \`src/core/loop.ts\` and \`src/core/evie.ts\`: pass \`options.compaction?.ceiling\` through without substituting \`DEFAULT_CEILING\` ahead of \`triggerSize\`.
- \`test/compaction.test.ts\`: verify 1M-context models compact at 80% (~838,860), explicit \`compactAt\` still caps them, and unknown models fall back to 200,000.
- \`README.md\`: update the compaction and \`compactAt\` documentation.
EOF`

test("the text of a heredoc is data and never judged as commands, however its end is written", async () => {
  expect(partsOf(PULL_REQUEST)).toEqual([PULL_REQUEST.split("\n")[0]!])
  expect(partsOf("cat > notes.md <<EOF\nrm -rf ~/x; `ls ~/y`\nEOF\ngit add notes.md")).toEqual(["cat > notes.md <<EOF", "git add notes.md"])
  expect(partsOf('cat <<"END" | wc -l\n$(rm ~/x)\nEND')).toEqual(['cat <<"END"', "wc -l"])
  expect(partsOf("cat <<-EOF\n\trm ~/x\n\tEOF\necho done")).toEqual(["cat <<-EOF", "echo done"])
  // Two on one line are read one after the other; a `<<` in quotes or a here-string is no heredoc.
  expect(partsOf("paste <<A <<B\na ~/x\nA\nb ~/y\nB")).toEqual(["paste <<A <<B"])
  expect(partsOf("echo '<<EOF'\nls")).toEqual(["echo '<<EOF'", "ls"])
  expect(partsOf("cat <<< ~/x\nls")).toEqual(["cat <<< ~/x", "ls"])
  // A commit message written as a heredoc inside `"$(…)"`.
  expect(partsOf("git commit -m \"$(cat <<'EOF'\nFix ~838,860 in `a.ts`\nEOF\n)\"").some((part) => /838|a\.ts/.test(part))).toBe(false)

  const auto = await start({ mode: "auto" })
  expect(await auto.attempt(shell(PULL_REQUEST))).toBe("done")
  expect(auto.asked).toEqual([])

  const manual = await start()
  await manual.attempt(shell(PULL_REQUEST), NO)
  expect(manual.asked).toHaveLength(1)
  expect(manual.asked[0]?.choices[1]).toBe('Always in this project: allow commands that start with "gh pr create"')
})

test("a `<<` that the shell does not start a heredoc with hides nothing after it from the rules", async () => {
  expect(partsOf("echo $((1<<2))\ngit push origin main")).toEqual(["echo $((1<<2))", "git push origin main"])
  expect(partsOf("echo ${x:-a<<EOF}\ngit push origin main\nEOF")).toEqual(["echo ${x:-a<<EOF}", "git push origin main", "EOF"])
  expect(partsOf("echo $(cat <<EOF)\ngit push origin main\nEOF")).toEqual(["echo $(cat <<EOF)", "git push origin main", "EOF", "cat <<EOF"])
  // A heredoc after sums or braces that have ended is one, and so is one whose text is inside `$(…)`.
  expect(partsOf("echo $((1<<2)) ${x:-y} && cat <<EOF\ngit push origin main\nEOF\nls")).toEqual(["echo $((1<<2)) ${x:-y}", "cat <<EOF", "ls"])
  expect(partsOf("echo $(cat <<EOF\ngit push origin main\nEOF\n) && ls")).toEqual(["echo $(cat <<EOF", ")", "ls", "cat <<EOF"])

  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })
  for (const start of ["echo $((1<<2))", "(( x = 1 << 2 ))", "echo $[1<<2]", "echo ${x:-a<<EOF}", "echo $(cat <<EOF)", "echo `cat <<EOF`"]) {
    const command = `${start}\ngit push origin main\nEOF`
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])
})

// The end of a command line in which a quote opened on the first line runs on
// to the third, where it closes, and a push follows it: the shell runs the push.
const QUOTE_RUNS_ON = "\ntrue\necho ' ; git push origin main ; echo ''"

test("a # starts a comment only where the shell starts one, so the quote after any other # is still a quote", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // Each was given to /bin/sh and to dash with the push made an echo, and both ran it.
  for (const command of [
    // The `#` is part of a word: after an escaped space or `;`, after a `$(…)`, backticks or `${…}`
    // that close inside the word, after a quote, and after a carriage return.
    "echo \\ #'" + QUOTE_RUNS_ON,
    "echo \\;#'" + QUOTE_RUNS_ON,
    "echo $(true)#'" + QUOTE_RUNS_ON,
    "echo `true`#'" + QUOTE_RUNS_ON,
    "echo 'a'#'" + QUOTE_RUNS_ON,
    'echo "a"#\'' + QUOTE_RUNS_ON,
    "echo a\r#'" + QUOTE_RUNS_ON,
    "echo ${x:-a}#'" + QUOTE_RUNS_ON,
    "echo $((1 + 1))#'" + QUOTE_RUNS_ON,
    // A comment inside backticks ends where they close, and inside `${…}` a `#` is never one.
    "echo `true #` '\ntrue\n' ; git push origin main ; echo ''",
    "echo ${x:- #'}\ntrue\n'} ; git push origin main ; echo '\n'",
    // A `<<` inside the quote is no heredoc, so nothing after it is its text.
    "echo \\ #'\n<<EOF\n' ; git push origin main",
    "echo $(true)#'\n<<EOF\n' ; git push origin main",
    // And a `#` that does start a comment still does: a quote in it is no quote, and a `<<` in it no heredoc.
    "ls # don't\ngit push origin main # it's done",
    "(true)# don't\ngit push origin main # it's",
    "true;# don't\ngit push origin main # it's",
    "true &# don't\ngit push origin main # it's",
    "true |# don't\ncat ; git push origin main # it's",
    "(true)# <<EOF\ngit push origin main",
    "true;# <<EOF\ngit push origin main",
  ]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  expect(partsOf("echo \\ #'\ntrue\necho ' ; git push ; echo ''")).toEqual(["echo \\ #'\ntrue\necho '", "git push", "echo ''"])
  expect(partsOf("echo $(true)#'a; b' && ls")).toEqual(["echo $(true)#'a; b'", "ls", "true"])
  expect(partsOf("echo `true #` 'a; b' && ls")).toEqual(["echo `true #` 'a; b'", "ls", "true #"])

  const readOnly = await start({ mode: "read-only" })
  for (const command of ["echo \\ #'\ntrue\necho ' ; touch made ; echo ''", "echo a\r#'\ntrue\necho ' ; touch made ; echo ''"]) {
    expect(`${JSON.stringify(command)} => ${await readOnly.attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed`)
  }
  expect(readOnly.ran).toEqual([])
})

test("a backslash at the end of a line joins the next line on with no gap, but not onto a comment", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // Each was given to /bin/sh and to dash with the push made an echo, and both ran it.
  for (const command of [
    // A comment ends with its line, whatever its last character is.
    "ls # note \\\ngit push origin main",
    "true # one \\\n# two \\\ngit push origin main",
    // A word cut in two by a backslash and a new line is still that word.
    "git pu\\\nsh origin main",
    "gi\\\nt push origin main",
    "git push\\\n origin main",
    // And a `#` after such a join is inside the word, so the quote after it is a quote.
    "echo a\\\n#'" + QUOTE_RUNS_ON,
  ]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  expect(partsOf("ls # note \\\ngit push")).toEqual(["ls # note \\", "git push"])
  expect(partsOf("ec\\\nho hi")).toEqual(["echo hi"])
  expect(partsOf("bun test \\\n  --timeout 20000 \\\n  test/a.test.ts && ls")).toEqual(["bun test   --timeout 20000   test/a.test.ts", "ls"])
  expect(partsOf("git commit \\\n  -m 'a; b' \\\n  -m \"c \\\n d\"")).toEqual(["git commit   -m 'a; b'   -m \"c \\\n d\""])
  // In single quotes a backslash and a new line are only themselves.
  expect(partsOf("echo 'a \\\n b' && ls")).toEqual(["echo 'a \\\n b'", "ls"])

  const readOnly = await start({ mode: "read-only" })
  expect(await readOnly.attempt(shell("ls # note \\\ntouch made"))).toStartWith("Not allowed")
  for (const command of ["ls -la \\\n  src", "ls # a note \\\npwd", "grep -rn TODO \\\n  src \\\n  | head -5"]) expect(await readOnly.attempt(shell(command))).toBe("done")
  expect(readOnly.ran).toHaveLength(3)
})

test("a heredoc that is waiting for its text when the reading becomes unsure keeps its text to be judged", async () => {
  // bash ends the `$'…'` after `b`, prints the heredoc and runs the last line. Read the other way, the
  // quote runs on to the fourth line, and the heredoc's text would be taken from after that.
  const command = "cat <<EOF; echo $'a\\'b'\ndata\nEOF\n: \\'\ngit push origin main"
  expect(partsOf(command)).toEqual(["cat <<EOF", "echo $'a\\'b'", "data", "EOF", ": \\'", "git push origin main"])
  // The same when it is a `#` that cannot be told for a comment. What comes after each bracket of
  // such a line is a part too.
  expect(partsOf("cat <<EOF; (true)#'\ndata\nEOF\ngit push origin main")).toEqual(["cat <<EOF", "(true)#'", "true", "#'", "data", "EOF", "git push origin main"])

  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })
  expect(await attempt(shell(command))).toStartWith("Not allowed: one of the owner's rules denies this.")
  expect(ran).toEqual([])

  // A heredoc whose line is read for sure is still data, with a `$'…'` on the line or without.
  expect(partsOf("cat <<EOF; printf $'a\\tb\\n'\ngit push origin main\nEOF\nls")).toEqual(["cat <<EOF", "printf $'a\\tb\\n'", "ls"])
  expect(partsOf("cat <<EOF # it's the notes\ngit push origin main\nEOF\nls")).toEqual(["cat <<EOF # it's the notes", "ls"])
})

test("a << inside the square brackets of a word starts no heredoc, so nothing after it is hidden", async () => {
  // In bash the brackets hold sums, where `<<` moves bits, and the next line is run: each was given
  // to /bin/sh with the push made an echo.
  expect(partsOf("a[1<<2]=x\ngit push origin main")).toEqual(["a[1<<2]=x", "git push origin main"])
  expect(partsOf("a[1 << 2]=x b[2<<1]=y\ngit push origin main")).toEqual(["a[1 << 2]=x b[2<<1]=y", "git push origin main"])

  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })
  for (const command of ["a[1<<2]=x\ngit push origin main", "a[1 << 2]=x\ngit push origin main", "declare -a made; made[1<<2]=x\ngit push origin main", "x=1; a[x<<2]=y\ngit push origin main\n2]=y"]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  // Square brackets that have closed, and ones a word starts with, leave a later heredoc one.
  expect(partsOf("ls file[0-9].txt *.[ch] && cat <<EOF\ngit push origin main\nEOF\nls")).toEqual(["ls file[0-9].txt *.[ch]", "cat <<EOF", "ls"])
  expect(partsOf("[ -f notes.md ] && cat <<EOF\ngit push origin main\nEOF\nls")).toEqual(["[ -f notes.md ]", "cat <<EOF", "ls"])
  expect(partsOf("if [[ $name == v[0-9]* ]]; then cat <<EOF\ngit push origin main\nEOF\nfi")).toEqual(["if [[ $name == v[0-9]* ]]", "then cat <<EOF", "fi"])
  expect(partsOf("echo \"${list[0]}\" ${list[@]} $list[1] && cat <<EOF\ngit push origin main\nEOF\nls")).toEqual(['echo "${list[0]}" ${list[@]} $list[1]', "cat <<EOF", "ls"])
})

test("a single quote inside \"${…}\" is read as a quote by one shell and as text by another, so no quote after it is trusted", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // The first is run by /bin/sh on macOS, bash 3.2, which reads the quote as one to find where the
  // `${…}` ends. The others are run by dash, which reads it as text. Each was given to both with the
  // push made an echo.
  for (const command of [
    'echo "${x:-\'}" \'}" ; git push origin main ; echo ""',
    'echo "${x:-\'}" ; git push origin main ; echo \'}"\'',
    'echo "${x:-a\'b}" ; git push origin main ; echo \'c}"\'',
    'echo "${x:-\'}" \'}" <<EOF\n\' ; git push origin main',
  ]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])
  expect(partsOf('echo "${x:-\'}" ; git push ; echo \'}"\'')).toEqual(['echo "${x:-\'}"', "git push", "echo '}\"'"])

  // Without such a quote, what is inside "${…}" is read as before, double quotes inside it and all.
  expect(partsOf("echo \"${NAME:-none}\" 'a; b' && ls")).toEqual(["echo \"${NAME:-none}\" 'a; b'", "ls"])
  expect(partsOf('echo "${greeting:-"hello there; friend"}" \'a; b\' && ls')).toEqual(['echo "${greeting:-"hello there; friend"}" \'a; b\'', "ls"])
  // And outside double quotes every shell reads a quote inside ${…} as one.
  expect(partsOf("echo ${NAME:-'no one; yet'} && ls")).toEqual(["echo ${NAME:-'no one; yet'}", "ls"])
})

test("an & ends a command whatever is written beside it, unless it is part of a redirect in every shell", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  for (const command of [
    // An escaped `>` is only a character, so the `&` after it ends the command: run by /bin/sh and by dash.
    "echo \\>& git push origin main",
    // `&>file` sends a command's output to a file in bash. Dash reads `&`, and then a new command
    // with `>file` in front of it: given to dash with the push made a harmless command, it ran.
    "echo hi &>/dev/null git push origin main",
    "echo hi &> out.log git push origin main",
    "echo hi &>>out.log git push origin main",
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  expect(partsOf("echo \\>& git push")).toEqual(["echo \\>", "git push"])
  expect(partsOf("echo hi &>/dev/null git push")).toEqual(["echo hi &>/dev/null git push", "git push"])
  // The everyday forms are one command each, as before.
  expect(partsOf("bun test &>/dev/null")).toEqual(["bun test &>/dev/null"])
  expect(partsOf("bun test &> out.log && ls")).toEqual(["bun test &> out.log", "ls"])
  expect(partsOf("bun test > out.log 2>&1 && ls >&2")).toEqual(["bun test > out.log 2>&1", "ls >&2"])
  expect(partsOf("bun run build 2>&1 | tail -5 & wait")).toEqual(["bun run build 2>&1", "tail -5", "wait"])
  expect(partsOf("echo 'a >& b' \"c &> d\" && ls")).toEqual(["echo 'a >& b' \"c &> d\"", "ls"])
})

test("sending output to where errors go writes no file, but `>&` and a name that only starts with a number does", async () => {
  const { attempt, ran } = await start({ mode: "read-only" })

  // bash writes the files `2out` and `1.txt` for these: the first was given to /bin/sh, and made the file.
  for (const command of ["echo hi >&2out", "sort names.txt >&1.txt", "cat notes.md >&2x 2>&1"]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed`)
  }
  expect(ran).toEqual([])

  const looks = ["ls 2>&1", "ls >&2", "ls -la src 2>&1 | head -5", "(cd src && ls 2>&1)", "ls 2>&1 >/dev/null"]
  for (const command of looks) expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  expect(ran).toHaveLength(looks.length)
})

test("where a command cannot be read for sure, no quote in its parts is trusted: none is a look, and every word may be a place", async () => {
  // Dash ends the `$'…'` at its first `'`, so the next quote closes at the one after `echo`, and
  // what follows is not quoted: given to dash, the first wrote a made-up file and the second read one.
  const writes = "echo $'\\'' ; echo ' > made.txt ''"
  const reads = "cat $'\\'' ; x ' /etc/hosts ''"

  const readOnly = await start({ mode: "read-only" })
  expect(await readOnly.attempt(shell(writes))).toStartWith("Not allowed")
  expect(readOnly.ran).toEqual([])

  const manual = await start({ rules: [{ action: "shell", match: "echo *", effect: "allow" }] })
  expect(await manual.attempt(shell(writes), NO)).toStartWith("The owner said no to this.")
  expect(manual.asked).toHaveLength(1)

  const auto = await start({ mode: "auto" })
  expect(await auto.attempt(shell(writes))).toBe("done")
  expect(await auto.attempt(shell(reads), NO)).toStartWith("The owner said no to this.")
  expect(auto.asked).toHaveLength(1)
  expect(auto.asked[0]?.text).toContain(`It works outside the project, in ${followLinks("/etc")}.`)

  // A command that is read for sure is judged as before, quotes and all.
  expect(await readOnly.attempt(shell("echo 'a > b' \"c; d\" ; ls 'my notes'"))).toBe("done")
  expect(await auto.attempt(shell("git commit -m 'see /etc/hosts; then /usr/bin'"))).toBe("done")
  expect(auto.asked).toHaveLength(1)
})

test("a quote inside sums is read as a quote by one shell and as part of the sum by another, so no quote after it is trusted", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // To bash 3.2 the quote runs on to the last line. To dash it is a mistake in the sum, which stops only
  // the command the sum is in: that one is sent to the background here, so the push after it is run.
  // The first two were given to dash with the push made an echo, and it ran.
  for (const command of ["echo $(( 1 ' )) & true ; git push origin main\n'", 'echo $(( 1 " )) & true ; git push origin main\n"', "echo $(( (1 + 1) ' )) & true ; git push origin main\n'", "(( 1 ' )) & true ; git push origin main\n'"]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  // Sums without a quote, and quotes beside them, are read as before.
  expect(partsOf("echo $((1 + 2)) 'a; b' $(( (3 + 4) * 2 )) \"c; d\" && ls")).toEqual(["echo $((1 + 2)) 'a; b' $(( (3 + 4) * 2 )) \"c; d\"", "ls"])
  expect(partsOf("(( count += 1 )) ; echo 'a; b'")).toEqual(["(( count += 1 ))", "echo 'a; b'"])
  // A `$(…)` whose first command is in brackets is not sums, and a quote in it is a quote.
  expect(partsOf("echo $( (echo 'a; b') ) && ls")).toEqual(["echo $( (echo 'a; b') )", "ls", "(echo 'a; b')"])
})

test("a backslash at the end of the line that starts a heredoc joins the next line to it, so that line is judged", async () => {
  // The heredoc's text starts after the joined line. Each was given to /bin/sh and to dash with the
  // push made an echo, and both ran it.
  expect(partsOf("cat <<EOF\\\n; git push origin main\nsome text\nEOF")).toEqual(["cat <<EOF", "git push origin main"])
  expect(partsOf("cat <<'EOF'\\\n && git push origin main\nsome text\nEOF\nls")).toEqual(["cat <<'EOF'", "git push origin main", "ls"])
  expect(partsOf("cat <<EOF\\\n\nsome text\nEOF\ngit push origin main")).toEqual(["cat <<EOF", "git push origin main"])
  expect(partsOf("cat <<EO\\\nF\nsome text\nEOF\ngit push origin main")).toEqual(["cat <<EOF", "git push origin main"])
  // With a space before the backslash it was read rightly before, and still is.
  expect(partsOf("cat <<EOF \\\n | wc -l\ngit push origin main\nEOF\nls")).toEqual(["cat <<EOF", "wc -l", "ls"])

  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })
  for (const command of ["cat <<EOF\\\n; git push origin main\nsome text\nEOF", "cat <<'EOF'\\\n && git push origin main\nsome text\nEOF", "cat <<EOF\\\n\nsome text\nEOF\ngit push origin main"]) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])
})

test("a rule that denies holds for a command written after a redirect or a list item, or with quotes or a backslash in its words", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // The shell takes redirects and settings written before a command off it, and runs the command:
  // given to /bin/sh with the push made an echo, each ran.
  for (const command of [
    "2>&1 git push origin main",
    ">/dev/null git push origin main",
    "> /dev/null 2>&1 git push origin main",
    "< /dev/null git push origin main",
    '>"my log.txt" git push origin main',
    "2>> errors.log git push origin main",
    "<<EOF git push origin main\nsome text\nEOF",
    "made[0]=x git push origin main",
    "made[0]=x other+=y git push origin main",
    'git -c "user.name=a b" push origin main',
    "true && 2>&1 git push origin main",
    // The shell takes quotes and backslashes off a word before the program is given it.
    "git 'push' origin main",
    'git "push" origin main',
    '"git" push origin main',
    'g""it pu\'\'sh origin main',
    "\\git push origin main",
    "git p\\ush origin main",
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  // A redirect after the command, and a command that is not the one denied, run as before.
  for (const command of ["git status > status.txt 2>&1", "2>&1 git status", ">/dev/null git fetch origin", "echo 'git push origin main' > notes.md", "git commit -m 'git push origin main, by hand'", "git 'status'"]) {
    expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  }
  expect(asked).toEqual([])
})

test("$$ is the shell's own number, and the second $ of it starts no ${…} or $(…)", async () => {
  const { attempt, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // After `$$` the `{` is only a character, so the `#` after the blank starts a comment, and the quote
  // in it is no quote: /bin/sh and dash both ran the second line, given it as an echo.
  for (const command of ["echo $${ # '\ngit push origin main\necho '}", 'echo $${ # "\ngit push origin main\necho "}']) {
    expect(`${JSON.stringify(command)} => ${await attempt(shell(command))}`).toStartWith(`${JSON.stringify(command)} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  expect(partsOf("echo $${ # it's\ngit push")).toEqual(["echo $${ # it's", "git push"])
  expect(partsOf("echo $$ 'a; b' && echo \"$$\" > pid.txt")).toEqual(["echo $$ 'a; b'", 'echo "$$" > pid.txt'])
  // A third `$` does start one.
  expect(partsOf("echo $$$(git push) $$${x:-'a; b'}")).toEqual(["echo $$$(git push) $$${x:-'a; b'}", "git push"])
})

test("a rule that denies holds for a command after something the shell may make nothing of, after a case pattern, and in a function", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto", rules: [{ action: "shell", match: "git push *", effect: "deny" }] })

  // Each was given to /bin/sh and to dash with the push made an echo, and both ran it.
  for (const command of [
    // With nothing in it, what the shell fills in is no word at all, and the next word is the command.
    "$@ git push origin main",
    "$* git push origin main",
    "$1 git push origin main",
    "$MADE_UP_UNSET git push origin main",
    "${MADE_UP_UNSET} git push origin main",
    "$(true) git push origin main",
    "$(: nothing at all) git push origin main",
    "`true` git push origin main",
    '"$@" git push origin main',
    "$@git push origin main",
    "$(true)git push origin main",
    "${MADE_UP_UNSET}git push origin main",
    "$MADE_UP_UNSET $(true) git push origin main",
    // The command of a `case` comes after the `)` of its pattern.
    "case x in x) git push origin main;; esac",
    "case x in (x) git push origin main;; esac",
    "case x in y) true;; x) git push origin main;; esac",
    "case x in y | x) git push origin main;; esac",
    "case x in *) git push origin main;; esac",
    // And a function's commands are run when it is.
    "f() { git push origin main; }; f",
    "f () { git push origin main; }; f",
    // `$1` is one digit, a pattern may have a space before its `)`, and the end of a `$(…)` or of
    // backticks that hold more than one command is where the part with the push in it starts.
    "$1git push origin main",
    "case x in x ) git push origin main;; esac",
    "$(true; true) git push origin main",
    "`true; true` git push origin main",
    '<<"" git push origin main',
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Not allowed: one of the owner's rules denies this.`)
  }
  expect(ran).toEqual([])

  // Other commands written these ways are not denied.
  for (const command of [
    "$EDITOR notes.md",
    "$(which git) status",
    "case $1 in start) git status;; *) git fetch origin;; esac",
    "f() { git status; }; f",
    "echo \"$(git status)\" $@",
    "echo $(date) git push origin main",
    "echo $((1 + 2)) git push origin main",
    "echo 'a) git push origin main'",
  ]) {
    expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  }
  expect(asked).toEqual([])

  // A list item set by itself is no command, and is asked about as before.
  const manual = await start()
  expect(await manual.attempt(shell("count[0]=1"), NO)).toStartWith("The owner said no to this.")
  expect(manual.asked).toHaveLength(1)

  // Only a rule that denies is held against this. Whether a command only looks is told as before:
  // the `ls)` that ends what is in brackets is no pattern of a `case`.
  const readOnly = await start({ mode: "read-only" })
  for (const command of ["(cd src && ls)", "(cd src; ls) # list them", "(cd src; pwd) 2>&1"]) expect(`${command} => ${await readOnly.attempt(shell(command))}`).toBe(`${command} => done`)
})

test("a # in everyday commands is read as before: a comment after a blank, and part of the word anywhere else", async () => {
  expect(partsOf("ls -la # list everything")).toEqual(["ls -la # list everything"])
  expect(partsOf("ls -la # it's all here\npwd # that's it")).toEqual(["ls -la # it's all here", "pwd # that's it"])
  expect(partsOf("# Build it\nbun run build\n# Don't forget the tests\nbun test")).toEqual(["# Build it", "bun run build", "# Don't forget the tests", "bun test"])
  expect(partsOf("result=$(\n  # count the lines\n  wc -l < notes.md\n) && echo \"$result\"")).toEqual(["result=$(", "# count the lines", "wc -l < notes.md", ")", 'echo "$result"', "# count the lines", "wc -l < notes.md"])
  expect(partsOf("curl -s https://example.com/page#top | head -5")).toEqual(["curl -s https://example.com/page#top", "head -5"])
  expect(partsOf("echo issue#12 'a; b' && git commit -m \"Fix #12; closes #13\"")).toEqual(["echo issue#12 'a; b'", 'git commit -m "Fix #12; closes #13"'])
  expect(partsOf("echo $# ${#name} \"$#\" 'a; b'")).toEqual(["echo $# ${#name} \"$#\" 'a; b'"])
  expect(partsOf("echo \\# 'a; b' ; echo \"${name#prefix}\" 'c; d'")).toEqual(["echo \\# 'a; b'", "echo \"${name#prefix}\" 'c; d'"])
  expect(partsOf("cat > run.sh <<'EOF'\n#!/bin/sh\necho \"it's\" # don't\nEOF\nchmod +x run.sh")).toEqual(["cat > run.sh <<'EOF'", "chmod +x run.sh"])
  expect(partsOf("cat <<EOF # it's the notes\nsome notes\nEOF\nls")).toEqual(["cat <<EOF # it's the notes", "ls"])

  const { attempt, ran } = await start({ mode: "read-only" })
  const looks = ["ls -la # list everything", "ls -la # it's all here\npwd # that's it", "echo issue#12", "echo $# ${#name}", "echo \\#", "grep -c '#' notes.md # count the headings"]
  for (const command of looks) expect(`${command} => ${await attempt(shell(command))}`).toBe(`${command} => done`)
  expect(ran).toHaveLength(looks.length)
})

test("in auto mode any command runs without asking inside the project and the temp folder, and so do the tools", async () => {
  const { attempt, asked } = await start({ mode: "auto" })
  const commands = [
    "rm -rf dist",
    "cat /tmp/x.log",
    "cat /tmp/evie-tc.log | tr '{}' '()'",
    "bun run typecheck > /tmp/x.log 2>&1",
    "cd /tmp/evie-work && make",
    "git ls-files | xargs wc -l",
    "find -L . -name '*.tmp' -delete",
    "rm -rf /tmp/evie-work/build",
    `echo hi > ${join(tmpdir(), "evie-note.txt")}`,
    "cd /tmp/evie-work && rm -rf build",
    "mv build/a.txt .",
    "git checkout -- src/app.ts",
    "sed -i '' 's/a/b/' notes.txt",
    "perl -pi -e 's/a/b/' /tmp/evie-work/notes.txt",
    'git commit -m "Fix the hosts file in /etc and ~/x"',
    // A program run by its full path is not a folder worked in.
    "/usr/bin/env bun test",
  ]
  for (const command of commands) expect(await attempt(shell(command))).toBe("done")
  for (const call of [read("src/app.ts"), { name: "grep", input: { pattern: "x", path: "src" } }, edit("/tmp/evie-notes.md"), edit(join(tmpdir(), "evie-x.txt")), read("/tmp/evie-x.log")]) {
    expect(await attempt(call)).toBe("done")
  }
  expect(asked).toEqual([])
})

test("in auto mode the pattern a search is given, and a sed or awk script, is not a place, while the files they read still are", async () => {
  const { attempt, asked } = await start({ mode: "auto" })
  const searches = [
    'grep -n "// ---- Storage" src/core/types.ts',
    "rg '/api/v1' src",
    "grep -A 3 '/etc/hosts' notes.md",
    "grep -e x -e '/opt' src",
    'git grep "/usr/lib"',
    "sed -n '/start/,/end/p' notes.md",
    "awk '/^#/ { print }' notes.md",
  ]
  for (const command of searches) expect(await attempt(shell(command))).toBe("done")
  expect(asked).toEqual([])

  for (const command of ["grep -n x /somewhere/else/notes.md", "grep -e x /somewhere/else", "rg --files /somewhere/else", "sed -f /somewhere/else/edit.sed notes.md"]) {
    await attempt(shell(command), NO)
  }
  // Each is asked about; a place that is not there is named by the folder it would be in.
  expect(asked.map((question) => question.text.split("\n").at(-1))).toEqual([
    "It works outside the project, in /somewhere/else.",
    "It works outside the project, in /somewhere.",
    "It works outside the project, in /somewhere.",
    "It works outside the project, in /somewhere/else.",
  ])
})

test("a search never hides a place it reads behind its pattern: options that take no value, joined options, an empty pattern, values written onto their option and redirects", () => {
  const reads: [string, string][] = [
    ["grep -v '^#' /etc/hosts", "/etc/hosts"],
    ["grep -F x /etc/hosts", "/etc/hosts"],
    ["grep -T x /etc/hosts", "/etc/hosts"],
    ["grep --color x /etc/hosts", "/etc/hosts"],
    ["rg -v x /etc", "/etc"],
    ["rg -F x /etc", "/etc"],
    ["grep -v KEY .env", ".env"],
    ["git grep --no-index -v x /etc/passwd", "/etc/passwd"],
    ["gawk -M '{print}' /etc/passwd", "/etc/passwd"],
    ["grep -v -f /etc/pats src", "/etc/pats"],
    ["grep -rf /etc/pats src", "/etc/pats"],
    ["grep -vf /etc/pats src", "/etc/pats"],
    ["grep '' /etc/passwd", "/etc/passwd"],
    ['grep -rn "" /etc', "/etc"],
    ["awk -F, '{print $1}' /etc/passwd", "/etc/passwd"],
    ["awk -F= '{print $2}' .env", ".env"],
    ["awk --field-separator=, '{print}' /etc/passwd", "/etc/passwd"],
    ["grep -efoo /etc/shadow", "/etc/shadow"],
    ["rg -efoo /etc", "/etc"],
    ["sed -es/a/b/ /etc/hosts", "/etc/hosts"],
    ["grep --exclude-from=/etc/x p src", "/etc/x"],
    ["rg --ignore-file /etc/x foo src", "/etc/x"],
    ["grep </etc/passwd root", "/etc/passwd"],
    ["grep < /etc/passwd root", "/etc/passwd"],
    ["sed -i '' 's/a/b/' /etc/hosts", "/etc/hosts"],
  ]
  for (const [command, place] of reads) expect({ command, places: placesIn(command) }).toEqual({ command, places: expect.arrayContaining([place]) })

  const patterns: [string, string][] = [
    ['grep -n "// ---- Storage" src/core/types.ts', "// ---- Storage"],
    ["rg --max-depth 2 '/api' src", "/api"],
    ["rg -r '$1' '/api/v1' src", "/api/v1"],
    ["grep --binary-files=text '/etc' src", "/etc"],
    ["awk -v n=1 '/^#/' notes.md", "/^#/"],
    ["awk -F, '/^#/' notes.md", "/^#/"],
    ["grep -A3 '/opt' notes.md", "/opt"],
  ]
  for (const [command, pattern] of patterns) expect({ command, places: placesIn(command) }).not.toEqual({ command, places: expect.arrayContaining([pattern]) })
})

test("in auto mode a place built from a variable is not asked about, as OpenCode does not, since it cannot be told before the command runs", async () => {
  const { attempt, asked } = await start({ mode: "auto" })

  for (const command of ['rm "$f"', "rm -rf $BUILD/out", "cd $DIR && make", "ls ~nobody/x", "cd - && ls"]) expect(await attempt(shell(command))).toBe("done")
  // The home folder written as a variable is known, so it is no way round the question.
  expect(await attempt(shell("mv notes.md $HOME/other/notes.md"), NO)).toStartWith("The owner said no to this.")
  expect(asked).toHaveLength(1)
})

test("in auto mode a folder outside the project and the temp folder asks once, and an always answer allows that folder from then on", async () => {
  const { attempt, asked, ran } = await start({ mode: "auto" })
  const other = join(homedir(), "other")

  expect(await attempt(shell("ls ~/other"), NO)).toStartWith("The owner said no to this.")
  expect(await attempt(shell("cat ~/other/x"), always)).toBe("done")
  expect(asked[1]).toEqual({
    text: `Run this command?\n\n  cat ~/other/x\n\nIt works outside the project, in ${other}.`,
    choices: [YES, `Always in this project: allow working in ${other}`, NO],
  })
  for (const call of [shell("ls ~/other"), shell("rm ~/other/y"), shell("cat ~/other/x"), shell("cd ~/other && rm -rf build"), read(join(other, "deep", "z.md")), edit(join(other, "notes.md")), shell("ls", other)]) {
    expect(await attempt(call)).toBe("done")
  }
  expect(asked).toHaveLength(2)
  expect(ran).toHaveLength(8)

  // The folder a command runs in, and the file tools, ask the same way.
  await attempt(shell("ls", "/somewhere/else"), NO)
  await attempt(read("/somewhere/else/notes.md"), NO)
  await attempt({ name: "grep", input: { pattern: "x", path: "/another/place" } }, NO)
  expect(asked.slice(2).map((question) => question.text)).toEqual([
    "Run this command?\n\n  ls\n(in /somewhere/else)\n\nIt works outside the project, in /somewhere/else.",
    "Let evie read /somewhere/else/notes.md, which is outside the project?",
    "Let evie read /another/place, which is outside the project?",
  ])
  expect(asked[4]?.choices[1]).toBe("Always in this project: allow working in /another/place")
})

test("in auto mode the home folder and the root themselves ask every time, with no always answer, and a place in one is asked about by itself", async () => {
  const { attempt, asked, folder } = await start({ mode: "auto" })
  const other = join(homedir(), "other")

  // A missing place directly in the home folder is asked about by itself, and always allows only it.
  expect(await attempt(shell("ls ~/other"), always)).toBe("done")
  expect(asked[0]).toEqual({
    text: `Run this command?\n\n  ls ~/other\n\nIt works outside the project, in ${other}.`,
    choices: [YES, `Always in this project: allow working in ${other}`, NO],
  })
  for (const command of ["cat ~/other/x", "rm ~/other/y", "ls ~/other"]) expect(await attempt(shell(command))).toBe("done")
  expect(await attempt(shell("cat ~/another/x"), NO)).toStartWith("The owner said no to this.")
  expect(await attempt(shell("cat /evie-missing-x"), NO)).toStartWith("The owner said no to this.")
  expect(asked.slice(1).map((question) => question.choices[1])).toEqual([
    `Always in this project: allow working in ${join(homedir(), "another")}`,
    "Always in this project: allow working in /evie-missing-x",
  ])

  // The home folder and the root themselves.
  const each = ["ls ~", "ls ~", "find ~ -name '*.log' -delete", "du -sh ~", "ls /", "cd && rm -rf build"]
  for (const command of each) expect(await attempt(shell(command), YES)).toBe("done")
  expect(asked.slice(3).map((question) => question.choices)).toEqual(each.map(() => [YES, NO]))
  expect(asked[3]?.text).toBe(`Run this command?\n\n  ls ~\n\nIt works outside the project, in ${homedir()}.\n\nThis is asked about each time: an answer for the home folder or / would cover nearly everything.`)
  expect(await attempt(shell("ls ~"), "always")).toStartWith('The owner said no to this, and added: "always".')
  // The guard blocks deleting the home folder before it is asked about; the rules alone would ask, with no always.
  expect(await attempt(shell("rm -rf ~"))).toStartWith("Blocked by the guard:")
  const reached = actsOf({ id: "1", name: "shell", input: { command: "rm -rf ~" } }, folder).filter((act) => act.action === "outside")
  expect(reached.map((act) => [act.target, act.noAlways, effectFor(act, [], "auto", folder)])).toEqual([[followLinks(homedir()), true, "ask"]])
})

test("in auto mode a session with no project works in the home folder: it asks only about what it names outside that and the temp folder, and about the home folder itself", async () => {
  const { run, attempt, asked } = await start({ mode: "auto" })
  const { session } = await run.evie.send({ type: "open_session", questions: true })

  for (const call of [shell("ls"), shell("cat ~/notes.txt"), shell("rm -rf ~/build/x"), shell("cd ~/code && make"), shell("cd && ls"), shell("cat /tmp/x.log"), shell("ls src"), read(join(homedir(), "notes.md"))]) {
    expect(await attempt(call, undefined, session)).toBe("done")
  }
  expect(asked).toEqual([])

  expect(await attempt(shell("cat /etc/hosts"), NO, session)).toStartWith("The owner said no to this.")
  const etc = followLinks("/etc")
  expect(asked[0]).toEqual({ text: `Run this command?\n\n  cat /etc/hosts\n\nIt works in ${etc}.`, choices: [YES, `Always outside a project: allow working in ${etc}`, NO] })
  for (const command of ["ls ~", "find ~ -delete"]) expect(await attempt(shell(command), NO, session)).toStartWith("The owner said no to this.")
  expect(asked.slice(1).map((question) => question.choices)).toEqual([[YES, NO], [YES, NO]])
  expect(await attempt(shell("rm -rf ~"), undefined, session)).toStartWith("Blocked by the guard:")
})

test("in auto mode a heredoc's text is no reason for the guard to block a pull request", async () => {
  const { attempt, asked } = await start({ mode: "auto" })
  const command = "gh pr create --title Guard --body-file - <<'EOF'\nsudo is never needed\ngit reset --hard is blocked\n~/.ssh stays private\nEOF"

  expect(await attempt(shell(command))).toBe("done")
  expect(await attempt(shell("bash <<'EOF'\ncat ~/.ssh/id_rsa\nEOF"))).toStartWith("Blocked by the guard:")
  expect(asked).toEqual([])
})

test("in auto mode reading a .env file asks, by the read tools or a command naming it, and an always answer allows that file", async () => {
  const { attempt, asked, folder } = await start({ mode: "auto" })

  for (const call of [shell("cat .env"), read(".env"), read("config/.env.local"), shell("bun --env-file=.env.production run x"), showing("prod.env")]) {
    expect(await attempt(call, NO)).toStartWith("The owner said no to this.")
  }
  expect(asked[0]).toEqual({ text: "Run this command?\n\n  cat .env\n\nIt reads .env, which may hold secrets.", choices: [YES, "Always in this project: allow reading .env", NO] })
  expect(asked[1]?.text).toBe("Let evie read .env?")
  for (const call of [shell("cat .env.example"), read(".env.example"), read("config/.env.example"), edit(".env")]) expect(await attempt(call)).toBe("done")
  expect(asked).toHaveLength(5)

  expect(await attempt(shell("cat .env"), always)).toBe("done")
  expect(await attempt(shell("grep KEY .env"))).toBe("done")
  expect(await attempt(read(join(folder, ".env")))).toBe("done")
  expect(await attempt(read("config/.env.local"), NO)).toStartWith("The owner said no to this.")
  expect(asked).toHaveLength(7)
})

test("the guard's private folders are blocked in auto mode as in every mode, sudo with them, and the mode alone allows sudo", async () => {
  const { attempt, asked, folder } = await start({ mode: "auto" })
  const [act] = actsOf({ id: "1", name: "shell", input: { command: "sudo ls" } }, folder)
  expect(effectFor(act!, [], "auto", folder)).toBe("allow")

  expect(await attempt(shell("sudo ls"))).toStartWith("Blocked by the guard:")
  expect(await attempt(shell("cat ~/.ssh/id_rsa"))).toStartWith("Blocked by the guard:")
  expect(await attempt(read(join(homedir(), ".ssh", "id_rsa")))).toStartWith("Blocked by the guard:")
  expect(asked).toEqual([])
})

test("the guard's private folders are blocked when a command reaches them by a relative path, from a project and from a session with none", async () => {
  const { run, attempt, asked, ran, folder } = await start({ mode: "auto" })
  const { session } = await run.evie.send({ type: "open_session", questions: true })
  // The data folder, as it is written from the project beside it.
  const data = relative(folder, run.home)

  for (const command of [`cat ${data}/server-token`, `echo '{}' >> ${data}/evie.json`, `sqlite3 ${data}/evie.db .dump`]) {
    expect(`${command} => ${await attempt(shell(command))}`).toStartWith(`${command} => Blocked by the guard:`)
  }
  expect(await attempt(shell("cat server-token"), undefined)).toBe("done")
  expect(await attempt(shell("cat server-token", data))).toStartWith("Blocked by the guard:")
  // A session with no project runs its commands in the home folder.
  for (const command of ["cat .ssh/id_rsa", "cat .aws/credentials", "ls .gnupg"]) {
    expect(`${command} => ${await attempt(shell(command), undefined, session)}`).toStartWith(`${command} => Blocked by the guard:`)
  }
  // The same names inside the project are the project's own.
  for (const command of ["ls .ssh", "cat .aws/config", "cat .evie/evie.json"]) expect(await attempt(shell(command))).toBe("done")
  expect(asked).toEqual([])
  expect(ran).toEqual(["shell cat server-token", "shell ls .ssh", "shell cat .aws/config", "shell cat .evie/evie.json"])
})

test("in auto mode the owner's rules still decide first, and one that allows a kind of command never makes auto ask", async () => {
  const { attempt, asked } = await start({
    mode: "auto",
    rules: [
      { action: "shell", match: "cat *", effect: "allow" },
      { action: "shell", match: "git push *", effect: "allow" },
      { action: "shell", match: "ls *", effect: "ask" },
      { action: "outside", match: "~/notes/**", effect: "allow" },
    ],
  })

  expect(await attempt(shell("cat /tmp/notes.txt"))).toBe("done")
  expect(await attempt(shell("git push origin dev"))).toBe("done")
  expect(await attempt(shell("rm ~/notes/old.txt"))).toBe("done")
  expect(await attempt(read(join(homedir(), "notes", "a.md")))).toBe("done")
  expect(await attempt(shell("ls"), NO)).toStartWith("The owner said no to this.")
  expect(asked).toHaveLength(1)
})

test("an always answer offered for a command outside the project allows that command the next time", async () => {
  const manual = await start()
  await manual.attempt(shell("cat /etc/hosts"), always)
  expect(manual.asked[0]?.choices[1]).toBe('Always in this project: allow exactly the command "cat /etc/hosts"')
  expect(await manual.attempt(shell("cat /etc/hosts"))).toBe("done")
  expect(manual.asked).toHaveLength(1)

  const auto = await start({ mode: "auto" })
  await auto.attempt(shell("rm ~/Documents/old.txt"), always)
  expect(await auto.attempt(shell("rm ~/Documents/old.txt"))).toBe("done")
  expect(auto.asked).toHaveLength(1)
})

test("a mode set with /mode is kept for that session when evie starts again, and goes when the session is deleted", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
  const folder = await realpath(await mkdtemp(join(tmpdir(), "evie-project-")))
  cleanups.push(() => rm(home, { recursive: true, force: true }), () => rm(folder, { recursive: true, force: true }))

  const first = await startEvie([scriptedProvider([]).plugin, permissions({ dataFolder: home })], { home, projectFolder: folder })
  await first.evie.send({ type: "run_command", session: first.session, name: "mode", args: "auto" })
  await first.stop()

  const tools = standIns()
  const again = await startEvie([scriptedProvider([{ text: [], calls: [edit("src/app.ts")] }, { text: ["ok"] }]).plugin, tools.plugin, permissions({ dataFolder: home })], { home, projectFolder: folder })
  cleanups.push(again.stop)
  await again.evie.send({ type: "open_session", session: first.session })
  const modeOf = async (session: string) => (await again.evie.send({ type: "run_command", session, name: "mode", args: "" })).text
  expect(await modeOf(first.session)).toStartWith("The mode is auto.")
  expect(await modeOf(again.session)).toStartWith("The mode is manual.")
  // Nobody can be asked in this session, so in manual the edit would be refused.
  await say(again, "go", first.session)
  expect(tools.ran).toEqual(["edit src/app.ts"])

  const kept = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: home, onlyFiles: true }))
  expect(kept.filter((file) => file.includes(first.session))).toHaveLength(1)
  await again.evie.send({ type: "delete_session", session: first.session })
  expect(kept.filter((file) => file.includes(first.session)).every((file) => !existsSync(join(home, file)))).toBe(true)
})

test("a mode set with /mode wins over its file, which is read once, and a mode that could not be saved leaves no stale file", async () => {
  const { run, mode, attempt } = await start()
  const file = join(run.home, "modes", run.session)
  expect((await mode("auto")).text).toStartWith("The mode is now auto, for this session.")
  await writeFile(file, "read-only")
  expect((await mode("")).text).toStartWith("The mode is auto.")
  expect(await attempt(edit("src/app.ts"))).toBe("done")

  // The file can no longer be written, so the mode holds only until evie stops, and the old file goes.
  await chmod(file, 0o400)
  expect((await mode("manual")).text).toStartWith("The mode is now manual, for this session until evie stops, since it could not be saved.")
  expect(existsSync(file)).toBe(false)
})

test("/mode names the setting that gave the default, when one did", async () => {
  const { run } = await withSettings({ permissions: { mode: "auto" } })
  const reply = await run.evie.send({ type: "run_command", session: run.session, name: "mode", args: "manual" })
  expect(reply.text).toBe('The mode is now manual, for this session. New sessions start in auto, which "permissions.mode" in evie.json sets.')
})
