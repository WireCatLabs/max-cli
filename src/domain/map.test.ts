import { describe, expect, it } from "vitest"
import { namesFrom, toChat, toContact, toGroupMember, toMessage, toProfile, toProfileFacts, toSeen } from "./map.js"

/**
 * Field names are from a real MAX response, observed 2026-09-19; every **value** here is invented.
 * Nothing in this file came off a real account — a real account id did reach this file once, and
 * the phone rule in `.gitleaks.toml` is what stopped the commit that carried it.
 */
const chatWire = {
  id: 7268926000000000001n,
  title: "Synthetic group",
  type: "CHAT",
  lastEventTime: 1789776000000,
  participantsCount: 3,
  messagesCount: 42,
  owner: 100000001,
  status: "ACTIVE",
  access: "PUBLIC",
  somethingMaxAddedLastWeek: { nobody: "knows" },
}

describe("toChat", () => {
  it("keeps a 64-bit id exact and as a string", () => {
    expect(toChat(chatWire).id).toBe("7268926000000000001")
  })

  it("translates MAX's type into ours — CHAT is a group, not a dialog", () => {
    expect(toChat(chatWire).kind).toBe("group")
    expect(toChat({ ...chatWire, type: "DIALOG" }).kind).toBe("dialog")
    expect(toChat({ ...chatWire, type: "CHANNEL" }).kind).toBe("channel")
  })

  it("names a dialog's partner, the one participant who is not the owner, and no one in a group", () => {
    const dialog = { ...chatWire, type: "DIALOG", participants: { 10000001: 0, 10000002: 0 } }
    expect(toChat(dialog, "10000001").partnerId).toBe("10000002")
    expect(toChat(dialog).partnerId).toBeUndefined()
    expect(toChat({ ...dialog, type: "CHAT" }, "10000001").partnerId).toBeUndefined()
  })

  it("says `unknown` rather than guessing at a type it has never seen", () => {
    expect(toChat({ ...chatWire, type: "SOMETHING_NEW" }).kind).toBe("unknown")
  })

  it("turns Unix milliseconds into ISO 8601", () => {
    expect(toChat(chatWire).lastMessageAt).toBe("2026-09-19T00:00:00.000Z")
  })

  it("distinguishes 'no unread' from 'MAX did not say'", () => {
    expect(toChat(chatWire).unreadCount).toBeNull()
    expect(toChat({ ...chatWire, newMessages: 0 }).unreadCount).toBe(0)
    expect(toChat({ ...chatWire, newMessages: 12 }).unreadCount).toBe(12)
  })

  it("ignores a field MAX added without telling anyone", () => {
    expect(Object.keys(toChat(chatWire))).toEqual([
      "id",
      "title",
      "kind",
      "unreadCount",
      "lastMessageAt",
      "participantsCount",
    ])
  })

  it("survives a chat with almost nothing in it", () => {
    expect(toChat({ id: 5 })).toEqual({
      id: "5",
      title: null,
      kind: "unknown",
      unreadCount: null,
      lastMessageAt: null,
      participantsCount: null,
    })
  })
})

const messageWire = {
  id: 116762160362694583n,
  time: 1789776000000,
  type: "USER",
  sender: 3260455,
  cid: 35,
  text: "hello",
  elements: [],
  attaches: [
    { _type: "PHOTO", photoId: 1, baseUrl: "https://i.example/p1", width: 800, height: 600, photoToken: "t" },
    { _type: "SHARE", url: "https://example.com/a", title: "A page" },
    { _type: "FILE" },
  ],
  reactionInfo: {},
}

