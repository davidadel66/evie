import { join } from "node:path"
import { branchStart, DIFF_SAFE } from "./changes.ts"
import { contentsAt } from "./diff.ts"
import { gitIn, type GitOptions } from "./git.ts"
import { inGit } from "./projects.ts"
import type { GitStatus, Project } from "./types.ts"

// How a project's git branch stands, for the web app's session details, as
// T3 Code's git status reads it (`statusDetails` in its GitVcsDriverCore.ts,
// MIT licence, notice in LICENSES/t3code-MIT.txt): `git status` for the
// branch, its upstream, how far it is from it and whether anything in the
// project's folder is not committed; the remotes; the main branch and how
// far ahead of it the branch is; and the lines changed, counted with `git
// diff --numstat` from where the diff starts, so that the card's row and
// the diff agree. Git runs none of the commands a repository's settings
// can name, and reaches no other computer (git.ts), and nothing is written
// into the repository.
//
// The page asks for this every minute and whenever it is looked at, so it
// is kept small: git's settings are read once for all the commands, what
// does not wait on another command runs beside it, and of the files git
// does not track, which are read here for their lines, no more is read
// than the diff reads of them.

// The branches offered to switch to, at most.
const MOST_BRANCHES = 20
// The most files git does not track that are read for their lines: as many
// as one comparison in the diff reads (MOST_FILES in changes.ts). Each is
// read as the diff reads it (contentsAt), which is up to a megabyte.
const MOST_FILES = 300

// Git as one read of the status runs it: each command as git.ts runs any,
// with the folder's settings read once between them.
type Git = ReturnType<typeof gitIn>

const unreadable = (run: { stderr: string; code: number }, args: string[]) =>
  new Error(`How the branch stands could not be read: ${run.stderr.trim() || `git ${args[0]} stopped with code ${run.code}.`}`)

// What git printed, or undefined when it stopped with an error.
async function said(git: Git, args: string[], options: GitOptions = {}): Promise<string | undefined> {
  const run = await git(args, options)
  return run.code === 0 ? run.stdout.toString("utf8") : undefined
}

// The same, for what must be read: one that fails is an error, with what git said.
async function must(git: Git, args: string[], options: GitOptions = {}): Promise<string> {
  const run = await git(args, options)
  if (run.code !== 0) throw unreadable(run, args)
  return run.stdout.toString("utf8")
}

// Null only for a folder known not to be in git; one that cannot be read
// is an error, so that what was read before is kept. `base` is the branch
// to count a branch's changes against, as the diff panel is given its pull
// request's base; without it, the main branch.
export async function readGitStatus(project: Project, base: string | undefined): Promise<GitStatus | null> {
  if ((await inGit(project.folder)) === false) return null
  const folder = project.folder
  const git = gitIn(folder)
  const [status, remotes, refs, remoteHead] = await Promise.all([
    must(git, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty", "--", "."], { worktree: true }),
    said(git, ["remote"]),
    said(git, ["for-each-ref", "--sort=-committerdate", `--count=${MOST_BRANCHES}`, "--format=%(refname:short)", "refs/heads"]),
    said(git, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]),
  ])
  const read = statusOf(status)
  const remote = (remotes ?? "").trim() !== ""
  // The main branch comes before the changes git sees, which a branch counts
  // from it: on the main branch, or with none to compare with and none
  // given, they are the work not committed. With no commits yet there is no
  // main branch to be ahead of.
  const compared = async () => {
    const main = read.commit === undefined ? undefined : await mainOf(git, read.branch, remoteHead)
    return { main, changes: await changesOf(git, folder, read.commit, base !== undefined || (main !== undefined && !main.on), base) }
  }
  const [{ main, changes }, unpushed, untracked] = await Promise.all([
    compared(),
    // With no upstream, what pushing would send: the commits no remote branch has.
    read.upstream === undefined && remote ? said(git, ["rev-list", "--count", "HEAD", "--not", "--remotes", "--"]).then((count) => Number(count?.trim() ?? 0)) : undefined,
    linesNotTracked(git, folder, read.commit === undefined),
  ])
  return {
    ...(read.branch !== undefined && { branch: read.branch }),
    uncommitted: read.uncommitted,
    remote,
    ...(read.upstream !== undefined && { upstream: read.upstream }),
    ...(unpushed !== undefined && { unpushed }),
    ...(main !== undefined && { main }),
    // The files git does not track count as added, unless nothing could be counted.
    changes: changes.unavailable === undefined ? { ...changes, added: changes.added + untracked } : changes,
    branches: (refs ?? "").split("\n").filter((name) => name !== ""),
  }
}

