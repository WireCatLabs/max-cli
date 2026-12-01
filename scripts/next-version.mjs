// The version bin/release publishes: the one in package.json when npm has not taken it and it is
// above npm's latest, else the next free patch, whatever shape the taken one has (WC-REL-7).
// With the repository's root, a break raises it to the next minor above npm's latest: a breaking heading in a changes/
// fragment, or in the changelog's top section while npm does not have that version. --minor (bin/release --minor)
// raises the minor on purpose. A major is only the owner's, set by hand.
//
//   node scripts/next-version.mjs <package.json version> <npm latest> <npm versions --json> [<root>] [--minor]
//
// npm's answers are arguments, not calls, so CI and a shell test can hand it any registry state.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const BREAK = /^### (Changed — may break (callers|scripts)|Removed|Изменено — может сломать скрипты|Удалено)$/m

const parse = (version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const step = ([a, b, c]) => [a, b, c + 1]

const breaks = (root, taken) => {
  const changes = join(root, "changes")
  const fragments = existsSync(changes)
    ? readdirSync(changes)
        .filter((name) => name.endsWith(".md") && name !== "README.md")
        .map((name) => readFileSync(join(changes, name), "utf8"))
    : []
  const [, version, section = ""] =
    /^## (\S+).*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync(join(root, "CHANGELOG.md"), "utf8")) ?? []
  return [...fragments, taken.has(version) ? "" : section].some((text) => BREAK.test(text))
}

export const nextVersion = (wanted, latest, versionsJson, root, { minor = false } = {}) => {
  const want = parse(wanted)
  // A pre-release is picked by hand; bin/release still refuses it if npm has it.
  if (!want) return wanted

  let published = []
  try {
    published = [JSON.parse(versionsJson || "[]")].flat()
  } catch {}
  const taken = new Set(published)

  const top = parse(latest)
  if (!top) {
    if (taken.has(wanted))
      throw new Error(`${wanted} is on npm, and npm's latest "${latest}" is not a plain x.y.z version`)
    return wanted
  }

  // Stepping at the taken version's own level made every release after an x.y.0 a minor (wcat 3.6.0 to 3.7.0 with
  // only a fix).
  let next = !taken.has(wanted) && compare(want, top) > 0 ? want : step(top)
  const nextMinor = [top[0], top[1] + 1, 0]
  if ((minor || (root && breaks(root, taken))) && compare(next, nextMinor) < 0) next = nextMinor
  while (taken.has(next.join("."))) next = step(next)
  return next.join(".")
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [wanted = "", latest = "", versionsJson = "", root] = args.filter((arg) => arg !== "--minor")
  try {
    console.log(nextVersion(wanted, latest, versionsJson, root, { minor: args.includes("--minor") }))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
