import { CliError } from "@wirecat/cli-base"
import type { Attachment, BotAdapter, Message } from "@wirecat/cli-core"

export type ButtonRows = NonNullable<Parameters<Required<BotAdapter>["send"]>[2]["buttons"]>

/** https://dev.max.ru/docs-api/methods/POST/messages; the schema does not state it. */
const MAX_IN_ROW = 7

const REQUEST_TYPES: Record<string, string> = {
  photo: "image",
  video: "video",
  voice: "audio",
  file: "file",
  share: "share",
}

/** The keyboard attachment `buttons` make: none for no buttons. */
export const keyboardOf = (buttons: ButtonRows): object[] => {
  if (buttons.some((row) => row.length > MAX_IN_ROW))
    throw new CliError("validation_error", `MAX takes at most ${MAX_IN_ROW} buttons in a row`)
  if (buttons.length === 0) return []
  const rows = buttons.map((row) => row.map(({ text, data }) => ({ type: "callback", text, payload: data })))
  return [{ type: "inline_keyboard", payload: { buttons: rows } }]
}

/**
 * An edit that names attachments replaces them all, so new buttons go out with the rest of the message.
 * What cannot be sent back is refused: the edit would delete it.
 */
export const withButtons = (
  message: Message,
  buttons: ButtonRows,
): { request: object[]; attachments: Attachment[] } => {
  const refuse = (what: string) =>
    new CliError(
      "validation_error",
      `the buttons of message ${message.id} cannot change without deleting ${what} — send a new message with the buttons`,
    )
  const keyboard = keyboardOf(buttons)
  if (message.providerMetadata?.unparsed) throw refuse("what this version cannot read in it")
  const kept = message.attachments.filter(({ kind }) => kind !== "inline_keyboard")
  const request = kept.map(({ kind, providerRef, url }) => {
    const type = REQUEST_TYPES[kind]
    const token = providerRef?.token
    if (type && token) return { type, payload: { token } }
    if (type === "share" && url) return { type, payload: { url } }
    throw refuse(`its ${kind}`)
  })
  const shown = buttons.map((row) => row.map(({ text }) => ({ kind: "callback" as const, text })))
  return {
    request: [...request, ...keyboard],
    attachments: [...kept, ...(shown.length > 0 ? [{ kind: "inline_keyboard", buttons: shown }] : [])],
  }
}
