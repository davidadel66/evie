// What the permissions plugin can tell about a shell command from its text.
//
// This is matching on text, the same as the guard: it recognises commands
// written plainly and can be fooled by one hidden in a script or built from
// a variable. It makes the common case quiet and the obvious risk visible.
// It is not a sandbox.

// Sets quoted text aside while a command is taken apart, so that `rg "a|b"`
// is one command and not two. Only text the shell would not run is set
// aside: single quotes, and double quotes with no `$` or backtick in them.
//
// The text is read from left to right, as the shell reads it, so that a
// quote is told from an apostrophe inside double quotes, from one after a
// backslash and from one in a comment. What comes between two quoted
// strings is then never taken for quoted: `echo "$a"; rm x; echo "b"` is
// three commands.
//
// A comment starts at a `#` only where a word can start (see `Word`), and
// never inside `${…}`. Where that cannot be told, or shells do not agree,
// the `#` is left as text and no quote after it is taken for one: the rest
// is then cut at every `;` and judged, so nothing is hidden by either
// reading. The same is done after a `$'…'` that shells end at different places.
//
// `inner` is what is run inside each `$(…)`, `<(…)`, `>(…)` and pair of
// backticks, however deep one is inside another, in the order they start,
// as it is in `text`. What is inside `$((…))` is sums, not commands, though
// a `$(…)` among them is still run.
//
// `unquote` puts it back with the quotes taken off, as the shell would read
// it, and takes off double quotes that hold a `$` too. A quote left open
// stays, so the word cannot be read as a place.
//
// `sure` says the text was read for sure, with none of the above met.
function setQuotesAside(source: string): { text: string; inner: string[]; sure: boolean; putBack(text: string): string; unquote(text: string): string } {
  const quoted: string[] = []
  // What is open where the text has got to, and where in `text` it starts:
  // double quotes that are not set aside, backticks, `$(` and its kin, `${`,
  // and a bracket of any other kind. `sums` marks a `$(` found to be a
  // `$((…))`, and `summing` a bracket that may be the inner one of a
  // `$((…))` or `((…))`, or is inside one.
  const open: { kind: '"' | "`" | "$(" | "(" | "{"; from: number; sums?: boolean; summing?: boolean }[] = []
  const found: { from: number; text: string }[] = []
  let text = ""
  // Where the last `$` that stands by itself is, and whether something has
  // been met that shells read differently (see below).
  let dollar = -1
  let unsure = false
  let word: Word = "start"
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at]!
    const inside = open.at(-1)
    const was: Word = word
    word = "inside"
    if (char === "\\") {
      // A backslash takes the meaning from whatever follows it. At the end
      // of a line it joins the next line on with nothing between, so the
      // text is where it was: inside a word still, if it was inside one.
      // A comment is not reached here, so its line is never joined on.
      if (source[at + 1] === "\n") word = was
      else text += source.slice(at, at + 2)
      at += 1
    } else if (char === "`") {
      // A backtick ends the nearest one open, whatever was opened after it.
      const started = open.findLastIndex((each) => each.kind === "`")
      if (started === -1) {
        open.push({ kind: "`", from: text.length + 1 })
        word = "start"
      } else found.push({ from: open[started]!.from, text: text.slice(open.splice(started)[0]!.from) })
      text += char
    } else if (source.startsWith("$$", at)) {
      // `$$` is the shell's own number, whatever comes after it: its second `$` starts nothing.
      text += "$$"
      at += 1
    } else if (source.startsWith("$(", at) || (inside?.kind !== '"' && (char === "<" || char === ">") && source[at + 1] === "(")) {
      text += source.slice(at, at + 2)
      open.push({ kind: "$(", from: text.length })
      at += 1
      word = "start"
    } else if (source.startsWith("${", at)) {
      // What is inside `${…}` is a value, in double quotes or out of them:
      // no command stands there, and a `#` there starts no comment.
      text += "${"
      open.push({ kind: "{", from: text.length })
      at += 1
    } else if (inside?.kind === '"') {
      // Inside double quotes only the three above mean anything.
      if (char === '"') open.pop()
      text += char
    } else if (char === "'" || char === '"') {
      const pattern = char === "'" ? SINGLE_QUOTED : PLAIN_DOUBLE_QUOTED
      pattern.lastIndex = at
      const whole = unsure ? undefined : pattern.exec(source)?.[0]
      // Quotes that shells read differently. `$'…'` ends at the first
      // `'` with no backslash before it in bash, and at the first `'` in
      // other shells. And a `'` inside a `${…}` that is inside double
      // quotes is a quote to the bash that macOS has, which looks for its
      // partner before the `}`, and only a character to other shells. From
      // either on, no quote is taken for one, so that nothing is hidden by
      // either reading.
      const ansi = dollar === at - 1 && whole?.at(-2) === "\\"
      const inQuotedBraces = inside?.kind === "{" && open.findLast((each) => each.kind === '"' || each.kind === "$(" || each.kind === "`")?.kind === '"'
      // And a third: a quote of either kind in what may be sums is a quote
      // to that bash, and to other shells a mistake in the sum.
      const inSums = inside?.kind === "(" && inside.summing === true
      if ((char === "'" && (ansi || inQuotedBraces)) || inSums) {
        unsure = true
        text += char
      } else if (whole !== undefined) {
        text += `\u0000${quoted.push(whole) - 1}\u0000`
        at += whole.length - 1
      } else {
        // Double quotes with a `$` or a backtick in them stay, and are read through.
        if (char === '"' && !unsure && source.includes('"', at + 1)) open.push({ kind: '"', from: text.length + 1 })
        text += char
      }
    } else if (char === "}" && inside?.kind === "{") {
      open.pop()
      text += char
    } else if (char === "(" && inside?.kind !== "{") {
      // Straight after `$(`, straight after another `(`, or inside either, it may be sums.
      const summing = inside?.kind === "(" ? inside.summing === true || inside.from === text.length - 1 : inside?.kind === "$(" && inside.from === text.length && text[text.length - 2] === "$"
      open.push({ kind: "(", from: text.length, summing })
      text += char
      word = "start"
    } else if (char === ")" && (inside?.kind === "$(" || inside?.kind === "(")) {
      open.pop()
      const around = open.at(-1)
      if (inside.kind === "$(") {
        if (!inside.sums || unsure) found.push({ from: inside.from, text: text.slice(inside.from) })
      } else if (around?.kind === "$(" && around.from === inside.from && source[at + 1] === ")" && text[around.from - 2] === "$") {
        // A bracket that opens straight after `$(` and closes straight before its `)`.
        around.sums = true
      }
      text += char
      // The end of a `$(…)` is inside a word. What follows any other `)` depends on what it ended.
      if (inside.kind === "(") word = "unknown"
    } else if (char === "#" && was !== "inside" && inside?.kind !== "{") {
      // A comment, and a quote in it is no quote; but only where it is sure
      // to be one, and not in what may be sums, which have no comments.
      const sums = inside?.kind === "(" && inside.summing === true
      const end = was === "start" && !sums ? commentEnd(source, at, open.some((each) => each.kind === "`"), open.some((each) => each.kind === "$(")) : undefined
      if (end === undefined) {
        unsure = true
        text += char
      } else {
        text += source.slice(at, end)
        at = end - 1
      }
    } else {
      if (char === "$") dollar = at
      // `$[…]` is sums in bash, with no comments, and to other shells a word that ends at the first blank.
      if (char === "$" && source[at + 1] === "[") unsure = true
      if (startsWord(char)) word = "start"
      else if (char === "<" || char === ">" || char === ")") word = "unknown"
      text += char
    }
  }
  // One left open runs to the end. The shell would refuse such a command,
  // so this only matters when the text was read wrongly here, and then
  // what was taken to be inside is still judged.
  for (const left of open) if (left.kind === "`" || (left.kind === "$(" && !left.sums)) found.push({ from: left.from, text: text.slice(left.from) })
  const inner = found.sort((one, other) => one.from - other.from).map((each) => each.text)
  const back = (piece: string, bare: boolean) => piece.replace(/\u0000(\d+)\u0000/g, (_all, index: string) => (bare ? quoted[Number(index)]!.slice(1, -1) : quoted[Number(index)]!))
  return { text, inner, sure: !unsure, putBack: (piece) => back(piece, false), unquote: (piece) => back(piece.replace(/"([^"'`\\]*)"/g, "$1"), true) }
}

// Text in single quotes, and text in double quotes that holds no `$` and no
// backtick, where a backslash still takes the meaning from what follows it.
// Each is looked for at one place in the text (`lastIndex`), not searched for.
const SINGLE_QUOTED = /'[^']*'/y
const PLAIN_DOUBLE_QUOTED = /"(?:[^"\\$`]|\\[^$`])*"/y

