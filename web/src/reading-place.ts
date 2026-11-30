import { useEffect, useLayoutEffect, useRef } from "react"

// The owner's place in a conversation as it grows, for the session view's
// conversation and the workspace's side chat alike. The owner who is at the
// bottom is kept there as new text comes; one who has scrolled up is left
// where they are, as the page before is added above them; and within half
// a screen of the top, the page before is read.

// How near the bottom, in pixels, counts as at the bottom, so that a
// reply's last line wrapping does not count as scrolling up.
const AT_BOTTOM = 32
// How many of the first items are remembered to keep the owner's place.
const ANCHORS = 5
// How far, in pixels, where the conversation is scrolled to can settle
// below where it was put without the owner having scrolled up: its end is
// not always at a whole pixel, and the browser then reads a pixel less once
// it has scrolled there than straight after being told to.
const SETTLES = 1

// Gives the two boxes to draw the conversation in, the one that scrolls
// and its content, what to do when it is scrolled, and the way back to its
// end. `mark` is the attribute each item drawn carries with its key, such
// as "data-item". `readEarlier` reads the page before, where there can be
// one. `scrolledUp` is told when the owner leaves the bottom, and when they
// are back at it. `of` is what is being read, such as the conversation.
export function useReadingPlace({ mark, readEarlier, scrolledUp, of }: { mark: string; readEarlier?: (() => void) | undefined; scrolledUp?: (up: boolean) => void; of?: unknown }) {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // Whether the owner is at the bottom, to be kept there; and where the
  // first few items were as last drawn, to keep the owner's place when
  // something is added above them, such as the page before.
  const stuck = useRef(true)
  const drawn = useRef<{ key: string; top: number }[]>([])
  // Where the conversation was last scrolled to, by the owner or to keep
  // them at the bottom, to know the owner scrolling up from the conversation
  // growing below them; and the frame asked for to keep the owner at the
  // bottom, while it waits, which is let go with the conversation it was
  // asked for.
  const lastTop = useRef(0)
  const following = useRef(0)
  useLayoutEffect(
    () => () => {
      cancelAnimationFrame(following.current)
      following.current = 0
    },
    [of],
  )
  // The first items drawn and where each is.
  const firstItems = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>(`[${mark}]`)].slice(0, ANCHORS).map((each) => ({ key: each.getAttribute(mark)!, top: each.offsetTop }))
  const toBottom = (box: HTMLDivElement) => {
    box.scrollTop = box.scrollHeight
    lastTop.current = box.scrollTop
  }

  // Within half a screen of the top, the page before is read.
  const readIfNearTop = () => {
    const box = scroller.current
    if (box && readEarlier && box.scrollTop < box.clientHeight / 2) readEarlier()
  }
  // The owner stays at the bottom while near it, and until they scroll up:
  // the conversation growing below them, faster than they are kept at the
  // bottom, does not count. Once they leave it, where the first few items
  // are is taken, which is otherwise taken only while they are away.
  function onScroll() {
    const box = scroller.current!
    const top = box.scrollTop
    const was = stuck.current
    stuck.current = box.scrollHeight - top - box.clientHeight <= AT_BOTTOM || (was && top >= lastTop.current - SETTLES)
    lastTop.current = top
    if (was && !stuck.current) drawn.current = firstItems(box)
    scrolledUp?.(!stuck.current)
    readIfNearTop()
  }
  function toLatest() {
    const box = scroller.current!
    stuck.current = true
    toBottom(box)
    scrolledUp?.(false)
  }

  // After each change, before it is shown: kept at the bottom, or moved by
  // as far as the first of the items drawn last time that is still there.
  // A few are kept, since the first can change as the page before joins
  // its turn to the rest. At the bottom, it is kept there once a frame,
  // however often it was drawn since, just before the frame is shown:
  // asking how tall the conversation is, or where anything in it is, lays
  // all of it out, which for every piece of a fast stream into a long
  // session was most of a phone's time.
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    if (stuck.current) {
      following.current ||= requestAnimationFrame(() => {
        following.current = 0
        const box = scroller.current
        if (!box || !stuck.current) return
        toBottom(box)
        readIfNearTop()
      })
      return
    }
    const placed = (key: string) => box.querySelector<HTMLElement>(`[${mark}="${CSS.escape(key)}"]`)
    const anchor = drawn.current.find((each) => placed(each.key) !== null)
    if (anchor) box.scrollTop += placed(anchor.key)!.offsetTop - anchor.top
    drawn.current = firstItems(box)
    readIfNearTop()
  })
  // What grows by itself, as a reply being written, a reply rewrapping when
  // the window is resized, or a line of steps opened at the bottom.
  useEffect(() => {
    const box = scroller.current
    if (!box || !content.current) return
    const watch = new ResizeObserver(() => {
      if (stuck.current) toBottom(box)
    })
    watch.observe(content.current)
    watch.observe(box)
    return () => watch.disconnect()
  }, [])

  return { scroller, content, onScroll, toLatest }
}
