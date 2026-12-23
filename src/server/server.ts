import { chmodSync, mkdirSync, rmSync } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { dirname } from "node:path"
import { CliError } from "@wirecat/cli-base"
import {
  isLockedKeyring,
  type KeyringWaiting,
  keyringOutOfReach,
  keyringWait,
  type MessageEvent,
  type MessageHit,
  rememberAccount,
  type SendGuard,
} from "@wirecat/cli-core"
import * as v from "valibot"
import { MAX_APP } from "../app.js"
import type { MessageChange } from "../client/shapes.js"
import { keepProfile, reasonOf } from "../client/values.js"
import {
  FIRST_TAB_SYNC,
  isJoinRequest,
  MaxClient,
  type MaxClientOptions,
  type ResumeFrom,
  type TabSync,
} from "../client.js"
import { resolveSettings } from "../config.js"
import { Opcode } from "../generated/opcodes.generated.js"
import { assertReadable } from "../permissions.js"
import { Connection, type ConnectionOptions, ProtocolError } from "../protocol/connection.js"
import { asId, type Payload } from "../protocol/frame.js"
import { type MaxRecord, maxRecord } from "../record.js"
import { guardFor } from "../sends.js"
import type { SessionStore } from "../session/store.js"
import type { Guarded } from "../spec/define.js"
import { objectOf } from "../spec/guards.js"
import { VERSION } from "../version.js"
import { fromLine, lineReader, toLine } from "./lines.js"
import { serverReplies } from "./replies.js"
import { forwardedOperation, OPERATIONS_FINGERPRINT, stopServer } from "./server-connection.js"
import { type SubscriberBudgets, Subscribers } from "./subscribers.js"

export type ServerEvent =
  | { event: "message"; message: MessageHit }
  | { event: "change"; change: MessageChange }
  | { event: "status"; connected: boolean; at: string; byHand?: boolean; pid?: number }

export interface MaxServerOptions extends SubscriberBudgets {
  now?: () => number
  members?: (client: () => MaxClient | undefined) => { start(): void; stop(): Promise<void> }
  store: SessionStore
  timeoutMs?: number
  /** One line for a person, on stderr. */
  note: (line: string) => void
  /** Tests hand in a scripted MAX; the hooks must reach it. */
  connection?: (hooks: Pick<ConnectionOptions, "onEvent" | "onClose" | "onError">) => Connection
  pingEveryMs?: number
  telemetryAfterMs?: number
  /** The least time between two background logins after the snapshot went stale. */
  refreshEveryMs?: number
  retryAfterMs?: (attempt: number) => number
  /**
   * **A command started it**, not a person. Only such a server stops when asked over its socket;
   * one started by hand runs until Ctrl-C, whoever asks (the owner's rule, 2026-09-24).
   */
  startedByCommand?: boolean
  /**
   * Stop after this long with nobody using it — no request, no `max watch`. Absent, it runs until
   * stopped; a server started by a command gets one, or it would outlive every reason it had.
   */
  idleMs?: number
  /** One event per request, for `--trace` and the run log — pings included. */
  events?: MaxClientOptions["events"]
  /** Tests hand in their own; otherwise built from the profile's configuration for every write. */
  guard?: () => SendGuard
  /**
   * **Stay up through a locked keyring** and log in once it opens, as cli-core's serve does: a unit that restarted on
   * it hit its start limit and left serve down. Off for a server a command started, which ends with its command.
   */
  waitForKeyring?: boolean
  /** Where it reads whether a session bus is there at all: with none, no unlock helps, and it ends instead. */
  env?: NodeJS.ProcessEnv
  /** Tests' hook into the pause between two looks at a locked keyring. */
  keyringBackoff?: (attempt: number) => number
  /** It started waiting for the keyring: what `server status` shows. */
  onWaiting?: (waiting: KeyringWaiting) => void
  /** It logged in after waiting for the keyring. */
  onKeyringOpen?: () => void
}

/** The web client's keep-alive interval (web.max.ru bundle, 2026-09-24). A different one is a fingerprint. */
const PING_EVERY_MS = 30_000

/**
 * A hidden web tab sends its one telemetry event this long after it opened, and nothing after
 * (frames captured 2026-09-25, `docs/dev/capture/2026-09-25-web-tab.md`).
 */