// What `git status --porcelain=v2 --branch` says: the commit the folder's
// work is on, or "(initial)" in a repository with no commits yet; the
// branch, or "(detached)"; its upstream, which counts only with how far the
// branch is from it, since git leaves that out once the upstream has gone;
// and a line for each change, staged or not, and each file it does not track.
function statusOf(printed: string): { commit?: string; branch?: string; upstream?: { ahead: number; behind: number }; uncommitted: boolean } {
  let commit: string | undefined
  let branch: string | undefined
  let upstream: { ahead: number; behind: number } | undefined
  let uncommitted = false
  for (const line of printed.split("\0")) {
    if (line.startsWith("# branch.oid ")) {
      const id = line.slice("# branch.oid ".length).trim()
      commit = id === "(initial)" ? undefined : id
    } else if (line.startsWith("# branch.head ")) {
      const name = line.slice("# branch.head ".length).trim()
      branch = name === "(detached)" || name === "(unknown)" ? undefined : name
    } else if (line.startsWith("# branch.ab ")) {
      const [ahead, behind] = line.slice("# branch.ab ".length).trim().split(" ")
      upstream = { ahead: Math.abs(Number(ahead)), behind: Math.abs(Number(behind)) }
    } else if (line !== "" && !line.startsWith("#")) {
      uncommitted = true
    }
  }
  return { ...(commit !== undefined && { commit }), ...(branch !== undefined && { branch }), ...(upstream !== undefined && { upstream }), uncommitted }
}

// The repository's main branch: the one its remote names as its own
// (`remoteHead`, what refs/remotes/origin/HEAD points at), or else main or
// master, as the remote has it when it has it; whether the folder is on
// it; and how many commits the folder's has that it lacks.
async function mainOf(git: Git, branch: string | undefined, remoteHead: string | undefined): Promise<GitStatus["main"]> {
  const named = remoteHead?.trim().replace(/^origin\//, "")
  for (const name of [named, "main", "master"]) {
    if (name === undefined || name === "") continue
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      const ahead = await said(git, ["rev-list", "--count", `${ref}..HEAD`, "--"])
      if (ahead !== undefined) return { name, on: branch === name, ahead: Number(ahead.trim()) }
    }
  }
  return undefined
}

// The lines the Changes row sums of the files git tracks: on a branch, from
// where it left the branch it is compared with, as the diff starts
// (branchStart), or why it cannot be; on the main branch, or with none,
// the work not yet committed, from `commit`, the one the folder's work is
// on. Every file git sees changed is counted, as `--numstat` counts them.
// In a repository with no commits yet there are none: every file in the
// folder is added, and is counted with those git does not track; git no
// longer knows the empty tree to compare with unless it is written, and
// nothing is written here.
async function changesOf(git: Git, folder: string, commit: string | undefined, branch: boolean, base: string | undefined): Promise<GitStatus["changes"]> {
  if (commit === undefined) return { against: null, added: 0, removed: 0 }
  const start = branch ? await branchStart(folder, base) : undefined
  if (start !== undefined && "unavailable" in start) return { against: base ?? null, added: 0, removed: 0, unavailable: start.unavailable }
  const numstat = await must(git, ["diff", ...DIFF_SAFE, "--numstat", "-z", "--no-renames", "--ignore-submodules=dirty", "--relative", start?.from ?? commit, "--"], { worktree: true })
  let added = 0
  let removed = 0
  // Each is "<added>\t<removed>\t<path>", with "-" for a file that is not text.
  for (const entry of numstat.split("\0")) {
    const [plus, minus] = entry.split("\t")
    if (plus === undefined || minus === undefined || plus === "-") continue
    added += Number(plus) || 0
    removed += Number(minus) || 0
  }
  return { against: start?.base ?? null, added, removed }
}

// The lines of the files git neither tracks nor ignores, which count as
// added; with `all`, in a repository with no commits yet, of every file in
// the folder. Git counts nothing in a file it does not track, so each is
// read here, and a folder may hold any number of them of any size, as one
// with its dependencies not ignored does: only the first MOST_FILES git
// lists are read, and git is stopped once it has listed more. The files
// past them count no lines, as the diff shows them with none; the folder's
// work is not committed all the same, which git's status says.
async function linesNotTracked(git: Git, folder: string, all: boolean): Promise<number> {
  const args = ["ls-files", ...(all ? ["--cached"] : []), "--others", "--exclude-standard", "-z", "--", "."]
  const run = await git(args, { worktree: true, most: { separator: "\0", count: MOST_FILES } })
  const listed = run.stdout.toString("utf8").split("\0")
  // What follows the last path's end is no path: nothing, or the start of one when git was stopped.
  listed.pop()
  // Git stopped for listing more than are read has not failed.
  if (run.code !== 0 && listed.length <= MOST_FILES) throw unreadable(run, args)
  let lines = 0
  // A repository inside this one is listed with a slash at its end, and is not a file.
  for (const path of listed.slice(0, MOST_FILES)) if (!path.endsWith("/")) lines += await linesIn(join(folder, path))
  return lines
}

// How many lines a file holds, as git counts an added one: its line breaks,
// and a last line without one; none for a file that is not text, which
// holds a zero byte in its first 8,000, as git judges it. The file is read
// as the diff reads it: a link is where it leads, which is one line, and is
// not followed; and a file too large for the diff to show is not read, and
// counts none, as does one that is gone or cannot be read.
async function linesIn(path: string): Promise<number> {
  const contents = await contentsAt(path)
  if (!(contents instanceof Uint8Array) || contents.length === 0 || contents.subarray(0, 8000).includes(0)) return 0
  let lines = 0
  for (let at = contents.indexOf(10); at !== -1; at = contents.indexOf(10, at + 1)) lines += 1
  return lines + (contents[contents.length - 1] === 10 ? 0 : 1)
}
