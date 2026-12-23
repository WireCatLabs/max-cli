import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams, type KeyringStore, memoryKeyring } from "@wirecat/cli-base"
import type { FetchLike } from "@wirecat/cli-base/http"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { BotTokenStore } from "../bot/auth.js"
import { botOperations } from "../bot/client.js"
import { BOT_JOURNAL_KINDS, UNJOURNALED_WRITES } from "../bot/permissions.js"
import { botsDirectory } from "../bot/registry.js"
import { resolveSettings } from "../config.js"
import { run } from "../program.js"

const TOKEN = "bot-token"
const BIG = "9007199254740993"
const BOT = `{"user_id": ${BIG}, "first_name": "Helper", "username": "helper_bot", "is_bot": true, "last_activity_time": 1}`
const sent = (chat: string, text: string) =>
  `{"message": {"sender": ${BOT}, "recipient": {"chat_id": ${chat}, "chat_type": "chat"}, "timestamp": 1,
    "body": {"mid": "mid.9", "seq": 9, "text": ${JSON.stringify(text)}}}}`
const EXISTING = `{"sender": ${BOT}, "recipient": {"chat_id": -100, "chat_type": "chat"}, "timestamp": 1,
  "body": {"mid": "mid.9", "seq": 9, "text": "old"}}`

