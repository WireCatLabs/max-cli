import type { FetchLike } from "@wirecat/cli-base/http"
import { describe, expect, it } from "vitest"
import { maxBotAdapter } from "./adapter.js"
import { BotApiClient } from "./client.js"

const message = (mid: string) => ({
  recipient: { chat_id: -100, chat_type: "chat" },
  timestamp: 1,
  body: { mid, seq: 1, text: "hello" },
})

describe("the bot's delete", () => {
  it("hands on which messages were deleted before MAX refused one, for the local copy", async () => {
    const fetch: FetchLike = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (init?.method !== "DELETE") return Response.json(message(url.pathname.slice("/messages/".length)))
      return Response.json({ success: url.searchParams.get("message_id") !== "mid.3" })
    }
    const adapter = maxBotAdapter({ api: new BotApiClient({ token: "token", fetch }), uploadFetch: fetch })

    await expect(adapter.delete?.("-100", ["mid.1", "mid.2", "mid.3", "mid.4"])).rejects.toMatchObject({
      code: "provider_error",
      details: { deleted: ["mid.1", "mid.2"] },
    })
  })
})