const TELEMETRY_AFTER_MS = 20_000

/** How long after its login answer the tab's chat list appeared in the same capture. */
const CHAT_LIST_SHOWN_AFTER_MS = 500

/** A message arrived — what MAX pushes, and what a send through this server is handed on as. */
const NEW_MESSAGE = 128
const CHAT_CHANGED = 135
const CONFIG_CHANGED = 134

/** A request is a command's payload; a message with its markup is a few kilobytes. */
const MAX_REQUEST_LENGTH = 1024 * 1024

/** A login MAX counts; after one, the next background login waits at least this long. */
const REFRESH_EVERY_MS = 60_000

/** One lost ping is a hiccup, and each new login is one MAX counts; two in a row are a dead connection. */
const PINGS_UNANSWERED = 2

/**
 * **One logged-in connection per profile, kept open** (`MAX-16`), and a Unix socket beside the
 * profile's state for local readers.
 *
 * It reopens REQUIREMENTS §3 and §18 on purpose and only here: every other command stays one-shot.
 * What it does on the wire copies web.max.ru — a ping every 30 s, MAX's pings answered, each new
 * message acknowledged (`Connection` with `live`). It never marks anything read. It sends on its own
 * only what the owner's reply rules answer, to the people and chats their audience allows (`NEED-645`).
 *
 * The socket answers `{"subscribe": true}` with a stream of `ServerEvent` lines and
 * `{"status": true}` with one. For a command reusing the connection (`ServerConnection`) it answers
 * `{"id", "login": true}` with the login it holds, and `{"id", "opcode", "payload"}` by passing the
 * request to MAX — sends included (`NEED-229`). **Every write goes through the send guard here**,
 * and is journaled here (`NEED-269`): anything of the owner's can write to this socket, not only a
 * command that checked first. An operation the specification does not declare is not passed on.
 */
export class MaxServer {
  readonly #options: MaxServerOptions
  readonly #now: () => number
  readonly #record: MaxRecord
  readonly #subscribers: Subscribers
  #listener: Server | undefined
  #client: MaxClient | undefined
  #ping: ReturnType<typeof setInterval> | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  #attempt = 0
  #stopped = false
  /** Every client on the socket — a command, `max mcp`, `max watch`. Idle means none at all. */
  readonly #open = new Set<Socket>()
  /** Message ids already handed to watchers, newest last. */
  readonly #seen = new Set<string>()
  /** Settles when a connection is up; replaced while the server reconnects. */
  #up: Promise<void>
  #markUp: () => void = () => {}
  #refresh: ReturnType<typeof setTimeout> | undefined
  #lastRefresh = 0
  #lastUse: number
  readonly #startedAt: string
  #idle: ReturnType<typeof setInterval> | undefined
  #telemetry: ReturnType<typeof setTimeout> | undefined
  /** What the last reads after login answered, sent back on the next login as the tab does (`MAX-52`). */
  #tabSync: TabSync = FIRST_TAB_SYNC
  /** The last connection's login, kept past a drop so the next login resumes it (`MAX-51`). */
  #resume: ResumeFrom | undefined
  #handing: Promise<void> = Promise.resolve()
  readonly #connecting = new Set<MaxClient>()
  #connectPromise: Promise<void> | undefined
  readonly #replies: ReturnType<typeof serverReplies>
  readonly #members: ReturnType<NonNullable<MaxServerOptions["members"]>> | undefined
  #finish: ((error?: Error) => void) | undefined
  /** Ends a wait for the keyring at once when the server stops. */
  readonly #resting = new AbortController()
  readonly #keyring: ReturnType<typeof keyringWait>
  /** Set while it waits for a locked keyring, until it logs in. */
  #waiting: KeyringWaiting | undefined
  /** Settles when the server stops — cleanly, or with the error that stopped it. */
  readonly done: Promise<void>

