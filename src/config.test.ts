import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { levelFor } from "@wirecat/cli-core"
import { beforeEach, describe, expect, it } from "vitest"
import { changeSetting, configuredProfiles, resolveSettings } from "./config.js"

let configDir: string

const withConfig = (contents: string): void => {
  writeFileSync(join(configDir, "config.json"), contents)
}

// Most of these are about the values, not the profile rule: "no profile named" resolves as `default` here.
const settings = (flags = {}, env: NodeJS.ProcessEnv = {}) =>
  resolveSettings(flags, { env, configDir, needsProfile: false })

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "max-config-"))
})

it("uses the shared request pace setting and its environment override, with zero disabling pacing", () => {
  withConfig(JSON.stringify({ profiles: { default: { requests_per_minute: 12 } } }))
  expect(settings().requestsPerMinute).toBe(12)
  expect(settings({}, { WCMAX_REQUESTS_PER_MINUTE: "0" }).requestsPerMinute).toBe(0)
  expect(settings({}, { WCMAX_REQUESTS_PER_MINUTE: "0" }).sources.requestsPerMinute).toBe("WCMAX_REQUESTS_PER_MINUTE")
  expect(() => settings({}, { WCMAX_REQUESTS_PER_MINUTE: "no" })).toThrowError(
    expect.objectContaining({ code: "validation_error" }),
  )
})

describe("where a setting came from", () => {
  it("**assumes no profile**: none named is an error listing max's own profiles, or saying how to make one", () => {
    const env = { WCMAX_STATE_DIR: mkdtempSync(join(tmpdir(), "max-state-")) }
    const strict = () => resolveSettings({}, { env, configDir })
    expect(strict).toThrow("there is none on this computer yet — create one with `max personal setup`")

    mkdirSync(join(env.WCMAX_STATE_DIR, "profiles"))
    writeFileSync(join(env.WCMAX_STATE_DIR, "profiles", "work.json"), "{}")
    expect(strict).toThrow("name a profile: `max <profile> …` — profiles here: work (or set WCMAX_PROFILE)")
    expect(resolveSettings({ profile: "work" }, { env, configDir }).profile).toBe("work")
  })

  it("names the layer that decided the profile, so nobody has to re-derive the order", () => {
    expect(settings().sources.profile).toBe("none named")
    expect(settings({}, { WCMAX_PROFILE: "work" }).sources.profile).toBe("WCMAX_PROFILE")
    expect(settings({ profile: "work" }, { WCMAX_PROFILE: "other" }).sources.profile).toBe("first word")
  })

  it("**names where the command budget came from**, which has no file row to fall back on", () => {
    expect(settings().sources.commandTimeoutMs).toBe("default")
    expect(settings({}, { WCMAX_TIMEOUT: "10s" }).sources.commandTimeoutMs).toBe("WCMAX_TIMEOUT")
    expect(settings({ timeout: "1s" }).sources.commandTimeoutMs).toBe("flag")
  })
})

describe("the profiles a file lists", () => {
  it("**is not every profile that works**, and the command that prints it has to say so", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: 5 }, work: {} } }))
    expect(configuredProfiles({ env: {}, configDir })).toEqual(["default", "work"])

    // `max <name> session start` stores a token under any name and writes nothing to the file, so
    // this list under-reports by design. `max config show` says as much on every run.
    expect(configuredProfiles({ env: {}, configDir })).not.toContain("personal")
  })

  it("is empty, not an error, when there is no file", () => {
    expect(configuredProfiles({ env: {}, configDir })).toEqual([])
  })
})

