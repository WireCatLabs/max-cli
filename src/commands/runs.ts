import { runsCommand as sharedRunsCommand } from "@wirecat/cli-core"
import { MAX_APP } from "../app.js"

export const runsCommand = () => sharedRunsCommand(MAX_APP)
