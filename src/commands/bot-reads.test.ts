import { mkdtempSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams, type KeyringStore, memoryKeyring } from "@wirecat/cli-base"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { BotTokenStore } from "../bot/auth.js"
import { run } from "../program.js"

const TOKEN = "bot-token"
const BIG = "9007199254740993"
const BOT = `{"user_id": ${BIG}, "first_name": "Helper", "username": "helper_bot", "is_bot": true, "last_activity_time": 1}`
const CHAT = `{"chat_id": -100, "type": "chat", "status": "active", "title": "Team", "last_event_time": 1758888888000,
  "participants_count": 3, "is_public": false}`
const person = `{"user_id": 42, "first_name": "Ann", "is_bot": false, "last_activity_time": 1}`
// Newest first, as MAX answers.
const MESSAGES = `{"messages": [
  {"sender": ${person}, "recipient": {"chat_id": -100, "chat_type": "chat"}, "timestamp": 1758888890000,
   "body": {"mid": "mid.3", "seq": 3, "text": "with something new", "attachments": [{"type": "hologram", "payload": {}}]}},
  {"sender": ${BOT}, "recipient": {"chat_id": -100, "chat_type": "chat"}, "timestamp": 1758888889000,
   "link": {"type": "reply", "sender": ${person}, "message": {"mid": "mid.1", "seq": 1, "text": "first"}},
   "body": {"mid": "mid.2", "seq": 2, "text": "second"}},
  {"sender": ${person}, "recipient": {"chat_id": -100, "chat_type": "chat"}, "timestamp": 1758888888000,
   "body": {"mid": "mid.1", "seq": 1, "text": "first"}}
]}`

/** One message of chat -100 by its id, as `GET /messages/{id}` answers; mid.404 does not exist. */
const oneMessage = (mid: string): string | undefined =>
  mid === "mid.404"
    ? undefined
    : `{"sender": ${person}, "recipient": {"chat_id": -100, "chat_type": "chat"}, "timestamp": 1758888888000,
       "body": {"mid": "${mid}", "seq": 1, "text": "first"}}`

let server: Server
let botUrl: string
const requests: { method?: string; url?: string; body: string }[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => {
      body += chunk
    })
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, body })
      const url = request.url ?? ""
      const answer =
        url === "/me"
          ? BOT
          : url.startsWith("/messages/mid.")
            ? oneMessage(url.slice("/messages/".length))
            : request.method === "GET" && url === "/chats/-100/pin"
              ? `{"message": ${oneMessage("mid.1")}}`
              : request.method !== "GET" && url.startsWith("/chats/-100/")
                ? `{"success": true}`
                : url.startsWith("/chats/-100")
                  ? CHAT
                  : url.startsWith("/messages?")
                    ? MESSAGES
                    : undefined
      response.writeHead(answer ? 200 : 404, { "content-type": "application/json" })
      response.end(answer ?? `{"code": "not.found", "message": "nothing here"}`)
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
  new BotTokenStore({ profile: "default", keyring }).write(TOKEN)
})

const max = async (argv: string[], tty = false) => {
  const streams = captureStreams()
  const code = await run(argv, {
    streams,
    tty,
    botStore: (profile) => new BotTokenStore({ profile, keyring }),
    botUrl,
    sleep: async () => {},
  })
  return { code, stdout: streams.stdout.join("\n"), stderr: streams.stderr.join("\n") }
}

describe("max bot messages", () => {
  it("lists a chat's messages as the shared Message model, the bot's own marked outgoing", async () => {
    const { code, stdout, stderr } = await max(["bot", "messages", "list", "-100", "--limit", "3", "--json"])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    const messages = JSON.parse(stdout).items
    expect(requests.at(-1)?.url).toBe("/messages?chat_id=-100&count=3")
    expect(messages[0]).toMatchObject({ id: "mid.1", chat_id: "-100", sender_name: "Ann", outgoing: false })
    expect(messages[1]).toMatchObject({
      id: "mid.2",
      outgoing: true,
      reply_to_id: "mid.1",
      reply_to: { text: "first" },
    })
    expect(messages[0].timestamp).toBe("2025-09-26T12:14:48.000Z")
  })

  it("still shows a message MAX added something unknown to, instead of failing the list", async () => {
    const messages = JSON.parse((await max(["bot", "messages", "list", "-100", "--json"])).stdout).items
    expect(messages[2]).toMatchObject({ id: "mid.3", text: "with something new" })
    expect(messages[2].provider_metadata.unparsed).toBeDefined()
  })

  it("prints messages for a person the way every messaging command does", async () => {
    const { code, stdout } = await max(["bot", "messages", "list", "-100"], true)
    expect(code).toBe(0)
    expect(stdout).toContain("first")
    expect(stdout).toContain("Ann")
  })
})

