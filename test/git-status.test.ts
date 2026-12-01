import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "./support/git.ts"
import { startEvie } from "./support/harness.ts"
import { scriptedProvider } from "./support/scripted-provider.ts"

// How a project's branch stands, as the web app's session details read it
// to decide what the git button offers and what the Changes row sums: the
// branch, work not committed, the remote and the upstream, the main
// branch, and the lines changed. Each case is a real repository, with a
// bare one beside it as its remote.

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function folder(prefix: string) {
  const made = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(made, { recursive: true, force: true }))
  return made
}

// Evie in a project whose folder is a repository on main, with one commit.
async function start(options: { git?: boolean } = {}) {
  const projectFolder = await folder("evie-project-")
  await writeFile(join(projectFolder, "a.md"), "one\ntwo\n")
  if (options.git !== false) {
    await git(["init", "-q", "-b", "main"], projectFolder)
    await git(["add", "-A"], projectFolder)
    await git(["commit", "-q", "-m", "Start"], projectFolder)
  }
  const run = await startEvie([scriptedProvider([]).plugin], { home: await folder("evie-home-"), projectFolder })
  cleanups.push(run.stop)
  const read = () => run.evie.send({ type: "read_git_status", project: run.project!.id })
  return { run, projectFolder, read }
}

// A bare repository beside the project, as its remote, with main pushed to it.
async function withRemote(projectFolder: string) {
  const remote = await folder("evie-remote-")
  await git(["init", "-q", "--bare", "-b", "main"], remote)
  await git(["remote", "add", "origin", remote], projectFolder)
  await git(["push", "-q", "-u", "origin", "main"], projectFolder)
  return remote
}

test("a repository on main with no remote is level, with nothing to push and nothing changed", async () => {
  const { read } = await start()
  expect(await read()).toEqual({ branch: "main", uncommitted: false, remote: false, main: { name: "main", on: true, ahead: 0 }, changes: { against: null, added: 0, removed: 0 }, branches: ["main"] })
})

test("on main, the Changes row sums the work not committed, files git does not track included", async () => {
  const { read, projectFolder } = await start()
  await writeFile(join(projectFolder, "a.md"), "one\n2\nthree\n")
  await writeFile(join(projectFolder, "new.md"), "new\n")
  expect(await read()).toMatchObject({ uncommitted: true, changes: { against: null, added: 3, removed: 1 } })
})

test("a branch pushed to its remote says how far it is from its upstream and from main, and sums its changes against main, work not committed included", async () => {
  const { read, projectFolder } = await start()
  await withRemote(projectFolder)
  await git(["checkout", "-q", "-b", "feat/breads"], projectFolder)
  await writeFile(join(projectFolder, "a.md"), "one\ntwo\nthree\n")
  await git(["commit", "-q", "-am", "Add three"], projectFolder)
  await git(["push", "-q", "-u", "origin", "feat/breads"], projectFolder)

  const level = await read()
  expect(level).toEqual({
    branch: "feat/breads",
    uncommitted: false,
    remote: true,
    upstream: { ahead: 0, behind: 0 },
    main: { name: "main", on: false, ahead: 1 },
    changes: { against: "main", added: 1, removed: 0 },
    branches: expect.any(Array),
  })
  expect([...level!.branches].sort()).toEqual(["feat/breads", "main"])

  // A commit not pushed yet, and work not committed, which the changes count too.
  await writeFile(join(projectFolder, "a.md"), "one\ntwo\nthree\nfour\n")
  await git(["commit", "-q", "-am", "Add four"], projectFolder)
  await writeFile(join(projectFolder, "b.md"), "b\n")
  expect(await read()).toMatchObject({ uncommitted: true, upstream: { ahead: 1, behind: 0 }, main: { name: "main", on: false, ahead: 2 }, changes: { against: "main", added: 3, removed: 0 } })
})

