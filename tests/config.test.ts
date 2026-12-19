import { expect, test } from "bun:test"
import example from "../config.example.json"
import schema from "../config.schema.json"
import { parseConfig } from "../src/utils/parseConfig"

const guildId = "777777777777777777"
const bot = { guildId, token: "json-token" }
const a = "123456789012345678"
const b = "18446744073709551615"
const enabled = { enabled: true, roles: [a] }
const warn = { enabled: true, roleId: a }
const exile = { enabled: true, restrictedRoles: [b] }

test("minimal config defaults are independent and disabled", () => {
    const options = parseConfig({ bot: { guildId } }, "env-token")
    expect(options.bot.token).toBe("env-token")
    expect(options.lang).toBe("en")
    expect(options.checkInterval).toBe(2)
    expect(options.joinRoles).toEqual({ enabled: false, roles: [], expires: true, duration: 30 })
    expect(options.moderation).toEqual({
        announcementChannelId: null, moderatorRoles: [], warn: { enabled: false, roleId: "" }, exile: { enabled: false, restrictedRoles: [] },
    })
    expect(parseConfig({ bot, moderation: example.moderation }).moderation).toEqual(options.moderation)
    expect(options.persistentRoles.enabled).toBe(false)
    expect(options).not.toHaveProperty("switchingRoles")
    expect(parseConfig({ bot }, "  ").bot.token).toBe(bot.token)
    expect(parseConfig({ bot }, " env-token ").bot.token).toBe("env-token")
    expect(bot.token).toBe("json-token")
    expect(() => parseConfig({ bot: { guildId } })).toThrow("DISCORD_TOKEN")
    expect(() => parseConfig(example, "env-token")).toThrow("bot.guildId")
    expect(() => parseConfig({ bot: { guildId, token: "PUT-YOUR-DISCORD-BOT-TOKEN-HERE" } })).toThrow("DISCORD_TOKEN")
    expect(Object.keys(example.bot)).toEqual(["guildId"])
    expect(parseConfig({ bot: { ...bot, clientId: a } }).bot.token).toBe(bot.token)
})

test("whitelist is opt-in and separate from its settings", () => {
    expect(example.whitelist).toEqual({ enabled: false })
    expect(parseConfig({ bot }).whitelist).toEqual(example.whitelist)
    const whitelist = { enabled: true }
    expect(parseConfig({ bot, whitelist }).whitelist).toEqual(whitelist)
    for (const whitelist of [null, true, { enabled: 1 }, { enabled: false, staffRoles: [] }]) {
        expect(() => parseConfig({ bot, whitelist })).toThrow("whitelist")
    }
})

test("only explicitly disabled switchingRoles is ignored when loading old configs", () => {
    expect(example).not.toHaveProperty("switchingRoles")
    expect(schema.properties).not.toHaveProperty("switchingRoles")
    expect(schema.additionalProperties).toBe(false)
    const switchingRoles = { enabled: false, roles: { [a]: [a] }, duration: "obsolete" }
    for (const config of [{ bot }, { bot, whitelist: { enabled: true } }]) {
        expect(parseConfig({ ...config, switchingRoles })).toEqual(parseConfig(config))
        expect(() => parseConfig({ ...config, switchingRoles: { enabled: true } }))
            .toThrow(/remove switchingRoles.*enable whitelist/)
    }
    for (const switchingRoles of [undefined, null, false, [], {}, { enabled: 0 }, { enabled: "false" }]) {
        expect(() => parseConfig({ bot, switchingRoles })).toThrow("switchingRoles")
    }
})

