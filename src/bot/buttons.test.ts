import type { FetchLike } from "@wirecat/cli-base/http"
import { describe, expect, it } from "vitest"
import { maxBotAdapter } from "./adapter.js"
import type { ButtonRows } from "./buttons.js"
import { BotApiClient } from "./client.js"

const YES: ButtonRows = [[{ text: "Yes", data: "yes-1" }]]
const KEYBOARD = {
  type: "inline_keyboard",
  payload: { buttons: [[{ type: "callback", text: "Yes", payload: "yes-1" }]] },
}
const OLD_KEYBOARD = {
  type: "inline_keyboard",
  payload: { buttons: [[{ type: "callback", text: "Old", payload: "old" }]] },
}
const media = (type: string) => ({
  type,
  payload: { photo_id: 1, url: "https://files.example/1", token: `${type}-token` },
})

const bot = (attachments: unknown[] = [], raw: Record<string, unknown> = {}) => {
  const requests: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const message = (body: object) => ({
    recipient: { chat_id: -100, chat_type: "chat" },
    timestamp: 1,
    body: { mid: "mid.1", seq: 1, ...body },
    ...raw,
  })
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init?.method ?? "GET"
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    requests.push({ method, path: url.pathname, ...(body ? { body } : {}) })
    if (url.pathname === "/uploads") return Response.json({ url: "https://upload.example/file" })
    if (url.hostname === "upload.example") return Response.json({ token: "uploaded" })
    if (method === "PUT") return Response.json({ success: true })
    if (method === "POST") return Response.json({ message: message({ text: "hi" }) })
    return Response.json(message({ text: "old", attachments }))
  }
  const adapter = maxBotAdapter({ api: new BotApiClient({ token: "token", fetch }), uploadFetch: fetch })
  const { edit, send } = adapter
  if (!edit || !send) throw new Error("the MAX bot sends and edits messages")
  const written = () => requests.filter(({ method }) => method !== "GET")
  return { edit, send, requests, written }
}

describe("the bot's buttons on a send", () => {
  it("go out as a keyboard whose presses carry the data back", async () => {
    const { send, written } = bot()
    await send("-100", "hi", { buttons: YES })
    expect(written().at(-1)?.body).toEqual({ text: "hi", attachments: [KEYBOARD] })
  })

  it("go out beside a file", async () => {
    const { send, written } = bot()
    const source = { kind: "bytes", bytes: new Uint8Array([104]) } as const
    await send("-100", "hi", { buttons: YES, attachments: [{ kind: "file", name: "a.pdf", source }] })
    expect(written().at(-1)?.body).toEqual({
      text: "hi",
      attachments: [{ type: "file", payload: { token: "uploaded" } }, KEYBOARD],
    })
  })

  it("are refused before anything is asked of MAX when a row is longer than it takes", async () => {
    const { send, requests } = bot()
    const row = Array.from({ length: 8 }, (_, index) => ({ text: `${index}`, data: `${index}` }))
    await expect(send("-100", "hi", { buttons: [row] })).rejects.toMatchObject({ code: "validation_error" })
    expect(requests).toEqual([])
  })
})

describe("the bot's buttons on an edit", () => {
  it("replace the old keyboard, and the edited message shows them", async () => {
    const { edit, written } = bot([OLD_KEYBOARD])
    const edited = await edit("-100", "mid.1", "new", { buttons: YES })
    expect(written().at(-1)?.body).toEqual({ text: "new", attachments: [KEYBOARD] })
    expect(edited.attachments).toEqual([{ kind: "inline_keyboard", buttons: [[{ kind: "callback", text: "Yes" }]] }])
  })

  it.each(["image", "video", "audio", "file", "share"])("keep the message's %s", async (type) => {
    const extra = type === "file" ? { filename: "a.pdf", size: 1 } : {}
    const { edit, written } = bot([{ ...media(type), ...extra }, OLD_KEYBOARD])
    await edit("-100", "mid.1", "new", { buttons: YES })
    expect(written().at(-1)?.body?.attachments).toEqual([{ type, payload: { token: `${type}-token` } }, KEYBOARD])
  })

  it("come off alone, and the file stays", async () => {
    const { edit, written } = bot([media("image"), OLD_KEYBOARD])
    const edited = await edit("-100", "mid.1", "new", { buttons: [] })
    expect(written().at(-1)?.body?.attachments).toEqual([{ type: "image", payload: { token: "image-token" } }])
    expect(edited.attachments.map(({ kind }) => kind)).toEqual(["photo"])
  })

  it("come off a message with nothing else", async () => {
    const { edit, written } = bot([OLD_KEYBOARD])
    await edit("-100", "mid.1", "new", { buttons: [] })
    expect(written().at(-1)?.body).toEqual({ text: "new", attachments: [] })
  })

  it("stay as they are when the edit does not name them", async () => {
    const { edit, written } = bot([media("image"), OLD_KEYBOARD])
    await edit("-100", "mid.1", "new", {})
    expect(written().at(-1)?.body).toEqual({ text: "new" })
  })

  it("are refused before writing when something in the message could not be sent back", async () => {
    const { edit, written } = bot([{ type: "location", latitude: 1, longitude: 2 }])
    await expect(edit("-100", "mid.1", "new", { buttons: YES })).rejects.toMatchObject({ code: "validation_error" })
    expect(written()).toEqual([])
  })

  it("are refused before writing when the message could not be read whole", async () => {
    const { edit, written } = bot([media("image")], { recipient: { chat_id: -100 } })
    await expect(edit("-100", "mid.1", "new", { buttons: YES })).rejects.toMatchObject({ code: "validation_error" })
    expect(written()).toEqual([])
  })
})