describe("the local copy", () => {
  it("keeps what `list` read, answers it back with --offline without asking MAX, and searches it", async () => {
    new BotTokenStore({ profile: "copy", keyring }).write(TOKEN)
    const online = JSON.parse((await max(["copy", "bot", "messages", "list", "-100", "--json"])).stdout).items
    requests.length = 0

    const offline = await max(["copy", "bot", "messages", "list", "-100", "--offline", "--json"])
    expect(offline.code).toBe(0)
    expect(requests).toHaveLength(0)
    const kept = JSON.parse(offline.stdout).items
    expect(kept.map((message: { id: string }) => message.id)).toEqual(["mid.1", "mid.2", "mid.3"])
    expect(kept[1]).toMatchObject({ text: online[1].text, outgoing: true, reply_to_id: "mid.1" })

    const one = JSON.parse(
      (await max(["copy", "bot", "messages", "show", "-100", "mid.2", "--offline", "--json"])).stdout,
    ).item
    expect(one).toMatchObject({ id: "mid.2", outgoing: true })
    expect((await max(["copy", "bot", "messages", "show", "-100", "mid.404", "--offline", "--json"])).code).not.toBe(0)

    const found = JSON.parse((await max(["copy", "bot", "search", "messages", "second", "--json"])).stdout).items
    expect(found).toMatchObject([{ id: "mid.2", ref: expect.stringContaining("max-bot") }])
    expect(requests).toHaveLength(0)
  })

  it("says what to run when nothing is recorded yet, rather than printing an empty list", async () => {
    new BotTokenStore({ profile: "blank", keyring }).write(TOKEN)
    const { code, stderr } = await max(["blank", "bot", "messages", "list", "-100", "--offline", "--json"])
    expect(code).not.toBe(0)
    expect(stderr).toContain("once")
    expect(requests).toHaveLength(0)
  })

  it("**still answers from MAX when the local copy cannot be opened**, and says so on stderr only", async () => {
    const real = process.env.MESSAGING_STORE
    process.env.MESSAGING_STORE = mkdtempSync(join(tmpdir(), "not-a-file-"))
    try {
      const { code, stdout, stderr } = await max(["bot", "messages", "list", "-100", "--json"])
      expect(code).toBe(0)
      expect(JSON.parse(stdout).items).toHaveLength(3)
      expect(stderr).toContain("the local copy was not updated")
    } finally {
      process.env.MESSAGING_STORE = real
    }
  })

  it("refuses --offline on a command that has to ask MAX", async () => {
    for (const argv of [
      ["bot", "messages", "send", "-100", "hi", "--offline", "--json"],
      ["bot", "updates", "watch", "--offline", "--json"],
    ]) {
      expect((await max(argv)).code).not.toBe(0)
    }
    expect(requests).toHaveLength(0)
  })
})