describe("--timeout", () => {
  it("reads a duration in milliseconds, seconds, minutes, hours or days", () => {
    expect(settings({ timeout: "500ms" }).commandTimeoutMs).toBe(500)
    expect(settings({ timeout: "30s" }).commandTimeoutMs).toBe(30_000)
    expect(settings({ timeout: "2m" }).commandTimeoutMs).toBe(120_000)
    expect(settings({ timeout: "6h" }).commandTimeoutMs).toBe(6 * 3_600_000)
    expect(settings({ timeout: "1d" }).commandTimeoutMs).toBe(86_400_000)
  })

  it("**refuses a bare number**, because the unit is the whole question", () => {
    // `timeout_ms` in the configuration file is milliseconds and every comparable tool means
    // seconds. Either guess is a thirty-fold surprise, so it asks.
    expect(() => settings({ timeout: "30" })).toThrow(/500ms, 30s, 2m, 4h or 1d/)
    expect(() => settings({ timeout: "abc" })).toThrow(/duration with a unit/)
  })

  it("refuses a duration of nothing, which would end the command before it began", () => {
    expect(() => settings({ timeout: "0s" })).toThrow(/more than zero/)
  })

  it("has no bound unless one is given", () => {
    expect(settings().commandTimeoutMs).toBeUndefined()
  })

  it("reads `WCMAX_TIMEOUT`, and the flag outranks it", () => {
    expect(settings({}, { WCMAX_TIMEOUT: "10s" }).commandTimeoutMs).toBe(10_000)
    expect(settings({ timeout: "1s" }, { WCMAX_TIMEOUT: "10s" }).commandTimeoutMs).toBe(1000)
  })

  it("names the variable, not the flag, when the variable is the broken one", () => {
    // Somebody who set this in a shell profile weeks ago needs to know which thing is wrong.
    expect(() => settings({}, { WCMAX_TIMEOUT: "soon" })).toThrow(/WCMAX_TIMEOUT/)
    expect(() => settings({ timeout: "soon" })).toThrow(/--timeout/)
  })

  it("**is not `timeout_ms`**, which stays one request's wait and comes only from the file", () => {
    withConfig(JSON.stringify({ profiles: { default: { timeout_ms: 5000 } } }))
    const resolved = settings({ timeout: "30s" })

    expect(resolved.timeoutMs).toBe(5000)
    expect(resolved.commandTimeoutMs).toBe(30_000)
  })
})

describe("paging", () => {
  it("starts at page one, and turns a page into an offset nobody re-derives", () => {
    expect(settings().page).toBe(1)
    expect(settings({ page: 3 }).page).toBe(3)
    expect(settings().all).toBe(false)
  })

  it("**refuses `--all` with `--page`** rather than letting one of them quietly win", () => {
    expect(() => settings({ all: true, page: 2 })).toThrow(/--all and --page/)
  })

  it("takes `--all` on its own", () => {
    expect(settings({ all: true }).all).toBe(true)
  })

  it("refuses a page number that is not one", () => {
    expect(() => settings({ page: 0 })).toThrow(/--page/)
    expect(() => settings({ page: Number.NaN })).toThrow(/--page/)
  })

  it("**has no configuration field for either**, because a page number in a file is a setting nobody wants twice", () => {
    withConfig(JSON.stringify({ profiles: { default: { page: 2 } } }))
    expect(() => settings()).toThrow()
  })
})

describe("the order a setting is decided in", () => {
  it("prefers the command line to everything else", () => {
    expect(settings({ profile: "fromFlag" }, { WCMAX_PROFILE: "fromEnv" }).profile).toBe("fromFlag")
  })

  it("takes the profile from the environment when no first word names one", () => {
    expect(settings({}, { WCMAX_PROFILE: "fromEnv" }).profile).toBe("fromEnv")
  })

  it("falls back to `default`, which is what an unconfigured machine has", () => {
    expect(settings().profile).toBe("default")
  })

  it("reads `WCMAX_PROFILE` as unset when the shell set it to nothing", () => {
    expect(settings({}, { WCMAX_PROFILE: "  " }).profile).toBe("default")
  })

  it("carries the same three steps for a number", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: 5 } } }))
    expect(settings({ limit: 3 }).limit).toBe(3)
    expect(settings().limit).toBe(5)

    withConfig(JSON.stringify({ profiles: {} }))
    expect(settings().limit).toBe(20)
  })

  it("takes the settings of the profile in play, not of the first one in the file", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: 1 }, personal: { limit: 99, color: false } } }))
    expect(settings({ profile: "personal" })).toMatchObject({ limit: 99, color: false })
  })

  it("leaves a profile the file says nothing about on the defaults", () => {
    withConfig(JSON.stringify({ profiles: { personal: { limit: 99 } } }))
    expect(settings({ profile: "other" })).toMatchObject({ limit: 20, timeoutMs: undefined, color: undefined })
  })
})

