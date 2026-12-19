import { expect, test } from "bun:test"
import type { GuildMember } from "discord.js"
import example from "../config.example.json"
import { Permissions } from "../src/core/permissions"

const config = structuredClone(example)
config.moderation.moderatorRoles = ["first", "mod"]
const permissions = new Permissions(config)

function member(id: string, rank: number, roles: string[] = [], admin = false) {
    return {
        id,
        permissions: { has: (name: string) => admin && name === "Administrator" },
        roles: {
            cache: new Set(roles),
            highest: { position: rank, comparePositionTo: (other: { position: number }) => rank - other.position }
        }
    } as unknown as GuildMember
}

function target(id = "target", grants = ["ManageRoles", "BanMembers"], manageable = true) {
    const me = { id: "bot", permissions: { has: (name: string) => grants.includes(name) } }
    return Object.assign(member(id, 2), {
        guild: { ownerId: "owner", members: { me } }, manageable, bannable: true
    })
}

test("only configured roles confer moderator status; admins may also warn", () => {
    const admin = member("admin", 3, [], true)
    const mod = member("actor", 3, ["other", "mod"])
    expect(permissions.isModerator(admin)).toBe(false)
    expect(permissions.canWarn(admin)).toBe(true)
    expect(permissions.isModerator(mod)).toBe(true)
    expect(permissions.canWarn(mod)).toBe(true)
    expect(permissions.canWarn(member("other", 3, ["other"]))).toBe(false)
})

test("self, owner and bot are protected; only the owner bypasses actor hierarchy", () => {
    const actor = member("actor", 3)
    for (const id of ["actor", "owner", "bot"]) expect(permissions.canModerate(actor, target(id))).toBe(false)
    expect(permissions.canModerate(actor, target())).toBe(true)
    for (const rank of [1, 2]) expect(permissions.canModerate(member("admin", rank, [], true), target())).toBe(false)
    const owner = member("owner", 1)
    expect(permissions.canModerate(owner, target())).toBe(true)
    expect(permissions.canModerate(owner, target("target", [], true))).toBe(false)
    expect(permissions.canModerate(owner, target("target", ["ManageRoles"], false))).toBe(false)
})

test("a ban requires both BanMembers and a bannable target", () => {
    expect(permissions.canBan(target())).toBe(true)
    expect(permissions.canBan(target("target", ["ManageRoles"]))).toBe(false)
    expect(permissions.canBan(Object.assign(target(), { bannable: false }))).toBe(false)
})