describe("max bot chats", () => {
  it("remembers a chat once seen, and finds it by title afterwards", async () => {
    new BotTokenStore({ profile: "fresh", keyring }).write(TOKEN)
    expect(JSON.parse((await max(["fresh", "bot", "chats", "list", "--json"])).stdout).items).toEqual([])
    const chat = JSON.parse((await max(["fresh", "bot", "chats", "show", "-100", "--json"])).stdout).item
    expect(chat).toMatchObject({ id: "-100", title: "Team", kind: "group", participants_count: 3 })
    const seen = JSON.parse((await max(["fresh", "bot", "chats", "list", "--json"])).stdout).items
    expect(seen).toMatchObject([{ id: "-100", title: "Team", first_seen_at: expect.any(String) }])
    requests.length = 0
    expect((await max(["fresh", "bot", "messages", "list", "Team", "--json"])).code).toBe(0)
    expect(requests.at(-1)?.url).toContain("chat_id=-100")
  })

  it("refuses a title it has never seen rather than guessing", async () => {
    const { code } = await max(["bot", "messages", "list", "Somewhere", "--json"])
    expect(code).not.toBe(0)
    expect(requests.filter((request) => request.url?.startsWith("/messages"))).toHaveLength(0)
  })

  it("pins through the same guard as every bot write", async () => {
    expect((await max(["bot", "messages", "pin", "-100", "mid.1", "--json"])).code).toBe(0)
    expect(requests.at(-1)).toMatchObject({
      method: "PUT",
      url: "/chats/-100/pin",
      body: `{"message_id":"mid.1","notify":false}`,
    })
    expect((await max(["bot", "messages", "pin", "-100", "mid.1", "--notify", "--json"])).code).toBe(0)
    expect(requests.at(-1)?.body).toBe(`{"message_id":"mid.1","notify":true}`)
    await max(["config", "set", "permissions.bot", "readonly"])
    requests.length = 0
    expect((await max(["bot", "messages", "pin", "-100", "mid.1", "--json"])).code).not.toBe(0)
    expect(requests).toHaveLength(0)
    await max(["config", "unset", "permissions.bot"])
  })

  it("refuses show, pin and unpin for a message that is not a MAX message id before any request", async () => {
    for (const verb of ["show", "pin", "unpin"]) {
      const { code, stderr } = await max(["bot", "messages", verb, "-100", "123", "--json"])
      expect(code).toBe(2)
      expect(JSON.parse(stderr).error.message).toContain("a message id is mid.")
    }
    expect(requests).toHaveLength(0)
  })

  it("unpins, leaves and shows an action with the request each one names", async () => {
    expect((await max(["bot", "messages", "unpin", "-100", "mid.1", "--json"])).code).toBe(0)
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: "/chats/-100/pin", body: "" })
    expect((await max(["bot", "messages", "unpin", "-100", "mid.7", "--json"])).code).toBe(6)
    const action = await max(["bot", "chats", "action", "-100", "typing", "--json"])
    expect(action.code).toBe(0)
    expect(JSON.parse(action.stdout).item).toMatchObject({
      chat_id: "-100",
      action: "typing",
      operation_id: expect.any(String),
    })
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      url: "/chats/-100/actions",
      body: `{"action":"typing_on"}`,
    })
    expect((await max(["bot", "chats", "leave", "-100", "--json"])).code).toBe(0)
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: "/chats/-100/members/me" })
  })

  it("**refuses a message named under another chat**, a person where a chat id is needed, and over 100", async () => {
    expect((await max(["bot", "messages", "delete", "-200", "mid.1", "--allow-dangerous", "--json"])).code).toBe(6)
    expect((await max(["bot", "messages", "pin", "user:42", "mid.1", "--json"])).code).toBe(2)
    const shown = await max(["bot", "chats", "show", "user:42", "--json"])
    expect(shown.code).toBe(2)
    expect(shown.stderr).toContain("not user:<id>")
    expect((await max(["bot", "messages", "list", "-100", "--limit", "101", "--json"])).code).toBe(2)
    expect((await max(["bot", "chats", "members", "list", "user:42", "--json"])).code).toBe(2)
    expect(requests.filter((request) => request.method !== "GET")).toEqual([])
  })

  it("refuses to leave a chat off the recipient list, asking MAX nothing", async () => {
    new BotTokenStore({ profile: "listed", keyring }).write(TOKEN)
    await max(["listed", "bot", "recipients", "add", "-200"])
    requests.length = 0
    const { code, stdout } = await max(["listed", "bot", "chats", "leave", "-100", "--json"])
    expect(code).toBe(7)
    expect(stdout).toBe("")
    expect(requests.filter((request) => request.method !== "GET")).toHaveLength(0)
  })
})

describe("max bot list", () => {
  describe("with no profile named", () => {
    let profile: string | undefined
    beforeEach(() => {
      profile = process.env.WCMAX_PROFILE
      delete process.env.WCMAX_PROFILE
    })
    afterEach(() => {
      if (profile !== undefined) process.env.WCMAX_PROFILE = profile
    })

    it("answers, and lists the names that have a bot token", async () => {
      const { code, stdout, stderr } = await max(["bot", "list", "--json"])
      expect(stderr).toBe("")
      expect(code).toBe(0)
      expect(JSON.parse(stdout).items).toEqual(expect.arrayContaining([{ name: "default", token: "keyring" }]))
    })

    it("answers with an empty list when no bot token exists", async () => {
      keyring = memoryKeyring()
      const { code, stdout } = await max(["bot", "list", "--json"])
      expect(code).toBe(0)
      expect(JSON.parse(stdout).items).toEqual([])
    })

    it("still refuses a command that acts on one bot", async () => {
      const { code, stderr } = await max(["bot", "chats", "show", "-100", "--json"])
      expect(code).toBe(2)
      expect(JSON.parse(stderr).error.message).toMatch(/^name a profile: /)
    })
  })

  it("shows each name with a bot token, and which bot it is with --check", async () => {
    new BotTokenStore({ profile: "sales", keyring }).write(TOKEN)
    await max(["sales", "bot", "chats", "show", "-100", "--json"])
    const rows = JSON.parse((await max(["bot", "list", "--check", "--json"])).stdout).items
    expect(rows).toEqual(
      expect.arrayContaining([
        { name: "default", token: "keyring", bot: "helper_bot", id: BIG },
        { name: "sales", token: "keyring", bot: "helper_bot", id: BIG },
      ]),
    )
  })
})
