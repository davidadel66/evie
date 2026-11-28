import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import type { ListedProject, ProjectUsage, SettingsView, UsagePeriod } from "../../src/core/types.ts"
import { openFolder } from "./card.ts"
import { ModelPicker, type ModelChoice } from "./Composer.tsx"
import { Button } from "./components/ui/button.tsx"
import type { Connection } from "./connection.ts"
import { FolderPath } from "./FolderPath.tsx"
import { CaretDown } from "./icons.tsx"
import { modelName, type Model } from "./models.ts"
import { cachedWords, costWords, openProjectUsage, tokenWords, type ProjectUsageView } from "./project-usage.ts"
import { openProjectInstructions, type ProjectInstructionsView } from "./project-instructions.ts"
import { onThisComputer, openServerSettings, type ServerSettings, type SettingsState } from "./server-settings.ts"
import type { SessionList, Sessions } from "./sessions.ts"
import { removeWorkspace } from "./workspace-actions.ts"
import { folderWords, modelRow, removeWords } from "./workspace-settings.ts"
import { Words } from "./Words.tsx"

// The workspace's Settings tab: what is set for this workspace alone, in
// sections divided by lines, as the Storage tab's content sits on the page
// with no cards. Its sections are read from evie's server as the tab opens.
// First the workspace itself, in one box of rows: its folder, whether its
// own settings file is trusted, and the model its new sessions start on,
// kept in that file. Then its usage: tokens and cost for today, the last 7
// days, the last 30 days and all time, summed from its sessions' logs. Then
// its instructions: the repository's own `AGENTS.md` or `CLAUDE.md`, shown
// as it is and never written, and the owner's notes for this workspace,
// kept in `.evie/instructions.md` and given to the model after the
// repository's file. Last, removing it from evie, its sessions with it.
export function WorkspaceSettings({ connection, project, sessions, list }: { connection: Connection; project: ListedProject; sessions: Sessions; list: SessionList }) {
  return (
    <section aria-label="Workspace settings" className="flex max-w-settings-content flex-col px-gutter py-5 [&>*+*]:mt-6 [&>*+*]:border-t [&>*+*]:border-line [&>*+*]:pt-6">
      <ThisWorkspaceSection connection={connection} project={project} />
      <UsageSection connection={connection} project={project} />
      <InstructionsSection connection={connection} project={project} />
      <RemoveSection connection={connection} project={project} sessions={sessions} list={list} />
    </section>
  )
}

// Whether this page is on the computer evie runs on, where a project's
// folder can be opened and its own settings changed.
const here = onThisComputer(location.origin)
const ONLY_HERE = "Can be changed only on the computer evie runs on."
const NO_SETTINGS: SettingsState = { view: undefined, problem: undefined, restarting: false, draft: undefined }
const noopSubscribe = () => () => {}

// ---- This workspace ----------------------------------------------------------------------------

function ThisWorkspaceSection({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [settings, setSettings] = useState<ServerSettings>()
  useEffect(() => {
    const opened = openServerSettings(connection)
    setSettings(opened)
    return () => opened.close()
  }, [connection])
  const state = useSyncExternalStore(settings?.subscribe ?? noopSubscribe, settings?.state ?? (() => NO_SETTINGS))
  return (
    <Section title="This workspace" about="Where it lives, whether its own settings file is used, and the model its new sessions start on.">
      <div className="flex flex-col rounded-md border border-line bg-surface [&>*+*]:border-t [&>*+*]:border-line">
        <FolderRow connection={connection} project={project} />
        {settings && state.view ? (
          <>
            <TrustedRow settings={settings} view={state.view} project={project} />
            <ModelRow connection={connection} settings={settings} view={state.view} project={project} />
            <RestartRow settings={settings} state={state} view={state.view} project={project} />
          </>
        ) : (
          <p role="status" className="px-4 py-3 text-caption text-text-muted">
            {state.problem ?? "Reading this workspace's settings."}
          </p>
        )}
      </div>
    </Section>
  )
}

// One row of the box: its title and what it says under it on the left, its
// control on the right, or under them when the tab is narrow.
function Row({ title, about, control, problem }: { title: string; about: ReactNode; control?: ReactNode; problem?: string | undefined }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_20rem] flex-col gap-0.5">
          <h3 className="text-body font-medium text-text">{title}</h3>
          <div className="text-caption text-text-muted">{about}</div>
        </div>
        {control}
      </div>
      {problem !== undefined && (
        <p role="alert" className="text-caption break-words text-status-failed">
          {problem}
        </p>
      )}
    </div>
  )
}

