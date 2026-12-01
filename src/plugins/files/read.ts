import { open, readdir } from "node:fs/promises"
import { basename, dirname, extname } from "node:path"
import type { Tool } from "../../core/types.ts"
import { displayPath, resolvePath, statOrMissing } from "./paths.ts"

const DEFAULT_LIMIT = 2000
const MAX_LINE_LENGTH = 2000
const MAX_LISTED = 200
// A file with a zero byte this near its start is taken to be binary.
const BINARY_CHECK = 8192
// The most of one line that is kept, in bytes. A line is shown up to
// MAX_LINE_LENGTH characters, as JavaScript counts them, and no text takes
// more than three bytes for one of those, so this is always enough to show
// a line and to tell that it is longer.
const MAX_LINE_BYTES = (MAX_LINE_LENGTH + 1) * 4
// How much of a file is read at a time.
const PIECE = 64 * 1024

export const read: Tool = {
  name: "read",
  description:
    "Read a file. Returns its lines, each prefixed with its line number and a colon, such as `12: `; the prefix is " +
    "not part of the file. A relative path is taken from the project folder. By default the first 2000 lines are " +
    "returned; use offset and limit to read another part of a long file. Prefer one larger read over many small " +
    "ones. Reading a folder lists what is in it.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "The file to read" },
      offset: { type: "integer", description: "The line number to start from; the first line is 1" },
      limit: { type: "integer", description: "How many lines to read. Defaults to 2000" },
    },
    required: ["path"],
  },

  async run(input, context) {
    const path = input.path as string
    const target = resolvePath(path, context)
    if ("failure" in target) return target.failure
    const shown = displayPath(target.absolute, context)

    const info = await statOrMissing(target.absolute)
    if (!info) return `File not found: ${path}.${await suggestions(target.absolute)}`
    if (info.isDirectory()) return listFolder(target.absolute, shown)

    const offset = Math.max(1, (input.offset as number | undefined) ?? 1)
    const limit = Math.max(1, (input.limit as number | undefined) ?? DEFAULT_LIMIT)
    const found = await linesOf(target.absolute, offset, offset + limit - 1, context.signal)
    if (found === "binary") return `${shown} looks like a binary file, so it is not shown.`
    if (found.count === 0) return `[${shown} is empty.]`
    if (offset > found.count) {
      return `${shown} has only ${found.count} line${found.count === 1 ? "" : "s"}, so there is nothing at line ${offset}.`
    }

    const last = Math.min(found.count, offset + limit - 1)
    const numbered = found.lines.map((line, index) => {
      const text = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}… [line cut at ${MAX_LINE_LENGTH} characters]` : line
      return `${offset + index}: ${text}`
    })
    if (last < found.count) {
      numbered.push("", `[Showing lines ${offset} to ${last} of ${found.count}. Read on with offset: ${last + 1}.]`)
    }
    return numbered.join("\n")
  },
}

// The lines of a file numbered `first` to `last`, and how many lines it has
// in all, or "binary" for a file that is not text. A line ends at a line
// feed, with or without a carriage return before it, and a file that ends
// with a line break does not have an extra empty line.
//
// The file is read a piece at a time, from start to end, and only the lines
// asked for are kept, each no further than it is shown. So reading a part of
// a log of several gigabytes takes the memory of that part and not of the
// log. It is read to the end all the same, to count its lines.
async function linesOf(absolute: string, first: number, last: number, signal: AbortSignal): Promise<{ lines: string[]; count: number } | "binary"> {
  const lines: string[] = []
  // The line being read: its number, whether it has anything in it yet, and
  // when it is one asked for, its bytes as far as they are kept.
  let number = 1
  let begun = false
  let kept: Buffer[] = []
  let keptBytes = 0
  let longer = false
  const endLine = (byLineFeed: boolean) => {
    if (number >= first && number <= last) {
      let bytes = kept.length === 1 ? kept[0]! : Buffer.concat(kept)
      if (byLineFeed && !longer && bytes.at(-1) === 0x0d) bytes = bytes.subarray(0, -1)
      lines.push(bytes.toString("utf8"))
    }
    number += 1
    begun = false
    kept = []
    keptBytes = 0
    longer = false
  }

  const file = await open(absolute, "r")
  try {
    const room = Buffer.allocUnsafe(PIECE)
    let seen = 0
    for (;;) {
      // Reading a long file to its end takes a while, and the turn can be cancelled meanwhile.
      if (signal.aborted) throw new Error("The turn was cancelled.")
      const { bytesRead } = await file.read(room, 0, PIECE, null)
      if (bytesRead === 0) break
      const piece = room.subarray(0, bytesRead)
      if (seen < BINARY_CHECK && piece.subarray(0, BINARY_CHECK - seen).includes(0)) return "binary"
      seen += bytesRead

      let from = 0
      while (from < piece.length) {
        const lineFeed = piece.indexOf(0x0a, from)
        const to = lineFeed === -1 ? piece.length : lineFeed
        if (to > from) {
          begun = true
          if (number >= first && number <= last) {
            const left = MAX_LINE_BYTES - keptBytes
            if (to - from > left) longer = true
            // Copied, since the next piece is read into the same place.
            if (left > 0) kept.push(Buffer.from(piece.subarray(from, Math.min(to, from + left))))
            keptBytes += Math.min(to - from, left)
          }
        }
        if (lineFeed === -1) break
        endLine(true)
        from = lineFeed + 1
      }
    }
  } finally {
    await file.close()
  }
  // What follows the last line feed is a line too, when there is anything there.
  if (begun) endLine(false)
  return { lines, count: number - 1 }
}

async function listFolder(absolute: string, shown: string): Promise<string> {
  const entries = await readdir(absolute, { withFileTypes: true })
  if (entries.length === 0) return `${shown} is a folder, and it is empty.`
  const names = entries
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b))
  const more = names.length > MAX_LISTED ? `\n[${names.length - MAX_LISTED} more not shown.]` : ""
  return `${shown} is a folder. It contains:\n${names.slice(0, MAX_LISTED).join("\n")}${more}`
}

// Up to three names in the same folder that the model may have meant.
async function suggestions(absolute: string): Promise<string> {
  const folder = dirname(absolute)
  const entries = await readdir(folder).catch(() => undefined)
  if (!entries) return ` The folder ${folder} does not exist either.`

  const wanted = basename(absolute).toLowerCase()
  const wantedStem = stem(wanted)
  const scored = entries
    .map((name) => {
      const lower = name.toLowerCase()
      if (lower === wanted) return { name, score: 0 }
      if (stem(lower) === wantedStem) return { name, score: 1 }
      if (lower.includes(wantedStem) || wantedStem.includes(stem(lower))) return { name, score: 2 }
      const distance = editDistance(lower, wanted)
      return distance <= 2 ? { name, score: 2 + distance } : undefined
    })
    .filter((candidate) => candidate !== undefined)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, 3)
  if (scored.length === 0) return ""
  return ` Did you mean: ${scored.map((candidate) => candidate.name).join(", ")}?`
}

const stem = (name: string) => (extname(name) ? name.slice(0, -extname(name).length) : name)

// How many single-character changes turn one name into the other.
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]!
}
