import type { Guild } from "discord.js"
import type { ConfigType } from "./config"

type RoleUse = "moderator" | "marker" | "exile" | "join" | "source" | "target"
type Reference = { id: string, field: string, use: RoleUse }

function references({ moderation, joinRoles, switchingRoles }: ConfigType): Reference[] {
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
    if (switchingRoles.enabled) {
        // The parser guarantees that any temp pair is already an edge here.
        for (const [id, targets] of Object.entries(switchingRoles.roles)) {
            const field = `switchingRoles.roles[${id}]`
            refs.push({ id, field, use: "source" })
            add("target", field, targets)
        }
    }
    // Check restrictions last so they cannot hide conflicts between grants.
    if (moderation.exile.enabled) add("exile", "moderation.exile.restrictedRoles", moderation.exile.restrictedRoles)
    return refs
}

function checkCycles(graph: Readonly<Record<string, readonly string[]>>): void {
    const done = new Set<string>()
    const path = new Set<string>()
    function visit(id: string) {
        if (done.has(id)) return
        if (path.has(id)) {
            const ids = [...path]
            const cycle = ids.slice(ids.indexOf(id)).join(" -> ")
            throw new Error(`switchingRoles.roles: break the cycle ${cycle} -> ${id}`)
        }
        path.add(id)
        for (const target of graph[id] ?? []) visit(target)
        path.delete(id)
        done.add(id)
    }
    for (const id of Object.keys(graph)) visit(id)
}

export function validateRoleAssignments(config: ConfigType): void {
    const seen = new Map<string, Reference>()
    for (const ref of references(config)) {
        if (ref.id === config.bot.guildId) throw new Error(`${ref.field}: @everyone is not allowed`)
        const previous = seen.get(ref.id)
        if (!previous) {
            seen.set(ref.id, ref)
            continue
        }
        // A join grant or a previous switch can start a timer. Multiple paths may converge.
        if (ref.use === "source" && (previous.use === "join" || previous.use === "target")) continue
        if (ref.use === "target" && (previous.use === "source" || previous.use === "target")) continue
        if (ref.use === "exile" && ["join", "source", "target"].includes(previous.use)) continue
        throw new Error(`${ref.field} conflicts with ${previous.field}: use different roles instead of ${ref.id}`)
    }
    if (config.switchingRoles.enabled) checkCycles(config.switchingRoles.roles)
}

export async function validateGuildRoles(config: ConfigType, guild: Guild): Promise<void> {
    const refs = references(config)
    if (!refs.length) return

    const roles = await guild.roles.fetch()
    for (const { id, field, use } of refs) {
        const role = roles.get(id)
        if (!role) throw new Error(`${field}: role ${id} does not exist in guild ${guild.id}; check the role ID`)
        if (use === "moderator") continue
        if (role.managed) throw new Error(`${field}: role ${id} is managed by an integration; choose another role`)
        if (!role.editable) {
            throw new Error(`${field}: role ${id} is not editable; grant Manage Roles and move the bot above this role`)
        }
    }
}