function FolderRow({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [problem, setProblem] = useState<string>()
  return (
    <Row
      title="Folder"
      about={
        <>
          <FolderPath folder={project.folder} shown={project.fromHome ?? project.folder} />
          <span>{folderWords(project)}</span>
        </>
      }
      control={
        here ? (
          <Button variant="quiet" className="border border-line" onClick={() => void openFolder(connection, project.id).then(setProblem)}>
            Open folder
          </Button>
        ) : undefined
      }
      problem={problem}
    />
  )
}

function TrustedRow({ settings, view, project }: { settings: ServerSettings; view: SettingsView; project: ListedProject }) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const trusted = view.projects.find((each) => each.id === project.id)?.trusted === true
  const trust = async (to: boolean) => {
    setBusy(true)
    setProblem(await settings.change({ project: project.id, trusted: to }))
    setBusy(false)
  }
  return (
    <Row
      title="Trusted"
      about={
        trusted ? (
          <>
            Its own settings file, <Code>.evie/evie.json</Code>, is used: the model below, and any plugins and permissions it lists.
          </>
        ) : (
          <>
            Its own settings file, <Code>.evie/evie.json</Code>, is not used. Trusted, it can load plugins, which run with your full permissions, and switch protections off.
          </>
        )
      }
      control={
        here ? (
          trusted ? (
            <Button variant="quiet" className="border border-line" disabled={busy} onClick={() => void trust(false)}>
              Stop trusting
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void trust(true)}>
              Trust
            </Button>
          )
        ) : (
          <span className="text-caption text-text-muted">{ONLY_HERE}</span>
        )
      }
      problem={problem}
    />
  )
}

// The models the picker offers, by their ids and names, listed once the row
// can pick one, for the name of the one shown; none until then, or when
// they cannot be listed.
function useModels(connection: Connection, wanted: boolean): { models: Model[] | undefined; list(): Promise<Model[]> } {
  const [models, setModels] = useState<Model[]>()
  const list = async () => {
    const now = connection.state()
    if (now.status !== "connected") throw new Error("Not connected to evie's server just now. Wait until it is connected.")
    const listed = await now.evie.send({ type: "list_models" })
    setModels(listed)
    return listed
  }
  useEffect(() => {
    if (wanted && models === undefined) list().catch(() => {})
  }, [wanted])
  return { models, list }
}

function ModelRow({ connection, settings, view, project }: { connection: Connection; settings: ServerSettings; view: SettingsView; project: ListedProject }) {
  const row = modelRow(view, project.id)
  const [picking, setPicking] = useState(false)
  const [problem, setProblem] = useState<string>()
  const { models, list } = useModels(connection, row.pickable && here)
  const set = async (model: string | null) => {
    const refused = await settings.change({ project: project.id, model })
    setProblem(refused)
    return refused
  }
  const shown = row.shown === undefined ? "No model set" : modelName(models, row.shown)
  const choice: ModelChoice = { current: row.shown, list, pick: (id) => set(id) }
  return (
    <Row
      title="Model"
      about={row.about}
      control={
        here && row.pickable ? (
          <div className="relative flex flex-wrap items-center gap-2">
            {row.own && (
              <Button variant="quiet" onClick={() => void set(null)}>
                Use evie's default
              </Button>
            )}
            <Button
              aria-haspopup="dialog"
              aria-expanded={picking}
              data-picker-toggle=""
              title={row.shown}
              onClick={() => setPicking((open) => !open)}
              className="min-w-[14rem] justify-between font-normal"
            >
              <span className="truncate">{shown}</span>
              <CaretDown className="size-icon-caret shrink-0 opacity-70" />
            </Button>
            {picking && (
              <div className="absolute top-full right-0 w-[min(40rem,calc(100vw-2rem))]">
                <ModelPicker below model={choice} close={() => setPicking(false)} />
              </div>
            )}
          </div>
        ) : (
          <span title={row.shown} className="text-body text-text-muted">
            {shown}
          </span>
        )
      }
      problem={problem}
    />
  )
}

// What the box says once a change in it waits for the server to start
// again, with the button that starts it again; and while it does, so.
function RestartRow({ settings, state, view, project }: { settings: ServerSettings; state: SettingsState; view: SettingsView; project: ListedProject }) {
  const [problem, setProblem] = useState<string>()
  const pending = view.projects.find((each) => each.id === project.id)?.pending === true
  if (!pending && !state.restarting) return null
  return (
    <div className="flex flex-col gap-2 rounded-b-md bg-surface-raised px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-caption text-text">
          {state.restarting ? "Restarting evie's server. This page connects again by itself." : "A change here applies once evie's server starts again."}
        </p>
        {!state.restarting && (
          <Button variant="primary" onClick={() => void settings.restart().then(setProblem)}>
            Restart to apply
          </Button>
        )}
      </div>
      {problem !== undefined && (
        <p role="alert" className="text-caption break-words text-status-failed">
          {problem}
        </p>
      )}
    </div>
  )
}

