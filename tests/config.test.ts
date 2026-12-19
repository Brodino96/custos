import { expect, test } from "bun:test"
import example from "../config.example.json"
import { parseConfig } from "../src/utils/parseConfig"
import SwitchingRoles from "../src/modules/switchingRoles"
import type { Bot } from "../src/core/bot"

const guildId = "777777777777777777"
const bot = { guildId, token: "json-token" }
const a = "123456789012345678"
const b = "18446744073709551615"
const enabled = { enabled: true, roles: [a] }

test("minimal config defaults are independent and disabled", () => {
    const options = parseConfig({ bot: { guildId } }, "env-token")
    expect(options.bot.token).toBe("env-token")
    expect(options.checkInterval).toBe(2)
    expect(options.joinRoles).toEqual({ enabled: false, roles: [], expires: true, duration: 30 })
    expect(options.moderation.warn).toMatchObject({ enabled: false, canExpire: true, expiresAfter: 364 })
    expect(options.moderation.exile.stripRoles).toBe(false)
    expect(options.persistentRoles.enabled).toBe(false)
    expect(options.switchingRoles.roles).toEqual({})
    expect(parseConfig({ bot }, "  ").bot.token).toBe(bot.token)
    expect(parseConfig({ bot }, " env-token ").bot.token).toBe("env-token")
    expect(bot.token).toBe("json-token")
    expect(() => parseConfig({ bot: { guildId } })).toThrow("DISCORD_TOKEN")
    expect(() => parseConfig(example, "env-token")).toThrow("bot.guildId")
    expect(() => parseConfig({ bot: { guildId, token: example.bot.token } })).toThrow("bot.token")
})

test("legacy numeric settings still work and optional disabled sections need no IDs", () => {
    const config = structuredClone(example)
    Object.assign(config.bot, bot)
    config.joinRoles.enabled = config.switchingRoles.enabled = true
    config.moderation.warn.enabled = config.moderation.exile.enabled = true
    config.moderation.exile.stripRoles = true
    config.checkInterval = 0.25
    config.joinRoles.duration = 1.5
    const parsed = parseConfig(config)
    expect(parsed.checkInterval).toBe(0.25)
    expect(parsed.joinRoles.duration).toBe(1.5)
    expect(parsed.moderation.exile.stripRoles).toBe(true)
    expect(parsed.switchingRoles.roles).toEqual(config.switchingRoles.roles)
    expect(parseConfig({ bot, moderation: { exile: { enabled: false } } }).moderation.exile.roles).toEqual([])
    expect(parseConfig({ bot, moderation: { warn: enabled } }).moderation.moderatorRoles).toEqual([])
})

test("human durations normalize without losing milliseconds and temp is optional", () => {
    const config = parseConfig({ bot, checkInterval: "15m", joinRoles: { ...enabled, duration: "12h" },
        switchingRoles: { enabled: true, roles: { [a]: [b] }, duration: "2w" },
        moderation: { warn: { enabled: true, roles: ["888888888888888888"], expiresAfter: "1.5d" } } })
    expect(config.checkInterval).toBe(0.25)
    expect(config.joinRoles.duration).toBe(0.5)
    expect(config.switchingRoles.duration).toBe(14)
    expect(config.moderation.warn.expiresAfter).toBe(1.5)
    const module = new SwitchingRoles({ config, db: {} } as Bot)
    expect(module.commands).toEqual([])
    expect(module.tasks[0]?.intervalMs).toBe(900_000)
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
    expect(() => parseConfig({ bot, joinRoles: enabled, moderation: { warn: enabled } })).toThrow("conflicts")
})

test("malformed features report the field instead of accepting typos or coerced values", () => {
    const cases: [unknown, string][] = [
        [null, "root"], [{ bot, checkIntervl: 1 }, "checkIntervl"], [{ bot, joinRoles: [] }, "joinRoles"],
        [{ bot, persistentRoles: { enabled: "false" } }, "persistentRoles.enabled"],
        [{ bot, joinRoles: { enabled: true } }, "joinRoles.roles"],
        [{ bot, switchingRoles: { enabled: true } }, "switchingRoles.roles"],
        [{ bot, switchingRoles: { enabled: true, roles: { [a]: [] } } }, "switchingRoles.roles"],
        [{ bot, switchingRoles: { enabled: true, roles: { [a]: [b] }, temp: { first: b, second: a } } }, "switchingRoles.temp"],
        [{ bot, moderation: { exile: enabled } }, "moderation.moderatorRoles"],
        [{ bot, moderation: { warn: { ...enabled, ban: { enabled: true, banMessage: " " } } } }, "banMessage"],
    ]
    for (const [value, field] of cases) expect(() => parseConfig(value)).toThrow(field)
})
