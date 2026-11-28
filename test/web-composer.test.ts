import { expect, test } from "bun:test"
import { ATTACHMENT_LIMIT } from "../src/core/types.ts"
import { attachable, CHIP, choiceAt, choiceKey, commandIn, confirmsInput, contextMeter, earlierMessages, mentionAt, menuKey, NO_HISTORY, partsOf, pickFile, primaryOf, rankCommands, rankFiles, recallStep, recorded, redone, replaced, shownOf, slashAt, slashItems, sliceOf, textOf, undone, type Part } from "../web/src/composer.ts"

// The message box's rules, apart from its screen: the menu a slash opens,
// and how it is filtered and ranked as the owner types.

const COMMANDS = [
  { name: "skills", description: "List your skills." },
  { name: "mode", description: "Show or change how freely evie may act." },
  { name: "model", description: "Show the model in use, or switch to the one named." },
  { name: "compact", description: "Replace the older part of the conversation with a summary, to save room." },
  { name: "jobs", description: "List the background jobs." },
  { name: "release-notes", description: "Write the release notes.", kind: "skill" },
  { name: "unmodelled", description: "A skill with model in its name.", kind: "skill" },
]
const names = (items: { name: string }[]) => items.map((item) => item.name)

test("a slash at the start of a word, up to the caret, opens the menu with what follows it, and anywhere else it does not", () => {
  expect(slashAt("/", 1)).toEqual({ from: 0, query: "", first: true })
  expect(slashAt("/mo", 3)).toEqual({ from: 0, query: "mo", first: true })
  expect(slashAt("Use /mo", 7)).toEqual({ from: 4, query: "mo", first: false })
  expect(slashAt("line one\n/co", 12)).toEqual({ from: 9, query: "co", first: false })
  // Once the word has ended, or the caret is before the slash, the menu is closed.
  expect(slashAt("/model ", 7)).toBeUndefined()
  expect(slashAt("/model", 0)).toBeUndefined()
  // A path, or a slash inside a word, is not a command.
  expect(slashAt("src/app", 7)).toBeUndefined()
  expect(slashAt("/Users/me", 9)).toBeUndefined()
  expect(slashAt("", 0)).toBeUndefined()
})

test("at the start of a message the menu offers the model and every command and skill; in the middle of one, the model and the skills, which a message can name, by the start of their names", () => {
  expect(names(slashItems(COMMANDS, { query: "", first: true }))).toEqual(["model", "skills", "mode", "compact", "jobs", "release-notes", "unmodelled"])
  expect(names(slashItems(COMMANDS, { query: "", first: false }))).toEqual(["model", "release-notes", "unmodelled"])
  expect(names(slashItems(COMMANDS, { query: "mod", first: true }))).toEqual(["mode", "model", "unmodelled"])
  // In the middle of a message, a path such as /notes or /etc is not taken for a skill whose name only has it.
  expect(names(slashItems(COMMANDS, { query: "mod", first: false }))).toEqual(["model"])
  expect(names(slashItems(COMMANDS, { query: "notes", first: false }))).toEqual([])
  expect(names(slashItems(COMMANDS, { query: "Rel", first: false }))).toEqual(["release-notes"])
})

test("in the menu of a command's choices, Enter with no row highlighted runs the command as typed when nothing, or a whole choice, has been typed, and otherwise picks as in the menu of commands", () => {
  const modes = ["read-only", "manual", "auto"]
  // /mode alone shows the mode, and /mode auto typed out runs at once.
  expect(choiceKey("Enter", undefined, modes, "")).toBeUndefined()
  expect(choiceKey("Enter", undefined, ["auto"], "auto")).toBeUndefined()
  expect(choiceKey("Enter", undefined, ["auto", "manual"], "a")).toEqual({ pick: 0 })
  expect(choiceKey("Enter", 2, modes, "")).toEqual({ pick: 2 })
  expect(choiceKey("Tab", undefined, modes, "")).toEqual({ pick: 0 })
  expect(choiceKey("ArrowDown", undefined, modes, "")).toEqual({ highlight: 0 })
  expect(choiceKey("Escape", undefined, modes, "")).toEqual({ close: true })
})