test("lang preserves safe locale tags and rejects unsafe or malformed values", () => {
    expect(example.lang).toBe("en")
    expect(schema.properties.lang).toMatchObject({ type: "string", default: "en", maxLength: 35 })
    expect(schema.required).not.toContain("lang")
    const pattern = new RegExp(schema.properties.lang.pattern)
    const longest = "en-abcdefgh-ijklmnop-qrstuvwx-abcde"
    for (const lang of ["it", "pT-br", "zh-Hant-TW", "es-419", "fil", longest]) {
        expect(lang).toMatch(pattern)
        expect(parseConfig({ bot, lang }).lang).toBe(lang)
    }
    for (const lang of ["", " en", "en\n", "../en", "en\\it", "en_US", "en.json", "en--US", "en-x-test", "abcd", "en-abcdefghi"]) {
        expect(lang).not.toMatch(pattern)
        expect(() => parseConfig({ bot, lang })).toThrow("config.json: lang:")
    }
    // A second region passes the pattern but is not a structurally valid locale.
    for (const lang of ["en-US-GB", longest + "f", null, false, 42, {}, ["en"]]) {
        expect(() => parseConfig({ bot, lang })).toThrow("config.json: lang:")
    }
})

test("announcements require an explicit Discord channel ID or null", () => {
    for (const announcementChannelId of [null, a]) {
        expect(parseConfig({ bot, moderation: { announcementChannelId } }).moderation.announcementChannelId).toBe(announcementChannelId)
    }
    for (const announcementChannelId of ["", "#general", 123, false, "18446744073709551616"]) {
        expect(() => parseConfig({ bot, moderation: { announcementChannelId } })).toThrow("moderation.announcementChannelId")
    }
})

test("legacy numeric settings still work and optional disabled sections need no IDs", () => {
    const config = structuredClone(example)
    Object.assign(config.bot, bot)
    config.joinRoles.enabled = true
    config.moderation.warn.enabled = config.moderation.exile.enabled = true
    config.checkInterval = 0.25
    config.joinRoles.duration = 1.5
    const parsed = parseConfig(config)
    expect(parsed.checkInterval).toBe(0.25)
    expect(parsed.joinRoles.duration).toBe(1.5)
    expect(parsed.moderation).toEqual(config.moderation)
    expect(parseConfig({ bot, moderation: { warn } }).moderation.moderatorRoles).toEqual([])
    expect(parseConfig({ bot, moderation: { warn, moderatorRoles: [] } }).moderation.warn).toEqual(warn)
    expect(parseConfig({ bot, moderation: { warn, moderatorRoles: [b] } }).moderation.moderatorRoles).toEqual([b])
})

test("schema and example expose only the new moderation settings", () => {
    const moderation = schema.properties.moderation
    const { warn, exile } = moderation.properties
    for (const [section, sample, field, keys] of [
        [warn, example.moderation.warn, "roleId", ["enabled", "roleId"]],
        [exile, example.moderation.exile, "restrictedRoles", ["enabled", "restrictedRoles", "roleId"]],
    ] as const) {
        expect(Object.keys(section.properties).sort()).toEqual([...keys])
        expect(Object.keys(sample).sort()).toEqual([...keys])
        expect(section.additionalProperties).toBe(false)
        expect(section.if.$ref).toBe("#/definitions/isEnabled")
        expect(section.then.required).toEqual([field])
    }
    expect(warn.properties.roleId.$ref).toBe("#/definitions/snowflake")
    expect(exile.properties.restrictedRoles.$ref).toBe("#/definitions/roles")
    expect(exile.then.properties.restrictedRoles.minItems).toBe(1)
    expect(moderation.then.required).toEqual(["moderatorRoles"])
    expect(moderation.then.properties.moderatorRoles.minItems).toBe(1)
})

test("obsolete settings require explicit migration even when disabled", () => {
    for (const enabled of [false, true]) {
        for (const key of ["roles", "canExpire", "expiresAfter", "ban", "autoEscalation"]) {
            const moderation = { warn: { ...warn, enabled, [key]: false } }
            expect(() => parseConfig({ bot, moderation })).toThrow(new RegExp(`warn\\.${key}: obsolete.*(roleId|remove)`))
        }
        for (const key of ["roles", "stripRoles"]) {
            const moderation = { moderatorRoles: [a], exile: { enabled, [key]: [b] } }
            expect(() => parseConfig({ bot, moderation })).toThrow(/obsolete.*restrictedRoles.*remove.*not.*grant/)
        }
    }
})

