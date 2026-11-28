import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import type { SettingsChange } from "../../src/core/types.ts"
import { Button } from "./components/ui/button.tsx"
import { ArrowUUpLeft } from "./icons.tsx"
import { cn } from "./lib/utils.ts"
import { onThisComputer, type ServerSettings, type Standing } from "./server-settings.ts"
import { Spinner } from "./Spinner.tsx"
import { Words } from "./Words.tsx"

// The parts of a settings screen that the settings window and a
// workspace's Settings tab share: a setting's row, what the server said
// when it refused a change, the note that some settings change only on the
// computer evie runs on, the bar that restarts the server once a change
// waits for it, and sending changes one at a time.

// Whether this page is on the computer evie runs on, from its own address.
export const here = onThisComputer(location.origin)

// The setting a search went to, which its row shows for a moment.
export const Found = createContext<string | undefined>(undefined)

// Said where settings only the computer evie runs on changes, when this
// page is elsewhere.
export function OnlyThere({ what }: { what: string }) {
  return here ? null : <p className="text-text">{what} can be changed only on the computer evie runs on.</p>
}


// One setting, as T3 Code's row: its title, then, once changed from its
// default, a reset; what it is for and how it stands under them; and the
// control on the right, or below them when the page is narrow. A setting
// a search went to is shown for a moment.
export function Row({
  id,
  title,
  about,
  standing,
  control,
  label,
  reset,
}: {
  id: string
  title: ReactNode
  about?: ReactNode
  standing?: Standing
  control?: ReactNode
  label: string
  reset?: { label: string; reset(): void } | undefined
}) {
  const found = useContext(Found) === id
  return (
    <section
      data-setting={id}
      tabIndex={-1}
      aria-label={label}
      className={cn("@container px-3 py-3 outline-none transition-colors motion-reduce:transition-none wide:px-4", found && "rounded-md bg-surface-raised")}
    >
      <div className="flex flex-col gap-3 @min-[512px]:flex-row @min-[512px]:items-center @min-[512px]:gap-8">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h4 className="text-body font-medium break-words text-text">{title}</h4>
            {reset !== undefined && (
              <Button variant="icon" aria-label={reset.label} title="Reset to default" onClick={reset.reset} className="size-reset rounded-sm [&>svg]:size-icon-xs">
                <ArrowUUpLeft />
              </Button>
            )}
          </div>
          {about !== undefined && <div className="max-w-settings-about min-w-0 text-caption text-text-muted">{about}</div>}
          {standing !== undefined && (
            <p className="text-caption">
              <span className="text-text">{standing.word}</span>
              {standing.note !== undefined && <span className="text-text-muted">. {standing.note}</span>}
            </p>
          )}
        </div>
        {control !== undefined && <div className="flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2 @min-[512px]:w-auto @min-[512px]:justify-end">{control}</div>}
      </div>
    </section>
  )
}


// What the server said when it refused a change, under the row it was made in.
export function Refused({ words }: { words: string | undefined }) {
  return words === undefined ? null : (
    <p role="alert" className="px-3 pb-3 text-body text-text wide:px-4">
      <Words text={words} />
    </p>
  )
}


export type Change = (change: SettingsChange) => Promise<string | undefined>

// Sends changes one at a time, and keeps what the server said when it
// refused the last, with where on the page it was made. `send` says
// whether the change was made.
export function useSending(change: Change) {
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<{ at: string; words: string }>()
  async function send(made: SettingsChange, at = ""): Promise<boolean> {
    setBusy(true)
    const said = await change(made)
    setBusy(false)
    setRefused(said === undefined ? undefined : { at, words: said })
    return said === undefined
  }
  return { busy, send, refusedAt: (at = "") => (refused?.at === at ? refused.words : undefined) }
}


// Along the page's foot while a change waits for the server to start
// again: what that is, and Restart to apply. While it restarts, it says so,
// until the server started in its place answers; then that it has.
export function RestartBar({ settings, className }: { settings: ServerSettings; className?: string }) {
  const { view, restarting } = useSyncExternalStore(settings.subscribe, settings.state)
  const [refused, setRefused] = useState<string>()
  // Whether a restart asked for here has finished, to say so.
  const [restarted, setRestarted] = useState(false)
  const was = useRef(restarting)
  useEffect(() => {
    if (was.current && !restarting && refused === undefined) setRestarted(true)
    was.current = restarting
  }, [restarting, refused])
  const waiting = view?.restart === true
  async function restart() {
    setRestarted(false)
    setRefused(await settings.restart())
  }
  // The status region is always on the page, and only what is in it comes
  // and goes, so that a screen reader, which listens to a region already
  // there, says it.
  return (
    <div role="status" className="shrink-0">
      {(waiting || restarting || restarted || refused !== undefined) && (
        <div className={cn("flex flex-col gap-3 border-t border-line px-6 py-4 @min-[600px]:flex-row @min-[600px]:items-center @min-[600px]:justify-between", className)}>
          <p className={cn("flex items-center gap-2 text-caption", restarting ? "text-text-muted" : "text-text")}>
            {restarting ? (
              <>
                <Spinner />
                Restarting evie's server. This page connects again by itself.
              </>
            ) : refused !== undefined ? (
              <Words text={refused} />
            ) : waiting ? (
              "Some changes apply once evie's server starts again. Work in progress carries on where it was."
            ) : (
              "Restarted. Every change applies now."
            )}
          </p>
          {waiting && !restarting && (
            <Button variant="primary" onClick={() => void restart()}>
              Restart to apply
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