test("after a command's name and a space, the word the caret is in is a choice for it, to the word's end; anywhere else it is not", () => {
  expect(choiceAt("/mode ", 6)).toEqual({ name: "mode", from: 6, to: 6, query: "" })
  expect(choiceAt("/mode au", 8)).toEqual({ name: "mode", from: 6, to: 8, query: "au" })
  expect(choiceAt("  /mode read-o", 14)).toEqual({ name: "mode", from: 8, to: 14, query: "read-o" })
  // The caret inside the word: what follows it in the word is replaced too.
  expect(choiceAt("/mode auto", 8)).toEqual({ name: "mode", from: 6, to: 10, query: "au" })
  // Not a command's first word, nor a command in the middle of a message.
  expect(choiceAt("/mode auto ", 11)).toBeUndefined()
  expect(choiceAt("use /mode au", 12)).toBeUndefined()
  expect(choiceAt("/mode", 5)).toBeUndefined()
  expect(choiceAt("/Users/me x", 11)).toBeUndefined()
})

test("the commands are ranked as typed: an exact name, then the start of a name, the start of a word in it, then anywhere in it", () => {
  expect(names(rankCommands(COMMANDS, ""))).toEqual(names(COMMANDS))
  expect(names(rankCommands(COMMANDS, "mode"))).toEqual(["mode", "model", "unmodelled"])
  expect(names(rankCommands(COMMANDS, "MOD"))).toEqual(["mode", "model", "unmodelled"])
  // The start of a word in a name wins over the same letters inside a word.
  expect(names(rankCommands([{ name: "footnotes", description: "" }, ...COMMANDS], "notes"))).toEqual(["release-notes", "footnotes"])
  // Only names are searched: a short word is in most descriptions.
  expect(names(rankCommands(COMMANDS, "summary"))).toEqual([])
  expect(rankCommands(COMMANDS, "zzz")).toEqual([])
})

test("in the menu, Up and Down move the highlight round, Enter or Tab picks it, or the first row when none is, and Escape closes it", () => {
  expect(menuKey("ArrowDown", undefined, 3)).toEqual({ highlight: 0 })
  expect(menuKey("ArrowDown", 0, 3)).toEqual({ highlight: 1 })
  expect(menuKey("ArrowDown", 2, 3)).toEqual({ highlight: 0 })
  expect(menuKey("ArrowUp", undefined, 3)).toEqual({ highlight: 2 })
  expect(menuKey("ArrowUp", 0, 3)).toEqual({ highlight: 2 })
  expect(menuKey("Enter", 1, 3)).toEqual({ pick: 1 })
  expect(menuKey("Tab", undefined, 3)).toEqual({ pick: 0 })
  expect(menuKey("Escape", 1, 3)).toEqual({ close: true })
  // Other keys are the box's own, such as a letter typed to narrow the menu.
  expect(menuKey("m", 1, 3)).toBeUndefined()
  // With no matching command, nothing can be picked or moved to, and Enter is the box's: it sends.
  expect(menuKey("ArrowDown", undefined, 0)).toBeUndefined()
  expect(menuKey("Enter", undefined, 0)).toBeUndefined()
  expect(menuKey("Escape", undefined, 0)).toEqual({ close: true })
})

test("a message that is a slash and a plain word is a command, with what follows it, as the terminal reads one; a path is a message", () => {
  expect(commandIn("/compact")).toEqual({ name: "compact", args: "" })
  expect(commandIn("  /model some/model  ")).toEqual({ name: "model", args: "some/model" })
  expect(commandIn("/release-notes for the\nspring release")).toEqual({ name: "release-notes", args: "for the\nspring release" })
  expect(commandIn("/Users/me/notes.md says what?")).toBeUndefined()
  expect(commandIn("/2fa")).toBeUndefined()
  expect(commandIn("Run /compact")).toBeUndefined()
  expect(commandIn("/")).toBeUndefined()
})

