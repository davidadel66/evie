import type { Chunk, Key, Message, Plugin, Provider, Request, Usage } from "../core/types.ts"

// The built-in provider. It reaches every model through OpenRouter with one
// plain HTTPS request per step, and reads the streamed reply itself.
//
// The wire format is OpenRouter's chat completions API, checked against its
// documentation on 2026-11-17:
// https://openrouter.ai/docs/api-reference/overview
// Images go in the owner's message as image parts after its text, each a
// base64 data address, as that page and the guide to images say, checked
// on 2026-11-22:
// https://openrouter.ai/docs/guides/overview/multimodal/image-understanding

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
const MODELS = "https://openrouter.ai/api/v1/models"
// How a provider says a request was more than the model can read. The
// wording differs from one model company to the next. It is looked for only
// in a request that was refused as bad or too large, because a rate limit or
// a network failure can use the same words.
const TOO_LONG = /context (length|window)|maximum context|too many tokens|prompt is too long|input token count|maximum number of tokens|reduce the length/i
const REFUSED = [400, 413]
// How long the list of models may take to arrive, and how long it is kept.
const LIST_TIMEOUT = 10_000
const LIST_KEPT = 60 * 60_000
const RETRIES = 3
// How long a reply may be, in tokens, unless the settings say otherwise.
// Without a limit OpenRouter reserves the model's maximum, and refuses the
// request when the account's credits do not cover that. 64,000 is several
// times the longest reply seen in practice, thinking included, and a reply
// that still reaches it is asked to go on in smaller pieces.
const DEFAULT_MAX_TOKENS = 64_000
// The least a reply is limited to, and the share of a model's context left
// unused when a limit is fitted, as servers count a few tokens more than an
// estimate does. Both are OpenCode's.
const LEAST_REPLY = 1_024
const HEADROOM = 0.01
const LONGEST_WAIT = 60_000

export type OpenRouterOptions = {
  // Settings from the environment. The API key is `OPENROUTER_API_KEY`; it
  // is used only here and never written anywhere. `EVIE_MAX_TOKENS` sets how
  // long a reply may be.
  env: Record<string, string | undefined>
  // Stand-ins for the network and the clock, for tests.
  fetch?: typeof globalThis.fetch
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  now?: () => number
}

// The key this plugin reads, for the settings window.
export const OPENROUTER_KEYS: Key[] = [{ name: "OPENROUTER_API_KEY", about: "Reaches the models, through OpenRouter." }]

export function openrouter(options: OpenRouterOptions): Plugin {
  return {
    name: "openrouter",
    keys: OPENROUTER_KEYS,
    setup(host) {
      host.providers.add(createOpenRouterProvider(options))
    },
  }
}

// A failed request, as the chunk that ends it. `status` is the HTTP status
// or error code it was refused with, when there was one.
const failed = (error: string, status?: number): Chunk => ({
  type: "finish",
  reason: "error",
  error,
  ...(status !== undefined && REFUSED.includes(status) && TOO_LONG.test(error) && { tooLong: true as const }),
  ...(status !== undefined && REFUSED.includes(status) && { refused: true as const }),
})

