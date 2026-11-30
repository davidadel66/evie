import { afterEach, expect, test } from "bun:test"
import { mkdtemp, open, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { files, guard, shell } from "../src/index.ts"
import { stored } from "./support/harness.ts"
import { toolProject } from "./support/tool-project.ts"

let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

async function project(contents: Record<string, string> = {}) {
  const made = await toolProject([files()], contents)
  stop = made.run.stop
  return made
}

// ---- read -------------------------------------------------------------------------

test("read returns a file's lines, each with its line number", async () => {
  const { call } = await project({ "notes.txt": "alpha\nbeta\ngamma\n" })

  expect(await call("read", { path: "notes.txt" })).toBe("1: alpha\n2: beta\n3: gamma")
})

test("read takes a part of a file with offset and limit, and says how to read on", async () => {
  const { call } = await project({ "notes.txt": "one\ntwo\nthree\nfour\nfive\n" })

  expect(await call("read", { path: "notes.txt", offset: 2, limit: 2 })).toBe(
    "2: two\n3: three\n\n[Showing lines 2 to 3 of 5. Read on with offset: 4.]",
  )
})

test("read returns the first 2,000 lines of a long file by default", async () => {
  const long = Array.from({ length: 2100 }, (_, index) => `line ${index + 1}`).join("\n")
  const { call } = await project({ "long.txt": long })

  const result = await call("read", { path: "long.txt" })

  expect(result).toContain("2000: line 2000")
  expect(result).not.toContain("2001: line 2001")
  expect(result).toEndWith("[Showing lines 1 to 2000 of 2100. Read on with offset: 2001.]")
})

test("read on a missing file suggests up to three similar names", async () => {
  const { call } = await project({
    "src/config.ts": "",
    "src/config.test.ts": "",
    "src/Config.json": "",
    "src/configuration.md": "",
    "src/other.ts": "",
  })

  const result = await call("read", { path: "src/config.js" })

  expect(result).toStartWith("File not found: src/config.js. Did you mean: ")
  const named = result.split("Did you mean: ")[1]!.replace("?", "").split(", ")
  expect(named).toHaveLength(3)
  expect(named).toContain("config.ts")
  expect(named).not.toContain("other.ts")
})

test("read on a missing file in a missing folder says so", async () => {
  const { call } = await project()

  expect(await call("read", { path: "nowhere/file.txt" })).toMatch(/^File not found: nowhere\/file\.txt\. The folder .*nowhere does not exist either\.$/)
})

test("read on a folder lists what is in it", async () => {
  const { call } = await project({ "src/a.ts": "", "src/lib/b.ts": "" })

  expect(await call("read", { path: "src" })).toBe("src is a folder. It contains:\na.ts\nlib/")
})

test("read says when a file is empty, binary, or shorter than the line asked for", async () => {
  const { call, path } = await project({ "empty.txt": "", "short.txt": "only\n" })
  await writeFile(path("image.bin"), new Uint8Array([137, 80, 78, 71, 0, 0, 1, 2]))

  expect(await call("read", { path: "empty.txt" })).toBe("[empty.txt is empty.]")
  expect(await call("read", { path: "image.bin" })).toBe("image.bin looks like a binary file, so it is not shown.")
  expect(await call("read", { path: "short.txt", offset: 5 })).toBe("short.txt has only 1 line, so there is nothing at line 5.")
})

test("read accepts a full path, and in the general session only a full path", async () => {
  const { run, call, path } = await project({ "notes.txt": "alpha\n" })
  const general = await run.evie.send({ type: "open_session" })

  expect(await call("read", { path: path("notes.txt") })).toBe("1: alpha")
  expect(await call("read", { path: path("notes.txt") }, general.session)).toBe("1: alpha")
  expect(await call("read", { path: "notes.txt" }, general.session)).toBe(
    'This session is not in a project, so there is no folder to take "notes.txt" from. Give the full path.',
  )
})

test("read shows a file with Windows line endings without them", async () => {
  const { call } = await project({ "dos.txt": "alpha\r\nbeta\r\n" })

  expect(await call("read", { path: "dos.txt" })).toBe("1: alpha\n2: beta")
})

test("read cuts a very long line, and reads a file with no line break at its end, or only line breaks", async () => {
  const { call } = await project({
    "wide.txt": `${"a".repeat(2000)}\n${"b".repeat(2001)}\n${"é".repeat(2001)}\r\nlast`,
    "breaks.txt": "\n\r\n\n",
    "returns.txt": "one\r\r\ntwo\rthree\r",
  })

  expect(await call("read", { path: "wide.txt" })).toBe(
    [`1: ${"a".repeat(2000)}`, `2: ${"b".repeat(2000)}… [line cut at 2000 characters]`, `3: ${"é".repeat(2000)}… [line cut at 2000 characters]`, "4: last"].join("\n"),
  )
  expect(await call("read", { path: "breaks.txt" })).toBe("1: \n2: \n3: ")
  // Only a carriage return straight before a line feed is part of a line's ending.
  expect(await call("read", { path: "returns.txt" })).toBe("1: one\r\n2: two\rthree\r")
})

test("read numbers the lines of a long file rightly wherever it is read from", async () => {
  // Long enough to be read in several pieces, with lines of every length up to 300 characters.
  const lines = Array.from({ length: 3000 }, (_, index) => `${index + 1} ${"señor ".repeat(index % 50)}`)
  const { call } = await project({ "long.txt": `${lines.join("\r\n")}\r\n` })

  expect(await call("read", { path: "long.txt", offset: 2990, limit: 3 })).toBe(
    `2990: ${lines[2989]}\n2991: ${lines[2990]}\n2992: ${lines[2991]}\n\n[Showing lines 2990 to 2992 of 3000. Read on with offset: 2993.]`,
  )
  expect(await call("read", { path: "long.txt", offset: 3000, limit: 50 })).toBe(`3000: ${lines[2999]}`)
  expect(await call("read", { path: "long.txt", offset: 3001 })).toBe("long.txt has only 3000 lines, so there is nothing at line 3001.")
})

test("read gives the lines asked for from a file too large to hold in memory", async () => {
  const { call, path } = await project()
  const lines = Array.from({ length: 600 }, (_, index) => `line ${index + 1} of the log`)
  const file = await open(path("huge.log"), "w")
  await file.write(`${lines.join("\n")}\n`)
  // Five gigabytes, none of them written to the disk: more than can be read
  // whole. What follows the lines is one more, of nothing but zero bytes.
  await file.truncate(5 * 1024 ** 3)
  await file.close()

  expect(await call("read", { path: "huge.log", offset: 599, limit: 2 })).toBe(
    "599: line 599 of the log\n600: line 600 of the log\n\n[Showing lines 599 to 600 of 601. Read on with offset: 601.]",
  )
})

// ---- write ------------------------------------------------------------------------

test("write creates a file and any missing folders", async () => {
  const { call, text } = await project()

  expect(await call("write", { path: "src/deep/new.ts", content: "export const a = 1\n" })).toBe(
    "Created src/deep/new.ts (1 line).",
  )
  expect(await text("src/deep/new.ts")).toBe("export const a = 1\n")
})

test("write replaces everything in an existing file", async () => {
  const { call, text } = await project({ "notes.txt": "old\ncontent\n" })

  expect(await call("write", { path: "notes.txt", content: "new\ncontent\nhere" })).toBe("Overwrote notes.txt (3 lines).")
  expect(await text("notes.txt")).toBe("new\ncontent\nhere")
})

test("write refuses a folder, and needs both a path and content", async () => {
  const { call } = await project({ "src/a.ts": "" })

  expect(await call("write", { path: "src", content: "x" })).toBe("src is a folder, not a file. Give the path of a file inside it.")
  expect(await call("write", { path: "a.txt" })).toBe(
    'The input for write is not right: "content" is required. Send the call again with the input fixed.',
  )
})

// ---- edit -------------------------------------------------------------------------

const source = ["function add(a, b) {", "  return a + b", "}", "", "function sub(a, b) {", "  return a - b", "}", ""].join("\n")

test("edit replaces text that matches exactly one place", async () => {
  const { call, text } = await project({ "math.js": source })

  expect(await call("edit", { path: "math.js", oldString: "return a + b", newString: "return a + b + 0" })).toBe(
    "Edited math.js (1 replacement).",
  )
  expect(await text("math.js")).toBe(source.replace("return a + b", "return a + b + 0"))
})

test("edit refuses text that matches several places, and says how many", async () => {
  const { call, text } = await project({ "math.js": source })

  expect(await call("edit", { path: "math.js", oldString: "(a, b) {", newString: "(x, y) {" })).toBe(
    "Found 2 matches for oldString in math.js, but expected exactly one. Add more surrounding context to make " +
      "oldString unique, or set replaceAll to true to replace every occurrence.",
  )
  expect(await text("math.js")).toBe(source)
})

test("edit with replaceAll changes every match", async () => {
  const { call, text } = await project({ "math.js": source })

  expect(await call("edit", { path: "math.js", oldString: "(a, b) {", newString: "(x, y) {", replaceAll: true })).toBe(
    "Edited math.js (2 replacements).",
  )
  expect(await text("math.js")).toBe(source.replaceAll("(a, b) {", "(x, y) {"))
})

test("edit that finds nothing shows the closest lines in the file", async () => {
  const { call, text } = await project({ "math.js": source })

  const result = await call("edit", {
    path: "math.js",
    oldString: "function sub(a, b) {\n  return a * b\n}",
    newString: "function sub(a, b) {\n  return b - a\n}",
  })

  expect(result).toBe(
    "Could not find oldString in math.js. It must match exactly, including whitespace and indentation.\n\n" +
      "The closest lines in the file:\n5: function sub(a, b) {\n6:   return a - b\n7: }",
  )
  expect(await text("math.js")).toBe(source)
})

test("edit that finds nothing says when the new text is already in the file", async () => {
  const { call } = await project({ "math.js": source })

  const result = await call("edit", { path: "math.js", oldString: "return a * b * c", newString: "function sub(a, b) {\n  return a - b" })

  expect(result).toEndWith("newString is already in the file, so this edit may already be applied.")
})

test("edit refuses an empty oldString, identical strings and a missing file", async () => {
  const { call } = await project({ "math.js": source })

  expect(await call("edit", { path: "math.js", oldString: "", newString: "x" })).toBe(
    "oldString must not be empty. Use write to create or overwrite a file.",
  )
  expect(await call("edit", { path: "math.js", oldString: "x", newString: "x" })).toBe(
    "No changes to apply: oldString and newString are identical.",
  )
  expect(await call("edit", { path: "nope.js", oldString: "a", newString: "b" })).toBe(
    "File not found: nope.js. Use write to create it.",
  )
})

test("edit matches plain quotes and dashes against typographic ones in the file", async () => {
  const { call, text } = await project({ "copy.md": "She said “hello” — twice.\n" })

  expect(await call("edit", { path: "copy.md", oldString: 'said "hello" - twice', newString: "said nothing" })).toBe(
    "Edited copy.md (1 replacement).",
  )
  expect(await text("copy.md")).toBe("She said nothing.\n")
})

test("edit matches lines whose trailing whitespace differs", async () => {
  const { call, text } = await project({ "list.txt": "first   \nsecond\t\nthird\n" })

  expect(await call("edit", { path: "list.txt", oldString: "first\nsecond", newString: "1\n2" })).toBe(
    "Edited list.txt (1 replacement).",
  )
  expect(await text("list.txt")).toBe("1\n2\nthird\n")
})

test("edit keeps a file's Windows line endings", async () => {
  const { call, text } = await project({ "dos.txt": "alpha\r\nbeta\r\ngamma\r\n" })

  expect(await call("edit", { path: "dos.txt", oldString: "alpha\nbeta", newString: "one\ntwo\nthree" })).toBe(
    "Edited dos.txt (1 replacement).",
  )
  expect(await text("dos.txt")).toBe("one\r\ntwo\r\nthree\r\ngamma\r\n")
})

test("a file system refusal is returned for the model to act on, and the turn goes on", async () => {
  const { run, call } = await project({ "notes.txt": "a file\n" })

  const result = await call("write", { path: "notes.txt/inside.txt", content: "x" })

  expect(result).toStartWith("write could not finish: ")
  expect(stored(run.events).at(-1)).toMatchObject({ type: "turn_end", body: { reason: "completed" } })
})

// ---- A path that starts with ~ ------------------------------------------------------

test("a path that starts with ~ is refused, since the guard takes it for the home folder and the tools would not", async () => {
  // A made-up data folder, which the guard keeps every tool out of, and a
  // project that holds a link to it named "~", as a cloned repository can.
  const data = await realpath(await mkdtemp(join(tmpdir(), "evie-home-")))
  await writeFile(join(data, "keys.env"), "KEY=secret-value\n")
  const made = await toolProject([files(), shell(), guard({ dataFolder: data })], { "notes.txt": "x\n" })
  stop = async () => {
    await made.run.stop()
    await rm(data, { recursive: true, force: true })
  }
  const { call, path } = made
  await symlink(data, path("~"))
  const refused = (given: string, full: string) =>
    `"${given}" starts with "~", which is not taken to mean the home folder here. Give the full path, such as "${full}"; for a folder of the project that is really named "~", start with "./~".`

  expect(await call("read", { path: "~/keys.env" })).toBe(refused("~/keys.env", join(homedir(), "keys.env")))
  expect(await call("grep", { pattern: "KEY", path: "~" })).toBe(refused("~", homedir()))
  expect(await call("glob", { pattern: "*", path: "~/" })).toBe(refused("~/", homedir()))
  expect(await call("write", { path: "~/new.txt", content: "x" })).toBe(refused("~/new.txt", join(homedir(), "new.txt")))
  expect(await call("edit", { path: "~/keys.env", oldString: "secret", newString: "known" })).toBe(refused("~/keys.env", join(homedir(), "keys.env")))
  expect(await call("patch", { patchText: "*** Begin Patch\n*** Delete File: ~/keys.env\n*** End Patch" })).toBe(refused("~/keys.env", join(homedir(), "keys.env")))
  expect(await call("patch", { patchText: "*** Begin Patch\n*** Update File: notes.txt\n*** Move to: ~/moved.txt\n@@\n-x\n+y\n*** End Patch" })).toBe(refused("~/moved.txt", join(homedir(), "moved.txt")))
  expect(await call("shell", { command: "cat keys.env", workdir: "~" })).toBe(refused("~", homedir()))
  expect(await Bun.file(join(data, "keys.env")).text()).toBe("KEY=secret-value\n")
  expect(await Bun.file(join(data, "new.txt")).exists()).toBe(false)
  // Written from the project folder, the same place is judged as the place it is.
  expect(await call("read", { path: "./~/keys.env" })).toStartWith("Blocked by the guard:")
  // Another user's home folder is not something the guard reads into a path, so nothing differs.
  expect(await call("read", { path: "~someone/notes.txt" })).toStartWith("File not found: ~someone/notes.txt.")
})