describe("toMessage", () => {
  it("carries the ids, the text and the time", () => {
    const message = toMessage(messageWire, "7268926")
    expect(message.id).toBe("116762160362694583")
    expect(message.chatId).toBe("7268926")
    expect(message.senderId).toBe("3260455")
    expect(message.text).toBe("hello")
    expect(message.timestamp).toBe("2026-09-19T00:00:00.000Z")
  })

  it("reads a channel post's reaction counts from history, and leaves them unknown where history sends an empty object", () => {
    const post = {
      ...messageWire,
      reactionInfo: { counters: [{ reaction: "👍", count: 3 }], totalCount: 3 },
    }
    expect(toMessage(post, "-7").reactions).toEqual({ counts: [{ reaction: "👍", count: 3 }], mine: null, total: 3 })
    expect(toMessage(messageWire, "7268926").reactions).toBeNull()
  })

  it("keeps a channel post's views, and nothing where MAX sent none", () => {
    expect(toMessage({ ...messageWire, type: "CHANNEL", stats: { views: 12 } }, "-7").providerMetadata).toEqual({
      views: 12,
      graph: { version: 1, reply: null },
    })
    expect(toMessage(messageWire, "7268926").providerMetadata).toEqual({ graph: { version: 1, reply: null } })
  })

  it("knows which messages are ours, and admits when it cannot tell", () => {
    expect(toMessage(messageWire, "7268926", { viewerId: "3260455" }).outgoing).toBe(true)
    expect(toMessage(messageWire, "7268926", { viewerId: "999" }).outgoing).toBe(false)
    expect(toMessage(messageWire, "7268926").outgoing).toBeNull()
  })

  it("names the sender when the login response said who that is", () => {
    const names = new Map([["3260455", "Ivan Petrov"]])
    expect(toMessage(messageWire, "7268926", { names }).senderName).toBe("Ivan Petrov")
    expect(toMessage(messageWire, "7268926").senderName).toBeNull()
  })

  it("reports attachments by kind with their link and size, and nothing else of the wire", () => {
    expect(toMessage(messageWire, "7268926").attachments).toEqual([
      { kind: "photo", url: "https://i.example/p1", width: 800, height: 600 },
      { kind: "share", url: "https://example.com/a", title: "A page" },
      { kind: "file" },
    ])
  })

  it("names a voice message `voice` and keeps MAX's file and video ids as its own", () => {
    const attaches = [
      { _type: "AUDIO", url: "https://example.test/v.ogg" },
      { _type: "FILE", fileId: 77 },
      { _type: "VIDEO", videoId: 8 },
    ]
    expect(toMessage({ ...messageWire, attaches }, "7268926").attachments).toEqual([
      { kind: "voice", url: "https://example.test/v.ogg" },
      { kind: "file", providerRef: { fileId: "77" } },
      { kind: "video", providerRef: { videoId: "8" } },
    ])
  })

  it("maps a shared contact card to Attachment.contact, without its avatar link or a phone MAX does not send", () => {
    const card = {
      _type: "CONTACT",
      contactId: 40000001,
      firstName: "Ivan",
      lastName: "Testov",
      name: "Ivan Testov",
      photoUrl: "https://example.test/a.webp",
    }
    expect(toMessage({ ...messageWire, attaches: [card] }, "7268926").attachments).toEqual([
      {
        kind: "contact",
        name: "Ivan Testov",
        contact: { name: "Ivan Testov", firstName: "Ivan", lastName: "Testov", userId: "40000001" },
      },
    ])
    expect(
      toMessage({ ...messageWire, attaches: [{ _type: "CONTACT", firstName: "Ivan" }] }, "7268926").attachments,
    ).toEqual([{ kind: "contact", contact: { name: "Ivan", firstName: "Ivan" } }])
  })

  it("gives a quoted poll the chat and message that carry it", () => {
    const poll = { _type: "POLL", pollId: 900, title: "Lunch?", answers: [{ answerId: 1, text: "Yes" }] }
    const quoted = { id: 9, sender: 3260455, time: 1789776000000, attaches: [poll] }
    const reply = toMessage({ ...messageWire, link: { type: "REPLY", chatId: 5, message: quoted } }, "7268926")
    expect(reply.replyTo?.attachments[0]?.poll).toMatchObject({ chatId: "5", messageId: "9", question: "Lunch?" })
  })

  it("carries the message a reply answers and a forward carries, named when the login named its sender", () => {
    const quoted = { id: 9, sender: 3260455, text: "the question", time: 1789776000000, attaches: [{ _type: "PHOTO" }] }
    const names = new Map([["3260455", "Ivan Petrov"]])
    const reply = toMessage({ ...messageWire, link: { type: "REPLY", chatId: 1, message: quoted } }, "7268926", {
      names,
    })
    const forward = toMessage({ ...messageWire, link: { type: "FORWARD", chatId: 1, message: quoted } }, "7268926")

    expect(reply.replyTo).toEqual({
      id: "9",
      senderId: "3260455",
      senderName: "Ivan Petrov",
      timestamp: new Date(1789776000000).toISOString(),
      text: "the question",
      attachments: [{ kind: "photo" }],
      outgoing: null,
    })
    expect(reply.providerMetadata?.graph).toEqual({ version: 1, reply: { chatId: "1", messageId: "9" } })
    expect(reply.forwardedFrom).toBeNull()
    expect(forward.forwardedFrom?.id).toBe("9")
    expect(forward.replyTo).toBeNull()
    expect(toMessage(messageWire, "7268926").replyTo).toBeNull()
  })

  it("does not lose a message because it has no text", () => {
    const empty = toMessage({ id: 1, time: 1789776000000, sender: 2 }, "7268926")
    expect(empty.text).toBe("")
    expect(empty.attachments).toEqual([])
  })

  it("keeps a service message's event and the people in it, one or many", () => {
    const control = (attach: object) => toMessage({ ...messageWire, attaches: [attach] }, "7268926").attachments
    expect(control({ _type: "CONTROL", event: "add", userIds: [30000003, 30000004] })).toEqual([
      { kind: "control", providerRef: { event: "add", userIds: ["30000003", "30000004"] } },
    ])
    expect(control({ _type: "CONTROL", event: "remove", userId: 30000003 })).toEqual([
      { kind: "control", providerRef: { event: "remove", userIds: ["30000003"] } },
    ])
    expect(control({ _type: "CONTROL", event: "new", title: "Team", userIds: [] })).toEqual([
      { kind: "control", title: "Team", providerRef: { event: "new", userIds: [] } },
    ])
  })

  it("treats a channel post with no sender as senderless rather than failing", () => {
    expect(toMessage({ ...messageWire, sender: null }, "7268926").senderId).toBeNull()
  })
})