describe("permissions across sections", () => {
  it("**lets the profile's own key win** over a key under it in `personal.defaults` or `defaults`", () => {
    withConfig(
      JSON.stringify({
        defaults: { permissions: { "messages.delete": "allow" } },
        personal: { defaults: { permissions: { "messages.send": "allow" } } },
        profiles: { agent: { permissions: { messages: "readonly" } } },
      }),
    )
    const { permissions, permissionSources } = settings({ profile: "agent" })
    expect(levelFor(permissions, "messages.delete").level).toBe("readonly")
    expect(levelFor(permissions, "messages.send").level).toBe("readonly")
    expect(permissionSources).toEqual({ messages: "config file: profiles.agent" })
  })
})

describe("a process locked to one profile", () => {
  it("uses the locked profile when nothing names one, and refuses any other a first word or WCMAX_PROFILE names", () => {
    const lock = { WCMAX_PROFILE_LOCK: "agent" }

    expect(settings({}, lock)).toMatchObject({ profile: "agent", sources: { profile: "WCMAX_PROFILE_LOCK" } })
    expect(settings({ profile: "agent" }, lock).profile).toBe("agent")
    expect(() => settings({ profile: "work" }, lock)).toThrow("locked to profile agent")
    expect(() => settings({}, { ...lock, WCMAX_PROFILE: "work" })).toThrow("locked to profile agent")
  })
})

describe("the configuration file", () => {
  it("**is not required** — an unconfigured machine is not a broken one", () => {
    expect(settings().profile).toBe("default")
  })

  it("**names the field when one is misspelled**, rather than silently using the default", () => {
    withConfig(JSON.stringify({ profiles: { default: { limitt: 5 } } }))
    expect(() => settings()).toThrowError(
      "setting limitt is not a setting of max — remove it with `max default config unset limitt`",
    )
    expect(() => settings()).toThrowError(expect.objectContaining({ code: "configuration_error" }))
  })

  it("names a misspelled top-level field too", () => {
    withConfig(JSON.stringify({ defaultProfil: "personal" }))
    expect(() => settings()).toThrowError(/defaultProfil/)
  })

  it("**has nowhere to put a secret**, so a config carrying one is refused", () => {
    withConfig(JSON.stringify({ profiles: { default: { token: "whatever-this-is" } } }))
    expect(() => settings()).toThrowError(/token/)
  })

  it("refuses a setting of the wrong type, naming it", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: "20" } } }))
    expect(() => settings()).toThrowError(/setting limit has to be a whole number/)
  })

  it("**names the first bad key in plain words and never its value**, not the validation library's", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: 0, color: "yes" } } }))
    expect(() => settings()).toThrowError(
      "setting limit has to be a whole number, 1 or more — remove it with `max default config unset limit` (and 1 more problem — `doctor` lists them all)",
    )
    expect(() => settings()).not.toThrowError(/yes/)

    withConfig(JSON.stringify({ profiles: { default: { limit: 2.5 } }, defaultProfil: "x" }))
    expect(() => settings()).toThrowError(/\(and 1 more problem — `doctor` lists them all\)$/)
    expect(() => settings()).not.toThrowError(/Expected|Invalid|2\.5/)
  })

  it("says the file is not JSON rather than reporting a missing setting", () => {
    withConfig("{ this is not json }")
    expect(() => settings()).toThrowError(/not valid JSON/)
  })
})

describe("what a flag is checked for", () => {
  it("refuses `--limit` that is not a whole number, instead of quietly showing nothing", () => {
    expect(() => settings({ limit: Number.NaN })).toThrowError(expect.objectContaining({ code: "validation_error" }))
    expect(() => settings({ limit: 0 })).toThrowError(/whole number/)
  })

  it("refuses a profile name that would become a path", () => {
    expect(() => settings({ profile: "../elsewhere" })).toThrowError(
      expect.objectContaining({ code: "validation_error" }),
    )
  })
})

