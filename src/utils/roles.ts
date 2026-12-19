import type { Guild } from "discord.js"
import type { ConfigType } from "./config"
import { DiagnosticError } from "./logger"
import type { WhitelistConfig } from "./whitelistConfig"

type RoleUse = "moderator" | "marker" | "exile" | "join"
type Reference = { id: string, field: string, use: RoleUse }

function references({ moderation, joinRoles }: ConfigType): Reference[] {
    const refs: Reference[] = []
    function add(use: RoleUse, field: string, ids: readonly string[]) {
        ids.forEach((id, index) => refs.push({ id, field: `${field}[${index}]`, use }))
    }

    if (moderation.warn.enabled || moderation.exile.enabled) {
        add("moderator", "moderation.moderatorRoles", moderation.moderatorRoles)
    }
    for (const kind of ["warn", "exile"] as const) {
        const { enabled, roleId } = moderation[kind]
        if (enabled && roleId) refs.push({ id: roleId, field: `moderation.${kind}.roleId`, use: "marker" })
    }
    if (joinRoles.enabled) add("join", "joinRoles.roles", joinRoles.roles)
    // Check restrictions last so they cannot hide conflicts between grants.
    if (moderation.exile.enabled) add("exile", "moderation.exile.restrictedRoles", moderation.exile.restrictedRoles)
    return refs
}

export function validateRoleAssignments(config: ConfigType): void {
    const seen = new Map<string, Reference>()
    for (const ref of references(config)) {
        if (ref.id === config.bot.guildId) throw new DiagnosticError(`${ref.field}: @everyone is not allowed`)
        const previous = seen.get(ref.id)
        if (!previous) {
            seen.set(ref.id, ref)
            continue
        }
        if (ref.use === "exile" && previous.use === "join") continue
        throw new DiagnosticError(`${ref.field} conflicts with ${previous.field}: use different roles instead of ${ref.id}`)
    }
}

export function validateWhitelistRoles(config: ConfigType, whitelist: WhitelistConfig): void {
    const reserved = new Map<string, string>()
    function claim(id: string, field: string) {
        if (id === config.bot.guildId) throw new DiagnosticError(`whitelist.json: ${field}: @everyone is not allowed`)
        const conflict = reserved.get(id)
        if (conflict) throw new DiagnosticError(`whitelist.json: ${field} conflicts with ${conflict}: choose a different role`)
        reserved.set(id, field)
    }
    // Exile may suspend either grant. Moderators may review applications but cannot be grants.
    for (const { id, field, use } of references(config)) {
        if (use !== "exile" && use !== "moderator") reserved.set(id, field)
    }
    whitelist.staffRoles.forEach((id, i) => claim(id, `staffRoles[${i}]`))
    config.moderation.moderatorRoles.forEach((id, i) => reserved.set(id, `moderation.moderatorRoles[${i}]`))
    claim(whitelist.probationRoleId, "probationRoleId")
    claim(whitelist.fullRoleId, "fullRoleId")
}

export async function validateGuildRoles(config: ConfigType, guild: Guild): Promise<void> {
    const refs = references(config)
    if (!refs.length) return

    const roles = await guild.roles.fetch()
    for (const { id, field, use } of refs) {
        const role = roles.get(id)
        if (!role) throw new DiagnosticError(`${field}: role ${id} does not exist in guild ${guild.id}; check the role ID`)
        if (use === "moderator") continue
        if (role.managed) throw new DiagnosticError(`${field}: role ${id} is managed by an integration; choose another role`)
        if (!role.editable) {
            throw new DiagnosticError(`${field}: role ${id} is not editable; grant Manage Roles and move the bot above this role`)
        }
    }
}
