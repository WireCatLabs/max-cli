import { writeFileSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { annotate, customizeSharedCommand } from "@wirecat/cli-base/commands"
import {
  holdLock,
  lockPath,
  outdatedReason,
  ownPackageRoot,
  parseDuration,
  REMOTE_WRITE,
  releaseLock,
  serveCommand as sharedServeCommand,
  storePath,
  watchOutdated,
  writesOnlyUnderOwnKey,
} from "@wirecat/cli-core"
import { Command, Option } from "commander"
import { MAX_APP } from "../app.js"
import { SHELL_OVERRIDES } from "../contract-overrides.js"
import { maxMessenger } from "../messenger.js"
import { asFirstWord } from "../profile.js"
import { MaxServer, refusedLogin } from "../server/server.js"
import { refusedPath } from "../server/start.js"
import { VERSION } from "../version.js"
import { environmentOf, forCommand } from "./context.js"
import { serveMembers } from "./serve-members.js"
import { serveStems } from "./serve-stems.js"

/**
 * `max serve` — stays up, holding one logged-in connection, until Ctrl-C (`MAX-16`).
 *
 * Typed by hand it runs in the foreground until stopped. **Any command that needs MAX starts one
 * in the background when none is running** (`serve` setting, `--no-serve` to decline), and that
 * one is given `--idle`, so it does not outlive the work that started it.
 */
const serveCommandDefinition = (): Command =>
  // A setup answered "no" to changes must still keep new messages; each auto reply is judged by replies.send.
  writesOnlyUnderOwnKey(annotate(new Command("serve"), { effects: REMOTE_WRITE, lifetime: "persistent" }))
    .description("stay connected to MAX and stream new messages to `max watch`, until Ctrl-C")
    .option("--idle <duration>", "stop after this long with nobody using it — 15m, 1h is 60m")
    .option("--max-subscriber-buffer-bytes <bytes>", "buffer per watcher before disconnecting it; 0 is unlimited")
    .option("--max-subscriber-total-buffer-bytes <bytes>", "combined watcher buffer budget; 0 is unlimited")
    .addOption(new Option("--started-by-command").hideHelp())
    .action(async function (this: Command) {
      const {
        idle,
        startedByCommand = false,
        maxSubscriberBufferBytes,
        maxSubscriberTotalBufferBytes,
      } = this.opts<{
        idle?: string
        startedByCommand?: boolean
        maxSubscriberBufferBytes?: string
        maxSubscriberTotalBufferBytes?: string
      }>()
      const { renderer, settings, store, run, format, streams, track } = forCommand(this)
      const idleMs = idle === undefined ? undefined : parseDuration(idle, "--idle")

      await run("serve", async (events) => {
        const note = (line: string) =>
          format === "pretty"
            ? renderer.note(line)
            : streams.diagnostic(JSON.stringify({ time: new Date().toISOString(), note: line }))
        const env = environmentOf(this).env ?? process.env
        // Not how max finds its server — the socket is — but what the shared store commands look for.
        const lock = lockPath(MAX_APP, store.profile, env)
        const startedAt = new Date().toISOString()
        const listening = () =>
          holdLock(lock, { pid: process.pid, startedAt, listeningAt: new Date().toISOString(), version: VERSION })
        const { keyringBackoff } = environmentOf(this)
        const server = new MaxServer({
          // One a command started, or given --idle, ends when unused; waiting for hours would outlive that.
          waitForKeyring: !startedByCommand && idleMs === undefined,
          env,
          onWaiting: (waiting) => holdLock(lock, { pid: process.pid, startedAt, version: VERSION, waiting }),
          onKeyringOpen: listening,
          ...(keyringBackoff ? { keyringBackoff } : {}),
          store,
          ...(maxSubscriberBufferBytes === undefined
            ? {}
            : { maxSubscriberBufferBytes: Number(maxSubscriberBufferBytes) }),
          ...(maxSubscriberTotalBufferBytes === undefined
            ? {}
            : { maxSubscriberTotalBufferBytes: Number(maxSubscriberTotalBufferBytes) }),
          members: (client) => serveMembers({ client, store, note }),
          // Unwatched — a log file, systemd — each line says when, or "connecting again in 60s" means nothing.
          note,
          ...(events ? { events } : {}),
          ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
          ...(idleMs === undefined ? {} : { idleMs }),
          startedByCommand,
        })
        track({
          close: async () => {
            const settled = server.done.catch(() => {})
            await server.stop(new CliError("cancelled", "serve stopped by command cancellation"))
            await settled
          },
        })

        const stop = () => void server.stop()
        process.once("SIGINT", stop)
        process.once("SIGTERM", stop)
        const stems = serveStems({ note })
        const packageRoot = ownPackageRoot(VERSION)
        const outdated = watchOutdated({
          check: () => outdatedReason({ command: "max", running: VERSION, storePath: storePath(env), packageRoot }),
          // The unit restarts a serve that failed, and the restart is what loads the installed build.
          onOutdated: (reason) =>
            void server.stop(new CliError("configuration_error", reason, { reason: "serve.outdated" })),
        })
        try {
          await server.start()
          // Stopped while it waited for the keyring: it never connected.
          if (!server.connected) {
            await server.done
            return
          }
          stems.start()
          listening()
          renderer.note(
            `connected — \`max ${asFirstWord(settings.profile)}watch\` in another terminal shows new messages`,
          )
          await server.done
        } catch (error) {
          await server.stop()
          if (refusedLogin(error)) {
            writeFileSync(refusedPath(store), `${new Date().toISOString()}\n`, { mode: 0o600 })
          }
          throw error
        } finally {
          outdated.stop()
          await stems.stop().catch(() => note("filling search stems could not close its store"))
          releaseLock(lock)
          process.off("SIGINT", stop)
          process.off("SIGTERM", stop)
        }
      })
    })

export const serveCommand = () =>
  customizeSharedCommand(
    sharedServeCommand(maxMessenger),
    "MAX serves command subscribers through its native broker; scanner counters are unavailable, so it deliberately does not claim a serve_summary receipt.",
    serveCommandDefinition,
    SHELL_OVERRIDES.serve,
  )