describe("toGroupMember", () => {
  it("reads when the account was made and last seen, in seconds or milliseconds alike", () => {
    const member = toGroupMember({
      contact: { id: 30000003, names: [{ name: "Asker", type: "FULL_NAME" }], registrationTime: 1700000000000 },
      presence: { seen: 1789776000 },
      readMark: 0,
    })
    expect(member).toEqual({
      id: "30000003",
      name: "Asker",
      username: null,
      registeredAt: "2023-11-14T22:13:20.000Z",
      lastSeenAt: new Date(1789776000000).toISOString(),
    })
    expect(toGroupMember({ contact: { id: 1 }, presence: {} }).lastSeenAt).toBeNull()
  })
})

describe("toProfile", () => {
  it("reads the shape the login response actually uses", () => {
    const profile = toProfile({
      contact: {
        id: 10000001,
        names: [
          { name: "Full Name", type: "FULL_NAME" },
          { name: "Nick", type: "NICK" },
        ],
        phones: [{ number: "+71234567890", type: "MOBILE" }],
      },
    })

    expect(profile).toEqual({ id: "10000001", name: "Full Name", phone: "+71234567890", description: null })
  })

  it("prefers the full name but accepts any name over none", () => {
    expect(toProfile({ contact: { id: 1, names: [{ name: "Only", type: "NICK" }] } }).name).toBe("Only")
  })

  it("survives a profile with no name and no phone", () => {
    expect(toProfile({ contact: { id: 1 } })).toEqual({ id: "1", name: null, phone: null, description: null })
  })
})

describe("namesFrom", () => {
  it("builds a lookup out of the contacts a login carries", () => {
    const names = namesFrom([
      { id: 1, names: [{ name: "One", type: "FULL_NAME" }] },
      { id: 2, names: [{ name: "Two", type: "FULL_NAME" }] },
      { id: 3 },
      "not a contact",
    ])

    expect(names.get("1")).toBe("One")
    expect(names.size).toBe(2)
  })

  it("names a person as the owner renamed them, over their own name (CUSTOM beats ONEME)", () => {
    const names = namesFrom([
      {
        id: 3,
        names: [
          { name: "Their Own", type: "ONEME" },
          { name: "My Name For Them", type: "CUSTOM" },
        ],
      },
    ])

    expect(names.get("3")).toBe("My Name For Them")
  })

  it("is empty rather than broken when there are no contacts", () => {
    expect(namesFrom(undefined).size).toBe(0)
  })
})

describe("toSeen", () => {
  it("reads seen in seconds, takes status 1 as online, and says nothing when MAX did not", () => {
    expect(toSeen({ seen: 1789776000 })).toBe("2026-09-19T00:00:00.000Z")
    expect(toSeen({ seen: 1789776000, status: 1 })).toBe("online")
    expect(toSeen({})).toBeUndefined()
    expect(toSeen(undefined)).toBeUndefined()
  })
})

describe("toContact", () => {
  it("marks a bot by its options, and adds nothing for anyone else", () => {
    expect(toContact({ id: 7, options: ["ONEME", "BOT"] }).isBot).toBe(true)
    expect(toContact({ id: 7, options: ["ONEME"] })).not.toHaveProperty("isBot")
    expect(toContact({ id: 7 })).not.toHaveProperty("isBot")
  })
})

describe("toProfileFacts", () => {
  it("marks a bot by its options, and says nothing when MAX sent none", () => {
    expect(toProfileFacts({ id: 7, options: ["TT", "ONEME", "BOT"] }, []).flags).toEqual({ bot: true })
    expect(toProfileFacts({ id: 7, options: ["ONEME"] }, []).flags).toEqual({ bot: false })
    expect(toProfileFacts({ id: 7 }, []).flags).toEqual({})
  })
})
