import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import {
  answerEntity,
  itemOf,
  listOf,
  ownerOnlyOption,
  REMOTE_READ,
  REMOTE_WRITE,
  renderAnswer,
  typedQuery,
  withQuery,
} from "@wirecat/cli-core"
import { Command, Option } from "commander"
import { sentIn } from "../bot/adapter.js"
import { plainJson } from "../bot/transport.js"
import { botContext } from "./bot-context.js"
import { checked } from "./bot-members.js"
import { guardedCall, operation, textOf } from "./bot-sends.js"
import { botComment, COMMENTS_QUERY, commentId } from "./list-queries.js"
import { wholeNumber } from "./paging.js"

const format = () => new Option("--format <format>", "how the text is marked up").choices(["markdown", "html"])

const commentBody = (id: string, text: string, format?: string) =>
  checked(id, JSON.stringify({ text: textOf(text), ...(format ? { format } : {}) }))

const timeOf = (row: Record<string, unknown>): number => Number(row.timestamp ?? Number.NaN)

/**
 * Where the next page starts: MAX gives no marker here and pages by time. Below the last cursor in any case, since the
 * schema does not say whether `before` takes in a comment of that very moment.
 */
const olderThan = (rows: readonly Record<string, unknown>[], cursor: string | undefined): string | undefined => {
  const times = rows.map(timeOf).filter(Number.isFinite)
  if (times.length === 0) return undefined
  const oldest = times.reduce((least, time) => Math.min(least, time))
  return String(cursor === undefined ? oldest : Math.min(oldest, Number(cursor) - 1))
}

const timeCursor = (value: string): string => {
  if (!/^\d+$/.test(value)) {
    throw new CliError("validation_error", `--cursor takes the page.next_cursor the last page gave, not "${value}"`)
  }
  return value
}

export const commentsCommand = (): Command => {
  const command = new Command("comments").description(
    "comments under a channel post — each command takes the post's message id (mid.…) first",
  )

  answerEntity(
    withQuery(annotate(command.command("list <message>"), { effects: REMOTE_READ, offline: false }), COMMENTS_QUERY),
    "max_bot_comment",
    botComment,
  )
    .description("the comments under a post, newest last — --cursor takes the `page.next_cursor` the last page gave")
    .option("--limit <n>", "how many, up to 100", wholeNumber("--limit"))
    .option("--cursor <cursor>", "continue from here, to older comments", timeCursor)
    .action(async function (this: Command, message: string, words: string[]) {
      const selected = commentId(words)
      const cursor = this.opts<{ cursor?: string }>().cursor
      if (selected !== undefined && cursor !== undefined)
        throw new CliError("validation_error", "an id query selects one comment directly; omit --cursor")
      const context = botContext(this)
      const limit = context.settings.limit
      if (limit > 100) throw new CliError("validation_error", "MAX gives at most 100 at a time — --limit 100")
      const answer = await context.authenticated().call(operation("getComments"), {
        path: { messageId: message },
        query: {
          count: String(limit),
          ...(selected === undefined ? {} : { comment_ids: selected }),
          ...(cursor === undefined ? {} : { before: cursor }),
        },
      })
      const rows = (plainJson(answer) as { messages?: Record<string, unknown>[] } | null)?.messages ?? []
      const items = rows.map((row) => {
        const body = row.body as { mid?: unknown } | undefined
        const id = row.id ?? body?.mid
        return { ...row, ...(id === undefined ? {} : { id: String(id) }) }
      })
      const next = selected === undefined && rows.length >= limit ? olderThan(rows, cursor) : undefined
      renderAnswer(
        this,
        context,
        listOf("bot comments list", {
          items: items.sort((a, b) => timeOf(a) - timeOf(b)),
          limit,
          has_more: next !== undefined,
          paging: "cursor",
          ...(next === undefined ? {} : { cursor: next }),
          args: { message, ...(typedQuery(words) ? { query: typedQuery(words) } : {}) },
        }),
      )
    })

  annotate(command.command("get <message> <comment>"), { effects: REMOTE_READ, offline: false })
    .description("one comment under a post")
    .action(async function (this: Command, message: string, comment: string) {
      const context = botContext(this)
      const answer = await context.authenticated().call(operation("getCommentById"), {
        path: { messageId: message, commentId: comment },
      })
      renderAnswer(this, context, itemOf(plainJson(answer)))
    })

  annotate(command.command("send <message> <text>"), { effects: REMOTE_WRITE })
    .description("comment under a post as the bot; - reads stdin")
    .addOption(format())
    .action(async function (this: Command, message: string, text: string) {
      const context = botContext(this)
      const answer = await guardedCall(
        context,
        operation("sendComment"),
        {
          path: { messageId: message },
          body: commentBody("sendComment", text, this.opts<{ format?: string }>().format),
        },
        (sent) => sentIn(sent, "sendComment"),
      )
      renderAnswer(this, context, itemOf(plainJson(answer)))
    })

  annotate(command.command("edit <message> <comment> <text>"), { effects: REMOTE_WRITE })
    .description("replace the text of a comment the bot wrote; - reads stdin")
    .addOption(format())
    .action(async function (this: Command, message: string, comment: string, text: string) {
      const context = botContext(this)
      const answer = await guardedCall(context, operation("editComment"), {
        path: { messageId: message },
        query: { comment_id: comment },
        body: commentBody("editComment", text, this.opts<{ format?: string }>().format),
      })
      renderAnswer(this, context, itemOf(plainJson(answer) ?? { success: true }))
    })

  annotate(command.command("delete <message> <comment>"), { effects: REMOTE_WRITE })
    .description("delete a comment under a post")
    .addOption(ownerOnlyOption("--allow-dangerous", "skip confirmation for bot.messages.delete at level ask"))
    .action(async function (this: Command, message: string, comment: string) {
      const context = botContext(this)
      const answer = await guardedCall(context, operation("deleteComment"), {
        path: { messageId: message },
        query: { comment_id: comment },
      })
      renderAnswer(this, context, itemOf(plainJson(answer) ?? { success: true }))
    })

  return command
}
