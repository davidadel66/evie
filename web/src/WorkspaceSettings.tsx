import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import type { ListedProject, ProjectUsage, UsagePeriod } from "../../src/core/types.ts"
import { openFolder } from "./card.ts"
import { ModelPicker, type ModelChoice } from "./Composer.tsx"
import { Button } from "./components/ui/button.tsx"
import type { Connection } from "./connection.ts"
import { FolderPath } from "./FolderPath.tsx"
import { CaretDown } from "./icons.tsx"
import { modelName, type Model } from "./models.ts"
import { cachedWords, costWords, openProjectUsage, tokenWords, type ProjectUsageView } from "./project-usage.ts"
import { openProjectInstructions, type ProjectInstructionsView } from "./project-instructions.ts"
import { openServerSettings, type ServerSettings, type SettingsState } from "./server-settings.ts"
import { noticeForList } from "./session-list.ts"
import type { SessionList, Sessions } from "./sessions.ts"
import { here, OnlyThere, Refused, RestartBar, Row, useSending } from "./settings-parts.tsx"
import { removeWorkspace } from "./workspace-actions.ts"
import { folderWords, modelRow, removeWords, type ModelStanding } from "./workspace-settings.ts"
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

const NO_SETTINGS: SettingsState = { view: undefined, problem: undefined, restarting: false, draft: undefined }
const noopSubscribe = () => () => {}

// ---- This workspace ----------------------------------------------------------------------------

