import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import example from "../whitelist.example.json"
import { parseConfig } from "../src/utils/parseConfig"
import { loadWhitelistConfig } from "../src/utils/whitelistConfig"

const bot = { guildId: "777777777777777777", token: "test-only" }
const whitelist = { enabled: true }
const staff = "123456789012345670"
const config = parseConfig({ bot, whitelist, moderation: { moderatorRoles: [staff] } })
const valid = {
    ...example, staffRoles: [staff], probationRoleId: "123456789012345671", fullRoleId: "123456789012345672",
    applicationChannelId: "123456789012345673", reviewChannelId: "18446744073709551615",
}
const file = "config/whitelist.json"
const cwd = process.cwd()
let dir: string

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "custos-whitelist-"))
    process.chdir(dir)
})
afterEach(() => {
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true })
})

function load(overrides: Record<string, unknown> = {}, main = config) {
    mkdirSync("config", { recursive: true })
    writeFileSync(file, "\uFEFF" + JSON.stringify({ ...valid, ...overrides }))
    return loadWhitelistConfig(main)
}

test("only enabled startup creates a template, and unchanged placeholders never pass on retry", () => {
    expect(() => loadWhitelistConfig(parseConfig({ bot }))).toThrow("whitelist.enabled")
    expect(existsSync("config")).toBe(false)
    expect(() => loadWhitelistConfig(config)).toThrow(/Created .*whitelist.json.*restart/)
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...example, $schema: "../whitelist.schema.json" })
    expect(example).not.toHaveProperty("staffRoles")
    expect(() => loadWhitelistConfig(config)).toThrow("replace the example ID")
    writeFileSync(file, "broken")
    expect(() => loadWhitelistConfig(config)).toThrow(/whitelist.json.*invalid JSON/)
    expect(readFileSync(file, "utf8")).toBe("broken")
})

test("dashboard reviewers must be moderators, even without Warn or Exile", () => {
    const moderators = ["223456789012345678", "323456789012345678"]
    const main = parseConfig({ bot, whitelist, moderation: { moderatorRoles: moderators } })
    expect(load({ staffRoles: undefined }, main).staffRoles).toEqual(moderators)
    expect(load({ staffRoles: [moderators[0]] }, main).staffRoles).toEqual([moderators[0]])
    expect(() => load({ staffRoles: [staff] }, main)).toThrow("moderation.moderatorRoles")
    expect(() => load({ staffRoles: undefined }, parseConfig({ bot, whitelist }))).toThrow("moderation.moderatorRoles")
    for (const staffRoles of [[], null, false, ["100000000000000001"]]) {
        expect(() => load({ staffRoles }, main)).toThrow("staffRoles")
    }
    const conflict = parseConfig({ bot, whitelist, moderation: { moderatorRoles: [valid.fullRoleId] } })
    expect(() => load({ staffRoles: undefined }, conflict)).toThrow("fullRoleId")
})

test("Italian example normalizes to only the public settings and millisecond durations", () => {
    const { $schema, probationDuration, reapplyCooldown, ...settings } = valid
    const result = load()
    expect<unknown>(result).toEqual({ ...settings, probationMs: 2_592_000_000, reapplyCooldownMs: 86_400_000 })
    expect(result.form.fields.map(f => f.label)).toEqual(["Nome MC", "Nome RP", "Classe", "Razza", "Esperienza roleplay"])
    expect(result.form.fields.map(f => f.type)).toEqual(["text", "text", "select", "text", "paragraph"])
    expect(result.form.fields[2].options).toEqual(["Cuoco", "Fattore", "Alchimista", "Fabbro", "Raccoglitore", "Guerriero", "Ombra", "Cacciatore", "Bardo"])
    for (const reapplyCooldown of [0, "0", "0s", "0.0h"]) expect(load({ reapplyCooldown }).reapplyCooldownMs).toBe(0)
    expect(load({ probationDuration: "1.2346s" }).probationMs).toBe(1235)
    for (const value of [null, undefined, -1, "permanent", "infinite", "1", "0.0001s", "99999999w"]) {
        for (const key of ["probationDuration", "reapplyCooldown"]) expect(() => load({ [key]: value })).toThrow(key)
    }
    expect(() => load({ probationDuration: "0d" })).toThrow("probationDuration")
})