test("Up in an empty box brings back the owner's earlier messages, the latest first, and Down goes forward again, to an empty box after the latest", () => {
  // The same message sent twice running is brought back once.
  const entries = earlierMessages(["Plan the beds", "Water them", "Water them", "Weed them"])
  expect(entries).toEqual(["Plan the beds", "Water them", "Weed them"])

  const first = recallStep("back", entries, undefined, "")!
  expect(first.text).toBe("Weed them")
  const second = recallStep("back", entries, first.recalled, first.text)!
  expect(second.text).toBe("Water them")
  const third = recallStep("back", entries, second.recalled, second.text)!
  expect(third.text).toBe("Plan the beds")
  // At the earliest, Up stays there.
  expect(recallStep("back", entries, third.recalled, third.text)).toEqual(third)

  const forward = recallStep("forward", entries, third.recalled, third.text)!
  expect(forward.text).toBe("Water them")
  const latest = recallStep("forward", entries, recallStep("forward", entries, forward.recalled, forward.text)!.recalled, "Weed them")!
  expect(latest).toEqual({ recalled: undefined, text: "" })
})

test("what the owner typed is never replaced: Up and Down are the box's own once the text is not empty or not what was brought back", () => {
  const entries = ["Plan the beds", "Weed them"]
  expect(recallStep("back", entries, undefined, "A new message")).toBeUndefined()
  expect(recallStep("forward", entries, undefined, "")).toBeUndefined()
  const recalled = recallStep("back", entries, undefined, "")!
  expect(recallStep("back", entries, recalled.recalled, "Weed them, then water")).toBeUndefined()
  expect(recallStep("back", [], undefined, "")).toBeUndefined()
})

test("the context meter says how full the conversation is as a share of the size the loop compacts it at, which is 100%, with both sizes in words", () => {
  expect(contextMeter({ size: 0, compactsAt: 160_000 })).toEqual({ percent: "0%", size: "0", compactsAt: "160k" })
  expect(contextMeter({ size: 45_200, compactsAt: 160_000 })).toEqual({ percent: "28%", size: "45k", compactsAt: "160k" })
  expect(contextMeter({ size: 999, compactsAt: 1000 })).toEqual({ percent: "100%", size: "999", compactsAt: "1k" })
  expect(contextMeter({ size: 1_550, compactsAt: 200_000 })).toEqual({ percent: "1%", size: "1.6k", compactsAt: "200k" })
  // A conversation can be past it until its next request compacts it.
  expect(contextMeter({ size: 170_000, compactsAt: 160_000 })).toEqual({ percent: "106%", size: "170k", compactsAt: "160k" })
  expect(contextMeter({ size: 2_400_000, compactsAt: 0 })).toEqual({ percent: "0%", size: "2.4M", compactsAt: "0" })
})

// ---- @ mentions and attachments --------------------------------------------------------

test("an @ at the start of a word, up to the caret, opens the menu of the project's files with what follows it; one inside a word does not", () => {
  expect(mentionAt("@", 1)).toEqual({ from: 0, query: "" })
  expect(mentionAt("Look at @src/ap", 15)).toEqual({ from: 8, query: "src/ap" })
  expect(mentionAt("one\n@pl", 7)).toEqual({ from: 4, query: "pl" })
  expect(mentionAt("@plan.md ", 9)).toBeUndefined()
  expect(mentionAt("write to me@example.com", 23)).toBeUndefined()
  expect(mentionAt("@plan.md", 0)).toBeUndefined()
  expect(mentionAt("", 0)).toBeUndefined()
})