test("enabled moderation validates single Warned ID and nonempty unique restrictions", () => {
    for (const roleId of [undefined, [a], guildId, "", "18446744073709551616"]) {
        expect(() => parseConfig({ bot, moderation: { warn: { ...warn, roleId } } })).toThrow("moderation.warn.roleId")
    }
    for (const restrictedRoles of [undefined, [], b, [a, a], [guildId], ["bad"]]) {
        const moderation = { moderatorRoles: [b], exile: { ...exile, restrictedRoles } }
        expect(() => parseConfig({ bot, moderation })).toThrow("moderation.exile.restrictedRoles")
    }
    expect(() => parseConfig({ bot, moderation: { moderatorRoles: [], exile } })).toThrow("moderation.moderatorRoles")
    expect(parseConfig({ bot, moderation: { moderatorRoles: [a], exile } }).moderation.exile).toEqual(exile)
    for (const roleId of [null, "", "bad", guildId, a, b]) {
        expect(() => parseConfig({ bot, moderation: { moderatorRoles: [a], exile: { ...exile, roleId } } })).toThrow("moderation.exile.roleId")
    }
})

test("human durations normalize without losing milliseconds", () => {
    const config = parseConfig({ bot, checkInterval: "15m", joinRoles: { ...enabled, duration: "12h" } })
    expect(config.checkInterval).toBe(0.25)
    expect(config.joinRoles.duration).toBe(0.5)
    expect(parseConfig({ bot, joinRoles: { ...enabled, duration: "2w" } }).joinRoles.duration).toBe(14)
    for (const [interval, ms] of [["0.001s", 1], ["2147483.647s", 2147483647]] as const) {
        expect(Math.round(parseConfig({ bot, checkInterval: interval }).checkInterval * 3_600_000)).toBe(ms)
    }
})

test("rejects invalid, unsafe and overflowing durations", () => {
    for (const checkInterval of [0, -1, Infinity, NaN, false, null, {}, "1", "0s", "-1d", "1d2h", "1y", "0.0001s", "25d", "2147483.648s"]) {
        expect(() => parseConfig({ bot, checkInterval })).toThrow("checkInterval")
    }
    expect(() => parseConfig({ bot, joinRoles: { ...enabled, duration: 1e20 } })).toThrow("joinRoles.duration")
})

test("Discord IDs must be lossless snowflake strings; everyone cannot be granted", () => {
    for (const value of [123456789012345678, "", "0", "012345678901234567", "18446744073709551616", "12345678901234567a"]) {
        expect(() => parseConfig({ bot: { ...bot, guildId: value } })).toThrow("bot.guildId")
        expect(() => parseConfig({ bot, joinRoles: { ...enabled, roles: [value] } })).toThrow("joinRoles.roles[0]")
    }
    expect(() => parseConfig({ bot, joinRoles: { ...enabled, roles: [guildId] } })).toThrow("@everyone")
    expect(() => parseConfig({ bot, joinRoles: { ...enabled, roles: [a, a] } })).toThrow("duplicate")
    expect(() => parseConfig({ bot, joinRoles: enabled, moderation: { warn } })).toThrow("conflicts")
})

test("malformed features report the field instead of accepting typos or coerced values", () => {
    const cases: [unknown, string][] = [
        [null, "root"], [{ bot, checkIntervl: 1 }, "checkIntervl"], [{ bot, joinRoles: [] }, "joinRoles"],
        [{ bot, persistentRoles: { enabled: "false" } }, "persistentRoles.enabled"],
        [{ bot, joinRoles: { enabled: true } }, "joinRoles.roles"],
        [{ bot, moderation: { exile } }, "moderation.moderatorRoles"],
        [{ bot, moderation: { warn: { ...warn, roleID: a } } }, "moderation.warn.roleID"],
    ]
    for (const [value, field] of cases) expect(() => parseConfig(value)).toThrow(field)
})
