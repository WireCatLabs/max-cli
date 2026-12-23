import { memoryKeyring } from "@wirecat/cli-base"
import { digitIds, type ServeEvent, type ServeEventOptions, serveEventCases } from "@wirecat/cli-core/testing"
import { describe, expect, it } from "vitest"
import { Opcode } from "../generated/opcodes.generated.js"
import { Connection } from "../protocol/connection.js"
import { SessionStore } from "../session/store.js"
import { mockMax } from "../testing/mock-max.js"
import { MaxServer } from "./server.js"

const PUSHED_MESSAGE = 128

/** The frame MAX sends: a new message has no status, an edit and a deletion are the same message with one. */
const frameOf = (event: ServeEvent, sender: number) => {
  if (event.event === "delete")
    return {
      chatId: Number(event.chatId),
      message: { id: BigInt(event.messageId), time: Date.now(), sender, text: "", status: "REMOVED" },
    }
  const { id, chatId, senderId, text, timestamp, editedAt } = event.message
  return {
    chatId: Number(chatId),
    message: {
      id: BigInt(id),
      time: Date.parse(timestamp),
      sender: Number(senderId),
      text,
      ...(editedAt ? { status: "EDITED", updateTime: Date.parse(editedAt) } : {}),
    },
  }
}

let profiles = 0

const start: ServeEventOptions["start"] = async ({ env, seed }) => {
  const viewer = Number(seed.account?.id)
  const named = (id: string, name: string | null) => ({ id: Number(id), names: [{ name, type: "FULL_NAME" }] })
  const max = mockMax({
    answers: {
      [Opcode.SESSION_INIT]: {},
      [Opcode.LOGIN]: {
        profile: { contact: named(String(viewer), seed.account?.name ?? null) },
        chats: seed.chats.map(({ id, title, lastMessageAt }) => ({
          id: Number(id),
          title,
          type: "CHAT",
          lastEventTime: Date.parse(lastMessageAt ?? ""),
        })),
        contacts: seed.people.map(({ id, name }) => named(id, name)),
      },
      [Opcode.PING]: {},
      [Opcode.LOG]: {},
      [Opcode.FOLDERS_GET]: { folders: [], folderSync: 1 },
      [Opcode.BANNERS_GET]: { banners: [] },
      [Opcode.CALL_HISTORY]: { callHistoryItems: [], callHistorySync: 1 },
      [Opcode.ASSETS_UPDATE]: { sync: 1, sections: [] },
      [Opcode.STORIES_LIST]: { storiesPreviews: [] },
      [Opcode.STORIES_PREVIEWS]: { storiesPreviews: [] },
    },
  })
  profiles += 1
  const store = new SessionStore({ profile: `serve-events-${profiles}`, keyring: memoryKeyring() })
  store.writeToken("a-token")
  const server = new MaxServer({
    store,
    env,
    note: () => {},
    connection: (hooks) => new Connection({ ...hooks, live: true, createSocket: max.createSocket, timeoutMs: 200 }),
    retryAfterMs: () => 0,
  })
  await server.start()
  let seq = 100
  return {
    account: { provider: "max", account: String(viewer) },
    deliver: async (event) => {
      seq += 1
      const sent = seq
      max.push(PUSHED_MESSAGE, frameOf(event, Number(seed.person)), sent)
      await expect
        .poll(() => max.answered.some((call) => call.opcode === PUSHED_MESSAGE && call.seq === sent), {
          timeout: 2_000,
          interval: 5,
        })
        .toBe(true)
    },
    stop: () => server.stop(),
  }
}

describe("max serve keeps what MAX pushes", () => {
  for (const { name, run } of serveEventCases({ start, ids: digitIds })) it(name, run)
})