test("the files are ranked as the commands are: an exact name, then a name or a path that starts with what was typed, a word in the path that does, then anywhere in it", () => {
  const paths = ["README.md", "src/app.test.ts", "web/src/App.tsx", "docs/mapping.md", "test/apple.test.ts", "src/app.ts", "app"]
  expect(rankFiles(paths, "")).toEqual(paths)
  expect(rankFiles(paths, "app")).toEqual(["app", "src/app.ts", "src/app.test.ts", "web/src/App.tsx", "test/apple.test.ts", "docs/mapping.md"])
  expect(rankFiles(paths, "src/app")).toEqual(["src/app.ts", "src/app.test.ts", "web/src/App.tsx"])
  expect(rankFiles(paths, "test")).toEqual(["test/apple.test.ts", "src/app.test.ts"])
  expect(rankFiles(paths, "zzz")).toEqual([])
  // Only so many are shown.
  expect(rankFiles(Array.from({ length: 80 }, (_, at) => `file-${at}.md`), "file")).toHaveLength(50)
})

test("a file named in the box is a chip in the text, as T3 Code's are, sent as an @ and its path; to the caret and the menus it is one character", () => {
  const parts: Part[] = [{ text: "Read " }, { file: "recipes/apple-cake.md" }, { text: " and fix it" }]
  expect(textOf(parts)).toBe("Read @recipes/apple-cake.md and fix it")
  expect(shownOf(parts)).toBe(`Read ${CHIP} and fix it`)
  // A chip is no @ the caret is in, so it opens no menu.
  expect(mentionAt(shownOf([{ file: "plan.md" }]), 1)).toBeUndefined()
})

test("text put in the box, as an earlier message brought back, has each @ at a word's start, with what follows it up to a space or the end, as a chip", () => {
  expect(partsOf("Read @recipes/apple-cake.md and @notes.md")).toEqual([{ text: "Read " }, { file: "recipes/apple-cake.md" }, { text: " and " }, { file: "notes.md" }])
  expect(partsOf("@a.md\n@b.md")).toEqual([{ file: "a.md" }, { text: "\n" }, { file: "b.md" }])
  expect(partsOf("write to me@example.com, or @ noon")).toEqual([{ text: "write to me@example.com, or @ noon" }])
  expect(partsOf("")).toEqual([])
  for (const text of ["Read @a.md and @b.md", "@a.md", "no chips at all", "two  spaces @x\n"]) expect(textOf(partsOf(text))).toBe(text)
})

test("picking a file puts its chip in place of the @ and what was typed after it, with a space after it, and the caret after the space", () => {
  expect(pickFile([{ text: "Look at @ap now" }], { from: 8, query: "ap" }, 11, "src/app.ts")).toEqual({ parts: [{ text: "Look at " }, { file: "src/app.ts" }, { text: " now" }], caret: 10 })
  expect(pickFile([{ text: "@" }], { from: 0, query: "" }, 1, "plan.md")).toEqual({ parts: [{ file: "plan.md" }, { text: " " }], caret: 2 })
  expect(textOf(pickFile([{ text: "@" }], { from: 0, query: "" }, 1, "plan.md").parts)).toBe("@plan.md ")
})

test("a stretch of the text, a chip counted as one character, is replaced as a whole, and the caret goes after what took its place", () => {
  const parts: Part[] = [{ text: "ab" }, { file: "x.md" }, { text: "cd" }]
  expect(replaced(parts, 1, 4, [{ text: "Z" }])).toEqual({ parts: [{ text: "aZd" }], caret: 2 })
  expect(replaced(parts, 5, 5, [{ text: "\n" }])).toEqual({ parts: [{ text: "ab" }, { file: "x.md" }, { text: "cd\n" }], caret: 6 })
  expect(replaced(parts, 0, 5, [])).toEqual({ parts: [], caret: 0 })
})

test("a file larger than the limit is not attached, and the box says which and why", () => {
  const small = { name: "photo.png", size: 1200 }
  const large = { name: "video.mov", size: ATTACHMENT_LIMIT + 1 }
  const huge = { name: "disk.img", size: ATTACHMENT_LIMIT * 3 }

  expect(attachable([small])).toEqual({ taken: [small], problem: undefined })
  expect(attachable([small, large])).toEqual({ taken: [small], problem: "video.mov is larger than the 10 MB a file attached can be." })
  expect(attachable([large, huge]).problem).toBe("video.mov and disk.img are larger than the 10 MB a file attached can be.")
  expect(attachable([{ name: "exact.bin", size: ATTACHMENT_LIMIT }]).taken).toHaveLength(1)
})