  constructor(options: MaxServerOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#lastUse = this.#now()
    this.#startedAt = new Date(this.#lastUse).toISOString()
    this.#subscribers = new Subscribers(options, options.note)
    this.#members = options.members?.(() => (this.#stopped ? undefined : this.#client))
    this.#record = maxRecord({
      account: () => options.store.viewerId(),
      ...(options.env ? { env: options.env } : {}),
    })
    this.#replies = serverReplies({
      profile: options.store.profile,
      since: Date.parse(this.#startedAt),
      owner: () => options.store.viewerId(),
      client: () => this.#client,
      guard: () =>
        options.guard?.() ??
        // A rule has nobody to ask: a level of `ask` is not a yes.
        guardFor(resolveSettings({ profile: options.store.profile }), options.note, async (key) => {
          throw new CliError("confirmation_required", `${key} asks before it acts — serve has nobody to ask`)
        }),
      note: options.note,
    })
    this.#up = new Promise((resolve) => {
      this.#markUp = resolve
    })
    this.done = new Promise((resolve, reject) => {
      this.#finish = (error) => (error ? reject(error) : resolve())
    })
    const say = ({ text }: { text: string }) => options.note(text)
    this.#keyring = keyringWait({
      warn: say,
      note: say,
      stop: this.#resting.signal,
      onWaiting: (waiting) => {
        this.#waiting = waiting
        // Requests held for a reconnect that turned into a wait of hours get their answer now.
        this.#markUp()
        options.onWaiting?.(waiting)
      },
      ...(options.keyringBackoff ? { backoff: options.keyringBackoff } : {}),
    })
  }

  get connected(): boolean {
    return this.#client !== undefined
  }

  /** Logs in first: a token that does not work should fail here, before anything listens. */
  async start(): Promise<void> {
    // The socket first: whoever binds it is the profile's one server, and a second one learns it
    // before it has logged in — not after, with a login MAX has already counted.
    const sessionId = this.#now()
    try {
      await this.#listen()
      for (;;) {
        try {
          await this.#connect()
          break
        } catch (error) {
          if (!this.#waitsForKeyring(error)) throw error
          // With no session bus an unlock never helps: say so and end, rather than wait for one.
          const outOfReach = keyringOutOfReach("max", this.#options.env ?? process.env)
          if (outOfReach) throw outOfReach
          // The socket answers while it waits, so a command finds this server rather than starting another.
          rmSync(startingPath(this.#options.store), { force: true })
          if (!(await this.#keyring.wait(error))) break
        }
      }
    } catch (error) {
      await this.stop()
      throw error
    } finally {
      rmSync(startingPath(this.#options.store), { force: true })
    }
    if (this.#stopped) return
    this.#reportChatList(sessionId, this.#now() + CHAT_LIST_SHOWN_AFTER_MS)
    const { idleMs } = this.#options
    if (idleMs !== undefined) {
      this.#idle = setInterval(
        () => {
          if (this.#open.size === 0 && this.#now() - this.#lastUse >= idleMs) {
            this.#options.note(`nobody has used it for ${Math.round(idleMs / 60_000)} min — stopping`)
            void this.stop()
          }
        },
        Math.min(idleMs, 30_000),
      )
    }
  }

  async stop(error?: Error): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true
    this.#resting.abort()
    // Anyone still waiting for a connection gets "not connected" rather than waiting forever.
    this.#markUp()
    clearInterval(this.#ping)
    clearTimeout(this.#retry)
    clearTimeout(this.#refresh)
    clearInterval(this.#idle)
    clearTimeout(this.#telemetry)
    await Promise.all([...this.#connecting].map((client) => client.close()))
    for (const socket of this.#open) socket.destroy()
    this.#subscribers.clear()
    // Only the server that bound the socket removes it: one refused as "already running" would
    // otherwise delete the running server's socket and let a third start beside it.
    if (this.#listener) {
      await new Promise<void>((resolve) => this.#listener?.close(() => resolve()))
      if (process.platform !== "win32") rmSync(this.#options.store.socketPath(), { force: true })
    }
    try {
      this.#replies.stop()
      await this.#members?.stop().catch(() => this.#options.note("daily member fetching could not close its store"))
      await this.#handing
      await this.#replies.settled()
      await this.#client?.close()
      // MAX was told these arrived while the connection closed, and does not send them again.
      await this.#handing
    } finally {
      this.#client = undefined
      await this.#replies.close()
      await this.#record.close()
      this.#finish?.(error)
    }
  }

  /**
   * Logs in on a new connection and, once that worked, makes it the server's — closing the one it
   * replaces, if any. Pushes that arrive before the login finishes are held and replayed, not
   * dropped: `Connection` has already acknowledged them, so MAX will not send them again.
   */
  #connect(): Promise<void> {
    if (this.#connectPromise) return this.#connectPromise
    const connecting = this.#connectOnce()
    this.#connectPromise = connecting
    void connecting
      .finally(() => {
        if (this.#connectPromise === connecting) this.#connectPromise = undefined
      })
      .catch(() => {})
    return connecting
  }

  async #connectOnce(): Promise<void> {
    if (this.#stopped) return
    const { store, timeoutMs, events } = this.#options
    let mine: MaxClient | undefined
    let dropped = undefined as Error | undefined
    const early: [number, Record<string, unknown>][] = []
    const connection = (
      this.#options.connection ??
      ((hooks) => new Connection({ ...hooks, live: true, ...(timeoutMs ? { timeoutMs } : {}) }))
    )({
      onEvent: (frame) => {
        if (mine) this.#pushed(mine, frame.opcode, frame.payload ?? {})
        else early.push([frame.opcode, frame.payload ?? {}])
      },
      onClose: (error) => {
        dropped = error
        if (mine && mine === this.#client) this.#lost(error)
      },
      onError: (error) => this.#options.note(`a pushed frame was dropped: ${error.message}`),
    })
    const resume = this.#client?.live.resumeFrom() ?? this.#resume
    const client = new MaxClient({
      store,
      connection,
      now: this.#now,
      fullLogin: true,
      background: true,
      ...(resume ? { resume } : {}),
      warn: this.#options.note,
      record: this.#record,
      ...(events ? { events } : {}),
    })
    this.#connecting.add(client)
    try {
      await client.connect()
      if (dropped) {
        // The login was answered, then MAX closed the connection. What it pushed in between is already acknowledged.
        for (const [opcode, payload] of early) this.#pushed(client, opcode, payload)
        throw new CliError("network_error", dropped.message)
      }
    } catch (error) {
      // A socket left open after a refused login keeps the process alive after it said it failed.
      await client.close()
      throw error
    } finally {
      this.#connecting.delete(client)
    }

    const replaced = this.#client
    if (this.#stopped) {
      await client.close()
      return
    }
    this.#nameAccount()
    mine = client
    this.#client = client
    if (this.#waiting) {
      this.#waiting = undefined
      this.#keyring.connected()
      this.#options.onKeyringOpen?.()
    }
    this.#members?.start()
    this.#markUp()
    this.#lastRefresh = this.#now()
    clearInterval(this.#ping)
    let unanswered = 0
    this.#ping = setInterval(() => {
      client.live.ping().then(
        () => {
          unanswered = 0
          // Only now: a connection that dies right after each login must not log in again every second.
          this.#attempt = 0
        },
        (error: CliError) => {
          unanswered = error.code === "timeout" ? unanswered + 1 : 0
          const dead = error.code === "network_error" || unanswered >= PINGS_UNANSWERED
          if (dead && client === this.#client) this.#lost(error)
        },
      )
    }, this.#options.pingEveryMs ?? PING_EVERY_MS)
    if (replaced) await replaced.close().catch(() => {})
    else this.#broadcast({ event: "status", connected: true, at: new Date(this.#now()).toISOString() })
    for (const [opcode, payload] of early) this.#pushed(client, opcode, payload)
    client.live
      .readLikeTab(this.#tabSync, resume === undefined)
      .then((next) => {
        this.#tabSync = next
      })
      .catch((error: Error) => this.#options.note(`the reads after login were not all answered: ${error.message}`))
  }

  /** Once per server, never again after a reconnect: the tab it copies keeps its session too. */
  #reportChatList(sessionId: number, at: number): void {
    const wait = Math.max(0, sessionId + (this.#options.telemetryAfterMs ?? TELEMETRY_AFTER_MS) - this.#now())
    this.#telemetry = setTimeout(() => {
      this.#client?.live
        .chatListShown({ at, sessionId })
        .catch((error: Error) => this.#options.note(`telemetry was not sent: ${error.message}`))
    }, wait)
  }

  /** `store export` and `--offline` find a profile's messages by its account, which only a login names. */
  #nameAccount(): void {
    const { profile } = this.#options.store
    const viewer = this.#options.store.viewerId()
    if (viewer === undefined) return
    try {
      rememberAccount(MAX_APP, profile, viewer, this.#options.env ?? process.env)
    } catch (error) {
      this.#options.note(`the profile's account was not saved: ${reasonOf(error)}`)
    }
  }

  async #keep(event: MessageEvent): Promise<void> {
    try {
      assertReadable(resolveSettings({ profile: this.#options.store.profile }), "messages.watch")
    } catch {
      return
    }
    try {
      await this.#record.keepEvent(event)
    } catch (error) {
      this.#options.note(`a pushed ${event.event} was not saved to the local copy: ${reasonOf(error)}`)
    }
  }

  #pushed(client: MaxClient, opcode: number, payload: Record<string, unknown>): void {
    const whole = objectOf(payload.chat)
    const news = whole.id === undefined || client.live.news(whole)
    if (!client.live.patch(opcode, payload)) this.#goneStale()
    // In arrival order: an edit waits on a name lookup, and must not reach a watcher after the deletion behind it.
    this.#handing = this.#handing.then(async () => {
      try {
        const message = await client.live.message(opcode, payload)
        if (message) {
          await this.#keep({ event: "message", message })
          this.#replies.arrived(message)
          this.#broadcast({ event: "message", message })
        }
        const change = await client.live.change(opcode, payload)
        if (change && change.event !== "chat" && change.event !== "read") await this.#keep(change)
        if (change && (change.event !== "chat" || news)) this.#broadcast({ event: "change", change })
      } catch (error) {
        this.#options.note(`a pushed message could not be read: ${(error as Error).message}`)
      }
    })
  }

  /**
   * The login can no longer be handed out. Rather than wait for a drop that may be hours away, log
   * in again in the background — at most once a minute, since each is a login MAX counts.
   */
  #goneStale(): void {
    if (this.#refresh || this.#stopped) return
    const every = this.#options.refreshEveryMs ?? REFRESH_EVERY_MS
    const wait = Math.max(0, this.#lastRefresh + every - this.#now())
    this.#refresh = setTimeout(() => {
      this.#connect()
        .catch((error: Error) => {
          if (refusedLogin(error)) void this.stop(error)
          else this.#options.note(`could not log in again: ${error.message}`)
        })
        .finally(() => {
          this.#refresh = undefined
        })
    }, wait)
  }

  #lost(error: Error): void {
    clearInterval(this.#ping)
    const client = this.#client
    this.#resume = client?.live.resumeFrom()
    this.#client = undefined
    this.#up = new Promise((resolve) => {
      this.#markUp = resolve
    })
    client?.close().catch(() => {})
    if (this.#stopped) return

    this.#broadcast({ event: "status", connected: false, at: new Date(this.#now()).toISOString() })
    this.#reconnectLater(error)
  }

  #reconnectLater(error: Error): void {
    if (this.#stopped) return
    // Said once and paced to the keyring, not a line a minute for as long as the screen stays locked.
    if (this.#waitsForKeyring(error)) {
      void this.#keyring.wait(error).then((go) => {
        if (go) this.#connectAgain()
      })
      return
    }
    const wait = (this.#options.retryAfterMs ?? backoff)(this.#attempt)
    this.#attempt += 1
    this.#options.note(`${error.message} — connecting again in ${Math.round(wait / 1000)}s`)
    this.#retry = setTimeout(() => this.#connectAgain(), wait)
  }

  #connectAgain(): void {
    this.#connect().catch((failure: Error) => {
      if (refusedLogin(failure)) this.stop(failure)
      else this.#reconnectLater(failure)
    })
  }

  #notConnected(): Record<string, unknown> {
    if (!this.#waiting) return { code: "unavailable", message: "not connected" }
    return {
      code: "unavailable",
      message:
        `max serve waits for the keyring, locked or out of reach since ${this.#waiting.since}, and connects by itself ` +
        "once it is unlocked (log in to the desktop session)",
      details: { reason: this.#waiting.reason },
    }
  }

  #waitsForKeyring(error: unknown): boolean {
    return this.#options.waitForKeyring === true && isLockedKeyring(error)
  }

  #broadcast(event: ServerEvent): void {
    if (event.event !== "status") {
      try {
        assertReadable(resolveSettings({ profile: this.#options.store.profile }), "messages.watch")
      } catch {
        this.#subscribers.clear()
        return
      }
    }
    if (event.event === "message") {
      // A retried send answers with the same message, and MAX repeats pushes after a hiccup.
      if (this.#seen.has(event.message.id)) return
      this.#seen.add(event.message.id)
      if (this.#seen.size > 500) this.#seen.delete(this.#seen.values().next().value as string)
    }
    const line = toLine(event)
    this.#subscribers.broadcast(line)
  }

  async #listen(): Promise<void> {
    const path = this.#options.store.socketPath()
    // A server a command started gives way to one started by hand; one started by hand does not.
    if ((await answers(path)) && !(!this.#options.startedByCommand && (await stopServer(path)) === "stopped")) {
      throw new CliError("validation_error", `a server is already running for profile "${this.#options.store.profile}"`)
    }
    if (this.#stopped) return
    const pipe = process.platform === "win32"
    // macOS takes 104 bytes with the terminator, Linux 108; past that `listen` says only EINVAL.
    if (!pipe && Buffer.byteLength(path) > 103) {
      throw new CliError(
        "configuration_error",
        `the server's socket path is ${Buffer.byteLength(path)} bytes, more than this system allows (103): ${path} — ` +
          "a shorter profile name or WCMAX_STATE_DIR fixes it",
      )
    }
    if (!pipe) {
      // Nobody answers on it, so it is what a crashed server left behind.
      rmSync(path, { force: true })
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      // The socket is open to everyone between `listen` and its `chmod`; only the directory keeps
      // others out then, and `mkdirSync` leaves an existing one as it found it.
      chmodSync(dirname(path), 0o700)
    }

    const listener = createServer((socket) => this.#serve(socket))
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject)
      listener.listen(path, () => resolve())
    })
    if (this.#stopped) {
      await new Promise<void>((resolve) => listener.close(() => resolve()))
      if (!pipe) rmSync(path, { force: true })
      return
    }
    if (!pipe) chmodSync(path, 0o600)
    this.#listener = listener
  }

  #serve(socket: Socket): void {
    this.#open.add(socket)
    socket.on("error", () => this.#subscribers.delete(socket))
    socket.on("close", () => {
      this.#subscribers.delete(socket)
      this.#open.delete(socket)
      this.#lastUse = this.#now()
    })
    socket.on(
      "data",
      lineReader(
        (line) => {
          this.#request(socket, line).catch(() => socket.destroy())
        },
        { maxLength: MAX_REQUEST_LENGTH, onTooLong: () => socket.destroy() },
      ),
    )
  }

  async #request(socket: Socket, line: string): Promise<void> {
    let request: Record<string, unknown>
    try {
      request = fromLine(line)
    } catch {
      socket.write(toLine({ error: { code: "bad_request", message: "one JSON object per line" } }))
      return
    }
    const status = {
      event: "status",
      connected: this.connected,
      at: new Date(this.#now()).toISOString(),
      byHand: !this.#options.startedByCommand,
      pid: process.pid,
      version: VERSION,
      operations: OPERATIONS_FINGERPRINT,
      startedAt: this.#startedAt,
      ...(this.#waiting ? { waiting: this.#waiting } : {}),
    }
    const { id } = request
    this.#lastUse = this.#now()

    if (request.subscribe === true) {
      try {
        assertReadable(resolveSettings({ profile: this.#options.store.profile }), "messages.watch")
      } catch (error) {
        socket.end(toLine({ id, ...refusal(error) }))
        return
      }
      this.#subscribers.add(socket)
      this.#subscribers.write(socket, toLine(status))
    } else if (request.status === true) {
      socket.write(toLine(status))
    } else if (request.stop === true) {
      // Only the owner can reach this socket (mode 600). `max session end` asks, so a forgotten
      // session is not kept alive by a server a command started — one started by hand stays.
      if (!this.#options.startedByCommand && request.force !== true) {
        socket.end(toLine({ id, stopped: false, reason: "started by hand; Ctrl-C, or `max serve --stop`" }))
        return
      }
      socket.end(toLine({ id, stopped: true }))
      await this.stop()
    } else if (request.login === true) {
      try {
        const settings = resolveSettings({ profile: this.#options.store.profile })
        for (const key of ["messages", "chats", "contacts", "account"]) assertReadable(settings, key)
      } catch (error) {
        socket.write(toLine({ id, ...refusal(error) }))
        return
      }
      // A request that arrives while the server logs in, or logs in again, waits for it: the
      // command's own timeout is what gives up, not this. A login a deletion made stale is still
      // handed out — only a deleted last message can be wrong in it — while a fresh one is fetched.
      // Waiting for the keyring can last hours: the command is told at once why.
      if (!this.#waiting) await this.#up
      const client = this.#client
      socket.write(toLine(client ? { id, payload: client.live.snapshot() } : { id, error: this.#notConnected() }))
    } else if (typeof request.opcode === "number") {
      const operationId = typeof request.operationId === "string" ? request.operationId : undefined
      socket.write(
        toLine({ id, ...(await this.#forward(request.opcode, request.payload, operationId, request.approvals)) }),
      )
    } else {
      socket.write(toLine({ id, error: { code: "bad_request", message: "subscribe, status, login or an opcode" } }))
    }
  }

  async #forward(
    opcode: number,
    payload: unknown,
    operationId?: string,
    approvals?: unknown,
  ): Promise<Record<string, unknown>> {
    if (!this.#waiting) await this.#up
    const client = this.#client
    const operation = forwardedOperation(opcode)
    if (!operation) {
      return { error: { code: "not_allowed", message: `opcode ${opcode} is not one the server passes on` } }
    }
    if (!client) return { error: this.#notConnected() }
    const request = (payload ?? {}) as Payload
    // The shape the specification allows, checked here as `buildRequest` checks it in a command:
    // an id crosses the socket as a `bigint`, and the schema reads the string it was built from.
    if (!v.safeParse(operation.request, asStrings(request)).success) {
      return refusal(new CliError("validation_error", `${operation.name}: not a request this version of max sends`))
    }
    if (!operation.guard) {
      try {
        assertReadable(
          resolveSettings({ profile: this.#options.store.profile }),
          operation.name === "chats.history" || operation.name.startsWith("attachments.")
            ? "messages"
            : operation.name.startsWith("folders.")
              ? `chats.${operation.name}`
              : operation.name,
        )
      } catch (error) {
        return refusal(error)
      }
      return this.#pass(client, opcode, request)
    }

    let entry: Guarded
    let guard: SendGuard
    try {
      entry = { ...operation.guard(request), ...(operationId === undefined ? {} : { operationId }) }
      // Read again for every write, so a changed permission needs no restart.
      guard =
        this.#options.guard?.() ??
        guardFor(resolveSettings({ profile: this.#options.store.profile }), this.#options.note, async (key) => {
          if (!Array.isArray(approvals) || !approvals.includes(key))
            throw new CliError(
              "confirmation_required",
              `${key} asks before it acts — this request has no explicit confirmation`,
            )
        })
    } catch (error) {
      return refusal(error)
    }
    try {
      await guard.ask?.(entry)
      guard.check(entry)
    } catch (error) {
      guard.record({ ...entry, outcome: "refused", errorCode: asCliError(error).code })
      return refusal(error)
    }

    return this.#sendJournaled(client, opcode, request, guard, entry)
  }

  async #sendJournaled(
    client: MaxClient,
    opcode: number,
    request: Payload,
    guard: SendGuard,
    entry: Guarded,
  ): Promise<Record<string, unknown>> {
    const answer = await this.#pass(client, opcode, request)
    const error = answer.error as { code?: string; message?: string } | undefined
    if (!error) {
      const reply = objectOf(answer.payload)
      const messageId = asId(objectOf(reply.message).id)
      const chatId = entry.chatId ?? asId(reply.chatId) ?? asId(objectOf(reply.chat).id) ?? null
      guard.record({ ...entry, chatId, ...(messageId ? { messageId } : {}), outcome: "sent" })
    } else if (error.code === "refused") {
      // MAX's "not yet" while an upload is processed is recorded too: the command asks again as a new request, and a
      // place this one still held would count against it.
      guard.record({ ...entry, outcome: "failed", errorCode: "provider_error" })
    } else {
      guard.record({ ...entry, outcome: "outcome_unknown", errorCode: "timeout" })
    }
    return answer
  }

  async #pass(client: MaxClient, opcode: number, request: Payload): Promise<Record<string, unknown>> {
    try {
      const answer = await client.live.forward(opcode, request)
      // MAX does not push a message back to the connection that sent it, and every send now comes
      // through this one — so `max watch` would never see what `max` itself sent. The answer
      // carries the message; hand it on as if it had been pushed. A scheduled one is not sent yet.
      const scheduled = (request.message as { delayedAttributes?: unknown } | undefined)?.delayedAttributes
      if (opcode === Opcode.MSG_SEND && answer.message && !scheduled) {
        this.#pushed(client, NEW_MESSAGE, { chatId: request.chatId, message: answer.message })
      }
      // Nor a chat we changed: the answer carries it whole, as a 135 push would. Without this the
      // owner's own rename showed the old title until something else touched the chat.
      // Not a group looked at by its link, nor one the owner only asked to join: the owner is not in it.
      const joinRequest = opcode === Opcode.CHAT_JOIN && isJoinRequest(objectOf(answer.chat))
      if (answer.chat && opcode !== Opcode.LINK_INFO && !joinRequest)
        this.#pushed(client, CHAT_CHANGED, { chat: answer.chat })
      // The same for a contact we renamed: commands keep the login's contacts in the shared store.
      if (objectOf(answer.contact).id !== undefined) client.live.contact(objectOf(answer.contact))
      if (opcode === Opcode.PROFILE) keepProfile(client.live.snapshot(), answer)
      // Nor our own settings change, which other sessions hear as 134 (measured 2026-10-08): without
      // this, `account privacy show` after `set` read the setting from before it.
      if (opcode === Opcode.CONFIG) {
        const sent = objectOf(request.settings)
        this.#pushed(client, CONFIG_CHANGED, {
          config: { hash: answer.hash, user: answer.user ?? sent.user, chats: sent.chats },
        })
      }
      // Nor does it push our own deletion back; the chat's last message may be the one deleted.
      if (opcode === Opcode.MSG_DELETE) this.#goneStale()
      return { payload: answer }
    } catch (error) {
      if (error instanceof ProtocolError) {
        return { error: { code: "refused", message: error.message, payload: error.payload } }
      }
      return { error: { code: "unavailable", message: error instanceof Error ? error.message : String(error) } }
    }
  }
}

const asStrings = (value: unknown): unknown => {
  if (typeof value === "bigint") return value.toString()
  if (Array.isArray(value)) return value.map(asStrings)
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asStrings(item)]))
  }
  return value
}

const asCliError = (error: unknown): CliError =>
  error instanceof CliError
    ? error
    : new CliError("validation_error", error instanceof Error ? error.message : String(error))

/** `guard` tells the command's `ServerConnection` to rethrow it as the same error, exit code included. */
const refusal = (error: unknown): Record<string, unknown> => {
  const { code, message, details } = asCliError(error)
  return { error: { code, message, details, guard: true } }
}

/**
 * **MAX answered the login and said no** — as opposed to a network that dropped or a MAX that did
 * not answer. Only those two are retried. A refusal is not: a token MAX no longer takes will not
 * start working, and a login repeated after the limit error kept a PyMax account locked (PyMax
 * #106). Any refusal counts, not only the recognised limit, because what that error says is a claim
 * (`NEED-266`).
 */
export const refusedLogin = (error: unknown): boolean =>
  error instanceof CliError &&
  (error.code === "authentication_error" || error.code === "rate_limited" || error.code === "provider_error")

/** 1 s, 2 s, 4 s … a minute at most — a server that hammers MAX after a drop looks like nothing MAX knows. */
const backoff = (attempt: number): number => Math.min(60_000, 1000 * 2 ** attempt)

/** Present while a server is being started in the background, so two commands do not start two. */
export const startingPath = (store: SessionStore): string => store.serverFile(".sock.starting")

/** Whether something is listening on the socket — a live server, not a leftover file. */
export const answers = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = connect(path)
    probe.once("connect", () => {
      probe.destroy()
      resolve(true)
    })
    probe.once("error", () => resolve(false))
  })