describe("where each setting came from", () => {
  it("creates common defaults on first run and identifies the starter file", () => {
    const resolved = settings()
    expect(resolved.configFound).toBe(true)
    expect(JSON.parse(readFileSync(resolved.configPath, "utf8"))).toMatchObject({
      defaults: { limit: 20 },
      profiles: {},
    })
    expect(resolved.sources).toMatchObject({
      limit: "config file: defaults",
      profile: "none named",
      serve: "config file: defaults",
      timeoutMs: "default",
    })
  })

  it("tells a flag from the file from the built-in value", () => {
    withConfig(JSON.stringify({ profiles: { default: { limit: 7, record: true } } }))

    expect(settings().sources).toMatchObject({
      limit: "config file: profiles.default",
      record: "config file: profiles.default",
      color: "default",
    })
    expect(settings({ limit: 3 }).sources.limit).toBe("flag")
    expect(settings({ limit: 3 }).limit).toBe(3)
    expect(settings().configFound).toBe(true)
  })

  it("names what chose the profile: the first word, then WCMAX_PROFILE", () => {
    withConfig(JSON.stringify({ profiles: { home: {}, work: {} } }))

    expect(settings({ profile: "work" }, { WCMAX_PROFILE: "home" }).sources.profile).toBe("first word")
    expect(settings({}, { WCMAX_PROFILE: "work" }).sources.profile).toBe("WCMAX_PROFILE")
    expect(settings().configuredProfiles).toEqual(["home", "work"])
  })
})

describe("keeping a failed run", () => {
  it("is on unless --no-record turns it off; record false in the file still keeps failures", () => {
    expect(settings().keepFailedRuns).toBe(true)
    expect(settings({ record: false }).keepFailedRuns).toBe(false)
    withConfig(JSON.stringify({ profiles: { default: { record: false } } }))
    expect(settings().keepFailedRuns).toBe(true)
  })
})

describe("defaults shared by every profile", () => {
  it("sit between the profile's own setting and the built-in one", () => {
    withConfig(JSON.stringify({ defaults: { limit: 50, record: true }, profiles: { work: { limit: 5 } } }))

    expect(settings({ profile: "work" })).toMatchObject({ limit: 5, record: true })
    expect(settings({ profile: "work" }).sources).toMatchObject({
      limit: "config file: profiles.work",
      record: "config file: defaults",
    })
    expect(settings({ limit: 7 }).limit).toBe(7)
    expect(settings().sources.limit).toBe("config file: defaults")
  })
})

describe("personal and bot sections", () => {
  const bot = (flags = {}) => resolveSettings(flags, { configDir, kind: "bot" })

  it("take the most specific entry: this profile's side, the profile, the side, everyone", () => {
    withConfig(
      JSON.stringify({
        defaults: { limit: 1, keep_runs_for_days: 1, timeout_ms: 1 },
        bot: { defaults: { limit: 2, keep_runs_for_days: 2, timeout_ms: 2 }, profiles: { test: { limit: 4 } } },
        profiles: { test: { limit: 3, keep_runs_for_days: 3 } },
        personal: { profiles: { test: { limit: 9 } } },
      }),
    )

    expect(bot({ profile: "test" })).toMatchObject({ limit: 4, keepRunsForDays: 3, timeoutMs: 2 })
    expect(bot({ profile: "test" }).sources).toMatchObject({
      limit: "config file: bot.profiles.test",
      keepRunsForDays: "config file: profiles.test",
      timeoutMs: "config file: bot.defaults",
    })
    expect(settings({ profile: "test" }).limit).toBe(9)
    expect(settings({ profile: "test" }).timeoutMs).toBe(1)
  })

  it("give a bot an hourly limit only from the bot section", () => {
    withConfig(JSON.stringify({ defaults: { sends_per_hour: 5 }, profiles: { test: { sends_per_hour: 6 } } }))
    expect(bot({ profile: "test" }).sendsPerHour).toBe(Number.POSITIVE_INFINITY)
    expect(settings({ profile: "test" }).sendsPerHour).toBe(6)

    withConfig(JSON.stringify({ bot: { defaults: { sends_per_hour: 100 } } }))
    expect(bot({ profile: "test" }).sendsPerHour).toBe(100)
  })

  it("refuse a personal-only setting in the bot section", () => {
    withConfig(JSON.stringify({ bot: { defaults: { serve: true } } }))
    expect(() => settings()).toThrowError(
      /setting serve is not a setting of max — remove it with `max config unset --defaults --bot serve`/,
    )
  })

  it("list the profiles named in any section", () => {
    withConfig(JSON.stringify({ profiles: { a: {} }, personal: { profiles: { b: {} } }, bot: { profiles: { c: {} } } }))
    expect(settings().configuredProfiles).toEqual(["a", "b", "c"])
  })
})

