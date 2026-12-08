import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import type { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { CliError } from "@wirecat/cli-base"
import type { Closeable } from "@wirecat/cli-core"

/**
 * What `session start` needs from a browser. Injected in tests, which must never open a window on
 * the owner's desktop — the real ones refuse inside the test sandbox.
 */
export interface BrowserDoors {
  /** Opens web.max.ru in a Chromium-family browser and waits for the page to be logged in. */
  chromiumToken: (options: { track: (closeable: Closeable) => void; waitMs: number }) => Promise<string>
}

export const realBrowser: BrowserDoors = {
  chromiumToken: (options) => tokenFromChromium(options),
}

const WEB_MAX = "https://web.max.ru/"
const AUTH_KEY = "__oneme_auth"

/**
 * Chrome, Chromium, Edge or Brave — any browser that speaks the DevTools protocol. `WCMAX_BROWSER`
 * names another. A snap build is skipped: it keeps its own `/tmp`, so the profile we hand it would
 * land where we cannot delete it.
 */
export const findChromium = (): string | undefined => {
  const named = process.env.WCMAX_BROWSER
  if (named) return named

  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ].find((path) => existsSync(path))
  }

  if (process.platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
    const apps = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    ]
    return apps
      .flatMap((app) => roots.filter((root) => root !== undefined).map((root) => join(root, app)))
      .find(existsSync)
  }

  const names = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "brave-browser",
  ]
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  for (const name of names) {
    for (const dir of dirs) {
      const path = join(dir, name)
      if (existsSync(path) && !realpathSync(path).startsWith("/snap/")) return path
    }
  }
  return undefined
}

/**
 * web.max.ru logs itself in — it asks MAX for the QR code, or sends the SMS — in a real browser with
 * a profile of its own, and we read the token it stores once it has one. MAX sees its own web
 * client do the login, not our socket.
 *
 * ⚠ The profile holds a live session, so it is deleted on every way out: success, a closed window,
 * `--timeout`, Ctrl-C.
 */
export const tokenFromChromium = async ({
  track,
  waitMs,
}: {
  track: (closeable: Closeable) => void
  waitMs: number
}): Promise<string> => {
  refuseInTests()
  const binary = findChromium()
  if (!binary) {
    throw new CliError(
      "configuration_error",
      "no Chrome, Chromium, Edge or Brave found — set WCMAX_BROWSER to one, or use `session start qr`",
    )
  }

  const profile = mkdtempSync(join(tmpdir(), "max-login-"))
  // A pipe, not `--remote-debugging-port`: a port on 127.0.0.1 lets any local user read the token
  // while the window is open. Chrome reads commands on fd 3 and answers on fd 4.
  const child = spawn(
    binary,
    [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", WEB_MAX],
    // The owner signs in inside this window, so it must not start hidden.
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: false },
  )
  const browser = new ChromiumSession(child, profile)
  track(browser)

  const stopSignals = closeOnSignal(browser)
  try {
    return await browser.waitForToken(waitMs)
  } finally {
    stopSignals()
    await browser.close()
  }
}

export class ChromiumSession implements Closeable {
  readonly #child: ChildProcess
  readonly #profile: string
  readonly #devtools: DevToolsPipe
  readonly #exited: Promise<void>
  readonly #graceMs: number
  readonly #pollMs: number
  #page: { targetId: string; sessionId: string } | undefined
  #closing: Promise<void> | undefined

