import { constants } from "node:fs"
import { lstat, mkdir, open, realpath, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import { STORAGE_FILE_LIMIT, storageFolder } from "./storage.ts"
import type { ProjectInstructions } from "./types.ts"

// What a project tells the model about how to work in it, as files. The
// instructions plugin adds them to each request, and a client's Settings tab
// shows and edits them through `read_instructions` and `write_instructions`.
//
// There are two sources, both in the project. The repository's own file,
// `AGENTS.md`, or failing that `CLAUDE.md`, belongs to whoever wrote the
// repository, often a team, so evie reads it and never writes it. The
// owner's notes for the project are evie's own file, `.evie/instructions.md`,
// which evie writes; they are given to the model after the repository's
// file, so on a conflict they win.

// The names a repository's file may have, in the order they are looked for.
export const REPO_FILES = ["AGENTS.md", "CLAUDE.md"]
// The owner's notes, inside the project's `.evie` folder.
export const NOTES_FILE = "instructions.md"
// The most of one file that is used.
export const MAX_BYTES = 32 * 1024

export type Instructions = { path: string; text: string; cut: boolean }

// The start of a file whose text is given to the model: at most `most`
// bytes of it, and whether it holds more. Nothing when it is missing, is not
// an ordinary file, or cannot be read.
//
// With a folder as `within`, the file must really be inside that folder,
// links followed. A repository can hold a link in place of the file, and
// one followed anywhere would hand the model, and so the model's provider,
// whatever it leads to, such as the owner's keys. With null, the file is the
// owner's own to keep where they like, and a link is followed.
//
// The file is opened once and no more of it is read than asked for, so one
// that is huge, or never ends, costs no more than a small one. Opening does
// not wait, so a pipe nothing writes to holds nothing up.
export async function startOfFile(file: string, most: number, within: string | null): Promise<{ bytes: Buffer; more: boolean } | undefined> {
  let opened: Awaited<ReturnType<typeof open>> | undefined
  try {
    const real = await realpath(file)
    if (within !== null) {
      const inside = relative(await realpath(within), real)
      if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
    }
    opened = await open(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    if (!(await opened.stat()).isFile()) return undefined
    // One byte past the most, to tell a file that holds more.
    const room = Buffer.alloc(most + 1)
    let read = 0
    while (read < room.length) {
      const { bytesRead } = await opened.read(room, read, room.length - read, null)
      if (bytesRead === 0) break
      read += bytesRead
    }
    return { bytes: room.subarray(0, Math.min(read, most)), more: read > most }
  } catch {
    return undefined
  } finally {
    await opened?.close().catch(() => {})
  }
}

// A file's text, or undefined when it is missing or has nothing in it. A
// file over the limit is cut at the end of a line, with a note saying so.
// `within` is the project's folder for a project's file, which is read only
// when it really is inside it, or null for the owner's own (see `startOfFile`).
export async function readInstructions(path: string, within: string | null): Promise<Instructions | undefined> {
  const start = await startOfFile(path, MAX_BYTES, within)
  if (!start) return undefined
  let text = start.bytes.toString("utf8")
  if (start.more) {
    const lastBreak = text.lastIndexOf("\n")
    text = `${(lastBreak > 0 ? text.slice(0, lastBreak) : text.replace(/�+$/, "")).trimEnd()}\n\n[This file is longer than 32 KiB, so the rest was left out. Read ${path} if you need it.]`
  }
  text = text.trim()
  return text === "" ? undefined : { path, text, cut: start.more }
}

// The file that holds the owner's notes for a project, or nothing when the
// project's `.evie` folder is one evie does not use (a link, or the data
// folder's own), the rule Storage keeps to.
export function notesPath(project: string, dataFolder: string): string | undefined {
  const evie = storageFolder(project, dataFolder)
  return evie === undefined ? undefined : join(evie, NOTES_FILE)
}

// The repository's file in use, the one the model is given: the first of
// `REPO_FILES` that has something in it. `ignored` names the later ones that
// also have something, which are not used.
export async function repoInstructions(project: string): Promise<{ used?: Instructions; ignored: string[] }> {
  let used: Instructions | undefined
  const ignored: string[] = []
  for (const name of REPO_FILES) {
    const found = await readInstructions(join(project, name), project)
    if (!found) continue
    if (used === undefined) used = found
    else ignored.push(name)
  }
  return { ...(used !== undefined && { used }), ignored }
}

// What the Settings tab shows: the repository's file, as the model is given
// it, and the owner's notes whole, as they are written. The notes are read
// as they are for the model, so a file the model is not given is not shown
// as notes; and as far as Storage reads a file of the `.evie` folder, which
// is past the most that can be saved, so notes too long to save are seen whole.
export async function readProjectInstructions(project: string, dataFolder: string): Promise<ProjectInstructions> {
  const { used, ignored } = await repoInstructions(project)
  const file = notesPath(project, dataFolder)
  const notes = file === undefined ? "" : ((await startOfFile(file, STORAGE_FILE_LIMIT, project))?.bytes.toString("utf8") ?? "")
  return {
    ...(used !== undefined && { repo: { name: used.path.slice(project.length + 1), text: used.text, cut: used.cut } }),
    ignored,
    notes,
    canWrite: file !== undefined,
  }
}

// Saves the owner's notes. Nothing but spaces removes the file, so that a
// project with no notes has no file. A refusal says what to do next.
export async function writeProjectInstructions(project: string, dataFolder: string, text: string): Promise<void> {
  if (typeof text !== "string") throw new Error("`text` is the notes to keep, as a string.")
  const file = notesPath(project, dataFolder)
  if (file === undefined) {
    throw new Error("This project's .evie folder is not one evie keeps files in (it is a link, or is inside evie's data folder), so its notes cannot be saved. Make .evie an ordinary folder of the project's own.")
  }
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new Error(`These notes are longer than 32 KiB, which is the most evie gives the model from one file. Shorten them and save again.`)
  }
  const there = await lstat(file).catch(() => undefined)
  if (there?.isSymbolicLink()) throw new Error(`${file} is a link, which evie does not write through. Delete the link, then save again.`)
  if (text.trim() === "") {
    await rm(file, { force: true })
    return
  }
  await mkdir(join(file, ".."), { recursive: true })
  await writeFile(file, text.endsWith("\n") ? text : `${text}\n`)
}