// The workspace itself, in one box of rows, as the settings window draws
// its settings, and under it the bar that restarts the server once a
// change waits for that.
function ThisWorkspaceSection({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [settings, setSettings] = useState<ServerSettings>()
  useEffect(() => {
    const opened = openServerSettings(connection)
    setSettings(opened)
    return () => opened.close()
  }, [connection])
  const state = useSyncExternalStore(settings?.subscribe ?? noopSubscribe, settings?.state ?? (() => NO_SETTINGS))
  const listed = state.view?.projects.find((each) => each.id === project.id)
  return (
    <Section title="This workspace" about="Where it lives, whether its own settings file is used, and the model its new sessions start on.">
      <div className="flex flex-col rounded-md border border-line bg-surface [&>*+*]:border-t [&>*+*]:border-line">
        <FolderRow connection={connection} project={project} />
        {settings && state.view && listed ? (
          <>
            <TrustedRow settings={settings} project={project} trusted={listed.trusted} />
            <ModelRow connection={connection} settings={settings} row={modelRow(state.view, project.id)} project={project} />
          </>
        ) : (
          <p role="status" className="px-3 py-3 text-caption text-text-muted wide:px-4">
            {state.problem ?? "Reading this workspace's settings."}
          </p>
        )}
      </div>
      {settings && <RestartBar settings={settings} className="rounded-md border border-line px-3 wide:px-4" />}
    </Section>
  )
}

function FolderRow({ connection, project }: { connection: Connection; project: ListedProject }) {
  const [refused, setRefused] = useState<string>()
  return (
    <div>
      <Row
        id="folder"
        label="Folder"
        title="Folder"
        about={
          <>
            <FolderPath folder={project.folder} shown={project.fromHome ?? project.folder} />
            <span>{folderWords(project)}</span>
          </>
        }
        {...(here && {
          control: (
            <Button variant="quiet" onClick={() => void openFolder(connection, project.id).then(setRefused)}>
              Open folder
            </Button>
          ),
        })}
      />
      <Refused words={refused} />
    </div>
  )
}

function TrustedRow({ settings, project, trusted }: { settings: ServerSettings; project: ListedProject; trusted: boolean }) {
  const { busy, send, refusedAt } = useSending((made) => settings.change(made))
  return (
    <div>
      <Row
        id="trusted"
        label="Trusted"
        title="Trusted"
        about={
          <>
            {trusted ? (
              <>
                Its own settings file, <Code>.evie/evie.json</Code>, is used: the model below, and any plugins and permissions it lists.
              </>
            ) : (
              <>
                Its own settings file, <Code>.evie/evie.json</Code>, is not used. Trusted, it can load plugins, which run with your full permissions, and switch protections off.
              </>
            )}
            <OnlyThere what="Whether it is trusted" />
          </>
        }
        {...(here && {
          control: trusted ? (
            <Button variant="quiet" disabled={busy} onClick={() => void send({ project: project.id, trusted: false })}>
              Stop trusting
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void send({ project: project.id, trusted: true })}>
              Trust
            </Button>
          ),
        })}
      />
      <Refused words={refusedAt()} />
    </div>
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
  // Listed once: `list` is made again on each drawing, so it is left out of what this waits on.
  useEffect(() => {
    if (wanted && models === undefined) list().catch(() => {})
  }, [wanted])
  return { models, list }
}

function ModelRow({ connection, settings, row, project }: { connection: Connection; settings: ServerSettings; row: ModelStanding; project: ListedProject }) {
  const [picking, setPicking] = useState(false)
  const { busy, send, refusedAt } = useSending((made) => settings.change(made))
  const { models, list } = useModels(connection, row.pickable && here)
  const shown = row.shown === undefined ? "No model set" : modelName(models, row.shown)
  // A model picked that the server refuses is said in the picker, which stays open.
  const choice: ModelChoice = { current: row.shown, list, pick: (model) => settings.change({ project: project.id, model }) }
  return (
    <div>
      <Row
        id="model"
        label="Model"
        title="Model"
        about={
          <>
            {row.about}
            {row.pickable && <OnlyThere what="Its model" />}
          </>
        }
        control={
          here && row.pickable ? (
            <div className="relative flex flex-wrap items-center gap-2">
              {row.own && (
                <Button variant="quiet" disabled={busy} onClick={() => void send({ project: project.id, model: null })}>
                  Use evie's default
                </Button>
              )}
              <Button
                aria-haspopup="dialog"
                aria-expanded={picking}
                data-picker-toggle=""
                title={row.shown}
                onClick={() => setPicking((open) => !open)}
                className="min-w-settings-select justify-between font-normal"
              >
                <span className="truncate">{shown}</span>
                <CaretDown className="size-icon-control text-text-muted" />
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
      />
      <Refused words={refusedAt()} />
    </div>
  )
}

// ---- Remove ------------------------------------------------------------------------------------

// Removing the workspace from evie, its sessions deleted for good, asked
// once more in place, saying how many go, before anything is deleted. Once
// removed, the page goes back to the session view, whose list says what
// could not be removed, if anything.
function RemoveSection({ connection, project, sessions, list }: { connection: Connection; project: ListedProject; sessions: Sessions; list: SessionList }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string>()
  const words = removeWords(list.sessions.filter((each) => each.project === project.id).length)
  const remove = async () => {
    setBusy(true)
    const removed = await removeWorkspace(connection, sessions, project.id)
    if ("problem" in removed) {
      setRefused(removed.problem)
      setBusy(false)
      return
    }
    if (removed.leftOver.length > 0) noticeForList(`${project.name} was removed, but not all that evie kept for it could be removed. ${removed.leftOver.join(" ")}`)
    location.hash = "#"
  }
  return (
    <Section
      title="Remove from evie"
      about={`Forgets ${project.name} in evie, and its folder leaves the trusted list with its saved permissions. ${list.listed ? words.sessions : ""} The folder, and everything in it, stays as it is.`}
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
          <Refused words={refused} />
        </div>
      ) : (
        <div>
          <Button
            variant="quiet"
            disabled={!list.listed}
            title={list.listed ? undefined : "Waiting for its sessions to be listed"}
            className="border border-status-failed/55 text-status-failed hover:text-status-failed"
            onClick={() => setConfirming(true)}
          >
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
