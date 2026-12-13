import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  CREDENTIALS_UNREACHABLE,
  type CredentialSource,
  Credentials,
  isCliError,
  isMovedRun,
  type KeyringStore,
  resolvePaths,
  systemKeyring,
  writeSecurely,
} from "@wirecat/cli-base"

/**
 * What a MAX session actually is: a token, and an identity for this installation.
 *
 * **The token lives in the OS keyring; the rest lives in a file.** The split is not decoration —
 * the token is the credential, and the device identity is merely identifying, but it must be
 * *stable*: a client that presents a new device on every command is not imitating a real client
 * (REQUIREMENTS §34), and MAX ties sessions to it.
 */
export interface SessionState {
  deviceId: string
  /** Set once the account is known; only used to tell our own messages from other people's. */
  viewerId?: string
  /** Counts logins so a token that stops working can be explained rather than guessed at (NEED-8). */
  logins: number
  lastLoginAt?: string
  /** Where `max inbox` starts next time: the newest message it has read (`NEED-162`). */
  lastCheckAt?: string
  /** Legacy moderation checkpoints, copied once into the rules file by the shared CLI. */
  checkedUntil?: Record<string, string>
  /** Logins MAX refused for too many attempts in a row; a login that succeeds clears it (`MAX-38`). */
  loginRefusals?: number
  /** No login before this time, ISO 8601. */
  loginPausedUntil?: string
}

/**
 * **How long a profile stays out after each refusal in a row** (owner, `NEED-265`). In PyMax a
 * login retried after the limit error kept the account locked (PyMax #106), so the wait grows.
 */
export const LOGIN_PAUSES_MS = [1, 5, 30, 60, 6 * 60, 24 * 60].map((minutes) => minutes * 60_000)

/** When the pause ends, or `undefined` if a login may go out now. */
export const loginPausedUntil = (state: SessionState, now = Date.now()): string | undefined =>
  state.loginPausedUntil !== undefined && Date.parse(state.loginPausedUntil) > now ? state.loginPausedUntil : undefined

export const withLoginRefused = (
  state: SessionState,
  now = Date.now(),
): SessionState & { loginPausedUntil: string } => {
  const refusals = (state.loginRefusals ?? 0) + 1
  const wait = LOGIN_PAUSES_MS[Math.min(refusals, LOGIN_PAUSES_MS.length) - 1] ?? 0
  return { ...state, loginRefusals: refusals, loginPausedUntil: new Date(now + wait).toISOString() }
}

export const withoutLoginPause = ({ loginRefusals, loginPausedUntil, ...state }: SessionState): SessionState => state

export interface SessionStoreOptions {
  profile: string
  env?: NodeJS.ProcessEnv
  keyring?: KeyringStore
  /** Overrides the config and state directories; tests pass a temporary one. */
  configDir?: string
  stateDir?: string
}

const APP = "max-cli"

export class SessionStore {
  readonly profile: string
  readonly #stateDir: string
  readonly #credentials: Credentials
  readonly #file: Credentials
  readonly #keyring: KeyringStore
  readonly #moved: boolean

  constructor({ profile, env = process.env, keyring = systemKeyring, configDir, stateDir }: SessionStoreOptions) {
    const paths = resolvePaths({ appName: APP, prefix: "WCMAX", env })
    this.profile = profile
    this.#stateDir = stateDir ?? paths.state
    this.#keyring = keyring
    // cli-base gives a moved run a temporary entry only with the system keyring; the check here must agree with it.
    this.#moved = keyring === systemKeyring && isMovedRun({ appName: APP, prefix: "WCMAX", env })
    const options = {
      configDir: configDir ?? paths.config,
      service: APP,
      envVar: "WCMAX_TOKEN",
      isolated: this.#moved,
      keyring,
      env,
    }
    this.#credentials = new Credentials(options)
    this.#file = new Credentials({ ...options, storage: "file" })
  }

