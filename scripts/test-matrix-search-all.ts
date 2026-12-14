import type { Untested } from "./test-matrix-untested.ts"

export const SEARCH_ALL_UNTESTED: Untested[] = [
  {
    command: "search all",
    option: "--backend",
    reason:
      "cli-core src/cli/messenger/messenger.test.ts covers archive (never connects), server and both for search all",
  },
  {
    command: "search all",
    option: "--server-time",
    reason: "cli-core src/cli/messenger/messenger.test.ts bounds the server step; search all passes it unchanged",
  },
  {
    command: "search all",
    option: "--quick",
    reason: "cli-core's search all; its search-all-quick tests drive it, and the flag only narrows the shared search",
  },
  {
    command: "search all",
    option: "--no-rerank",
    reason:
      "cli-core's search all; src/cli/messenger/search-envelope.test.ts and src/services/search-all-rerank.test.ts " +
      "drive the flag, and max only passes it through",
  },
]
