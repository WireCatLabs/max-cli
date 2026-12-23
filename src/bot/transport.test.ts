import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { CliError } from "@wirecat/cli-base"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { botOperations } from "./client.js"
import { BotTransport, plainJson } from "./transport.js"

type Handler = (request: IncomingMessage & { body: string }, response: ServerResponse) => void

let server: Server
let baseUrl: string
let handler: Handler
const seen: { method?: string; url?: string; authorization?: string; body: string }[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => {
      body += chunk
    })
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body })
      handler(Object.assign(request, { body }), response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
afterEach(() => {
  seen.length = 0
})

const TOKEN = "secret-bot-token-for-tests"
const operation = (id: string) => {
  const found = botOperations.find((candidate) => candidate.id === id)
  if (!found) throw new Error(id)
  return found
}
const transport = (extra = {}) =>
  new BotTransport({
    token: TOKEN,
    baseUrl,
    fetch,
    retry: { retries: 2, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 5_000 },
    sleep: async () => {},
    ...extra,
  })
const answer =
  (status: number, body: string, headers: Record<string, string> = {}): Handler =>
  (_, response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers })
    response.end(body)
  }
const timingOut = () => {
  const calls: string[] = []
  const fetchTimingOut = async (url: URL | string) => {
    calls.push(String(url))
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  }
  return { calls, fetch: fetchTimingOut as typeof fetch }
}
const failure = async (promise: Promise<unknown>): Promise<CliError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof CliError) return error
    throw error
  }
  throw new Error("expected a failure")
}

