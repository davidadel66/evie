import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { openrouter, shell, web, type Plugin } from "../src/index.ts"
import { startCommand } from "../src/core/processes.ts"
import { toolProject } from "./support/tool-project.ts"

let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

async function project(contents: Record<string, string> = {}) {
  const made = await toolProject([shell()], contents)
  stop = made.run.stop
  return made
}

test("shell runs a command in the project folder and returns what it printed", async () => {
  const { run, call } = await project({ "hello.txt": "hi\n" })

  expect(await call("shell", { command: "cat hello.txt && pwd" })).toBe(`hi\n${await realpath(run.projectFolder)}`)
})

test("shell returns the output and the exit status of a command that fails, and the turn goes on", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "echo out; echo problem >&2; exit 3" })).toBe("out\nproblem\n\n[Exit status: 3]")
})

test("shell runs in workdir when one is given", async () => {
  const { run, call } = await project({ "sub/inner.txt": "" })

  expect(await call("shell", { command: "pwd", workdir: "sub" })).toBe(`${await realpath(run.projectFolder)}/sub`)
  expect(await call("shell", { command: "pwd", workdir: "missing" })).toBe(
    'The folder "missing" does not exist, so the command was not run.',
  )
})

test("a workdir that starts with $HOME is refused, since it is a path and the permissions plugin would take it for the home folder", async () => {
  // A folder really named "$HOME", as a cloned repository can hold.
  const { run, call } = await project({ "$HOME/inner.txt": "" })
  const refused = (given: string, full: string) =>
    `"${given}" starts with $HOME, which is not filled in here: workdir is a path, not part of the command. Give the full path, such as "${full}"; ` +
    'for a folder of the project that is really named so, start with "./". The command was not run.'

  expect(await call("shell", { command: "pwd", workdir: "$HOME" })).toBe(refused("$HOME", homedir()))
  expect(await call("shell", { command: "pwd", workdir: "${HOME}/code" })).toBe(refused("${HOME}/code", join(homedir(), "code")))
  expect(await call("shell", { command: "pwd", workdir: "./$HOME" })).toBe(`${await realpath(run.projectFolder)}/$HOME`)
})

test("shell says when a command prints nothing", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "true" })).toBe("[The command finished and printed nothing.]")
})

test("a command that waits for typed input does not block", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "cat; echo done" })).toBe("done")
})

test("in the general session shell runs in the home folder", async () => {
  const { run, call } = await project()
  const general = await run.evie.send({ type: "open_session" })

  expect(await call("shell", { command: "pwd" }, general.session)).toBe(await realpath(homedir()))
})

test("a very long timeout is capped, and the command still runs", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "echo ok", timeout: 9_999_999_999 })).toBe("ok")
})

test("a command that prints more than 2,000 lines shows its last lines, with how it ended", async () => {
  const { call } = await project()

  // 2,500 numbers, a blank line and the exit status make 2,502 lines.
  const result = await call("shell", { command: "seq 1 2500; exit 1" })

  expect(result).toStartWith("503\n504\n")
  expect(result).toContain("\n2500\n\n[Exit status: 1]\n\n[Output cut: showing the last 2000 of 2502 lines. The full output is saved at ")
})

test("a command that dies by a signal says which signal", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "echo before; kill -KILL $$" })).toBe("before\n\n[Ended by signal SIGKILL]")
})

test("a command that leaves something running is waited for until all it started has ended, and at its timeout moves to the background", async () => {
  const { call } = await project()

  expect(await call("shell", { command: "(sleep 0.4; echo late) & echo early" })).toBe("early\nlate")
  expect(await call("shell", { command: "sleep 30 & echo early", timeout: 1 })).toStartWith(
    "The command did not finish within 1 second, so it was moved to the background, where it is still running. It is background job 1,",
  )
})

test("a command that prints more than 5 MiB shows its end, and keeps all of it in a file it names", async () => {
  const { call } = await project()

  const result = await call("shell", { command: "yes 0123456789 | head -c 6000000; echo; echo the very end" })

  expect(result).toContain("\nthe very end\n\n[Only the end of the output is shown.]\n\n[The full output is saved at ")
  const kept = /The full output is saved at (\S+)\. Read that file/.exec(result)![1]!
  expect((await readFile(kept, "utf8")).length).toBe(6000000 + "\nthe very end\n".length)
  expect(result).not.toContain("[Output cut:")
})

test("a command whose output file cannot be made is not run, and the result says the folder cannot be written and what to do", async () => {
  const { run, call } = await project()
  // Stands for a data folder where tool output cannot be written.
  await writeFile(join(run.home, "tool-output"), "")

  expect(await call("shell", { command: "echo hi" })).toBe(
    `The command was not run: evie could not write its output file in ${join(run.home, "tool-output", run.session)}, the folder ` +
      "where it keeps what tools print (ENOTDIR). Tell the owner that this folder cannot be written to: no command can run until it can.",
  )
})

test("a command that exits with a status that is not a death by a signal that ends a process says its status, and ends at once", async () => {
  const { call } = await project()

  // On macOS 145 is 128 and stop's number, and 148 is 128 and that of a child having ended.
  expect(await call("shell", { command: "exit 145", timeout: 3 })).toBe("[Exit status: 145]")
  expect(await call("shell", { command: "exit 148", timeout: 3 })).toBe("[Exit status: 148]")
  expect(await call("shell", { command: "kill -TERM $$" })).toBe("[Ended by signal SIGTERM]")
})

