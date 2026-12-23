import type { AppIdentity } from "@wirecat/cli-core"
import { REASONS } from "./reasons.js"
import { VERSION } from "./version.js"

export const MAX_APP: AppIdentity = {
  command: "max",
  appName: "max-cli",
  envPrefix: "WCMAX",
  description: "the MAX messenger from the terminal",
  version: VERSION,
  issues: "https://github.com/WireCatLabs/max-cli/issues/new",
  // The Bot API's own refusal code, and the messages a deletion left behind or already took.
  errors: { reasons: REASONS, details: ["provider_error", "max_code", "retained", "deleted"] },
}
