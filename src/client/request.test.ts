import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { OPERATIONS } from "../generated/operations.generated.js"
import type { Wire } from "../protocol/connection.js"
import type { Operation } from "../spec/index.js"
import { createRequest } from "./request.js"

const silence = "MAX did not answer opcode 1 within 50ms"

const failing = (leaves: boolean) => {
  const connection: Wire = {
    open: async () => {},
    close: async () => {},
    invoke: async (opcode, _payload, watch) => {
      if (leaves) watch?.({ phase: "sent", seq: 1, opcode, bytes: 1 })
      throw new Error(leaves ? silence : "the connection is closed")
    },
  }
  return createRequest({ monotonicNow: () => 0, connection, warn: () => {}, events: () => {} })
}

const operations = Object.values(OPERATIONS).map(
  (operation) => [operation.name, { ...operation, request: v.any() } as Operation] as const,
)
const writes = operations.filter(([, operation]) => operation.guard !== null)
const reads = operations.filter(([, operation]) => operation.guard === null)

describe("a request MAX does not answer", () => {
  it.each(writes)("%s may have happened: its outcome is unknown", async (_, operation) => {
    await expect(failing(true).send(operation, {})).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining(silence),
      details: { retryable: false },
    })
  })

  it.each(writes)("%s that never left did not happen", async (_, operation) => {
    await expect(failing(false).send(operation, {})).rejects.toMatchObject({ code: "network_error" })
  })

  it.each(reads)("%s changed nothing: it timed out", async (_, operation) => {
    await expect(failing(true).send(operation, {})).rejects.toMatchObject({ code: "timeout" })
  })
})
