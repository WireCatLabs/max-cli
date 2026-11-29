import type { Client } from "@modelcontextprotocol/client"

export interface ListedCommand {
  availability?: { available: boolean; reason?: string; permission?: string; level?: string }
  command: string
  title?: string
  does: string
  writes?: boolean
  answers?: string
  output?: unknown
  arguments?: { properties?: Record<string, unknown> }
}

/** A line of the listing with no words: a command, or a group named once, `service` by its names, `api` by count. */
type Listed = ListedCommand | { group: string; commands?: string[]; count?: number }

/** Runs a command by its path through `<app>_read` or `<app>_write`, as an agent finds it with `<app>_tools_search`. */
export const surfaceOf = (client: Pick<Client, "callTool">, app: string) => {
  const answer = async (query?: string, schema?: boolean): Promise<Listed[]> => {
    const result = await client.callTool({
      name: `${app}_tools_search`,
      arguments: { ...(query ? { query } : {}), ...(schema ? { schema } : {}) },
    })
    const [first] = result.content as { text: string }[]
    return (JSON.parse(first?.text ?? "null") as { items: Listed[] }).items
  }
  const listed = async (query?: string, schema?: boolean): Promise<ListedCommand[]> =>
    (await answer(query, schema)).filter((one): one is ListedCommand => "command" in one)
  const grouped = async () => (await answer()).flatMap((one) => ("command" in one ? [] : (one.commands ?? [])))
  /** With `schema`, its answer's schema too. */
  const describe = async (command: string, schema?: boolean) =>
    (await listed(command, schema)).find((one) => one.command === command)
  return {
    listed: () => listed(),
    describe,
    commands: async () => [...(await listed()).map(({ command }) => command), ...(await grouped())].sort(),
    availableCommands: async () =>
      [
        ...(await listed()).filter((one) => one.availability?.available !== false).map(({ command }) => command),
        ...(await grouped()),
      ].sort(),
    run: async ({ command, arguments: args = {} }: { command: string; arguments?: Record<string, unknown> }) =>
      client.callTool({
        name: `${app}_${(await describe(command))?.writes ? "write" : "read"}`,
        arguments: { command, arguments: args },
      }),
  }
}