// ---- Remove ------------------------------------------------------------------------------------

// Removing the workspace from evie, its sessions deleted for good, asked
// once more in place, saying how many go, before anything is deleted. Once
// removed, the page goes back to the session view.
function RemoveSection({ connection, project, sessions, list }: { connection: Connection; project: ListedProject; sessions: Sessions; list: SessionList }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const words = removeWords(list.sessions.filter((each) => each.project === project.id).length)
  const remove = async () => {
    setBusy(true)
    const removed = await removeWorkspace(connection, sessions, project.id)
    if ("problem" in removed) {
      setProblem(removed.problem)
      setBusy(false)
      return
    }
    location.hash = "#"
  }
  return (
    <Section
      title="Remove from evie"
      about={`Forgets ${project.name} in evie, and its folder leaves the trusted list with its saved permissions. ${words.sessions} The folder, and everything in it, stays as it is.`}
    >
      {confirming ? (
        <div role="group" aria-labelledby="remove-workspace-title" className="flex flex-col gap-3 rounded-md border border-line bg-surface-raised p-4">
          <h3 id="remove-workspace-title" className="text-label font-semibold text-text">
            Remove {project.name} from evie?
          </h3>
          <p className="text-body text-text-muted">
            {words.sessions} This can't be undone. The folder <Code>{project.fromHome ?? project.folder}</Code> stays as it is.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button disabled={busy} onClick={() => void remove()} className="bg-status-failed text-bg">
              {words.button}
            </Button>
          </div>
          {problem !== undefined && (
            <p role="alert" className="text-caption break-words text-status-failed">
              {problem}
            </p>
          )}
        </div>
      ) : (
        <div>
          <Button variant="quiet" className="border border-status-failed/55 text-status-failed hover:text-status-failed" onClick={() => setConfirming(true)}>
            Remove from evie…
          </Button>
        </div>
      )}
    </Section>
  )
}

// A section: its title, what it is for, then its content.
function Section({ title, about, children }: { title: string; about: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-label font-medium text-text">{title}</h2>
        <div className="max-w-settings-about text-caption text-text-muted">{about}</div>
      </div>
      {children}
    </div>
  )
}

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-code">{children}</code>

