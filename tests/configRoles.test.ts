import { expect, mock, test } from "bun:test"
import type { Guild, Role } from "discord.js"
import { example } from "./fixtures"
import { validateGuildRoles, validateRoleAssignments } from "../src/utils/roles"

const source = "111111111111111111"
const target = "222222222222222222"
const join = "333333333333333333"
const moderator = "444444444444444444"
const warn = "555555555555555555"
const exile = "666666666666666666"
const marker = "999999999999999999"

function fixture() {
    const config = structuredClone(example)
    config.joinRoles.enabled = config.switchingRoles.enabled = true
    config.moderation.warn.enabled = config.moderation.exile.enabled = true
    config.bot.guildId = "777777777777777777"
    config.joinRoles.roles = [join]
    config.switchingRoles.roles = { [source]: [target] }
    config.switchingRoles.temp = { first: "", second: "" }
    config.moderation.moderatorRoles = [moderator]
    config.moderation.warn.roleId = warn
    config.moderation.exile.restrictedRoles = [exile]
    config.moderation.exile.roleId = marker
    return config
}

function guildFixture() {
    const roles = new Map<string, Pick<Role, "managed" | "editable">>()
    for (const id of fields.keys()) roles.set(id, { managed: false, editable: true })
    const fetch = mock(async () => roles)
    const guild = { id: "777777777777777777", roles: { fetch } } as unknown as Guild
    return { guild, roles, fetch }
}

const fields = new Map([
    [marker, "moderation.exile.roleId"],
    [moderator, "moderation.moderatorRoles[0]"], [warn, "moderation.warn.roleId"],
    [exile, "moderation.exile.restrictedRoles[0]"], [join, "joinRoles.roles[0]"],
    [source, `switchingRoles.roles[${source}]`], [target, `switchingRoles.roles[${source}][0]`],
])

for (const [id, field] of fields) {
    test(`missing ${field} identifies the field and role`, async () => {
        const { guild, roles, fetch } = guildFixture()
        roles.delete(id)
        await expect(validateGuildRoles(fixture(), guild)).rejects.toThrow(`${field}: role ${id} does not exist`)
        expect(fetch.mock.calls).toEqual([[]])
    })

    if (id === moderator) continue
    test(`${field} must be editable and unmanaged`, async () => {
        const { guild, roles } = guildFixture()
        roles.set(id, { editable: true, managed: true })
        await expect(validateGuildRoles(fixture(), guild)).rejects.toThrow(`${field}: role ${id} is managed`)
        roles.set(id, { editable: false, managed: false })
        await expect(validateGuildRoles(fixture(), guild)).rejects.toThrow(`${field}: role ${id} is not editable`)
    })

    test(`moderator conflict identifies ${field}`, () => {
        const config = fixture()
        config.moderation.moderatorRoles = [id]
        expect(() => validateRoleAssignments(config)).toThrow(`${field} conflicts with moderation.moderatorRoles[0]`)
    })
}

test("Exiled cannot double as Warned, a restricted role or an automated grant", () => {
    for (const id of [warn, exile, join, source, target]) {
        const config = fixture()
        config.moderation.exile.roleId = id
        expect(() => validateRoleAssignments(config)).toThrow("moderation.exile.roleId")
    }
})

for (const id of [join, source, target]) {
    test(`Warned conflicts with ${fields.get(id)}`, () => {
        const config = fixture()
        config.moderation.warn.roleId = id
        expect(() => validateRoleAssignments(config)).toThrow(`${fields.get(id)} conflicts with moderation.warn.roleId`)
    })
}

test("restrictions can overlap join and both ends of a switch but not @everyone", () => {
    const config = fixture()
    config.moderation.exile.restrictedRoles = [join, source, target]
    expect(validateRoleAssignments(config)).toBeUndefined()
    config.moderation.exile.restrictedRoles.push(config.bot.guildId)
    expect(() => validateRoleAssignments(config)).toThrow("@everyone")
})

test("warning and exile roles must be distinct", () => {
    const config = fixture()
    config.moderation.exile.restrictedRoles = [join, warn]
    expect(() => validateRoleAssignments(config)).toThrow(/exile\.restrictedRoles\[1\].*warn\.roleId/)
})

test("join cannot grant a switch destination", () => {
    const config = fixture()
    config.joinRoles.roles = [target]
    config.moderation.exile.restrictedRoles = [target]
    expect(() => validateRoleAssignments(config)).toThrow(/switchingRoles\.roles.*joinRoles\.roles/)
})

test("join can start a branching switch chain with converging paths and a temp pair", () => {
    const config = fixture()
    config.switchingRoles.temp = { first: join, second: source }
    Object.assign(config.switchingRoles.roles, { [join]: [source, target] })
    expect(validateRoleAssignments(config)).toBeUndefined()
})

test("rejects self switches and cycles beyond the first branch", () => {
    const config = fixture()
    config.switchingRoles.roles = { [source]: [source] }
    config.moderation.exile.restrictedRoles = [source]
    expect(() => validateRoleAssignments(config)).toThrow(`cycle ${source} -> ${source}`)
    const middle = "888888888888888888"
    Object.assign(config.switchingRoles.roles, { [source]: [target, middle], [middle]: [source] })
    expect(() => validateRoleAssignments(config)).toThrow(`cycle ${source} -> ${middle} -> ${source}`)
})

test("one bulk fetch accepts a managed, uneditable moderator role", async () => {
    const { guild, roles, fetch } = guildFixture()
    roles.set(moderator, { managed: true, editable: false })
    await validateGuildRoles(fixture(), guild)
    expect(fetch.mock.calls).toEqual([[]])
})

test("disabled modules contribute neither conflicts nor guild references", async () => {
    const config = fixture()
    config.joinRoles.enabled = config.switchingRoles.enabled = false
    config.moderation.warn.enabled = config.moderation.exile.enabled = false
    config.moderation.moderatorRoles = []
    config.switchingRoles.roles = { [source]: [source] }
    config.moderation.warn.roleId = exile
    const { guild, fetch } = guildFixture()
    validateRoleAssignments(config)
    await validateGuildRoles(config, guild)
    expect(fetch).not.toHaveBeenCalled()
})
