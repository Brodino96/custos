import example from "../../config.example.json"
import { DiagnosticError } from "./logger"
import { isLanguageTag } from "../localization"
import { parseConfigDuration as duration } from "./duration"
import { validateRoleAssignments } from "./roles"
import type { DeepReadonly } from "./types/readonly"

type Feature = { enabled: boolean }
type RoleFeature = Feature & { roles: string[] }

// Keep the original numeric units at the module boundary: hours for polling, days otherwise.
export type ConfigType = DeepReadonly<{
    lang: string
    bot: { guildId: string, token: string, clientId?: string }
    checkInterval: number
    joinRoles: RoleFeature & { expires: boolean, duration: number }
    persistentRoles: Feature
    whitelist: Feature
    moderation: {
        announcementChannelId?: string | null
        moderatorRoles: string[]
        warn: Feature & { roleId: string }
        exile: Feature & { roleId?: string, restrictedRoles: string[] }
    }
}>

function invalid(path: string, message: string): never {
    throw new DiagnosticError(`config.json: ${path}: ${message}`)
}

function section(input: unknown, path: string, keys?: string[]): Record<string, unknown> {
    if (input === undefined) return {}
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid(path, "expected an object")
    if (keys) {
        for (const key of Object.keys(input)) {
            if (keys.includes(key)) continue
            const field = `${path}.${key}`
            if (field === "moderation.warn.roles") invalid(field, "obsolete; set moderation.warn.roleId to one Warned role ID")
            if (field === "moderation.exile.roles" || field === "moderation.exile.stripRoles") {
                invalid(field, "obsolete; explicitly choose moderation.exile.restrictedRoles to remove, not roles to grant")
            }
            if (field === "moderation.warn.canExpire" || field === "moderation.warn.expiresAfter") {
                invalid(field, "obsolete; remove this setting and specify a duration per warning")
            }
            if (path.startsWith("moderation") && ["ban", "autoBan", "autoEscalation", "banMessage"].includes(key)) {
                invalid(field, "obsolete; remove this setting, automatic escalation is no longer supported")
            }
            invalid(field, "unknown setting")
        }
    }
    return input as Record<string, unknown>
}

function flag(value: unknown, path: string, fallback = false): boolean {
    if (value === undefined) return fallback
    if (typeof value !== "boolean") invalid(path, "expected true or false")
    return value
}

export function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn
}

function snowflake(value: unknown, path: string): string {
    if (!isSnowflake(value)) {
        invalid(path, "expected a quoted 17–20 digit Discord ID within the unsigned 64-bit range")
    }
    return value
}

export function parseConfig(input: unknown, envToken?: string): ConfigType {
    const root = section(input, "root", [...Object.keys(example), "switchingRoles"])
    if ("switchingRoles" in root) {
        const legacy = section(root.switchingRoles, "switchingRoles")
        if (!Object.hasOwn(legacy, "enabled") || legacy.enabled !== false) {
            invalid("switchingRoles", "obsolete; remove switchingRoles and enable whitelist by setting whitelist.enabled to true instead")
        }
    }
    if (root.$schema !== undefined && typeof root.$schema !== "string") invalid("$schema", "expected a string")
    const lang = root.lang === undefined ? example.lang : root.lang
    if (!isLanguageTag(lang)) invalid("lang", "expected a valid language tag of at most 35 characters, such as en or pt-BR")
    // Older configs may still contain credentials and a client ID. Never generate either.
    const bot = section(root.bot, "bot", ["guildId", "token", "clientId"])
    const guildId = snowflake(bot.guildId, "bot.guildId")
    if (guildId === example.bot.guildId) invalid("bot.guildId", "replace the example guild ID")
    const clientId = bot.clientId === undefined ? undefined : snowflake(bot.clientId, "bot.clientId")
    const token = envToken?.trim() || bot.token
    if (typeof token !== "string" || !token.trim() || token.trim() === "PUT-YOUR-DISCORD-BOT-TOKEN-HERE") {
        throw new DiagnosticError("Set DISCORD_TOKEN in .env or the environment before starting Custos.")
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
    const whitelist = feature(root.whitelist, "whitelist", example.whitelist)

    const mod = section(root.moderation, "moderation", Object.keys(example.moderation))
    const warn = feature(mod.warn, "moderation.warn", example.moderation.warn)
    const exile = feature(mod.exile, "moderation.exile", example.moderation.exile)
    const moderators = mod.moderatorRoles
    const optionalEmpty = moderators === undefined || (Array.isArray(moderators) && !moderators.length)
    const moderatorRoles = exile.enabled || ((warn.enabled || whitelist.enabled) && !optionalEmpty)
        ? roleList(moderators, "moderation.moderatorRoles") : []

    const config: ConfigType = {
        lang,
        bot: { guildId, token: token.trim(), clientId },
        checkInterval: duration(root.checkInterval, "checkInterval", 2),
        persistentRoles: { enabled: persistent.enabled },
        whitelist: { enabled: whitelist.enabled },
        joinRoles: {
            enabled: join.enabled, roles: join.enabled ? roleList(join.data.roles, "joinRoles.roles") : [],
            expires: flag(join.data.expires, "joinRoles.expires", true),
            duration: duration(join.data.duration, "joinRoles.duration", 30),
        },
        moderation: {
            announcementChannelId: mod.announcementChannelId == null ? null
                : snowflake(mod.announcementChannelId, "moderation.announcementChannelId"),
            moderatorRoles,
            warn: {
                enabled: warn.enabled,
                roleId: warn.enabled ? roleId(warn.data.roleId, "moderation.warn.roleId") : "",
            },
            exile: {
                enabled: exile.enabled,
                ...(exile.data.roleId === undefined ? {} : { roleId: roleId(exile.data.roleId, "moderation.exile.roleId") }),
                restrictedRoles: exile.enabled ? roleList(exile.data.restrictedRoles, "moderation.exile.restrictedRoles") : [],
            },
        },
    }
    validateRoleAssignments(config)
    return config
}