describe("BotTransport", () => {
  it("sends the token as the bare Authorization header — no Bearer, never in the URL", async () => {
    handler = answer(200, `{"user_id": 1}`)
    await transport().call(operation("getMyInfo"))
    expect(seen[0]).toMatchObject({ method: "GET", url: "/me", authorization: TOKEN })
    expect(seen[0]?.url).not.toContain(TOKEN)
  })

  it("keeps a 64-bit id exact on the way in and on the way out", async () => {
    handler = answer(200, `{"chat_id": 9007199254740993, "small": 42}`)
    const result = await transport().call(operation("getChat"), { path: { chatId: "-9007199254740993" } })
    expect(seen[0]?.url).toBe("/chats/-9007199254740993")
    expect(plainJson(result)).toEqual({ chat_id: "9007199254740993", small: 42 })
  })

  it("sends a body as the text it was given, digits and all", async () => {
    handler = answer(200, `{"success": true}`)
    const body = `{"user_ids": [9007199254740993]}`
    await transport().call(operation("addMembers"), { path: { chatId: "1" }, body })
    expect(seen[0]).toMatchObject({ method: "POST", body })
  })

  it("repeats a read on 429, honouring Retry-After", async () => {
    let calls = 0
    handler = (request, response) => {
      calls++
      if (calls === 1) return answer(429, `{"code": "too.many.requests"}`, { "retry-after": "1" })(request, response)
      answer(200, `{"ok": 1}`)(request, response)
    }
    const waits: number[] = []
    await transport({ sleep: async (ms: number) => void waits.push(ms) }).call(operation("getMyInfo"))
    expect(calls).toBe(2)
    expect(waits).toEqual([1000])
  })

  it("never repeats a write, and calls a gateway's 503 an unknown outcome rather than a refusal", async () => {
    handler = answer(503, `{"code": "service.unavailable", "message": "later"}`)
    const error = await failure(transport().call(operation("sendMessage"), { body: "{}" }))
    expect(seen).toHaveLength(1)
    expect(error).toMatchObject({
      code: "outcome_unknown",
      details: { status: 503, max_code: "service.unavailable", retryable: false },
    })
  })

  it("calls a write MAX itself failed on an unknown outcome", async () => {
    handler = answer(500, `{"code": "internal.error", "message": "try later"}`)
    const error = await failure(transport().call(operation("sendMessage"), { body: "{}" }))
    expect(error).toMatchObject({ code: "outcome_unknown", details: { status: 500, max_code: "internal.error" } })
    expect(seen).toHaveLength(1)
  })

  it("calls a write whose 200 is not JSON an unknown outcome", async () => {
    handler = answer(200, "<html>ok</html>")
    const error = await failure(transport().call(operation("sendMessage"), { body: "{}" }))
    expect(error).toMatchObject({ code: "outcome_unknown", details: { status: 200, retryable: false } })
    expect(seen).toHaveLength(1)
  })

  it("calls a write whose answer is cut off an unknown outcome, and a read's a network error", async () => {
    handler = (_, response) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "500" })
      response.write(`{"message": {`, () => response.destroy())
    }
    expect((await failure(transport().call(operation("sendMessage"), { body: "{}" }))).code).toBe("outcome_unknown")
    expect(seen).toHaveLength(1)
    expect((await failure(transport().call(operation("getMyInfo")))).code).toBe("network_error")
  })

  it("asks again for an upload address MAX did not give: nothing was sent", async () => {
    handler = answer(503, "")
    const error = await failure(transport().call(operation("getUploadUrl"), { query: { type: "file" } }))
    expect(error.code).toBe("provider_unavailable")
    expect(seen).toHaveLength(3)
  })

  it.each([502, 504])("calls a write answered %i an unknown outcome", async (status) => {
    handler = answer(status, "<html>gateway</html>")
    const error = await failure(transport().call(operation("sendMessage"), { body: "{}" }))
    expect(error).toMatchObject({ code: "outcome_unknown", details: { status } })
    expect(seen).toHaveLength(1)
  })

  it("still calls a read answered 503 the provider's failure, and repeats it", async () => {
    handler = answer(503, `{"code": "service.unavailable"}`)
    const error = await failure(transport().call(operation("getMyInfo")))
    expect(error).toMatchObject({ code: "provider_unavailable", details: { status: 503 } })
    expect(seen).toHaveLength(3)
  })

  it("follows no redirect away from the Bot API's host", async () => {
    handler = (_, response) => {
      response.writeHead(302, { location: "https://elsewhere.example/messages" })
      response.end()
    }
    const error = await failure(transport().call(operation("sendMessage"), { body: "{}" }))
    expect(error).toMatchObject({ code: "configuration_error", details: { reason: "network.host-undeclared" } })
    expect(seen).toHaveLength(1)
  })

  it("calls a write that got no answer an unknown outcome, not a failure to repeat", async () => {
    const { calls, fetch: silent } = timingOut()
    const error = await failure(transport({ fetch: silent }).call(operation("sendMessage"), { body: "{}" }))
    expect(error.code).toBe("outcome_unknown")
    expect(calls).toHaveLength(1)
  })

  it("reports a read that timed out as a timeout, after the retries", async () => {
    const { calls, fetch: silent } = timingOut()
    const error = await failure(transport({ fetch: silent }).call(operation("getMyInfo")))
    expect(error.code).toBe("timeout")
    expect(calls).toHaveLength(3)
  })

  it("times out a request that never answers, on its own clock", async () => {
    const hanging = ((_: unknown, init?: RequestInit) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })) as typeof fetch
    const error = await failure(transport({ fetch: hanging, timeoutMs: 20 }).call(operation("getMyInfo")))
    expect(error).toMatchObject({ code: "timeout", message: "getMyInfo got no answer within 20 ms" })
  })

  it("stops the request's clock once MAX has answered", async () => {
    handler = answer(200, `{"user_id": 1}`)
    let signal: AbortSignal | undefined
    const watched = ((url: URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return fetch(url, init)
    }) as typeof fetch
    await transport({ fetch: watched, timeoutMs: 20 }).call(operation("getMyInfo"))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(signal?.aborted).toBe(false)
  })

  it("names MAX's own error code and keeps the token out of the message", async () => {
    handler = answer(401, `{"code": "verify.token", "message": "Invalid access_token ${TOKEN}"}`)
    const error = await failure(transport().call(operation("getMyInfo")))
    expect(error).toMatchObject({ code: "authentication_error", details: { max_code: "verify.token", status: 401 } })
    expect(error.message).not.toContain(TOKEN)
    expect(JSON.stringify(error.details)).not.toContain(TOKEN)
  })

  it("survives an error page that is not JSON, and a success that is not JSON", async () => {
    handler = (_, response) => {
      response.writeHead(502, { "content-type": "text/html" })
      response.end("<html>bad gateway</html>")
    }
    expect(
      (
        await failure(
          transport({ retry: { retries: 0, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 } }).call(
            operation("getMyInfo"),
          ),
        )
      ).code,
    ).toBe("provider_unavailable")
    handler = answer(200, "<retval>1</retval>")
    expect((await failure(transport().call(operation("getMyInfo")))).code).toBe("invalid_response")
  })

  it.each(botOperations.filter(({ effect }) => effect !== "read").map(({ id }) => id))(
    "**calls %s refused when MAX answers 200 with success: false**",
    async (id) => {
      handler = answer(200, `{"success": false, "message": "not enough rights for ${TOKEN}"}`)
      const path = { chatId: "-100", messageId: "mid.9", userId: "5" }
      const error = await failure(transport().call(operation(id), { path }))
      expect(error).toMatchObject({ code: "provider_error", details: { operation: id, status: 200, retryable: false } })
      expect(error.message).toBe(`MAX refused ${id}: not enough rights for <token>`)
      expect(seen).toHaveLength(1)
    },
  )

  it.each([
    [`"failed_user_ids": [9007199254740993], "failed_user_details": null`, "9007199254740993"],
    [
      `"failed_user_ids": null, "failed_user_details": [{"error_code": "add.participant.privacy", "user_ids": [5, 6]}]`,
      "5, 6 (add.participant.privacy)",
    ],
    [
      `"failed_user_ids": [5, 7], "failed_user_details": [{"error_code": "add.participant.not.found", "user_ids": [5]}]`,
      "5 (add.participant.not.found), 7",
    ],
  ])("names the people a refused change of members left out: %s", async (failed, named) => {
    handler = answer(200, `{"success": false, ${failed}}`)
    const error = await failure(
      transport().call(operation("addMembers"), { path: { chatId: "-100" }, body: `{"user_ids": [5]}` }),
    )
    expect(error.message).toBe(`MAX refused addMembers — not done for ${named}`)
  })

  it("calls a write the caller cancels in flight an unknown outcome, and one not yet sent cancelled", async () => {
    const controller = new AbortController()
    handler = () => controller.abort()
    const stopped = transport({ signal: controller.signal })
    expect((await failure(stopped.call(operation("sendMessage"), { body: "{}" }))).code).toBe("outcome_unknown")
    expect(await failure(stopped.call(operation("sendMessage"), { body: "{}" }))).toMatchObject({
      code: "cancelled",
      details: { sent: false },
    })
    expect(seen).toHaveLength(1)
  })

  it("stops when the caller cancels", async () => {
    handler = () => {}
    const controller = new AbortController()
    const pending = transport({ signal: controller.signal }).call(operation("getMyInfo"))
    controller.abort()
    expect((await failure(pending)).code).toBe("cancelled")
  })
})