export function createOpenRouterProvider(options: OpenRouterOptions): Provider {
  const send = options.fetch ?? globalThis.fetch
  const sleep = options.sleep ?? wait
  const now = options.now ?? Date.now
  // OpenRouter's list of models, with what each can read, and whether it
  // takes images, as the input it takes says, fetched and kept for an hour,
  // so that new models appear while the server stays up. A fetch that
  // failed, or a reply that is not a list, as an error reply, is not kept,
  // so the next call tries again. The list's fields are as documented on
  // 2026-11-22: https://openrouter.ai/docs/guides/overview/models
  type Listed = { id: string; name: string; limit?: number; longest?: number; images?: true }
  let listing: { list: Promise<Listed[] | undefined>; at: number } | undefined
  async function list(): Promise<Listed[] | undefined> {
    if (listing === undefined || now() - listing.at >= LIST_KEPT) listing = { list: fetchList(), at: now() }
    const kept = listing
    const listed = await kept.list
    if (!listed && listing === kept) listing = undefined
    return listed
  }
  async function fetchList(): Promise<Listed[] | undefined> {
    try {
      const response = await send(MODELS, { signal: AbortSignal.timeout(LIST_TIMEOUT) })
      if (!response.ok) return undefined
      const body = (await response.json()) as { data?: unknown }
      if (!Array.isArray(body.data)) return undefined
      type Entry = { id?: unknown; name?: unknown; context_length?: unknown; top_provider?: { max_completion_tokens?: unknown }; architecture?: { input_modalities?: unknown } }
      return (body.data as Entry[]).flatMap(({ id, name, context_length: limit, top_provider, architecture }) => {
        if (typeof id !== "string" || id === "") return []
        const images = Array.isArray(architecture?.input_modalities) && architecture.input_modalities.includes("image")
        const longest = top_provider?.max_completion_tokens
        return [
          {
            id,
            name: typeof name === "string" && name !== "" ? name : id,
            ...(typeof limit === "number" && limit > 0 && { limit }),
            ...(typeof longest === "number" && longest > 0 && { longest }),
            ...(images && { images: true as const }),
          },
        ]
      })
    } catch {
      return undefined
    }
  }

  return {
    name: "openrouter",

    // If the list cannot be fetched, the limit is simply not known.
    async contextLimit(model) {
      return (await list())?.find((entry) => entry.id === model)?.limit
    },

    // If the list cannot be fetched, it is not known.
    async takesImages(model) {
      const listed = await list()
      return listed === undefined ? undefined : listed.find((entry) => entry.id === model)?.images === true
    },

    async models() {
      const listed = await list()
      if (!listed) throw new Error("OpenRouter's list of models could not be fetched. Check the network, and try again.")
      return listed.map(({ id, name }) => ({ id, name }))
    },

    async *stream(request, signal) {
      const key = options.env.OPENROUTER_API_KEY
      if (!key) {
        yield failed("No API key. Set OPENROUTER_API_KEY to your OpenRouter key.")
        return
      }

      // The list is used only once it has been fetched: the loop looks up
      // the model's limit before each request, so it is there, and a request
      // never waits for it.
      const known = listing && (await listing.list)?.find((entry) => entry.id === request.model)
      const limit = fitted(request.maxTokens ?? maxTokens(options.env.EVIE_MAX_TOKENS), known, request)
      const init = {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(toBody(request, limit)),
        signal,
      }

      // A request is sent again while none of its reply has been passed on.
      // One that is refused for a passing reason, or cannot be reached, is
      // sent up to three more times. A reply that had started and then
      // failed before any of it arrived, as when the company running the
      // model fails while the model is still thinking, is asked for once
      // more: each try can take as long as the model thinks, and is charged
      // for what it read. Once part of a reply has been passed on, a
      // failure ends it: the part cannot be taken back.
      let problem: Chunk | undefined
      let delay = 0
      let askedAgain = false
      for (let attempt = 0; attempt <= RETRIES; attempt++) {
        if (attempt > 0) await sleep(delay, signal)
        if (signal.aborted) break
        let response: Response
        try {
          response = await send(ENDPOINT, init)
        } catch (cause) {
          if (signal.aborted) break
          problem = failed(`OpenRouter could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`)
          delay = waitBefore(attempt)
          continue
        }
        if (!response.ok) {
          problem = failed(`OpenRouter could not answer (${response.status}): ${await errorMessage(response)}`, response.status)
          if (!passes(response.status)) break
          delay = retryAfter(response) ?? waitBefore(attempt)
          continue
        }

        let passedOn = false
        let sendAgain = false
        for await (const chunk of readReply(response, signal)) {
          if (chunk.type !== "again") {
            passedOn = true
            yield chunk
            continue
          }
          if (signal.aborted) {
            yield failed("The request was cancelled.")
            return
          }
          if (passedOn || askedAgain) {
            yield chunk.failure
            return
          }
          problem = chunk.failure
          askedAgain = true
          sendAgain = true
          break
        }
        if (!sendAgain) return
        delay = waitBefore(attempt)
      }

      if (signal.aborted) yield failed("The request was cancelled.")
      else if (problem) yield problem
      else throw new Error("A request ended with neither a reply nor a failure.")
    },
  }
}

// ---- The request ----------------------------------------------------------------

function maxTokens(setting: string | undefined): number {
  const asked = Number(setting)
  return Number.isInteger(asked) && asked > 0 ? asked : DEFAULT_MAX_TOKENS
}

// The limit asked for, fitted as OpenCode fits it: no more than the model's
// own longest reply, nor than the room its context leaves after the request,
// since strict servers refuse a request whose input and reply limit together
// are more than the model can read. Never less than a short reply needs.
function fitted(asked: number, model: { limit?: number; longest?: number } | undefined, request: Request): number {
  let limit = model?.longest ? Math.min(asked, model.longest) : asked
  if (model?.limit) limit = Math.min(limit, Math.max(LEAST_REPLY, Math.floor(model.limit * (1 - HEADROOM)) - estimatedTokens(request)))
  return limit
}