test("a process group Evie may not signal is not taken for its command's, so the command ends with its shell", async () => {
  const { call } = await project()
  // A stand-in for the signal check, as if every group asked about were another user's.
  const kill = process.kill
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid < 0 && signal === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
    return kill.call(process, pid, signal)
  }) as typeof process.kill
  try {
    expect(await call("shell", { command: "sleep 0.5 & echo early", timeout: 3 })).toBe("early")
  } finally {
    process.kill = kill
  }
})

// Sets variables in this process's own environment, which stands for the
// one `evie serve` was started with, and gives back what puts it as it was.
function inEnvironment(values: Record<string, string>): () => void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, values)
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test("a command is started without the keys evie's plugins read and without its token, and with the rest of evie's environment", async () => {
  // A plugin says which keys it reads, as openrouter and web do.
  const keyed: Plugin = { name: "keyed", keys: [{ name: "MADE_UP_API_KEY", about: "A stand-in for a key a plugin reads." }], setup() {} }
  const restore = inEnvironment({
    OPENROUTER_API_KEY: "made-up-openrouter-key",
    BRAVE_API_KEY: "made-up-brave-key",
    MADE_UP_API_KEY: "made-up-plugin-key",
    EVIE_TOKEN: "made-up-token",
    MADE_UP_ORDINARY: "an ordinary value",
    GH_TOKEN: "made-up-gh-token",
  })
  try {
    // The program that starts Evie names its token, as `evie serve` does.
    const made = await toolProject([shell(), keyed, web({ env: {} }), openrouter({ env: {} })], {}, { withhold: ["EVIE_TOKEN"] })
    stop = made.run.stop

    const shown = 'echo "[$OPENROUTER_API_KEY][$BRAVE_API_KEY][$MADE_UP_API_KEY][$EVIE_TOKEN]"; echo "[$MADE_UP_ORDINARY][$GH_TOKEN][${PATH:+a path}][$HOME]"'
    expect(await made.call("shell", { command: shown })).toBe(`[][][][]\n[an ordinary value][made-up-gh-token][a path][${process.env.HOME}]`)
    // Nor are they there for a program the command starts to read.
    expect(await made.call("shell", { command: "env | grep -c -E '^(OPENROUTER_API_KEY|BRAVE_API_KEY|MADE_UP_API_KEY|EVIE_TOKEN)=' ; env | grep -c '^MADE_UP_ORDINARY='" })).toBe("0\n1")
  } finally {
    restore()
  }
})

test("a project that switches a plugin off still starts its commands without the key that plugin reads", async () => {
  const keyed: Plugin = { name: "keyed", keys: [{ name: "MADE_UP_API_KEY", about: "A stand-in for a key a plugin reads." }], setup() {} }
  const restore = inEnvironment({ MADE_UP_API_KEY: "made-up-plugin-key", MADE_UP_ORDINARY: "an ordinary value" })
  try {
    // The key is still in Evie's environment, whichever of its plugins a project uses.
    const made = await toolProject([shell(), keyed], {}, { projectSettings: () => ({ plugins: [], disable: ["keyed"] }) })
    stop = made.run.stop

    expect(await made.call("shell", { command: 'echo "[$MADE_UP_API_KEY][$MADE_UP_ORDINARY]"' })).toBe("[][an ordinary value]")
  } finally {
    restore()
  }
})

test("every command evie starts, a background job's and a dashboard's too, is started that way", async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "evie-commands-")))
  const restore = inEnvironment({ MADE_UP_API_KEY: "made-up-plugin-key", MADE_UP_OTHER_KEY: "made-up-other-key", EVIE_TOKEN: "made-up-token", MADE_UP_ORDINARY: "an ordinary value" })
  try {
    // The one place a command is started from, by the shell tool and by the
    // dashboards alike, each giving the names its host withholds.
    const output = join(folder, "printed.log")
    const running = startCommand('echo "[$MADE_UP_OTHER_KEY][$EVIE_TOKEN][$MADE_UP_ORDINARY][${PATH:+a path}]"', folder, output, ["MADE_UP_OTHER_KEY", "EVIE_TOKEN"])
    expect(await running.ended).toMatchObject({ how: "exited", status: 0 })
    expect(await readFile(output, "utf8")).toBe("[][][an ordinary value][a path]\n")

    const keyed: Plugin = { name: "keyed", keys: [{ name: "MADE_UP_API_KEY", about: "A stand-in for a key a plugin reads." }], setup() {} }
    const made = await toolProject([shell(), keyed], {}, { withhold: ["EVIE_TOKEN"] })
    stop = made.run.stop
    const started = await made.call("shell", { command: 'echo "[$MADE_UP_API_KEY][$EVIE_TOKEN][$MADE_UP_ORDINARY]"', background: true })
    const printedTo = /its output is being written to (\S+)\.\n/.exec(started)![1]!
    for (let tries = 0; tries < 100 && (await readFile(printedTo, "utf8").catch(() => "")) === ""; tries++) await Bun.sleep(20)
    expect(await readFile(printedTo, "utf8")).toBe("[][][an ordinary value]\n")
  } finally {
    restore()
    await rm(folder, { recursive: true, force: true })
  }
})