test("a branch never pushed has no upstream, and one whose upstream has gone has none either", async () => {
  const { read, projectFolder } = await start()
  const remote = await withRemote(projectFolder)
  await git(["checkout", "-q", "-b", "feat/rolls"], projectFolder)
  await git(["commit", "-q", "--allow-empty", "-m", "Rolls"], projectFolder)
  const unpushed = await read()
  expect(unpushed).toMatchObject({ branch: "feat/rolls", remote: true, main: { name: "main", on: false, ahead: 1 } })
  expect(unpushed!.upstream).toBeUndefined()

  await git(["push", "-q", "-u", "origin", "feat/rolls"], projectFolder)
  expect((await read())!.upstream).toEqual({ ahead: 0, behind: 0 })
  await git(["branch", "-q", "-D", "feat/rolls"], remote)
  await git(["fetch", "-q", "--prune", "origin"], projectFolder)
  expect((await read())!.upstream).toBeUndefined()
})

test("a commit checked out by itself is on no branch", async () => {
  const { read, projectFolder } = await start()
  await git(["checkout", "-q", "--detach"], projectFolder)
  const status = await read()
  expect(status!.branch).toBeUndefined()
  expect(status).toMatchObject({ uncommitted: false, main: { name: "main", on: false, ahead: 0 } })
})

test("a folder that is not in a git repository has no git status", async () => {
  const { read } = await start({ git: false })
  expect(await read()).toBeNull()
})

test("the changes are counted against the branch given, as the diff panel is given its pull request's base, or without one against main", async () => {
  const { run, projectFolder } = await start()
  await git(["branch", "dev"], projectFolder)
  await git(["checkout", "-q", "-b", "feat/breads"], projectFolder)
  await writeFile(join(projectFolder, "a.md"), "one\ntwo\nthree\n")
  await git(["commit", "-q", "-am", "Add three"], projectFolder)
  await git(["checkout", "-q", "dev"], projectFolder)
  await writeFile(join(projectFolder, "c.md"), "c\n")
  await git(["add", "c.md"], projectFolder)
  await git(["commit", "-q", "-m", "Add c"], projectFolder)
  await git(["checkout", "-q", "feat/breads"], projectFolder)

  const read = (base?: string) => run.evie.send({ type: "read_git_status", project: run.project!.id, ...(base !== undefined && { base }) })
  expect((await read("dev"))!.changes).toEqual({ against: "dev", added: 1, removed: 0 })
  expect((await read())!.changes).toEqual({ against: "main", added: 1, removed: 0 })
  // A base that is not there is not counted against another: the row says why, in the diff's own words.
  const missing = (await read("nowhere"))!.changes
  const diff = await run.evie.send({ type: "read_changes", session: run.session, of: "branch", base: "nowhere" })
  expect(missing).toEqual({ against: "nowhere", added: 0, removed: 0, unavailable: diff.unavailable! })
  expect(missing.unavailable).toBe('There is no branch "nowhere" to compare this one with.')
})

test("a main branch its remote has never had has every commit to push", async () => {
  const { read, projectFolder } = await start()
  const remote = await folder("evie-remote-")
  await git(["init", "-q", "--bare", "-b", "main"], remote)
  await git(["remote", "add", "origin", remote], projectFolder)
  const status = await read()
  expect(status).toMatchObject({ branch: "main", remote: true, unpushed: 1 })
  expect(status!.upstream).toBeUndefined()
  await git(["push", "-q", "-u", "origin", "main"], projectFolder)
  const pushed = await read()
  expect(pushed!.upstream).toEqual({ ahead: 0, behind: 0 })
  expect(pushed!.unpushed).toBeUndefined()
})