describe("changing a setting", () => {
  const path = () => join(configDir, "config.json")
  const file = () => JSON.parse(readFileSync(path(), "utf8"))

  it("writes a profile's setting as the type the file holds, and removes it again", () => {
    expect(changeSetting(path(), { profile: "work", setting: "limit", value: "50" })).toBe(50)
    changeSetting(path(), { profile: "work", setting: "record", value: "true" })
    expect(file().profiles).toEqual({ work: { limit: 50, record: true } })

    changeSetting(path(), { profile: "work", setting: "limit", value: undefined })
    changeSetting(path(), { profile: "work", setting: "record", value: undefined })
    expect(file()).not.toHaveProperty("profiles")
  })

  it("writes to `defaults` when no profile is named", () => {
    changeSetting(path(), { profile: undefined, setting: "keep_runs_for_days", value: "7" })
    expect(file().defaults).toMatchObject({ keep_runs_for_days: 7, serve: true })
  })

  it("writes to a side of the file with a kind, and tidies it away when empty", () => {
    changeSetting(path(), { profile: "test", kind: "bot", setting: "sends_per_hour", value: "60" })
    changeSetting(path(), { profile: undefined, kind: "personal", setting: "serve", value: "false" })
    expect(file()).toMatchObject({
      bot: { profiles: { test: { sends_per_hour: 60 } } },
      personal: { defaults: { serve: false } },
    })

    changeSetting(path(), { profile: "test", kind: "bot", setting: "sends_per_hour", value: undefined })
    expect(file().bot).toBeUndefined()
  })

  it("takes the settings every WireCat messenger shares, which max reads through cli-core", () => {
    changeSetting(path(), { profile: "work", setting: "picture_search", value: "true" })
    changeSetting(path(), { profile: "work", setting: "history_dialog_days", value: "30" })
    changeSetting(path(), { profile: "work", setting: "history_muted", value: "true" })
    changeSetting(path(), { profile: "work", setting: "keep_store_runs_for_days", value: "3" })
    changeSetting(path(), { profile: "work", setting: "record_input", value: "failed" })
    expect(file().profiles.work).toEqual({
      picture_search: true,
      history_dialog_days: 30,
      history_muted: true,
      keep_store_runs_for_days: 3,
      record_input: "failed",
    })
    expect(resolveSettings({ profile: "work" }, { configDir })).toMatchObject({ pictureSearch: true })
  })

  it("keeps transcribe_model as max's speech setting, and refuses the shared speech_model it would not read", () => {
    changeSetting(path(), { profile: undefined, setting: "transcribe_model", value: "gigaam-v3" })
    expect(file().defaults).toMatchObject({ transcribe_model: "gigaam-v3" })
    expect(() => changeSetting(path(), { profile: undefined, setting: "speech_model", value: "gigaam-v3" })).toThrow(
      /not a setting of max/,
    )
  })

  it("refuses a personal-only setting for a bot, and a whole-program one for a side", () => {
    expect(() => changeSetting(path(), { profile: "t", kind: "bot", setting: "serve", value: "true" })).toThrow(
      /personal accounts/,
    )
    expect(() =>
      changeSetting(path(), { profile: undefined, kind: "bot", setting: "update_check", value: "true" }),
    ).toThrow(/whole program/)
  })

  it("keeps read_other_bots for bots: true, false or a list, and refuses it for a personal account", () => {
    changeSetting(path(), { profile: "shop", kind: "bot", setting: "read_other_bots", value: "true" })
    changeSetting(path(), { profile: undefined, kind: "bot", setting: "read_other_bots", value: "shop,news" })
    expect(file().bot).toEqual({
      defaults: { read_other_bots: ["shop", "news"] },
      profiles: { shop: { read_other_bots: true } },
    })
    expect(resolveSettings({ profile: "shop" }, { configDir, kind: "bot" }).readOtherBots).toBe(true)
    expect(resolveSettings({ profile: "other" }, { configDir, kind: "bot" }).readOtherBots).toEqual(["shop", "news"])
    expect(resolveSettings({ profile: "shop" }, { configDir }).readOtherBots).toBe(false)
    changeSetting(path(), { profile: undefined, kind: "bot", setting: "read_other_bots", value: "shop" })
    expect(resolveSettings({ profile: "other" }, { configDir, kind: "bot" }).readOtherBots).toEqual(["shop"])
    expect(() => changeSetting(path(), { profile: "me", setting: "read_other_bots", value: "true" })).toThrow(/--bot/)
  })

  it("**refuses a value the reader would refuse, and leaves the file as it was**", () => {
    withConfig(JSON.stringify({ profiles: { work: { limit: 5 } } }))

    expect(() => changeSetting(path(), { profile: "work", setting: "limit", value: "0" })).toThrow(/limit/)
    expect(() => changeSetting(path(), { profile: "work", setting: "color", value: "blue" })).toThrow(/color/)
    expect(() => changeSetting(path(), { profile: "work", setting: "limitt", value: "5" })).toThrow(/no setting/)
    expect(file()).toEqual({ profiles: { work: { limit: 5 } } })
  })
})