  constructor(child: ChildProcess, profile: string, graceMs = 5_000, pollMs = 1_000) {
    this.#child = child
    this.#profile = profile
    this.#graceMs = graceMs
    this.#pollMs = pollMs
    this.#devtools = new DevToolsPipe(child)
    this.#exited = new Promise((resolve) => {
      child.once("exit", () => resolve())
      child.once("error", () => resolve())
    })
  }

  async waitForToken(waitMs: number): Promise<string> {
    const deadline = Date.now() + waitMs
    let running = true
    void this.#exited.then(() => {
      running = false
    })

    while (Date.now() < deadline) {
      if (!running) throw new CliError("cancelled", "the browser was closed before the login finished")
      const token = await this.#storedToken().catch(() => undefined)
      if (token) return token
      await delay(this.#pollMs)
    }
    throw new CliError("timeout", `nobody logged in within ${Math.round(waitMs / 60_000)} minutes`)
  }

  close(): Promise<void> {
    this.#closing ??= this.#shutdown()
    return this.#closing
  }

  async #shutdown(): Promise<void> {
    // Chrome writes to the profile while it shuts down; removing it first leaves half of it behind.
    await this.#devtools.send("Browser.close").catch(() => undefined)

    const exited = await Promise.race([this.#exited.then(() => true), delay(this.#graceMs).then(() => false)])
    if (!exited && this.#child.pid !== undefined) {
      this.#child.kill()
      await Promise.race([this.#exited, delay(2_000)])
    }
    rmSync(this.#profile, { recursive: true, force: true, maxRetries: 3 })
  }

  async #storedToken(): Promise<string | undefined> {
    const { targetInfos } = await this.#devtools.send("Target.getTargets")
    const page = (Array.isArray(targetInfos) ? targetInfos : []).find(
      (target) => target?.type === "page" && typeof target.url === "string" && target.url.startsWith(WEB_MAX),
    )
    if (typeof page?.targetId !== "string") return undefined

    if (this.#page?.targetId !== page.targetId) {
      const { sessionId } = await this.#devtools.send("Target.attachToTarget", {
        targetId: page.targetId,
        flatten: true,
      })
      this.#page = { targetId: page.targetId, sessionId }
    }
    const sessionId = this.#page?.sessionId
    if (typeof sessionId !== "string") return undefined

    const result = await this.#devtools.send(
      "Runtime.evaluate",
      { expression: `localStorage.getItem(${JSON.stringify(AUTH_KEY)})`, returnByValue: true },
      sessionId,
    )
    const stored = result?.result?.value
    return typeof stored === "string" ? tokenIn(stored) : undefined
  }
}

/** The DevTools protocol over Chrome's pipe: JSON messages, each ended by a NUL byte. */
class DevToolsPipe {
  readonly #input: Writable | undefined
  readonly #waiting = new Map<
    number,
    // biome-ignore lint/suspicious/noExplicitAny: the DevTools answers are read defensively, field by field.
    { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()
  #next = 0
  #buffer = ""

  constructor(child: ChildProcess) {
    this.#input = child.stdio[3] as Writable | undefined
    const output = child.stdio[4] as Readable | undefined
    // A pipe that breaks with no listener kills the process (HANDOFF bite 16).
    this.#input?.on("error", () => {})
    output?.on("error", () => {})
    output?.setEncoding("utf8")
    output?.on("data", (chunk: string) => {
      this.#buffer += chunk
      for (let end = this.#buffer.indexOf("\0"); end >= 0; end = this.#buffer.indexOf("\0")) {
        this.#receive(this.#buffer.slice(0, end))
        this.#buffer = this.#buffer.slice(end + 1)
      }
    })
    child.once("exit", () => this.#failAll(new Error("the browser exited")))
  }

  // biome-ignore lint/suspicious/noExplicitAny: see above.
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const input = this.#input
    if (!input || input.destroyed) return Promise.reject(new Error("the browser has no DevTools pipe"))

    const id = ++this.#next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id)
        reject(new Error("the browser did not answer"))
      }, 5_000)
      this.#waiting.set(id, { resolve, reject, timer })
      input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
  }

  #receive(raw: string): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: unknown } }
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    const waiting = typeof message.id === "number" ? this.#waiting.get(message.id) : undefined
    if (!waiting) return

    clearTimeout(waiting.timer)
    this.#waiting.delete(message.id as number)
    if (message.error) waiting.reject(new Error(String(message.error.message ?? "DevTools refused")))
    else waiting.resolve(message.result ?? {})
  }

  #failAll(error: Error): void {
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.#waiting.clear()
  }
}

/**
 * The stored value is JSON holding the token, or the token itself — which one is not measured yet.
 * Either way nothing here prints it.
 */
export const tokenIn = (stored: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(stored)
    if (typeof parsed === "object" && parsed !== null && "token" in parsed) {
      const token = (parsed as { token: unknown }).token
      return typeof token === "string" && token !== "" ? token : undefined
    }
    return typeof parsed === "string" && parsed !== "" ? parsed : undefined
  } catch {
    return stored === "" ? undefined : stored
  }
}

/**
 * Node's default Ctrl-C exits without running a `finally`, which would leave the browser open and
 * its logged-in profile on disk. Returns the function that removes the handlers again.
 */
const closeOnSignal = (closeable: Closeable): (() => void) => {
  const onSignal = () => {
    void closeable.close().finally(() => process.exit(130))
  }
  // `on`, not `once`: a second Ctrl-C during the shutdown would otherwise exit before the profile goes.
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  return () => {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

const refuseInTests = (): void => {
  if (process.env.WCMAX_TEST_SANDBOX) throw new Error("a test reached the real browser — inject BrowserDoors")
}