function UsageSection({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [opened, setOpened] = useState<{ project: string; view: ProjectUsageView }>()
  useEffect(() => {
    const view = openProjectUsage(connection, project.id)
    setOpened({ project: project.id, view })
    return () => view.close()
  }, [connection, project.id])
  if (opened?.project !== project.id) return null
  return <Usage view={opened.view} />
}

const PERIODS: { key: keyof ProjectUsage; name: string }[] = [
  { key: "today", name: "Today" },
  { key: "week", name: "7 days" },
  { key: "month", name: "30 days" },
  { key: "all", name: "All time" },
]

function Usage({ view }: { view: ProjectUsageView }) {
  const { read, problem } = useSyncExternalStore(view.subscribe, view.state)
  const about = (
    <p>
      What this workspace's sessions, and the subagents they started, have used, added up from their replies. The cost is what the provider charged; replies made before evie
      began recording it show their tokens only. Replies stopped part way, and the requests that compact a conversation or name a session, are not counted.
    </p>
  )
  if (read === undefined) {
    return (
      <Section title="Usage" about={about}>
        <p role="status" className="text-caption text-text-muted">
          {problem === undefined ? "Reading the usage from evie's server" : <Words text={problem} />}
        </p>
      </Section>
    )
  }
  return (
    <Section title="Usage" about={about}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[32rem] text-left text-body">
          <thead>
            <tr className="text-caption text-text-muted">
              <th scope="col" className="py-1 pr-4 font-normal">
                <span className="sr-only">Period</span>
              </th>
              {["Cost", "Sent", "Written", "From cache", "Sessions"].map((name) => (
                <th key={name} scope="col" className="py-1 pr-4 text-right font-normal">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PERIODS.map(({ key, name }) => (
              <UsageRow key={key} name={name} period={read[key]} />
            ))}
          </tbody>
        </table>
      </div>
      {read.all.unpriced > 0 && (
        <p className="text-caption text-text-muted">
          {read.all.unpriced} {read.all.unpriced === 1 ? "reply" : "replies"} made before the cost was recorded {read.all.unpriced === 1 ? "has" : "have"} no cost, so the costs are short by them.
        </p>
      )}
      {/* A refresh that failed says so, while the numbers read before stay. */}
      {problem !== undefined && (
        <p role="alert" className="text-caption text-text">
          <Words text={problem} />
        </p>
      )}
      <div className="flex justify-end">
        <Button variant="quiet" onClick={() => view.refresh()}>
          Refresh
        </Button>
      </div>
    </Section>
  )
}

function UsageRow({ name, period }: { name: string; period: UsagePeriod }) {
  const cells = [
    // A period with replies none of which has a cost has none to show.
    period.replies > 0 && period.unpriced === period.replies ? "–" : costWords(period.cost),
    tokenWords(period.inputTokens),
    tokenWords(period.outputTokens),
    cachedWords(period) ?? "–",
    String(period.sessions),
  ]
  return (
    <tr className="border-t border-line">
      <th scope="row" className="py-2 pr-4 font-medium text-text">
        {name}
      </th>
      {cells.map((cell, index) => (
        <td key={index} className="py-2 pr-4 text-right tabular-nums text-text">
          {cell}
        </td>
      ))}
    </tr>
  )
}

function InstructionsSection({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [opened, setOpened] = useState<{ project: string; view: ProjectInstructionsView }>()
  useEffect(() => {
    const view = openProjectInstructions(connection, project.id)
    setOpened({ project: project.id, view })
    return () => view.close()
  }, [connection, project.id])
  if (opened?.project !== project.id) return null
  return <Instructions view={opened.view} />
}

function Instructions({ view }: { view: ProjectInstructionsView }) {
  const { read, draft, problem } = useSyncExternalStore(view.subscribe, view.state)
  const [saved, setSaved] = useState(false)
  const [refused, setRefused] = useState<string>()
  const [busy, setBusy] = useState(false)
  async function save() {
    setBusy(true)
    const said = await view.save()
    setBusy(false)
    setRefused(said)
    setSaved(said === undefined)
  }
  const about = (
    <p>
      How you want evie to work in this workspace, told to it before every message, from the next one. A repository's own <Code>AGENTS.md</Code> or <Code>CLAUDE.md</Code> is
      used as it is and never changed here. Your notes are kept in <Code>.evie/instructions.md</Code>, come after it, and win where they differ.
    </p>
  )
  if (read === undefined) {
    return (
      <Section title="Instructions" about={about}>
        <p role="status" className="text-caption text-text-muted">
          {problem === undefined ? "Reading the instructions from evie's server" : <Words text={problem} />}
        </p>
      </Section>
    )
  }
  return (
    <Section title="Instructions" about={about}>
      <div className="flex flex-col gap-1">
        <h3 className="text-body font-medium text-text">From the repository</h3>
        {read.repo === undefined ? (
          <p className="text-caption text-text-muted">
            This workspace's folder has no <Code>AGENTS.md</Code> or <Code>CLAUDE.md</Code>.
          </p>
        ) : (
          <>
            <p className="text-caption text-text-muted">
              <Code>{read.repo.name}</Code> is in use{read.repo.cut ? ", up to its size limit" : ""}. Read only.
              {read.ignored.length > 0 && (
                <>
                  {" "}
                  <Code>{read.ignored.join(", ")}</Code> also {read.ignored.length === 1 ? "has" : "have"} text and is left out: evie uses the first it finds.
                </>
              )}
            </p>
            <pre
              tabIndex={0}
              aria-label={`${read.repo.name}, read only`}
              className="max-h-64 overflow-auto rounded-md border border-line p-3 font-mono text-code whitespace-pre-wrap text-text-muted"
            >
              {read.repo.text}
            </pre>
          </>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="text-body font-medium text-text">Your notes for this workspace</h3>
        <textarea
          aria-label="Your notes for this workspace"
          value={draft ?? read.notes}
          disabled={!read.canWrite}
          onChange={(event) => {
            view.edit(event.target.value)
            setSaved(false)
          }}
          rows={10}
          className="w-full resize-y rounded-md border border-line bg-transparent p-3 text-field text-text placeholder:text-text-muted disabled:opacity-60"
          placeholder="Such as: run the tests before saying a change is done, and never touch the generated files."
        />
        {!read.canWrite && (
          <p role="alert" className="text-caption text-text">
            This workspace's .evie folder is a link, or inside evie's data folder, so notes cannot be saved for it.
          </p>
        )}
        <div className="flex min-h-control items-center justify-end gap-3">
          {draft !== undefined && <span className="text-caption text-text-muted">Not saved yet</span>}
          {draft === undefined && saved && <span className="text-caption text-text-muted">Saved</span>}
          {draft !== undefined && (
            <Button disabled={busy} onClick={() => void save()}>
              Save
            </Button>
          )}
        </div>
        {refused !== undefined && (
          <p role="alert" className="text-body text-text">
            <Words text={refused} />
          </p>
        )}
      </div>
    </Section>
  )
}