test("a stretch of the box copied or cut is its words and its files as @ and their paths, so that pasted back, the files are chips again", () => {
  const parts: Part[] = [{ text: "Read " }, { file: "recipes/apple-cake.md" }, { text: " now" }]
  expect(textOf(sliceOf(parts, 0, 6))).toBe("Read @recipes/apple-cake.md")
  expect(textOf(sliceOf(parts, 3, 7))).toBe("d @recipes/apple-cake.md ")
  expect(sliceOf(parts, 5, 6)).toEqual([{ file: "recipes/apple-cake.md" }])
  expect(partsOf(textOf(sliceOf(parts, 5, 6)))).toEqual([{ file: "recipes/apple-cake.md" }])
})

test("the box's one action: Send; while evie works with nothing to send, Stop; with words, steering or, with mod held, queueing; and for a moment after a send, Send, off, so that a second click stops nothing", () => {
  const box = { editing: false, working: false, empty: true, modHeld: false, justSent: false }
  expect(primaryOf(box)).toEqual({ does: "send", disabled: true })
  expect(primaryOf({ ...box, empty: false })).toEqual({ does: "send", disabled: false })
  expect(primaryOf({ ...box, working: true })).toEqual({ does: "stop", disabled: false })
  expect(primaryOf({ ...box, working: true, empty: false })).toEqual({ does: "steer", disabled: false })
  expect(primaryOf({ ...box, working: true, empty: false, modHeld: true })).toEqual({ does: "queue", disabled: false })
  expect(primaryOf({ ...box, working: true, justSent: true })).toEqual({ does: "send", disabled: true })
  expect(primaryOf({ ...box, working: true, editing: true })).toEqual({ does: "update", disabled: false })
})

test("Enter that confirms what an input method is composing, as for Japanese or Chinese, does not send: while composing, as Safari's keyCode 229 says, or just after", () => {
  expect(confirmsInput({ isComposing: false, keyCode: 13 }, undefined, 1000)).toBe(false)
  expect(confirmsInput({ isComposing: true, keyCode: 13 }, undefined, 1000)).toBe(true)
  expect(confirmsInput({ isComposing: false, keyCode: 229 }, undefined, 1000)).toBe(true)
  // Safari ends the composition before the Enter's key comes.
  expect(confirmsInput({ isComposing: false, keyCode: 13 }, 990, 1000)).toBe(true)
  expect(confirmsInput({ isComposing: false, keyCode: 13 }, 500, 1000)).toBe(false)
})

test("the box's own undo history: each change is a step, typing runs into one, Undo goes back a step and Redo forward again, and a change after an undo forgets what was undone", () => {
  const at = (text: string) => ({ parts: partsOf(text), caret: text.length })
  let history = recorded(NO_HISTORY, at(""), "typing", 0)
  // Typing within a moment of the last is one step.
  history = recorded(history, at("a"), "typing", 100)
  history = recorded(history, at("ab"), "paste", 200)
  history = recorded(history, at("ab pasted"), "line", 300)

  const one = undone(history, at("ab pasted\n"))!
  expect(textOf(one.to.parts)).toBe("ab pasted")
  const two = undone(one.history, one.to)!
  expect(textOf(two.to.parts)).toBe("ab")
  const three = undone(two.history, two.to)!
  expect(textOf(three.to.parts)).toBe("")
  expect(undone(three.history, three.to)).toBeUndefined()

  const again = redone(three.history, three.to)!
  expect(textOf(again.to.parts)).toBe("ab")
  // A change after an undo forgets what was undone.
  expect(redone(recorded(two.history, two.to, "paste", 400), at("ab x"))).toBeUndefined()
})
