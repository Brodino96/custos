import example from "../../config.example.json"
import { validateRoleAssignments } from "./roles"
import type { DeepReadonly } from "./types/readonly"

type Feature = { enabled: boolean }
type RoleFeature = Feature & { roles: string[] }

// Keep the original numeric units at the module boundary: hours for polling, days otherwise.
export type ConfigType = DeepReadonly<{
    bot: { guildId: string, token: string, clientId?: string }
    checkInterval: number
    joinRoles: RoleFeature & { expires: boolean, duration: number }
    persistentRoles: Feature
    switchingRoles: Feature & {
        roles: Record<string, string[]>, duration: number, temp: { first: string, second: string }
    }
    moderation: {
        moderatorRoles: string[]
        warn: RoleFeature & { canExpire: boolean, expiresAfter: number, ban: Feature & { banMessage: string } }
        exile: RoleFeature & { stripRoles: boolean }
    }
}>

function invalid(path: string, message: string): never {
    throw new Error(`config.json: ${path}: ${message}`)
}

function section(input: unknown, path: string, keys?: string[]): Record<string, unknown> {
    if (input === undefined) return {}
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid(path, "expected an object")
    if (keys) {
        for (const key of Object.keys(input)) {
            if (!keys.includes(key)) invalid(`${path}.${key}`, "unknown setting")
        }
    }
    return input as Record<string, unknown>
}

function flag(value: unknown, path: string, fallback = false): boolean {
    if (value === undefined) return fallback
    if (typeof value !== "boolean") invalid(path, "expected true or false")
    return value
}

const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

function duration(value: unknown, path: string, fallback: number): number {
    if (value === undefined) return fallback
    const polling = path === "checkInterval"
    const scale = polling ? units.h : units.d
    const match = typeof value === "string" && /^(\d+(?:\.\d+)?)([smhdw])$/.exec(value)
    const ms = match ? Number(match[1]) * units[match[2] as keyof typeof units]
        : typeof value === "number" ? value * scale : NaN
    if (!Number.isFinite(ms) || ms < 1 || ms > (polling ? 2_147_483_647 : 8_640_000_000_000_000)) {
        invalid(path, `expected a positive duration (e.g. 15m, 2h, 30d)${polling ? " up to 2147483647ms" : ""}`)
    }
    return Math.round(ms) / scale
}

function snowflake(value: unknown, path: string): string {
    if (typeof value !== "string" || !/^[1-9]\d{16,19}$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
        invalid(path, "expected a quoted 17–20 digit Discord ID within the unsigned 64-bit range")
    }
    return value
}

export function parseConfig(input: unknown, envToken?: string): ConfigType {
    const root = section(input, "root", Object.keys(example))
    if (root.$schema !== undefined && typeof root.$schema !== "string") invalid("$schema", "expected a string")
    const bot = section(root.bot, "bot", Object.keys(example.bot))
    const guildId = snowflake(bot.guildId, "bot.guildId")
    if (guildId === example.bot.guildId) invalid("bot.guildId", "replace the example guild ID")
    const clientId = bot.clientId === undefined ? undefined : snowflake(bot.clientId, "bot.clientId")
    const token = envToken?.trim() || bot.token
    if (typeof token !== "string" || !token.trim() || token.trim() === example.bot.token) {
        invalid("bot.token", "set DISCORD_TOKEN or provide a nonempty bot token")
    }

    function roleId(value: unknown, path: string) {
        const id = snowflake(value, path)
        if (id === guildId) invalid(path, "@everyone is not allowed")
        return id
    }
    function roleList(value: unknown, path: string): string[] {
        if (!Array.isArray(value) || !value.length) invalid(path, "expected a nonempty array of role IDs")
        const ids = value.map((item, i) => roleId(item, `${path}[${i}]`))
        if (new Set(ids).size !== ids.length) invalid(path, "duplicate role ID")
        return ids
    }
    function feature(value: unknown, path: string, template: object): { enabled: boolean, data: Record<string, unknown> } {
        const data = section(value, path, Object.keys(template))
        const enabled = flag(data.enabled, `${path}.enabled`)
        return { enabled, data: enabled ? data : {} }
    }

    const join = feature(root.joinRoles, "joinRoles", example.joinRoles)
    const persistent = feature(root.persistentRoles, "persistentRoles", example.persistentRoles)
    const switching = feature(root.switchingRoles, "switchingRoles", example.switchingRoles)
    const roles: Record<string, string[]> = {}
    const mapping = section(switching.data.roles, "switchingRoles.roles")
    for (const [id, destinations] of Object.entries(mapping)) {
        const path = `switchingRoles.roles[${id}]`
        roles[roleId(id, path)] = roleList(destinations, path)
    }
    if (switching.enabled && !Object.keys(roles).length) invalid("switchingRoles.roles", "add at least one mapping")
    const temp = { first: "", second: "" }
    if (switching.data.temp !== undefined) {
        const pair = section(switching.data.temp, "switchingRoles.temp", ["first", "second"])
        temp.first = roleId(pair.first, "switchingRoles.temp.first")
        temp.second = roleId(pair.second, "switchingRoles.temp.second")
        if (!roles[temp.first]?.includes(temp.second)) invalid("switchingRoles.temp", "pair must match switchingRoles.roles")
    }

    const mod = section(root.moderation, "moderation", Object.keys(example.moderation))
    const warn = feature(mod.warn, "moderation.warn", example.moderation.warn)
    const exile = feature(mod.exile, "moderation.exile", example.moderation.exile)
    const ban = feature(warn.data.ban, "moderation.warn.ban", example.moderation.warn.ban)
    const banMessage = ban.data.banMessage === undefined ? example.moderation.warn.ban.banMessage : ban.data.banMessage
    if (typeof banMessage !== "string" || !banMessage.trim() || banMessage.length > 512) {
        invalid("moderation.warn.ban.banMessage", "expected 1–512 characters")
    }
    const moderators = mod.moderatorRoles
    const optionalEmpty = moderators === undefined || (Array.isArray(moderators) && !moderators.length)
    const moderatorRoles = exile.enabled || (warn.enabled && !optionalEmpty)
        ? roleList(moderators, "moderation.moderatorRoles") : []

    const config: ConfigType = {
        bot: { guildId, token: token.trim(), clientId },
        checkInterval: duration(root.checkInterval, "checkInterval", 2),
        persistentRoles: { enabled: persistent.enabled },
        joinRoles: {
            enabled: join.enabled, roles: join.enabled ? roleList(join.data.roles, "joinRoles.roles") : [],
            expires: flag(join.data.expires, "joinRoles.expires", true),
            duration: duration(join.data.duration, "joinRoles.duration", 30),
        },
        switchingRoles: {
            enabled: switching.enabled, roles, temp,
            duration: duration(switching.data.duration, "switchingRoles.duration", 30),
        },
        moderation: {
            moderatorRoles,
            warn: {
                enabled: warn.enabled, roles: warn.enabled ? roleList(warn.data.roles, "moderation.warn.roles") : [],
                canExpire: flag(warn.data.canExpire, "moderation.warn.canExpire", true),
                expiresAfter: duration(warn.data.expiresAfter, "moderation.warn.expiresAfter", 364),
                ban: { enabled: ban.enabled, banMessage },
            },
            exile: {
                enabled: exile.enabled, roles: exile.enabled ? roleList(exile.data.roles, "moderation.exile.roles") : [],
                stripRoles: flag(exile.data.stripRoles, "moderation.exile.stripRoles"),
            },
        },
    }
    validateRoleAssignments(config)
    return config
}
