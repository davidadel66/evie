import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { shikiAddress } from "../src/server/shiki-files.ts"
import { variantsOf } from "../src/server/variants.ts"
import { buildWebApp, type WebApp } from "../src/server/web-app.ts"
import { scriptedProvider } from "./support/scripted-provider.ts"
import { serveEvie } from "./support/served.ts"

// What the web app's page is sent with, so that a script put into it cannot
// run, another page cannot frame it, and nothing it draws can ask another
// address for anything: its Content-Security-Policy, and the two headers
// beside it.

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(app: WebApp) {
  const served = await serveEvie([scriptedProvider([]).plugin], { app })
  cleanups.push(served.stop)
  return served
}

// The web app, built once for the tests that serve it.
let built: Promise<WebApp> | undefined
const webApp = () => (built ??= buildWebApp())

// The policy, but for the hashes of the page's inline scripts, which stand
// where `hashes` is.
const policyWith = (hashes: string[]) =>
  [
    "default-src 'self'",
    ["script-src 'self'", ...hashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self' blob: data:",
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")

// Each inline script of a page, as a browser reads it: what stands between
// a script tag that names no file and the tag that ends it.
const inlineScripts = (page: string) => [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].filter((match) => !/\ssrc\s*=/i.test(match[1]!)).map((match) => match[2]!)

// A script's hash, as a policy names it.
const hashed = (script: string) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`

const sealing = (answer: Response) => Object.fromEntries(["content-security-policy", "x-content-type-options", "referrer-policy"].map((name) => [name, answer.headers.get(name)]))

test("the page is sent, at its own address and at /sign-in, with a policy that names its one inline script by the hash of what the page holds, and so is a 304", async () => {
  const app = await webApp()
  const { server } = await start(app)

  for (const path of ["/", "/sign-in"]) {
    const answer = await fetch(`${server.url}${path}`)
    const policy = answer.headers.get("content-security-policy")!
    const scripts = inlineScripts(await answer.text())

    expect(answer.status).toBe(200)
    // The script that sets the theme before the page is first drawn.
    expect(scripts.length).toBe(1)
    expect(scripts[0]).toContain('localStorage.getItem("evie.theme")')
    expect(policy.split("; ").find((directive) => directive.startsWith("script-src "))).toBe(`script-src 'self' ${hashed(scripts[0]!)}`)
    expect(sealing(answer)).toEqual({ "content-security-policy": policyWith([hashed(scripts[0]!)]), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" })
    // No other page may frame it, and no script is let in by `unsafe-inline` or `unsafe-eval`.
    expect(policy.split("; ")).toContain("frame-ancestors 'none'")
    expect(policy.split("; ").find((directive) => directive.startsWith("script-src "))).not.toMatch(/unsafe/)

    // A second visit, with the page the browser kept: the answer that says
    // it has not changed carries the same headers, which a browser takes
    // over those it kept.
    for (const method of ["GET", "HEAD"]) {
      const again = await fetch(`${server.url}${path}`, { method, headers: { "If-None-Match": answer.headers.get("etag")! } })
      expect([again.status, await again.text(), again.headers.get("cache-control")]).toEqual([304, "", "no-cache"])
      expect(sealing(again)).toEqual(sealing(answer))
    }
    // The same whichever way the page is compressed.
    for (const encoding of ["br", "gzip", "identity"]) {
      const encoded = await fetch(`${server.url}${path}`, { headers: { "Accept-Encoding": encoding } })
      expect(sealing(encoded)).toEqual(sealing(answer))
    }
  }
})

test("the page as built has no script the policy would refuse: no handler written into a tag, such as onclick, and no address that runs a script", async () => {
  const app = await webApp()
  if (!("files" in app)) throw new Error("the web app was not built")
  const page = new TextDecoder().decode(app.page.identity)

  expect(page).not.toMatch(/<[^>]*\son[a-z]+\s*=/i)
  expect(page).not.toMatch(/javascript:/i)
})

test("a page's policy names every inline script it holds, each by its own hash, and none for a script that names a file or stands in a comment", async () => {
  const one = '\n  document.title = "one"\n'
  const two = "window.two = 2"
  const page =
    `<!doctype html><html><head><script>${one}</script>` +
    '<script type="module" crossorigin src="/chunk-1a2b3c4d.js"></script>' +
    "<!-- <script>window.inAComment = true</script> -->" +
    `<SCRIPT type="module">${two}</SCRIPT ></head><body></body></html>`
  const { server } = await start({ page: await variantsOf(new TextEncoder().encode(page), "text/html;charset=utf-8"), files: {} })

  const answer = await fetch(`${server.url}/`)

  expect(await answer.text()).toBe(page)
  expect(answer.headers.get("content-security-policy")).toBe(policyWith([hashed(one), hashed(two)]))
})

test("a script's hash is of its lines as a browser ends them, so a page saved with Windows line endings still runs its script", async () => {
  const page = "<!doctype html><html><head><script>\r\n  window.one = 1\r\n</script></head><body></body></html>"
  const { server } = await start({ page: await variantsOf(new TextEncoder().encode(page), "text/html;charset=utf-8"), files: {} })

  expect((await fetch(`${server.url}/`)).headers.get("content-security-policy")).toBe(policyWith([hashed("\n  window.one = 1\n")]))
})

test("a page with no inline script lets in only scripts from evie's own address", async () => {
  const page = '<!doctype html><html><head><script type="module" src="/chunk-1a2b3c4d.js"></script></head><body></body></html>'
  const { server } = await start({ page: await variantsOf(new TextEncoder().encode(page), "text/html;charset=utf-8"), files: {} })

  expect((await fetch(`${server.url}/sign-in`)).headers.get("content-security-policy")).toBe(policyWith([]))
})

test("the files the page loads, and the server's other routes, are sent as they were: the policy is the page's alone", async () => {
  const app = await webApp()
  if (!("files" in app)) throw new Error("the web app was not built")
  const served = await start(app)
  const { server } = served
  const page = new TextDecoder().decode(app.page.identity)
  const script = page.match(/<script[^>]* src="([^"]+)"/)![1]!
  const style = page.match(/<link rel="stylesheet"[^>]* href="([^"]+)"/)![1]!
  const font = Object.keys(app.files).find((path) => path.startsWith("/fonts/"))!
  const none = { "content-security-policy": null, "x-content-type-options": null, "referrer-policy": null }

  // A built file, named by a hash of what it holds, has the headers it had.
  for (const path of [script, style, font]) {
    const answer = await fetch(`${server.url}${path}`, { headers: { "Accept-Encoding": "br" } })
    const compressed = app.files[path]!.br !== undefined
    expect([path, answer.status]).toEqual([path, 200])
    expect(sealing(answer)).toEqual(none)
    expect([...answer.headers.keys()].filter((name) => name !== "date" && name !== "content-length").sort()).toEqual(
      ["cache-control", "content-type", "etag", ...(compressed ? ["content-encoding", "vary"] : [])].sort(),
    )
    expect(answer.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    const again = await fetch(`${server.url}${path}`, { headers: { "Accept-Encoding": "br", "If-None-Match": answer.headers.get("etag")! } })
    expect([again.status, sealing(again)]).toEqual([304, none])
  }
  // One of Shiki's own files, which a diff is coloured from.
  expect(sealing(await fetch(`${server.url}${shikiAddress()}langs/as3.mjs`))).toEqual(none)
  // What is not the page: an address with nothing at it, and the routes that ask for a token.
  for (const path of ["/nothing-here", "/ws", "/check", "/index.html"]) expect([path, sealing(await fetch(`${server.url}${path}`))]).toEqual([path, none])
  // A Storage file keeps its own, stricter, policy.
  const evie = join(await realpath(served.run.projectFolder), ".evie")
  await mkdir(join(evie, "files"), { recursive: true })
  await writeFile(join(evie, "files", "guide.md"), "# Guide\n")
  const stored = await fetch(`${server.url}/storage?${new URLSearchParams({ project: served.run.project!.id, path: "files/guide.md" })}`, { headers: { Authorization: `Bearer ${served.token}` } })
  expect([stored.status, sealing(stored)]).toEqual([200, { "content-security-policy": "default-src 'none'; frame-ancestors 'self'; sandbox", "x-content-type-options": "nosniff", "referrer-policy": null }])
})