// The request's size in tokens, estimated as OpenCode does at four characters
// a token, with 15% added since dense text such as code runs higher. Images
// are left out: their base64 would count far more than they cost.
function estimatedTokens(request: Request): number {
  const messages = JSON.stringify(request.messages, (key, value) => (key === "images" ? undefined : value))
  const characters = (request.system ?? "").length + messages.length + JSON.stringify(request.tools).length
  return Math.ceil((characters / 4) * 1.15)
}

function toBody(request: Request, limit: number) {
  return {
    model: request.model,
    max_tokens: limit,
    // The reply ends the moment the model writes any of these.
    ...(request.stop && request.stop.length > 0 && { stop: request.stop }),
    messages: [
      ...(request.system === undefined ? [] : [{ role: "system", content: request.system }]),
      ...request.messages.map(toWireMessage),
    ],
    // Left out when there are none: an empty list is not documented.
    ...(request.tools.length > 0 && {
      tools: request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      })),
    }),
    stream: true,
    // Every request repeats the conversation so far, so most of it can be
    // read from the provider's prompt cache at a fraction of the price.
    // Most providers do that by themselves. Anthropic's models do it only
    // when asked: this asks, and the cached part then grows with the
    // conversation. Checked against OpenRouter's documentation on
    // 2026-11-20: https://openrouter.ai/docs/features/prompt-caching
    ...(request.model.startsWith("anthropic/") && { cache_control: { type: "ephemeral" } }),
  }
}

