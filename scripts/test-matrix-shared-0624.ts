import type { Untested } from "./test-matrix-untested.ts"

export const SHARED_0624_UNTESTED: Untested[] = [
  { command: "messages sync", option: "--with-muted", reason: "cli-core src/cli/messenger/backfill.test.ts" },
  ...["schedule pause", "schedule resume"].map((command) => ({
    command,
    reason:
      "cli-core src/cli/schedule/schedule.test.ts drives it through the shared schedule commands MAX mounts (0.624.0)",
  })),
]