  /** cli-base reads the file before the keyring, so a token kept there never waits on a locked keyring (WC-SECR-4). */
  #read() {
    return this.#credentials.read(this.profile)
  }

  /** `undefined` means nobody has logged in on this profile. */
  readToken(): string | undefined {
    return this.#read()?.secret
  }

  /**
   * Before a sign-in: it lands in the file when the keyring does not answer, so a token the keyring cannot give is
   * none.
   */
  tokenBeforeSignIn(): string | undefined {
    try {
      return this.readToken()
    } catch (error) {
      if (isCliError(error) && error.details.reason === CREDENTIALS_UNREACHABLE) return undefined
      throw error
    }
  }

  /** Where `readToken` found it: `WCMAX_TOKEN`, the keyring, or the file that stands in for one. */
  tokenSource(): CredentialSource | undefined {
    return this.#read()?.source
  }

  /**
   * Unset, a token goes where the profile's token is now, so a rotation never moves it. `keyring` falls back to the
   * file when the keyring fails and drops a file copy when it does not; `file` is `session start --credential-storage
   * file`. Returns where it went.
   */
  writeToken(token: string, storage?: "keyring" | "file"): "keyring" | "file" {
    if (storage === "file") {
      this.#file.write(this.profile, token)
      return "file"
    }
    const where = this.#credentials.write(this.profile, token, { signIn: storage === "keyring" })
    return where === "keyring" ? "keyring" : "file"
  }

  /**
   * **A run with moved folders holding the owner's own sign-in**, which it may use but never end: logging it out or
   * removing it would sign the owner out everywhere (WC-SECR-24). Compared by value, because a worktree seeded before
   * cli-base 0.65.4 holds a copy of the owner's token in its temporary entry.
   */
  usesOwnersSignIn(): boolean {
    if (!this.#moved) return false
    const token = this.#read()
    if (token?.source !== "keyring") return false
    try {
      return this.#keyring.get(APP, this.profile) === token.secret
    } catch {
      return false
    }
  }

  /**
   * Reads the state, inventing a device identity the first time and keeping it thereafter.
   *
   * **A new identity is written out immediately, before it is used for anything.** Returning one
   * without saving it looks harmless and is not: a login that fails, or simply a second call,
   * would then present MAX with a different device every time — which is the "new device on every
   * command" that §34 exists to prevent. Found by a test, not by a user.
   */
  readState(): SessionState {
    try {
      const parsed = JSON.parse(readFileSync(this.#statePath(), "utf8")) as Partial<SessionState>
      if (typeof parsed.deviceId === "string" && parsed.deviceId !== "") {
        return { deviceId: parsed.deviceId, logins: parsed.logins ?? 0, ...pick(parsed) }
      }
    } catch {
      // No state yet, or a file we cannot read: either way the answer is a fresh identity.
    }

    const fresh: SessionState = { deviceId: randomUUID(), logins: 0 }
    this.writeState(fresh)
    return fresh
  }

  /** The same name holds a bot (`bots/<profile>.json`, written by `max <p> bot auth set`). Files only. */
  isBot(): boolean {
    return existsSync(join(this.#stateDir, "bots", `${this.profile}.json`))
  }

  /** Whether this profile has logged in on this machine. Reads only: unlike `readState`, never creates the file. */
  hasLoggedIn(): boolean {
    const parsed = this.#peek()
    return (parsed.logins ?? 0) > 0 || typeof parsed.viewerId === "string"
  }

  /**
   * The logged-in account's id, if any. Reads only: a mistyped profile name must not leave a state
   * file behind, or it is listed as a profile from then on.
   */
  viewerId(): string | undefined {
    const { viewerId } = this.#peek()
    return typeof viewerId === "string" ? viewerId : undefined
  }

  #peek(): Partial<SessionState> {
    try {
      return JSON.parse(readFileSync(this.#statePath(), "utf8")) as Partial<SessionState>
    } catch {
      return {}
    }
  }

  writeState(state: SessionState): void {
    writeSecurely(this.#statePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600)
  }

  /** Forgets everything about this profile. Returns whether there was a token to forget. */
  forget(): boolean {
    const had = this.readToken() !== undefined
    this.#credentials.remove(this.profile)
    if (!existsSync(this.#statePath())) return had
    try {
      writeSecurely(this.#statePath(), `${JSON.stringify({ deviceId: randomUUID(), logins: 0 }, null, 2)}\n`, 0o600)
    } catch {
      // Nothing to reset.
    }
    return had
  }

  /**
   * Where `max serve` listens for this profile. Beside the state file, so a sandbox moves both. On
   * Windows a socket cannot be a file, so it is a named pipe named after the state directory.
   */
  socketPath(): string {
    if (process.platform === "win32") {
      const directory = createHash("sha256").update(this.#stateDir).digest("hex").slice(0, 16)
      return `\\\\.\\pipe\\max-cli-${directory}-${this.profile}`
    }
    return this.serverFile(".sock")
  }

  /** A file of the server's beside the state file: `<profile>.sock.refused`, `<profile>.serve.log`. */
  serverFile(suffix: string): string {
    return join(this.#stateDir, "profiles", `${this.profile}${suffix}`)
  }

  #statePath(): string {
    return join(this.#stateDir, "profiles", `${this.profile}.json`)
  }
}

const pick = (state: Partial<SessionState>) => {
  const extra: Partial<SessionState> = {}
  if (typeof state.viewerId === "string") extra.viewerId = state.viewerId
  if (typeof state.lastLoginAt === "string") extra.lastLoginAt = state.lastLoginAt
  if (typeof state.lastCheckAt === "string") extra.lastCheckAt = state.lastCheckAt
  if (state.checkedUntil && typeof state.checkedUntil === "object") extra.checkedUntil = state.checkedUntil
  if (typeof state.loginRefusals === "number") extra.loginRefusals = state.loginRefusals
  if (typeof state.loginPausedUntil === "string") extra.loginPausedUntil = state.loginPausedUntil
  return extra
}