function toWireMessage(message: Message) {
  switch (message.role) {
    case "user":
      if (!message.images || message.images.length === 0) return { role: "user", content: message.text }
      return {
        role: "user",
        content: [
          { type: "text", text: message.text },
          ...message.images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.type};base64,${image.data}` } })),
        ],
      }
    case "assistant":
      if (!message.toolCalls) return { role: "assistant", content: message.text }
      return {
        role: "assistant",
        content: message.text === "" ? null : message.text,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      }
    case "tool":
      return { role: "tool", tool_call_id: message.callId, content: message.text }
  }
}

// ---- The reply --------------------------------------------------------------------

// The parts of a streamed chunk that are read. Everything else is ignored.
type WireChunk = {
  error?: { code?: number; message?: string }
  choices?: {
    delta?: {
      content?: string | null
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null
    // What the request was charged, in dollars. Every response carries it.
    cost?: number | null
  }
}

// How models mark a tool call in their own text. GLM, Qwen and Hermes-style
// models use this tag; add another here when a model is seen to leak one.
const CALL_MARKUP = ["<tool_call>"]

// Whether text holds tool-call markup outside code. Markup in a closed
// fenced block, or in a code span of any number of backticks, is the model
// writing about it, not calling a tool.
function callWrittenAsText(text: string): boolean {
  const prose = text.replace(/(```|~~~)[\s\S]*?\1/g, "").replace(/(`+)[^\n]*?\1/g, "")
  return CALL_MARKUP.some((tag) => prose.includes(tag))
}

// A reply's failure that sending the request again may get past: the fault
// was on the way to the model or at the company running it, not in the request.
type Again = { type: "again"; failure: Chunk }
const again = (failure: Chunk): Again => ({ type: "again", failure })

// Whether a failure with this status, or error code, is a passing fault,
// which sending the request again may get past: the request took too long
// to arrive (408), was told to wait (429), or the server failed (5xx). Any
// other may be refusing the request for what is in it, a code that is not
// a number included, and is not sent again.
const passes = (status: number) => status === 408 || status === 429 || status >= 500

// How long to wait before a request is sent again: longer each time.
const waitBefore = (attempt: number) => 1000 * 2 ** attempt

async function* readReply(response: Response, signal: AbortSignal): AsyncGenerator<Chunk | Again> {
  // A tool call arrives in pieces that share an index. The first piece has
  // its id and name; later pieces add to its arguments.
  const calls = new Map<number, { id: string; name: string; arguments: string }>()
  let finishReason: string | undefined
  // The token counts, when the reply carries them. Not every one does.
  let usage: Usage | undefined
  // The reply's text, to check at the end for a tool call written as text.
  let replyText = ""

  const chunks = wireChunks(response)
  while (true) {
    let chunk: WireChunk
    try {
      const next = await chunks.next()
      if (next.done) break
      chunk = next.value
    } catch (cause) {
      // The connection broke part way through the reply.
      if (signal.aborted) {
        yield failed("The request was cancelled.")
        return
      }
      // A reply that had already said how it ended is whole: only its
      // token counts, which come last, were lost.
      if (finishReason !== undefined) break
      yield again(failed(`The connection to OpenRouter was lost: ${cause instanceof Error ? cause.message : String(cause)}`))
      return
    }
    if (chunk.error) {
      // The rest of the reply is not read, so the connection is let go
      // before the request may be sent again.
      await chunks.return(undefined)
      const code = chunk.error.code ?? "unknown"
      const status = Number(chunk.error.code)
      const failure = failed(`OpenRouter could not finish the reply (${code}): ${chunk.error.message ?? "no reason given"}`, status)
      // A failure that gives no code says nothing against sending again.
      yield chunk.error.code == null || passes(status) ? again(failure) : failure
      return
    }
    const choice = chunk.choices?.[0]
    if (choice?.delta?.content) {
      replyText += choice.delta.content
      yield { type: "text", text: choice.delta.content }
    }
    for (const piece of choice?.delta?.tool_calls ?? []) {
      const call = calls.get(piece.index) ?? { id: "", name: "", arguments: "" }
      if (piece.id) call.id = piece.id
      if (piece.function?.name) call.name = piece.function.name
      call.arguments += piece.function?.arguments ?? ""
      calls.set(piece.index, call)
    }
    // The reason arrives twice: with the last content, and again on the
    // final chunk that carries the usage.
    if (choice?.finish_reason) finishReason = choice.finish_reason
    if (chunk.usage) {
      const cached = chunk.usage.prompt_tokens_details?.cached_tokens
      const written = chunk.usage.prompt_tokens_details?.cache_write_tokens
      usage = {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
        ...(typeof cached === "number" && { cachedTokens: cached }),
        ...(typeof written === "number" && { cacheWriteTokens: written }),
        ...(typeof chunk.usage.cost === "number" && chunk.usage.cost >= 0 && { cost: chunk.usage.cost }),
      }
    }
  }

  // A reply that broke off, or that the company running the model ended as
  // failed, is a passing fault. Its tool calls are not passed on: one may
  // be cut short, and none of them is run when a reply fails.
  if (finishReason === undefined) {
    yield again(failed("The reply ended before it was finished."))
    return
  }
  if (finishReason === "error") {
    yield again(failed("OpenRouter could not finish the reply: the model's provider failed and gave no reason."))
    return
  }

  for (const index of [...calls.keys()].sort((a, b) => a - b)) {
    yield { type: "tool_call", ...calls.get(index)! }
  }

  // A server that does not turn a model's own markup for a tool call into a
  // real call sends it on as text. The reply looks finished, but nothing ran.
  if ((finishReason === "stop" || finishReason === "tool_calls") && calls.size === 0 && callWrittenAsText(replyText)) {
    yield { type: "finish", reason: "tool_call_as_text", ...(usage && { usage }) }
    return
  }

  switch (finishReason) {
    case "stop":
    case "tool_calls":
    case "length":
      yield { type: "finish", reason: finishReason, ...(usage && { usage }) }
      return
    case "content_filter":
      yield failed("The reply was blocked by a content filter.")
      return
    default:
      yield failed(`The reply ended for a reason that is not understood: ${finishReason}.`)
  }
}

// Reads the reply as server-sent events: one `data:` line per chunk, ended by
// `data: [DONE]`. Lines that begin with a colon are keep-alive comments.
async function* wireChunks(response: Response): AsyncGenerator<WireChunk> {
  if (!response.body) return
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true })
    let end: number
    while ((end = buffer.indexOf("\n")) !== -1) {
      const chunk = parseLine(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (chunk === "done") return
      if (chunk) yield chunk
    }
  }
  // The last line may arrive with no line ending after it.
  const last = parseLine(buffer)
  if (last && last !== "done") yield last
}

function parseLine(raw: string): WireChunk | "done" | undefined {
  const line = raw.trim()
  if (!line.startsWith("data:")) return undefined
  const payload = line.slice("data:".length).trim()
  if (payload === "[DONE]") return "done"
  try {
    return JSON.parse(payload) as WireChunk
  } catch {
    // A line that is not JSON carries nothing that can be used.
    return undefined
  }
}

// ---- Failures and waiting -----------------------------------------------------------

async function errorMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => "")
  try {
    const message = (JSON.parse(body) as { error?: { message?: string } }).error?.message
    if (message) return message
  } catch {}
  return body.slice(0, 200) || "no reason given"
}

// How long OpenRouter asks to wait before trying again, when it says.
function retryAfter(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"))
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return Math.min(seconds * 1000, LONGEST_WAIT)
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, milliseconds)
    signal.addEventListener("abort", done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
  })
}