let server: Server
let botUrl: string
const requests: { method?: string; url?: string; body: string }[] = []
let refuses = false

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => {
      body += chunk
    })
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, body })
      const url = request.url ?? ""
      if (url.includes("chat_id=42")) {
        response.writeHead(404, { "content-type": "application/json" })
        return response.end(`{"code": "chat.not.found", "message": "Chat 42 not found"}`)
      }
      const reply = (answer: string) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(answer)
      }
      if (url === "/me") return reply(BOT)
      if (url.includes("chat_id=-777")) return reply("{}")
      if (request.method === "POST" && url.startsWith("/messages?")) {
        return reply(sent(url.includes("user_id") ? "777" : "-100", (JSON.parse(body) as { text: string }).text))
      }
      if (request.method === "GET" && url === "/messages/mid.9") return reply(EXISTING)
      if (request.method === "GET" && url === "/messages/mid.8") return reply(EXISTING.replace("mid.9", "mid.8"))
      if (request.method === "GET" && url === "/messages/mid.7") return reply(EXISTING.replace("-100", "-200"))
      if (request.method === "DELETE" && url.endsWith("mid.8")) {
        return reply(`{"success": false, "message": "too old"}`)
      }
      if (request.method !== "GET" && refuses) return reply(`{"success": false, "message": "not enough rights"}`)
      if (request.method === "PUT" || request.method === "DELETE") return reply(`{"success": true}`)
      response.writeHead(404, { "content-type": "application/json" })
      response.end(`{"code": "not.found", "message": "nothing"}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  botUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

let keyring: KeyringStore
beforeEach(() => {
  keyring = memoryKeyring()
  requests.length = 0
  refuses = false
  for (const name of ["default", "team", "quiet"]) new BotTokenStore({ profile: name, keyring }).write(TOKEN)
})

const max = async (argv: string[], timeoutMs?: number, botFetch?: FetchLike, env?: NodeJS.ProcessEnv) => {
  const streams = captureStreams()
  const code = await run(timeoutMs ? ["--timeout", `${timeoutMs}ms`, ...argv] : argv, {
    streams,
    tty: false,
    ...(env ? { env } : {}),
    botStore: (profile) => new BotTokenStore({ profile, keyring }),
    botUrl,
    ...(botFetch ? { botFetch } : {}),
    sleep: async () => {},
  })
  const stderr = streams.stderr.join("\n")
  return { code, out: streams.stdout.join("\n") + stderr, stdout: streams.stdout.join("\n"), stderr }
}

describe("max bot messages send", () => {
  it("sends, answers with the sent message, and journals it without its text", async () => {
    const { code, stdout } = await max(["bot", "messages", "send", "-100", "hello there", "--silent", "--json"])
    expect(code).toBe(0)
    expect(JSON.parse(stdout).item).toMatchObject({
      operation_id: expect.any(String),
      message: { id: "mid.9", chat_id: "-100", text: "hello there", outgoing: true },
    })
    expect(requests.at(-1)).toMatchObject({ method: "POST", url: "/messages?chat_id=-100" })
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ text: "hello there", notify: false })
    const journal = JSON.parse((await max(["bot", "sends", "list", "--json"])).stdout).items
    expect(journal.at(-1)).toMatchObject({
      chat_id: "-100",
      kind: "message",
      outcome: "sent",
      message_id: "mid.9",
      length: 11,
    })
    expect(JSON.stringify(journal)).not.toContain("hello there")
    const kept = JSON.parse((await max(["bot", "search", "messages", "hello there", "--json"])).stdout).items
    expect(kept).toMatchObject([{ id: "mid.9", chat_id: "-100", outgoing: true }])
  })

  it("**suggests user:<id> when a positive chat id is not a chat**", async () => {
    const { code, stderr } = await max(["bot", "messages", "send", "42", "hi", "--json"])
    expect(code).toBe(6)
    expect(stderr).toContain("use user:42")
  })

  it("calls a send MAX answers without the message it sent an unknown outcome", async () => {
    const { code, stderr } = await max(["bot", "messages", "send", "-777", "hi", "--json"])
    expect(code).not.toBe(0)
    expect(JSON.parse(stderr).error).toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining("without the message it sent"),
    })
    const journal = JSON.parse((await max(["bot", "sends", "list", "--json"])).stdout).items
    expect(journal.at(-1)).toMatchObject({ chat_id: "-777", outcome: "outcome_unknown" })
  })

  it("writes a direct message to a person by user:<id>", async () => {
    expect((await max(["bot", "messages", "send", "user:777", "hi", "--json"])).code).toBe(0)
    expect(requests.at(-1)?.url).toBe("/messages?user_id=777")
  })

  it("keeps each bot's recipient list apart, and refuses a chat that is not on it", async () => {
    await max(["team", "bot", "recipients", "add", "-100"])
    const refused = await max(["team", "bot", "messages", "send", "-200", "hi", "--json"])
    expect(refused.code).not.toBe(0)
    expect(refused.out).toContain("max team bot recipients add -200")
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0)
    expect((await max(["team", "bot", "messages", "send", "-100", "hi", "--json"])).code).toBe(0)
    expect((await max(["bot", "messages", "send", "-200", "hi", "--json"])).code).toBe(0)
    const refusedRow = JSON.parse((await max(["team", "bot", "sends", "list", "--json"])).stdout).items[0]
    expect(refusedRow).toMatchObject({ chat_id: "-200", outcome: "refused" })
  })

  it("uses MAX-native bold, underline and highlight through the common bot command", async () => {
    expect(
      (await max(["bot", "messages", "send", "-100", "__b__ ++u++ ^^h^^ [l](https://example.test)", "--md", "--json"]))
        .code,
    ).toBe(0)
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({
      text: '<b>b</b> <u>u</u> <mark>h</mark> <a href="https://example.test">l</a>',
      format: "html",
    })
  })

  it("sends --md as MAX's markdown and --reply-to as a reply link", async () => {
    const argv = ["bot", "messages", "send", "-100", "**hi**", "--md", "--reply-to", "mid.1", "--json"]
    expect((await max(argv)).code).toBe(0)
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({
      text: "<b>hi</b>",
      format: "html",
      link: { type: "reply", mid: "mid.1" },
    })
  })

  it("refuses a --reply-to that is not a MAX message id before sending anything", async () => {
    const { code, stderr } = await max(["bot", "messages", "send", "-100", "hi", "--reply-to", "123", "--json"])
    expect(code).toBe(2)
    expect(JSON.parse(stderr).error.message).toContain("a message id is mid.")
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  it("refuses --md with --html before sending anything", async () => {
    const { code, stderr } = await max(["bot", "messages", "send", "-100", "hi", "--md", "--html", "--json"])
    expect(code).not.toBe(0)
    expect(stderr).toContain("--html")
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  it("keeps bots unlimited by default and honors an explicit bot limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "bot-hourly-limit-"))
    const env = {
      ...process.env,
      WCMAX_CONFIG_DIR: join(root, "config"),
      WCMAX_STATE_DIR: join(root, "state"),
      WCMAX_CACHE_DIR: join(root, "cache"),
    }
    mkdirSync(env.WCMAX_CONFIG_DIR, { recursive: true })
    const config = join(env.WCMAX_CONFIG_DIR, "config.json")
    writeFileSync(config, JSON.stringify({ defaults: { sends_per_hour: 1 } }))
    expect(resolveSettings({ profile: "quiet" }, { env }).sendsPerHour).toBe(1)
    expect(resolveSettings({ profile: "quiet" }, { kind: "bot", env }).sendsPerHour).toBe(Infinity)
    let sends = 0
    const fetch: FetchLike = async (input) => {
      const sending = new URL(String(input)).pathname === "/messages"
      if (sending) sends += 1
      return new Response(sending ? sent("-100", "x") : BOT, { headers: { "content-type": "application/json" } })
    }
    for (let index = 0; index < 3; index++) {
      expect((await max(["quiet", "bot", "messages", "send", "-100", "x", "--json"], undefined, fetch, env)).code).toBe(
        0,
      )
    }
    writeFileSync(
      config,
      JSON.stringify({ defaults: { sends_per_hour: 1 }, bot: { profiles: { quiet: { sends_per_hour: 1 } } } }),
    )
    expect((await max(["quiet", "bot", "messages", "send", "-100", "x", "--json"], undefined, fetch, env)).code).toBe(8)
    expect(sends).toBe(3)
  })

  it("records a send that got no answer as an unknown outcome, and does not repeat it", async () => {
    // Counted at the fetch, not at a server: a send the deadline aborts may never reach one.
    let sends = 0
    const silent: FetchLike = (input, init) => {
      if (!String(input).includes("chat_id=-555")) return fetch(input, init)
      sends += 1
      const signal = init?.signal
      if (signal?.aborted) return Promise.reject(signal.reason)
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }
    const { out } = await max(["bot", "messages", "send", "-555", "hi", "--json"], 300, silent)
    expect(out).toContain("outcome_unknown")
    expect(sends).toBe(1)
    const journal = JSON.parse((await max(["bot", "sends", "list", "--json"])).stdout).items
    expect(journal.at(-1)).toMatchObject({ chat_id: "-555", outcome: "outcome_unknown" })
  })
})

describe("max bot messages edit and delete", () => {
  it.each([
    ["delete", ["messages", "delete", "-100", "mid.9", "--allow-dangerous"]],
    ["edit", ["messages", "edit", "-100", "mid.9", "new text"]],
    ["pin", ["messages", "pin", "-100", "mid.9"]],
    ["chat", ["chats", "members", "remove", "-100", "5"]],
  ])("**fails a write of kind %s MAX refuses inside a 200**, and keeps the local copy", async (kind, argv) => {
    await max(["bot", "messages", "send", "-100", "hello there", "--json"])
    refuses = true
    const { code, stdout, stderr } = await max(["bot", ...argv, "--json"])

    expect(code).not.toBe(0)
    expect(stdout).toBe("")
    expect(JSON.parse(stderr).error).toMatchObject({
      code: "provider_error",
      message: expect.stringContaining("not enough rights"),
      retry: { safe: false },
    })
    const journal = JSON.parse((await max(["bot", "sends", "list", "--json"])).stdout).items
    expect(journal.at(-1)).toMatchObject({ kind, outcome: "failed", error_code: "provider_error" })
    const kept = JSON.parse((await max(["bot", "search", "messages", "hello there", "--json"])).stdout).items
    expect(kept).toMatchObject([{ id: "mid.9", text: "hello there" }])
  })

  it("puts buttons under a message, changes them and takes them off", async () => {
    const attached = () => JSON.parse(requests.at(-1)?.body ?? "{}").attachments
    const keyboard = (text: string, payload: string) => [
      { type: "inline_keyboard", payload: { buttons: [[{ type: "callback", text, payload }]] } },
    ]
    expect((await max(["bot", "messages", "send", "-100", "Ready?", "--button", "Yes=yes-1", "--json"])).code).toBe(0)
    expect(attached()).toEqual(keyboard("Yes", "yes-1"))
    const edit = ["bot", "messages", "edit", "-100", "mid.9", "Ready?"]
    expect((await max([...edit, "--button", "No=no-1", "--json"])).code).toBe(0)
    expect(attached()).toEqual(keyboard("No", "no-1"))
    expect((await max([...edit, "--no-buttons", "--json"])).code).toBe(0)
    expect(attached()).toEqual([])
  })

  it("finds the message's chat, checks it against the list, then changes it", async () => {
    await max(["bot", "messages", "send", "-100", "hello there", "--json"])
    expect((await max(["bot", "messages", "edit", "-100", "mid.9", "new text", "--json"])).code).toBe(0)
    expect(requests.at(-1)).toMatchObject({ method: "PUT", url: "/messages?message_id=mid.9" })
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ text: "new text" })
    expect((await max(["bot", "messages", "edit", "-100", "mid.9", "<b>new</b>", "--html", "--json"])).code).toBe(0)
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ text: "<b>new</b>", format: "html" })
    expect((await max(["bot", "messages", "edit", "-100", "mid.9", "**new**", "--md", "--json"])).code).toBe(0)
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ text: "<b>new</b>", format: "html" })
    expect((await max(["bot", "messages", "edit", "user:777", "mid.9", "to a person", "--json"])).code).toBe(0)
    expect((await max(["bot", "messages", "delete", "-100", "mid.9", "--json"])).code).toBe(0)
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: "/messages?message_id=mid.9" })
    expect(JSON.parse((await max(["bot", "search", "messages", "hello there", "--json"])).stdout).items).toEqual([])
    await max(["team", "bot", "recipients", "clear"])
    await max(["team", "bot", "recipients", "add", "-200"])
    expect(
      (await max(["team", "bot", "messages", "delete", "-100", "mid.9", "--allow-dangerous", "--json"])).code,
    ).toBe(7)
  })

  it("refuses an edit whose message is not a MAX message id before any request", async () => {
    const { code, stderr } = await max(["bot", "messages", "edit", "-100", "123", "new text", "--json"])
    expect(code).toBe(2)
    expect(JSON.parse(stderr).error.message).toContain("a message id is mid.")
    expect(requests).toHaveLength(0)
  })

  it("**deletes nothing when one of the messages is in another chat**", async () => {
    const { code } = await max(["bot", "messages", "delete", "-100", "mid.9", "mid.7", "--allow-dangerous", "--json"])
    expect(code).toBe(6)
    expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(0)
  })

  it("**says which messages were deleted** when MAX refuses a later one", async () => {
    const argv = ["bot", "messages", "delete", "-100", "mid.9", "mid.8", "--allow-dangerous", "--json"]
    const { code, stderr } = await max(argv)
    expect(code).not.toBe(0)
    expect(JSON.parse(stderr).error).toMatchObject({
      code: "provider_error",
      message: expect.stringContaining("deleted 1 of 2 messages (mid.9), then stopped at mid.8"),
      details: { deleted: ["mid.9"] },
    })
  })

  it("refuses a delete when any of its messages is not a MAX message id, deleting none", async () => {
    const argv = ["bot", "messages", "delete", "-100", "mid.9", "123", "--allow-dangerous", "--json"]
    const { code, stderr } = await max(argv)
    expect(code).toBe(2)
    expect(JSON.parse(stderr).error.message).toContain("a message id is mid.")
    expect(requests).toHaveLength(0)

    expect(
      (await max(["bot", "messages", "delete", "-100", "mid.9", "mid.9", "--allow-dangerous", "--json"])).code,
    ).toBe(0)
    expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(2)
  })
})

describe("the bot's files", () => {
  it("never hold message text", () => {
    const text = readdirSync(botsDirectory(), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
      .join("\n")
    expect(text).not.toContain("hello there")
    expect(text).not.toContain("new text")
  })
})

describe("every bot write, whichever command sends it", () => {
  it("meets the recipient list and the journal through max bot api and messages pin too", async () => {
    await max(["team", "bot", "recipients", "clear"])
    await max(["team", "bot", "recipients", "add", "-100"])
    requests.length = 0
    const raw = await max([
      "team",
      "bot",
      "api",
      "send-message",
      "--chat-id",
      "-200",
      "--body",
      `{"text": "x"}`,
      "--json",
    ])
    const pin = await max(["team", "bot", "messages", "pin", "-200", "mid.9", "--json"])
    for (const refused of [raw, pin]) {
      expect(refused.code).toBe(7)
      expect(refused.stdout).toBe("")
      expect(JSON.parse(refused.stderr).error.code).toBe("confirmation_required")
    }
    expect(requests.filter((request) => request.method !== "GET")).toHaveLength(0)
    const journal = JSON.parse((await max(["team", "bot", "sends", "list", "--json"])).stdout).items
    expect(journal.slice(-2)).toMatchObject([
      { chat_id: "-200", kind: "message", outcome: "refused" },
      { chat_id: "-200", kind: "pin", outcome: "refused" },
    ])
  })

  it("finds the chat of a write that names only a message", async () => {
    const refused = await max([
      "team",
      "bot",
      "api",
      "edit-message",
      "--message-id",
      "mid.9",
      "--body",
      `{"text": "y"}`,
      "--json",
    ])
    expect(refused.code).toBe(0)
    await max(["team", "bot", "recipients", "remove", "-100"])
    await max(["team", "bot", "recipients", "add", "-300"])
    expect(
      (await max(["team", "bot", "api", "edit-message", "--message-id", "mid.9", "--body", `{"text": "y"}`, "--json"]))
        .code,
    ).toBe(7)
  })

  it("**journals every write the Bot API has**, or names it as one that reaches no chat", () => {
    const unjournaled = botOperations
      .filter((operation) => operation.effect !== "read" && !BOT_JOURNAL_KINDS[operation.id])
      .map((operation) => operation.id)
    expect(unjournaled).toEqual([...UNJOURNALED_WRITES])
  })

  it("**reads the profile's settings from the environment the run is given**, not the process's", async () => {
    const env = { ...process.env, WCMAX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "bot-env-")) }
    expect(
      (await max(["config", "set", "--bot", "permissions.bot.messages", "deny"], undefined, undefined, env)).code,
    ).toBe(0)
    const refused = await max(["bot", "comments", "send", "mid.9", "hi", "--json"], undefined, undefined, env)
    expect(JSON.parse(refused.stderr).error.code).toBe("permission_error")
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  it("refuses a bot write an agent's mcp serve --permission denies, before the Bot API is asked", async () => {
    const failures: unknown[] = []
    const code = await run(["bot", "comments", "send", "mid.9", "hi", "--json"], {
      streams: captureStreams(),
      tty: false,
      botStore: (profile) => new BotTokenStore({ profile, keyring }),
      botUrl,
      sleep: async () => {},
      agent: { overrides: ["bot.messages=deny"], result: () => {}, failure: (error) => failures.push(error) },
    })
    expect(code).toBe(5)
    expect(failures).toContainEqual(
      expect.objectContaining({ error: expect.objectContaining({ code: "permission_error" }) }),
    )
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  it("does not list a bot's recipients file as a bot", async () => {
    const names = JSON.parse((await max(["bot", "list", "--json"])).stdout).items.map(
      (row: { name: string }) => row.name,
    )
    expect(names.some((name: string) => name.includes("recipients"))).toBe(false)
  })

  it("exits like the personal account for an unknown chat title", async () => {
    const { code, stderr } = await max(["bot", "messages", "send", "Nowhere", "hi", "--json"])
    expect(code).toBe(6)
    expect(JSON.parse(stderr).error.code).toBe("not_found")
  })
})