// Whether a word can start where the text has got to, which is the only
// place a `#` starts a comment. "start": after a space, a tab or a new
// line, after `;`, `&`, `|` or `(`, and at the start of the text or of what
// is inside `$(…)` or backticks. "inside": after anything that is part of a
// word, which a quote, an escaped character such as `\ `, a `$(…)`, a
// `${…}` and backticks all are, and so is white space of any other kind,
// such as a carriage return. "unknown": after `<`, `>` or a `)` that does
// not end a `$(…)`, where it depends on more than is read here.
type Word = "start" | "inside" | "unknown"
const startsWord = (char: string) => char === " " || char === "\t" || char === "\n" || char === ";" || char === "&" || char === "|"

// Where a comment that starts at `at` ends: at the end of its line, or,
// inside backticks, where they close when that comes first, since the
// shell finds their end before it reads what is in them. Undefined when it
// cannot be told. Inside `$(…)`, the bash that macOS still has reads a
// comment by other rules than newer shells do: a quote or a bracket in it
// can count as one, and a backslash at its end joins the next line to it.
function commentEnd(source: string, at: number, inBackticks: boolean, inSubstitution: boolean): number | undefined {
  const line = source.indexOf("\n", at)
  let end = line === -1 ? source.length : line
  for (let each = at; inBackticks && each < end; each += 1) {
    if (source[each] === "\\") each += 1
    else if (source[each] === "`") end = each
  }
  return inSubstitution && /['"`\\()]/.test(source.slice(at, end)) ? undefined : end
}

// The commands in a command line: the pieces between `&&`, `||`, `;`, `|`,
// `&` and new lines, and whatever is run inside `$(…)`, `<(…)`, `>(…)` or
// backticks, however deep. Each is judged on its own, so `git status && git
// push` is not let through as `git status`, nor `echo $(git push)` as `echo`.
// An `&` that is part of a redirect, as in `2>&1`, does not split.
// The text of a heredoc is left out, but for one `keep` says to keep (see
// `withoutHeredocs`).
export function partsOf(command: string, keep?: (line: string) => boolean): string[] {
  const { text, inner, sure, putBack } = setQuotesAside(withoutHeredocs(command, keep))
  const pieces = [text, ...inner].flatMap((piece) => piece.split(ENDS_COMMAND)).flatMap((piece) => [piece, ...(AFTER_BOTH_TO_FILE.exec(piece)?.slice(1) ?? [])])
  // Where the command could not be read for sure, where a `$(…)` or
  // backticks end in it is not sure either, so what comes after each
  // bracket and backtick is judged as a command too.
  const all = sure ? pieces : pieces.flatMap((piece) => [piece, ...piece.split(/[()`]/).slice(1)])
  const parts = all.map((piece) => putBack(piece.trim())).filter((piece) => piece !== "")
  return parts.length > 0 ? parts : [command.trim()]
}

// Whether a command was read for sure. It was not if it holds something
// shells read in different ways, or that could not be told here: see
// `setQuotesAside`. From there on it was cut at every `;`, `&` and `|`,
// whether a quote was open or not, so one of its parts may start or end
// inside a quote. No quote in its parts can be trusted then: text that looks
// quoted in a part may be what the shell runs, writes to or reads.
export function readSurely(command: string, keep?: (line: string) => boolean): boolean {
  return setQuotesAside(withoutHeredocs(command, keep)).sure
}

// A part of a command that was not read for sure, with every quote in it
// made a space, so that each piece of what looked quoted is a word of its
// own, and a place it may name is found.
export const withoutQuotes = (part: string) => part.replace(/["']/g, " ")

// What ends a command: `&&`, `||`, `;`, `|`, `|&`, a new line, and an `&`
// that is not part of a redirect such as `2>&1` or `&>file`. A `>` or `&`
// before it with a backslash before that is only a character, so the `&`
// after `\>` does end the command.
const ENDS_COMMAND = /&&|\|\||;|\|&?|\n|(?<!(?<!\\)[>&])&(?![>&])/
// The words after `&>file` or `&>>file`. To bash they are more of the
// command before it, whose output goes to the file. Dash ends that command
// at the `&` and runs them as a command of their own, with `>file` before
// it, so they are judged as one as well.
const AFTER_BOTH_TO_FILE = /(?<!\\)&>>?\s*\S+\s+(\S[\s\S]*)$/

// Words that run the command after them, and brackets that group commands.
// They are looked past, with their options, to find the command itself.
const LOOKED_PAST = ["then", "do", "else", "elif", "if", "while", "until", "!", "time", "nohup", "exec", "command", "builtin", "env", "nice", "(", "{"]
// Those of them whose own options can do more than run the command after
// them: `env -S` and `env -P` run another program than the one named, and
// where `time` is a program, `time -o` writes a file. Each is listed with
// the one option of its own that is known to do nothing of the kind.
const OPTIONS_DO_MORE: Record<string, string | undefined> = { env: "-i", time: "-p" }
const isAssignment = (word: string) => /^\w+=/.test(word)
// The same for a list, in bash: `NAME[2]=value` and `NAME+=value`.
const SETS_LIST = /^\w+(\[[^\]]*\])?\+?=/
// A redirect, such as `2>&1`, `>out` and `<<EOF`; and one that is only the
// sign, as `>` and `2>>` are, and has what it points to as the next word.
const REDIRECT = /^(\d*[<>]|&>)/
const REDIRECT_ALONE = /^(\d*(<<<|<<-?|<>|>>|>\||[<>]&?)|&>>?)$/
// What the shell fills in as the command runs: `$name`, `$1` (one digit),
// `$@` and its kin, `${…}`, `$(…)` and backticks. With nothing in it, it is
// no word at all, and what is written after it is the command.
const FILLED_IN = /^(?:\$[A-Za-z_]\w*|\$\d|\$[@*#?!$-]|\$\{[^{}]*\}|\$\([^()]*\)|`[^`]*`)+/
// The pattern of a `case` with its `)`, as `x)`, `(x)` and `*)`, after which
// its commands come; and the name of a function with its `()`, before its.
const CASE_PATTERN = /^\(?[^()]*\)$/
const FUNCTION_NAME = /^[\w.-]+\(\)$/
// git's own options that take a value as the next word.
const GIT_TAKES_VALUE = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]

// A command as its plain words: with the words that only introduce it taken
// off the front, along with any `NAME=value` settings and any redirects
// written before it, and git's own options that come before its subcommand.
//   `altered`  settings or options were taken off that can change what the
//              command does, so it is not known to be harmless
//   `byPath`   the program was named by a path, such as ./ls, so it is not
//              known to be the usual program of that name
//   `gitIn`    the folders git was told to work in, by `-C` or `--work-tree`
//
// `behind` also looks past what a command may only be behind: something the
// shell may make nothing of, the pattern of a `case`, the name of a function
// it is in. That is for holding a rule that denies against it (`plainOf`):
// the first word of a part may as well be the command itself, or the end of
// what is in brackets, so nothing else is told this way.
export function plainWords(part: string, behind = false): { words: string[]; altered: boolean; byPath: boolean; gitIn: string[] } {
  let words = part.replace(/^[({\s]+/, "").split(/\s+/).filter((word) => word !== "")
  let altered = false
  while (words.length > 0) {
    if (isAssignment(words[0]!) || (behind && SETS_LIST.test(words[0]!))) {
      altered = true
      words = words.slice(1)
    } else if (REDIRECT.test(words[0]!)) {
      // `2>&1 git push` is a push: the shell takes the redirect off and runs the rest.
      altered = true
      words = words.slice(REDIRECT_ALONE.test(words[0]!) ? 2 : 1)
    } else if (behind && FILLED_IN.test(words[0]!)) {
      // `$@ git push` is a push when `$@` holds nothing, and so is `$@git push`.
      const rest = words[0]!.replace(FILLED_IN, "")
      words = rest === "" ? words.slice(1) : [rest, ...words.slice(1)]
    } else if (behind && words[0] === "case" && words.includes("in")) {
      // `case x in x) git push`: the command comes after the pattern, which is taken off next.
      words = words.slice(words.indexOf("in") + 1)
    } else if (behind && (CASE_PATTERN.test(words[0]!) || FUNCTION_NAME.test(words[0]!))) {
      words = words.slice(1)
    } else if (behind && (words[1] === "()" || words[0] === "function")) {
      // `name () { git push; }` and `function name { git push; }`.
      words = words.slice(2)
    } else if (LOOKED_PAST.includes(words[0]!)) {
      const harmless = OPTIONS_DO_MORE[words[0]!]
      words = words.slice(1)
      while (words.length > 0 && (words[0]!.startsWith("-") || /^\d+$/.test(words[0]!))) {
        if (harmless !== undefined && words[0] !== harmless) altered = true
        words = words.slice(1)
      }
    } else break
  }
  const byPath = words[0]?.includes("/") ?? false
  if (byPath) words = [words[0]!.slice(words[0]!.lastIndexOf("/") + 1), ...words.slice(1)]
  const gitIn: string[] = []
  if (words[0] === "git") {
    // `git -C folder push` and `git -c name=value push` are still a push.
    let at = 1
    while (words[at]?.startsWith("-")) {
      const option = words[at]!
      if (!["--no-pager", "-P"].includes(option)) altered = true
      if ((option === "-C" || option === "--work-tree") && words[at + 1] !== undefined) gitIn.push(words[at + 1]!)
      else if (option.startsWith("--work-tree=")) gitIn.push(option.slice("--work-tree=".length))
      at += GIT_TAKES_VALUE.includes(option) ? 2 : 1
    }
    words = ["git", ...words.slice(at)]
  }
  return { words: words.map((word) => word.replace(/[)}]+$/, "")).filter((word) => word !== ""), altered, byPath, gitIn }
}

// A command in one line of its plain words (see `plainWords`), each as the
// shell hands it to the program, with its quotes and backslashes taken off:
// `2>&1 g''it "push" origin` is `git push origin`. A rule that denies a
// command is held against this as well as against the command as written.
//
// There can be a second such line. A part may have been cut out of the
// middle of a `$(…)` or of backticks, or hold the pattern of a `case`: what
// comes after the last `)` or backtick left in it may then be a command of
// its own, as `git push` is in `` true` git push `` and in `x ) git push`.
export function plainOf(part: string): string[] {
  const { text, unquote } = setQuotesAside(part)
  // What is run inside the command, and sums, are written here as `$@`, the
  // innermost first: one word whatever it holds, and no part of a name beside it.
  let flat = text
  for (let before = ""; before !== flat; ) {
    before = flat
    flat = flat.replace(/\$\(\([^()]*\)\)|\$\([^()]*\)|`[^`]*`/g, () => "$@")
  }
  const plain = (piece: string) => {
    const handed = piece.split(/\s+/).map((word) => {
      const bare = unquote(word).replace(/["'\\]/g, "")
      // A redirect whose target was only quotes, as in `<<""`, still has its
      // target with it; and a space inside a quoted word is kept from parting it.
      return (REDIRECT_ALONE.test(bare) && bare !== word ? `${bare}\u0001` : bare).replace(/\s/g, "\u0001")
    })
    return plainWords(handed.join(" "), true).words.join(" ").replaceAll("\u0001", " ")
  }
  const after = [...flat.matchAll(/(?<!\\)[)`]/g)].at(-1)
  const rest = after === undefined ? "" : flat.slice(after.index + 1)
  return rest.trim() === "" ? [plain(flat)] : [plain(flat), plain(rest)]
}

// Tools whose first argument says what they do, so a rule names both words.
const TWO_WORDS = ["git", "gh", "npm", "pnpm", "yarn", "bun", "cargo", "go", "docker", "kubectl", "make", "pip", "uv", "brew", "terraform"]
const RUNS_SCRIPTS = ["npm", "pnpm", "yarn", "bun"]
const plainWord = (word: string | undefined): word is string => word !== undefined && /^[\w:.-]+$/.test(word) && !word.startsWith("-")

// The start of a command that an "always" answer is remembered by: `git push`
// for `git push origin dev`, `ls` for `ls -la`, and three words where two
// would cover too much: `gh pr create`, `npm run build`. Undefined when the
// command is not written plainly enough to name a start for, in which case
// it is remembered whole.
export function startOf(part: string): string | undefined {
  const { words, altered, byPath } = plainWords(part)
  const [first, second, third] = words
  if (altered || byPath || first === undefined || !/^[\w.-]+$/.test(first) || !part.trimStart().startsWith(first)) return undefined
  if (!TWO_WORDS.includes(first)) return first
  if (!plainWord(second)) return undefined
  if (first === "gh" || (second === "run" && RUNS_SCRIPTS.includes(first))) return plainWord(third) ? `${first} ${second} ${third}` : undefined
  return `${first} ${second}`
}

// Commands that only look, and for some, the options that make them do more:
// write a file, change a setting, or run another program. A long option can
// be cut short where the program takes it so, as `--out` for sort's
// `--output`, so each is matched from as few letters as tell it apart.
//   tree  -o writes its listing to a file, and -R one into each folder
//   file  -C (--compile) writes a compiled copy of a magic file
//   date  -s (--set) sets the clock
//   rg    --pre runs a program on each file, and --hostname-bin one for a name
//   sort  -o (--output) writes a file, and --compress-program runs a program
const READ_ONLY: Record<string, RegExp | undefined> = {
  ls: undefined, cat: undefined, head: undefined, tail: undefined, wc: undefined, pwd: undefined, echo: undefined,
  cd: undefined, which: undefined, whoami: undefined, tree: /^-[a-zA-Z]*[oR]/, file: /^(-[a-zA-Z0-9]*C|--co)/, stat: undefined,
  du: undefined, df: undefined, date: /^(-[a-zA-Z]*s|--s)/, rg: /^--(pre|hostname-bin)/, grep: undefined,
  sort: /^(-[a-zA-Z]*o|--o|--co)/, uniq: undefined, cut: undefined, diff: undefined, basename: undefined,
  dirname: undefined, realpath: undefined, true: undefined,
  "git status": /^--output/, "git diff": /^(--output|--ext-diff)/, "git log": /^(--output|--ext-diff)/,
  "git show": /^(--output|--ext-diff)/, "git rev-parse": undefined, "git ls-files": undefined, "git blame": undefined,
  "git describe": undefined,
}

// True for a command that only looks and changes nothing. Writing its output
// to a file, running another command inside it, or setting a variable for it
// makes it more than that. `find` and `git branch` are left out, because
// they can also delete.
export function isReadOnly(part: string): boolean {
  const { text, unquote } = setQuotesAside(part)
  // Sending output nowhere, or errors to where the output goes, writes no
  // file. The number must be all there is: `>&2out` sends both to a file
  // named `2out`.
  const bare = text.replace(/\d*>&\d+(?=[\s)}]|$)/g, " ").replace(/(\d*|&)>\s*\/dev\/null(?=\s|$)/g, " ")
  if (/[<>]|\$\(|`/.test(bare)) return false
  const { words, altered, byPath } = plainWords(bare)
  // Nothing but `NAME=value`: a variable is set and no command is run.
  if (words.length === 0) return part.trim().split(/\s+/).every(isAssignment)
  if (altered || byPath) return false
  const [first = "", second = ""] = words
  // `git remote` and `git remote -v` list; any other form changes things.
  if (first === "git" && second === "remote") return words.length === 2 || (words.length === 3 && words[2] === "-v")
  const name = first === "git" ? `git ${second}` : first
  if (!Object.hasOwn(READ_ONLY, name)) return false
  const doesMore = READ_ONLY[name]
  // Each word is read as the program is handed it, with its quotes and
  // backslashes taken off: `sort '-o' out` and `sort \-o out` write a file too.
  const rest = words.slice(first === "git" ? 2 : 1).map((word) => unquote(word).replace(/["'\\]/g, ""))
  if (doesMore && rest.some((word) => doesMore.test(word))) return false
  // `uniq in out` writes its second file.
  if (name === "uniq" && rest.filter((word) => !word.startsWith("-")).length > 1) return false
  return true
}

// True for a command that changes folder to nowhere in particular: `cd`
// alone goes to the home folder, and `cd -` to wherever was last.
export function leavesForHome(part: string): boolean {
  const { words } = plainWords(part)
  return (words[0] === "cd" || words[0] === "pushd") && (words.length === 1 || words[1] === "-" || words[1] === "~")
}

// Where a `cd` or `pushd` goes, as written with its quotes taken off: "~"
// for the home folder and "-" for wherever it was last. Undefined for any
// other command.
export function cdTarget(part: string): string | undefined {
  const { text, unquote } = setQuotesAside(part)
  const { words } = plainWords(text)
  if (words[0] !== "cd" && words[0] !== "pushd") return undefined
  const to = words.slice(1).find((word) => word === "-" || !word.startsWith("-"))
  return to === undefined ? "~" : unquote(to)
}

// Every piece of a command that could name a place on disk: its words, the
// values of `--flag=value` and `NAME=value`, a value written straight after
// a short flag as in `-C../..`, the targets of redirects, and the entries of
// `{a,b}`. Quoted text is one word, as the shell reads it, so a message such
// as `-m "fix /etc/hosts"` names no place. Addresses such as https://… are
// left out, and so is the program run, unless `withProgram` is set: running
// /usr/bin/env is not working in /usr/bin.
export function placesIn(part: string, withProgram = true): string[] {
  const { text, unquote } = setQuotesAside(part)
  const words = text.split(/\s+/).filter((word) => word !== "")
  const program = withProgram ? undefined : words.find((word) => !isAssignment(word) && !/^[({!]+$/.test(word))
  // A search's pattern, or a sed or awk script, is one whole word as the
  // shell hands it over, so it is told apart before words are split further.
  const patterns = patternsIn(words, unquote)
  const places: string[] = []
  for (const [at, whole] of words.entries()) {
    if (patterns.has(at)) continue
    for (const piece of whole.split(/[<>={},;()|&]+/)) {
      if (piece === "" || piece === program) continue
      const word = unquote(piece).replace(/["']/g, "")
      if (word === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(word)) continue
      if (!word.startsWith("-")) places.push(word)
      else if (!word.startsWith("--") && word.length > 2) places.push(word.slice(2))
    }
  }
  return places
}

// How a program whose first plain word is a pattern or a script reads its
// options, as far as telling that word apart needs: `grep "// ----" src`
// searches for a pattern that starts with a slash, and names no folder.
//
// Only options known to take a value are listed. One listed that takes
// none would swallow the pattern, and the file after it would be taken for
// the pattern and never asked about. One left out makes, at worst, its
// value taken for the pattern, and the pattern asked about as a place.
type Grammar = {
  // Options that take a value: short ones by their letters, which take the
  // rest of their word or else the next word, and long ones, which take
  // what follows "=" or else the next word.
  short: string
  long: readonly string[]
  // Options whose value is the pattern or script itself; after one, the
  // first plain word is a file.
  pattern: { short: string; long: readonly string[] }
  // Options whose value is a file the pattern or script is read from.
  file: { short: string; long: readonly string[] }
  // Options after which no pattern is given at all.
  none?: readonly string[]
}
const GREP: Grammar = {
  short: "ABCmdD",
  long: ["--after-context", "--before-context", "--context", "--max-count", "--directories", "--devices", "--label", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--binary-files", "--group-separator", "--max-depth", "--threads"],
  pattern: { short: "e", long: ["--regexp"] },
  file: { short: "f", long: ["--file"] },
}
const RIPGREP: Grammar = {
  short: "ABCmgtTMjrEd",
  long: [
    ...["--after-context", "--before-context", "--context", "--max-count", "--glob", "--iglob", "--type", "--type-not", "--type-add", "--type-clear", "--max-columns", "--threads"],
    ...["--replace", "--encoding", "--max-depth", "--sort", "--sortr", "--color", "--colors", "--context-separator", "--field-context-separator", "--field-match-separator"],
    ...["--path-separator", "--pre", "--pre-glob", "--max-filesize", "--ignore-file", "--engine", "--dfa-size-limit", "--regex-size-limit", "--hostname-bin", "--hyperlink-format"],
  ],
  pattern: { short: "e", long: ["--regexp"] },
  file: { short: "f", long: ["--file"] },
  none: ["--files", "--type-list"],
}
// macOS's sed takes the extension -i keeps as a word of its own, and GNU
// sed only joined to it, so -i is left out: an extension taken for the
// script leaves the script taken for a place, which is asked about.
const SED: Grammar = { short: "", long: ["--line-length"], pattern: { short: "e", long: ["--expression"] }, file: { short: "f", long: ["--file"] } }
const AWK: Grammar = { short: "FvilW", long: ["--field-separator", "--assign", "--include", "--load"], pattern: { short: "", long: [] }, file: { short: "fE", long: ["--file", "--exec"] } }
const GRAMMARS: Record<string, Grammar> = { grep: GREP, egrep: GREP, fgrep: GREP, rg: RIPGREP, sed: SED, gsed: SED, awk: AWK, gawk: AWK, mawk: AWK, nawk: AWK }

// Which of a command's words, by their place among `words`, which are as
// `setQuotesAside` leaves them, are a pattern or a script rather than a
// place, for the programs in GRAMMARS and `git grep`. Every other word is
// left a place, so a file a search reads is still asked about.
function patternsIn(words: readonly string[], unquote: (text: string) => string): Set<number> {
  const patterns = new Set<number>()
  let at = words.findIndex((word) => !isAssignment(word) && !/^[({!]+$/.test(word))
  if (at === -1) return patterns
  const first = unquote(words[at]!).replace(/^[({!]+/, "")
  const name = first.slice(first.lastIndexOf("/") + 1)
  const gitGrep = name === "git" && words[at + 1] === "grep"
  const grammar = gitGrep ? GREP : GRAMMARS[name]
  if (grammar === undefined) return patterns
  if (gitGrep) at += 1
  let given = false
  for (at += 1; at < words.length; at += 1) {
    // A redirect, with its target in the same word or the next. Quoted text
    // has been set aside, so a quoted pattern such as '<div' is not one.
    if (/^\d*[<>]/.test(words[at]!)) {
      if (/^\d*[<>]+&?$/.test(words[at]!)) at += 1
      continue
    }
    const word = unquote(words[at]!)
    if (word === "--") {
      if (!given) patterns.add(at + 1)
      break
    }
    if (word.startsWith("--")) {
      const option = word.split("=")[0]!
      const joined = word.includes("=")
      if (grammar.none?.includes(option)) given = true
      else if (grammar.pattern.long.includes(option)) {
        given = true
        if (joined) patterns.add(at)
        else patterns.add((at += 1))
      } else if (grammar.file.long.includes(option)) {
        given = true
        if (!joined) at += 1
      } else if (grammar.long.includes(option) && !joined) at += 1
      continue
    }
    if (word.startsWith("-") && word !== "-") {
      // Short options can be joined, as in -rn. The first that takes a value
      // takes the rest of the word, or the next word when it is the last.
      for (let letter = 1; letter < word.length; letter += 1) {
        const char = word[letter]!
        const rest = word.slice(letter + 1)
        if (grammar.pattern.short.includes(char)) {
          given = true
          if (rest !== "") patterns.add(at)
          else patterns.add((at += 1))
          break
        }
        if (grammar.file.short.includes(char) || grammar.short.includes(char)) {
          if (grammar.file.short.includes(char)) given = true
          if (rest === "") at += 1
          break
        }
      }
      continue
    }
    if (!given) patterns.add(at)
    break
  }
  return patterns
}

// ---- Heredocs -----------------------------------------------------------------------------
//
// Reading a heredoc's end line is adapted from OpenCode's shell scanner,
// packages/core/src/shell/scan.ts (bashHeredocDelimiter and bashHeredoc).
//
// MIT License
//
// Copyright (c) 2025 opencode
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

// The end word of a heredoc, written from `start`, just after `<<` or
// `<<-`: `EOF`, `'EOF'`, `"EOF"` or `\EOF`, with its quotes taken off, and
// where it ends in the text. Undefined when there is none.
function heredocEnd(text: string, start: number): { word: string; end: number } | undefined {
  let word = ""
  let quote: "'" | '"' | undefined
  let at = start
  while (at < text.length && /[ \t]/.test(text[at]!)) at += 1
  for (; at < text.length; at += 1) {
    const char = text[at]!
    // A backslash at the end of a line joins the next line on, here as
    // anywhere but in single quotes: it is no part of the word, and the
    // line the heredoc starts on goes on after it.
    if (char === "\\" && text[at + 1] === "\n" && quote !== "'") at += 1
    else if (quote !== undefined) {
      if (char === quote) quote = undefined
      else if (char === "\\" && quote === '"' && '$`"\\'.includes(text[at + 1] ?? "")) word += text[++at]
      else word += char
    } else if (/[\s;&|()<>`]/.test(char)) break
    else if (char === "'" || char === '"') quote = char
    else if (char === "\\" && text[at + 1] !== undefined) word += text[++at]
    else word += char
  }
  return word === "" || quote !== undefined ? undefined : { word, end: at }
}

// A command line with the text of each heredoc taken out: the lines after
// the one that starts it, up to and with its end line. That text is data
// given to a command, never commands, so nothing in it is judged as one. A
// heredoc with no end line runs to the end, as the shell reads it. A heredoc
// inside `"$(…)"`, as a commit message is often written, counts too.
//
// Only what the shell reads as a heredoc is one. Everything after a `<<`
// taken for one by mistake would be hidden as its text, so a `<<` counts
// only where a command can stand: not in sums (`$((1<<2))`, `((…))`,
// `$[…]`, and the square brackets of a word such as `list[1<<2]=x`), where
// it moves bits, and not in `${…}`, where it is part of a value. A heredoc
// started inside `$(…)` or backticks that end before the line does has no
// text. And once something is met that shells read in different ways, such
// as a `$'…'` they end at different places, nothing after it is taken for a
// heredoc, nor is one that was waiting for its text.
//
// `keep` is given each line that starts heredocs, and keeps their text when
// it says so, as the guard does for a heredoc a shell reads as commands.
export function withoutHeredocs(command: string, keep: (line: string) => boolean = () => false): string {
  if (!command.includes("<<")) return command
  let out = ""
  // The heredocs started on this line, each with how much was open where it started.
  const waiting: { word: string; tabs: boolean; depth: number }[] = []
  // What is open where the text has got to. Quotes; `$(`, with `<(` and
  // `>(`, and backticks, inside which a command can stand; and what a `<<`
  // is no heredoc inside, each by what ends it: `}` for `${`, `]` for `$[`
  // and for a `[` inside a word, `))` for `$((` and `((`, and `)` or `]` for
  // a bracket inside one of those.
  const open: ("'" | '"' | "$(" | "`" | "}" | "]" | "))" | ")")[] = []
  // A heredoc started inside something that has now ended has no text to come.
  const ended = () => {
    while (waiting.length > 0 && waiting.at(-1)!.depth > open.length) waiting.pop()
  }
  // From where the text cannot be read for sure, no `<<` is taken for a
  // heredoc. A heredoc already waiting for its text is given up as well:
  // where its text starts depends on the same reading, so its text stays,
  // to be judged as commands.
  let unsure = false
  const doubt = () => {
    unsure = true
    waiting.length = 0
  }
  let word: Word = "start"
  for (let at = 0; at < command.length; at += 1) {
    const char = command[at]!
    const inside = open.at(-1)
    // Whether a command can stand where the text has got to.
    const standing = inside === undefined || inside === "$(" || inside === "`"
    const was: Word = word
    word = "inside"
    if (inside === "'") {
      if (char === "'") open.pop()
    } else if (char === "\\") {
      // A backslash at the end of a line joins the next line on, where the text was.
      if (command[at + 1] === "\n") word = was
      out += command.slice(at, at + 2)
      at += 1
      continue
    } else if (char === "`") {
      // A backtick ends the nearest one open, whatever was opened after it.
      const started = open.lastIndexOf("`")
      if (started === -1) {
        open.push("`")
        word = "start"
      } else open.length = started
      ended()
    } else if (command.startsWith("$$", at)) {
      // `$$` is the shell's own number, whatever comes after it: its second `$` starts nothing.
      out += "$$"
      at += 1
      continue
    } else if (command.startsWith("$((", at)) {
      open.push("))")
      out += "$(("
      at += 2
      continue
    } else if (command.startsWith("$(", at)) {
      open.push("$(")
      out += "$("
      at += 1
      word = "start"
      continue
    } else if (command.startsWith("${", at) || command.startsWith("$[", at)) {
      open.push(command[at + 1] === "{" ? "}" : "]")
      out += command.slice(at, at + 2)
      at += 1
      continue
    } else if (inside === '"') {
      if (char === '"') open.pop()
    } else if (char === "'" || char === '"') {
      // `$'…'` ends at the first `'` with no backslash before it in bash,
      // and at the first `'` in other shells. And a `'` inside a `${…}`
      // that is inside double quotes is a quote to some shells and only a
      // character to others.
      const ansi = command[at - 1] === "$" && command[command.indexOf("'", at + 1) - 1] === "\\"
      const inQuotedBraces = inside === "}" && open.findLast((each) => each === '"' || each === "$(" || each === "`") === '"'
      // And a quote of either kind in sums is a quote to some, and a mistake in the sum to others.
      if ((char === "'" && (ansi || inQuotedBraces)) || inside === "))" || inside === ")") doubt()
      open.push(char)
    } else if (char === ")" && inside === "$(") {
      open.pop()
      ended()
    } else if (inside === "))" && command.startsWith("))", at)) {
      open.pop()
      out += "))"
      at += 1
      continue
    } else if (char === inside) {
      // The `}`, `]` or `)` that ends what is open.
      open.pop()
    } else if (command.startsWith("((", at)) {
      open.push("))")
      out += "(("
      at += 1
      continue
    } else if ((char === "<" || char === ">") && command[at + 1] === "(") {
      open.push("$(")
      out += command.slice(at, at + 2)
      at += 1
      word = "start"
      continue
    } else if ((char === "(" && (inside === "))" || inside === ")")) || (char === "[" && (inside === "]" || (standing && was === "inside")))) {
      // A bracket inside sums; or a `[` inside a word, as in `list[1<<2]=x`,
      // where bash reads sums up to the `]`, spaces and all.
      open.push(char === "(" ? ")" : "]")
    } else if (char === "#" && was !== "inside" && inside !== "}") {
      // A comment, in which a `<<` starts no heredoc and a quote is no
      // quote: where a word can start, and a command can stand. Where that
      // cannot be told, nothing from here on is taken for a heredoc.
      const end = was === "start" && standing ? commentEnd(command, at, open.includes("`"), open.includes("$(")) : undefined
      if (end === undefined) doubt()
      else {
        out += command.slice(at, end)
        at = end - 1
        continue
      }
    } else if (command.startsWith("<<<", at)) {
      // A here-string: its text is on the same line, and is a word like any other.
      out += "<<<"
      at += 2
      continue
    } else if (command.startsWith("<<", at) && !unsure && standing) {
      const tabs = command[at + 2] === "-"
      const found = heredocEnd(command, at + (tabs ? 3 : 2))
      if (found !== undefined) {
        waiting.push({ word: found.word, tabs, depth: open.length })
        out += command.slice(at, found.end)
        at = found.end - 1
        continue
      }
      word = "unknown"
    } else if (char === "\n" && waiting.length > 0) {
      word = "start"
      const heredocs = waiting.splice(0)
      if (!keep(out.slice(out.lastIndexOf("\n") + 1))) {
        // The bodies start on the next line, one after the other.
        let from = at + 1
        for (const heredoc of heredocs) {
          while (from < command.length) {
            const end = command.indexOf("\n", from)
            const line = command.slice(from, end === -1 ? command.length : end)
            from = end === -1 ? command.length : end + 1
            if ((heredoc.tabs ? line.replace(/^\t+/, "") : line) === heredoc.word) break
          }
        }
        out += "\n"
        at = from - 1
        continue
      }
    } else if (startsWord(char) || char === "(") {
      word = "start"
    } else if (char === "<" || char === ">" || char === ")") {
      word = "unknown"
    }
    out += char
  }
  return out
}

// Shells, and the programs that run what they are given as a shell does.
const SHELLS = ["bash", "sh", "zsh", "dash", "ksh", "fish", "eval", "source", "."]
const INTERPRETERS = /^(python[\d.]*|node|perl|ruby)$/
// Words that give an interpreter its program, so that it reads none from standard input.
const GIVES_PROGRAM = /^(-[a-zA-Z]*[ceEm]|--(eval|print|command)(=.*)?)$/

// True for a line of commands in which a shell, or an interpreter with no
// program of its own but standard input, runs what it is given: there, a
// heredoc is commands, not data.
export function runsInput(line: string): boolean {
  const { text } = setQuotesAside(line)
  return text.split(/&&|\|\||;|\|&?|&|\$\(|`|\(/).some((piece) => {
    const { words } = plainWords(piece.replace(/\d*<<-?\s*\S+/g, " ").replace(/\d*[<>]+&?\s*\S+/g, " "))
    const [name = "", ...rest] = words
    if (SHELLS.includes(name)) return true
    return INTERPRETERS.test(name) && !rest.some((word) => word !== "-" && (!word.startsWith("-") || GIVES_PROGRAM.test(word)))
  })
}
