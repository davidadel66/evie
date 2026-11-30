import type { Stats } from "node:fs"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, relative, resolve } from "node:path"
import type { ToolContext } from "../../core/types.ts"

// Where a path given by the model points. A relative path is taken from the
// project folder. The general session has no project folder, so there a path
// has to be absolute.
//
// A path is taken as it is written, so "~" would be a folder of that name in
// the project. The guard, which judges a call before the tool runs, reads a
// path that starts with "~" as the home folder, as a shell would. A path the
// two read differently is refused, so that what was judged is always what
// the tool then opens: a link named "~" in a project would otherwise lead a
// tool into a folder the guard keeps it out of.
export function resolvePath(path: string, context: ToolContext): { absolute: string } | { failure: string } {
  if (/^~(\/|$)/.test(path)) {
    const full = resolve(homedir(), `.${path.slice(1)}`)
    return { failure: `"${path}" starts with "~", which is not taken to mean the home folder here. Give the full path, such as "${full}"; for a folder of the project that is really named "~", start with "./~".` }
  }
  if (isAbsolute(path)) return { absolute: resolve(path) }
  if (context.folder === null) {
    return { failure: `This session is not in a project, so there is no folder to take "${path}" from. Give the full path.` }
  }
  return { absolute: resolve(context.folder, path) }
}

// How a file is named back to the model: relative to the project folder when
// it is inside it, in full otherwise.
export function displayPath(absolute: string, context: ToolContext): string {
  if (context.folder === null) return absolute
  const inside = relative(context.folder, absolute)
  return inside === "" || inside.startsWith("..") || isAbsolute(inside) ? absolute : inside
}

// What is at a path, or undefined when nothing is. Any other problem, such as
// no permission, is thrown, so it is not mistaken for a missing file.
export async function statOrMissing(absolute: string): Promise<Stats | undefined> {
  try {
    return await stat(absolute)
  } catch (cause) {
    const code = (cause as { code?: string }).code
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw cause
  }
}
