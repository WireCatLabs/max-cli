import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
// @ts-expect-error a plain .mjs script, untyped
import { nextVersion } from "./next-version.mjs"

const repo = (changelog: string, fragments: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "next-version-"))
  writeFileSync(join(root, "CHANGELOG.md"), changelog)
  mkdirSync(join(root, "changes"))
  for (const [name, text] of Object.entries(fragments)) writeFileSync(join(root, "changes", name), text)
  return root
}

const released = (version: string, heading = "Fixed") =>
  `# Changelog\n\n## ${version} — 20.11.2026\n\n### ${heading}\n\n- **Something.**\n`
const fragment = (heading: string) => ({ "x.md": `### ${heading}\n\n- **Something.**\n` })

describe("nextVersion", () => {
  it("follows a taken x.y.0 with a patch, whatever the fragments add or fix", () => {
    expect(nextVersion("0.129.0", "0.129.0", '["0.129.0"]')).toBe("0.129.1")
    const root = repo(released("0.129.0", "Removed"), { ...fragment("Added"), "y.md": "### Fixed\n\n- **Other.**\n" })
    expect(nextVersion("0.129.0", "0.129.0", '["0.129.0"]', root)).toBe("0.129.1")
  })

  it("raises the minor for a break in a fragment or in the unpublished top section", () => {
    for (const heading of ["Changed — may break callers", "Removed", "Изменено — может сломать скрипты"]) {
      expect(nextVersion("0.129.0", "0.129.0", '["0.129.0"]', repo(released("0.129.0"), fragment(heading)))).toBe(
        "0.130.0",
      )
    }
    const dated = repo(`# Changelog\n\n${released("0.129.1", "Удалено").slice(13)}${released("0.129.0").slice(13)}`)
    expect(nextVersion("0.129.1", "0.129.0", '["0.129.0"]', dated)).toBe("0.130.0")
  })

  it("raises the minor for an addition only with --minor, and keeps a major the owner set", () => {
    const root = repo(released("0.129.0"), fragment("Added"))
    expect(nextVersion("0.129.0", "0.129.0", '["0.129.0"]', root, { minor: true })).toBe("0.130.0")
    expect(nextVersion("1.0.0", "0.129.0", '["0.129.0"]', root, { minor: true })).toBe("1.0.0")
  })
})
