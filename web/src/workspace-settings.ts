import type { ListedProject, SettingsView } from "../../src/core/types.ts"

// The Settings tab's words for the workspace itself, apart from its screen:
// how its Folder, Model and Remove rows read, from the project as listed
// and the settings as the server gives them.

// The Folder row's line under the folder: its branch, or whether it is in
// git at all, and where its `.evie` folder is kept.
export function folderWords(project: ListedProject): string {
  const repository = project.branch !== undefined ? `On branch ${project.branch}` : project.git === false ? "Not a git repository" : "In git"
  return `${repository} · its .evie folder is ${project.syncs ? "backed up privately" : "kept on this computer"}`
}

// How the Model row stands: whether a model can be picked, which while the
// workspace is not trusted it cannot, since its own model is kept in its
// settings file, which is used only then; the model shown, its own or
// evie's default; and what the row says of it.
export type ModelStanding = { pickable: boolean; shown: string | undefined; own: boolean; about: string }

export function modelRow(view: SettingsView, project: string): ModelStanding {
  const listed = view.projects.find((each) => each.id === project)
  const fromEnvironment = view.model.environment ? " EVIE_MODEL is set where evie's server runs, and wins over a model set here." : ""
  if (listed === undefined || !listed.trusted) {
    return {
      pickable: false,
      shown: view.model.name,
      own: false,
      about: "New sessions here start on evie's default. A workspace's own model is kept in its .evie/evie.json, which is used only while it is trusted.",
    }
  }
  if (listed.model === undefined) {
    return { pickable: true, shown: view.model.name, own: false, about: `New sessions here start on evie's default. Pick another for this workspace alone.${fromEnvironment}` }
  }
  return { pickable: true, shown: listed.model, own: true, about: `New sessions here start on this model. Sessions already open keep theirs.${fromEnvironment}` }
}

// What Remove says of the workspace's sessions, which are deleted with it,
// and the words on the button that confirms it.
export function removeWords(sessions: number): { sessions: string; button: string } {
  if (sessions === 0) return { sessions: "It has no sessions.", button: "Remove" }
  if (sessions === 1) return { sessions: "Its one session, and the subagents it started, are deleted for good.", button: "Delete 1 session and remove" }
  return { sessions: `Its ${sessions} sessions, and the subagents they started, are deleted for good.`, button: `Delete ${sessions} sessions and remove` }
}