describe("events for the run log", () => {
  it("name ids from the path, and never a video token", async () => {
    handler = answer(200, `{"success": true}`)
    const events: unknown[] = []
    const traced = transport({ events: (event: unknown) => events.push(event) })
    await traced.call(operation("getVideoAttachmentDetails"), { path: { videoToken: "vt-secret" } })
    await traced.call(operation("getChat"), { path: { chatId: "5" } })
    expect(JSON.stringify(events)).not.toContain("vt-secret")
    expect(events.at(-2)).toEqual({
      event: "request",
      operation: "getChat",
      method: "GET",
      endpointTemplate: "/chats/:id",
      level: "wire",
      transport: "http",
      attempt: 1,
      ids: { chat: "5" },
    })
    expect(events[1]).toMatchObject({ endpointTemplate: "/videos/:token" })
  })

  it("give a refused call its method and the path with ids as :id, never the query or the token", async () => {
    handler = answer(403, `{"code": "chat.denied", "message": "no access"}`)
    const events: { event: string; endpointTemplate?: string }[] = []
    const traced = transport({ events: (event: (typeof events)[number]) => events.push(event) })
    await failure(traced.call(operation("sendMessage"), { query: { chat_id: "-70000123456" }, body: "{}" }))
    await failure(traced.call(operation("getChat"), { path: { chatId: "-70000123456" } }))

    expect(events.filter((event) => event.event === "response")).toMatchObject([
      { method: "POST", endpointTemplate: "/messages", status: 403, outcome: "error" },
      { method: "GET", endpointTemplate: "/chats/:id", status: 403, outcome: "error" },
    ])
    expect(events.map((event) => event.endpointTemplate).join(" ")).not.toContain("70000123456")
    expect(JSON.stringify(events)).not.toContain(TOKEN)
  })

  it("give a 429 an error line, then the retry its attempt and the Retry-After it waited", async () => {
    let calls = 0
    handler = (request, response) => {
      calls++
      if (calls === 1) return answer(429, `{"code": "too.many.requests"}`, { "retry-after": "2" })(request, response)
      answer(200, `{"chat_id": 5}`)(request, response)
    }
    const events: Record<string, unknown>[] = []
    const traced = transport({ events: (event: Record<string, unknown>) => events.push(event) })
    await traced.call(operation("getChat"), { path: { chatId: "5" }, query: { marker: "m-secret" } })

    expect(
      events.map(({ event, outcome, status, attempt, waitMs }) => ({ event, outcome, status, attempt, waitMs })),
    ).toEqual([
      { event: "request", outcome: undefined, status: undefined, attempt: 1, waitMs: undefined },
      { event: "response", outcome: "error", status: 429, attempt: 1, waitMs: undefined },
      { event: "request", outcome: undefined, status: undefined, attempt: 2, waitMs: 2000 },
      { event: "response", outcome: "ok", status: 200, attempt: 2, waitMs: 2000 },
    ])
    expect(events[1]).toMatchObject({ errorCode: "rate_limited", providerError: "too.many.requests" })
    for (const event of events) expect(event).toMatchObject({ level: "wire", transport: "http" })
    const written = JSON.stringify(events)
    for (const sent of ["m-secret", "marker", "127.0.0.1", TOKEN]) expect(written).not.toContain(sent)
  })
})