test("in a repository with no commits yet, the work is counted against nothing, and reading it writes nothing into the repository", async () => {
  const projectFolder = await folder("evie-project-")
  await git(["init", "-q", "-b", "main"], projectFolder)
  await writeFile(join(projectFolder, "a.md"), "one\ntwo\n")
  const run = await startEvie([scriptedProvider([]).plugin], { home: await folder("evie-home-"), projectFolder })
  cleanups.push(run.stop)
  const objects = async () => (await readdir(join(projectFolder, ".git", "objects"), { recursive: true })).filter((path) => /^[0-9a-f]{2}\/[0-9a-f]+$/.test(path))
  for (let time = 0; time < 2; time++) {
    expect(await run.evie.send({ type: "read_git_status", project: run.project!.id })).toMatchObject({ branch: "main", uncommitted: true, changes: { against: null, added: 2, removed: 0 } })
  }
  expect(await objects()).toEqual([])
})

test("every change to a file git tracks is counted, however many there are", async () => {
  const { read, projectFolder } = await start()
  await mkdir(join(projectFolder, "many"))
  for (let at = 0; at < 320; at++) await writeFile(join(projectFolder, "many", `${at}.md`), "a line\n")
  await git(["add", "-A"], projectFolder)
  await git(["commit", "-q", "-m", "Many"], projectFolder)
  await writeFile(join(projectFolder, "a.md"), "one\n2\n")
  for (let at = 0; at < 320; at++) await writeFile(join(projectFolder, "many", `${at}.md`), "a line\nand another\n")
  // A file with no line break at its end counts its last line, and one that is not text counts none.
  await writeFile(join(projectFolder, "last.md"), "a\nb")
  await writeFile(join(projectFolder, "image.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 10, 10]))
  expect((await read())!.changes).toEqual({ against: null, added: 1 + 320 + 2, removed: 1 })
})

// The files git does not track are read here, not by git, so how much is
// read is held to what the diff reads of them: its first three hundred
// files, and of each no more than a megabyte.
test("of the files git does not track, the first three hundred are read for their lines, and the rest only make the folder's work not committed", async () => {
  const { read, projectFolder } = await start()
  await mkdir(join(projectFolder, "many"))
  for (let at = 0; at < 320; at++) await writeFile(join(projectFolder, "many", `${String(at).padStart(3, "0")}.md`), at < 300 ? "a line\n" : "three\nlines\nhere\n")
  expect(await read()).toMatchObject({ uncommitted: true, changes: { against: null, added: 300, removed: 0 } })
})

test("a file git does not track that is too large for the diff to show counts no lines, as the diff counts it, and one within the limit counts all of its", async () => {
  const { run, read, projectFolder } = await start()
  // A megabyte is the most the diff reads of one file.
  const most = 1024 * 1024
  await writeFile(join(projectFolder, "within.log"), "a line\n".repeat(most / 8))
  await writeFile(join(projectFolder, "dump.log"), "a line\n".repeat(most / 8) + "one line more than fits\n".repeat(22_000))
  expect((await read())!.changes).toEqual({ against: null, added: most / 8, removed: 0 })
  const diff = await run.evie.send({ type: "read_changes", session: run.session, of: "uncommitted" })
  expect(diff.files.map(({ path, added, tooLarge }) => ({ path, added, tooLarge }))).toEqual([
    { path: "dump.log", added: 0, tooLarge: true },
    { path: "within.log", added: most / 8, tooLarge: undefined },
  ])
})

test("a link git does not track counts as the one line git would keep for it, and what it leads to is not read", async () => {
  const { run, read, projectFolder } = await start()
  const outside = await folder("evie-outside-")
  await writeFile(join(outside, "long.md"), "a line\n".repeat(500))
  await symlink(join(outside, "long.md"), join(projectFolder, "link.md"))
  await symlink(outside, join(projectFolder, "folder-link"))
  expect((await read())!.changes).toEqual({ against: null, added: 2, removed: 0 })
  const diff = await run.evie.send({ type: "read_changes", session: run.session, of: "uncommitted" })
  expect(diff.files.map(({ path, added }) => ({ path, added }))).toEqual([{ path: "folder-link", added: 1 }, { path: "link.md", added: 1 }])
})

// Git is started through a stand-in that notes each command and then runs
// the real one, for as long as `counted` runs.
async function gitCommands(counted: () => Promise<unknown>): Promise<string[]> {
  const real = Bun.which("git")!
  const shim = await folder("evie-git-")
  await writeFile(join(shim, "git"), `#!/bin/sh\necho "$*" >> "${shim}/commands"\nexec "${real}" "$@"\n`)
  await chmod(join(shim, "git"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${shim}:${path}`
  try {
    await counted()
  } finally {
    process.env.PATH = path
  }
  return (await readFile(join(shim, "commands"), "utf8")).split("\n").filter((command) => command !== "")
}

test("one read of the git status reads git's settings once, and starts no more git than it needs", async () => {
  const { read, projectFolder } = await start()
  await writeFile(join(projectFolder, "a.md"), "one\n2\n")
  await writeFile(join(projectFolder, "new.md"), "new\n")
  let status: Awaited<ReturnType<typeof read>>
  const commands = await gitCommands(async () => {
    status = await read()
  })
  expect(status!).toMatchObject({ branch: "main", uncommitted: true, changes: { against: null, added: 2, removed: 1 } })
  // Three of its commands read the folder's files, and each has the filters the settings name turned off.
  expect(commands.filter((command) => command.includes("config"))).toHaveLength(1)
  expect(commands.length).toBeLessThanOrEqual(10)
})

test("reading the git status runs no filter the repository's settings name", async () => {
  const { read, projectFolder } = await start()
  const noted = await folder("evie-ran-")
  const command = join(noted, "noted")
  await writeFile(command, `#!/bin/sh\ntouch "${noted}/$1"\ncat\n`)
  await chmod(command, 0o755)
  await writeFile(join(projectFolder, ".gitattributes"), "* filter=evil\n")
  await git(["add", "-A"], projectFolder)
  await git(["commit", "-q", "-m", "Attributes"], projectFolder)
  await git(["config", "filter.evil.clean", `${command} clean`], projectFolder)
  await git(["config", "filter.evil.process", `${command} process`], projectFolder)
  // A changed file and a new one, which git would clean with the filter to compare them.
  await writeFile(join(projectFolder, "a.md"), "one\n2\n")
  await writeFile(join(projectFolder, "new.md"), "new\n")
  for (let time = 0; time < 2; time++) expect(await read()).toMatchObject({ uncommitted: true, changes: { added: 2, removed: 1 } })
  expect((await readdir(noted)).filter((name) => name !== "noted")).toEqual([])
})

test("a project in a folder below the top of a repository reads only its own folder's work", async () => {
  // The project is made first; the folder above it becomes a repository after.
  const top = await folder("evie-top-")
  await mkdir(join(top, "site"))
  await writeFile(join(top, "site", "index.md"), "home\n")
  const run = await startEvie([scriptedProvider([]).plugin], { home: await folder("evie-home-"), projectFolder: join(top, "site") })
  cleanups.push(run.stop)
  await writeFile(join(top, "other.md"), "other\n")
  await git(["init", "-q", "-b", "main"], top)
  await git(["add", "-A"], top)
  await git(["commit", "-q", "-m", "Start"], top)
  expect(run.project!.folder).toBe(join(top, "site"))
  const read = () => run.evie.send({ type: "read_git_status", project: run.project!.id })
  await writeFile(join(top, "other.md"), "changed\n")
  await writeFile(join(top, "loose.md"), "loose\n")
  expect(await read()).toMatchObject({ uncommitted: false, changes: { added: 0, removed: 0 } })
  await writeFile(join(top, "site", "index.md"), "changed\n")
  expect(await read()).toMatchObject({ uncommitted: true, changes: { added: 1, removed: 1 } })
})

test("a git status that cannot be read is an error, saying why, not a folder outside git", async () => {
  const { read, projectFolder } = await start()
  await chmod(join(projectFolder, ".git", "index"), 0o000)
  cleanups.push(() => chmod(join(projectFolder, ".git", "index"), 0o644))
  await expect(read()).rejects.toThrow(/How the branch stands could not be read: .*index/)
})