test("IDs must be lossless, non-placeholder, and unambiguous", () => {
    for (const key of ["applicationChannelId", "reviewChannelId", "probationRoleId", "fullRoleId"]) {
        for (const value of [undefined, 123456789012345678, "01234567890123456", "18446744073709551616", example.fullRoleId]) {
            expect(() => load({ [key]: value })).toThrow(key)
        }
    }
    for (const staffRoles of [[], [staff, staff], [bot.guildId], [123], [valid.fullRoleId]]) {
        expect(() => load({ staffRoles })).toThrow("staffRoles")
    }
    expect(() => load({ reviewChannelId: valid.applicationChannelId })).toThrow("applicationChannelId")
    expect(() => load({ fullRoleId: valid.probationRoleId })).toThrow("probationRoleId")
})

test("staff may moderate and exile may restrict both grants, but automated grants cannot confer staff", () => {
    const [joinRole, moderator, warned, exiled] = ["222222222222222222", "333333333333333333", "444444444444444444", "555555555555555555"]
    const main = parseConfig({ bot, whitelist, joinRoles: { enabled: true, roles: [joinRole] }, moderation: {
        moderatorRoles: [moderator], warn: { enabled: true, roleId: warned },
        exile: { enabled: true, roleId: exiled, restrictedRoles: [valid.probationRoleId, valid.fullRoleId] },
    } })
    expect(load({ staffRoles: [moderator] }, main).staffRoles).toEqual([moderator])
    expect(load({ staffRoles: undefined }, main).staffRoles).toEqual([moderator])
    expect(() => load({ staffRoles: [joinRole] }, main)).toThrow("moderation.moderatorRoles")
    for (const key of ["probationRoleId", "fullRoleId"]) {
        for (const id of [joinRole, moderator, warned, exiled, bot.guildId]) {
            expect(() => load({ staffRoles: undefined, [key]: id }, main)).toThrow(key)
        }
    }
})

test("strict sections and Discord panel, title and field count limits", () => {
    const { panel, form } = valid
    for (const override of [
        { enabled: true }, { $schema: 1 }, { panel: { ...panel, lang: "it" } }, { form: { ...form, extra: true } },
        { panel: { ...panel, title: "a".repeat(257) } }, { panel: { ...panel, description: "a".repeat(4097) } },
        { form: { ...form, title: "a".repeat(46) } }, { form: { ...form, fields: [] } },
        { form: { ...form, fields: [...form.fields, { ...form.fields[0], id: "six" }] } },
        { form: { ...form, fields: [form.fields[0], form.fields[0]] } },
    ]) expect(() => load(override)).toThrow("whitelist.json")
})

test("field types, safe IDs, answer budgets and unique select choices", () => {
    const field = { id: "custom_1", type: "text", label: "a".repeat(45), required: false } as const
    const read = (changes: object) => load({ form: { title: "Test", fields: [{ ...field, ...changes }] } }).form.fields[0]
    expect(read({})).toEqual({ ...field, maxLength: 800 })
    const options = Array.from({ length: 25 }, (_, i) => String(i).padStart(100, "x"))
    expect(read({ type: "select", options }).options).toEqual(options)
    for (const id of ["", "a:b", "../test", "__proto__", "constructor", "prototype", "a".repeat(101)]) {
        expect(() => read({ id })).toThrow(".id")
    }
    for (const changes of [{ unknown: 1 }, { type: "radio" }, { required: "false" }, { required: undefined },
        { label: " " }, { label: "a".repeat(46) }, { description: "a".repeat(101) }, { options },
        { type: "select", options, maxLength: 30 }, { maxLength: 0 }, { maxLength: 1.1 }, { type: "paragraph", maxLength: 801 },
    ]) expect(() => read(changes)).toThrow("form.fields[0]")
    for (const choices of [undefined, [], [" "], ["A", "A"], ["a".repeat(101)], [...options, "26"]]) {
        expect(() => read({ type: "select", options: choices })).toThrow(".options")
    }
})