describe("the serve setting", () => {
  it("starts a server by default, and `--no-serve` or `serve: false` says not to", () => {
    expect(resolveSettings({}).serve).toBe(true)
    expect(resolveSettings({ serve: false }).serve).toBe(false)
  })
})

describe("shared AI provider configuration", () => {
  it("keeps profile/kind/default precedence, validates endpoints and lets environment override", () => {
    withConfig(
      JSON.stringify({
        defaults: { embedding_model: "default-model" },
        profiles: { work: { embedding_model: "profile-model" } },
        personal: { profiles: { work: { embedding_model: "kind-model" } } },
      }),
    )
    const own = settings({ profile: "work" })
    expect(own.embeddingProvider).toBe("local")
    expect(own.embeddingModel).toBe("kind-model")
    expect(own.sources.embeddingModel).toBe("config file: personal.profiles.work")
    expect(settings({ profile: "work" }, { WCMAX_EMBEDDING_MODEL: "env-model" }).embeddingModel).toBe("env-model")
    expect(() => settings({}, { WCMAX_EMBEDDING_DIMS: "0" })).toThrow("embedding_dims")
    changeSetting(join(configDir, "config.json"), {
      profile: "work",
      setting: "embedding_base_url",
      value: "https://example.test/v1",
    })
    expect(settings({ profile: "work" }).embeddingBaseUrl).toBe("https://example.test/v1")
    expect(() =>
      changeSetting(join(configDir, "config.json"), {
        profile: "work",
        setting: "embedding_base_url",
        value: "https://user:secret@example.test",
      }),
    ).toThrow()
  })
})

describe("local search catch-up setting", () => {
  it("defaults off and honors the personal profile's explicit override", () => {
    expect(settings().searchCatchUp).toBe(false)
    withConfig(JSON.stringify({ defaults: { search_catch_up: true }, profiles: { work: { search_catch_up: false } } }))
    expect(settings()).toMatchObject({ searchCatchUp: true, sources: { searchCatchUp: "config file: defaults" } })
    expect(settings({ profile: "work" })).toMatchObject({
      searchCatchUp: false,
      sources: { searchCatchUp: "config file: profiles.work" },
    })
  })
})

describe("the discovery reranker setting", () => {
  it("defaults to mmarco, takes off from the file, and refuses an unknown id", () => {
    expect(settings()).toMatchObject({ searchReranker: "mmarco", sources: { searchReranker: "config file: defaults" } })
    withConfig(JSON.stringify({ profiles: { work: { search_reranker: "off" } } }))
    expect(settings({ profile: "work" })).toMatchObject({
      searchReranker: "off",
      sources: { searchReranker: "config file: profiles.work" },
    })
    withConfig(JSON.stringify({ defaults: { search_reranker: "nope" } }))
    expect(() => settings()).toThrow(/reranker/)
  })
})

describe("the request pace", () => {
  it("is MAX's own unless the file or WCMAX_REQUESTS_PER_MINUTE sets it, and refuses a negative", () => {
    withConfig(JSON.stringify({ defaults: {} }))
    expect(settings().requestsPerMinute).toBeUndefined()
    withConfig(JSON.stringify({ defaults: { requests_per_minute: 10 } }))
    expect(settings().requestsPerMinute).toBe(10)
    expect(settings({}, { WCMAX_REQUESTS_PER_MINUTE: "0" })).toMatchObject({
      requestsPerMinute: 0,
      sources: { requestsPerMinute: "WCMAX_REQUESTS_PER_MINUTE" },
    })
    expect(() => settings({}, { WCMAX_REQUESTS_PER_MINUTE: "-1" })).toThrow(/0 or more/)
  })
})
