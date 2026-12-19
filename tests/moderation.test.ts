import { afterEach, beforeEach, expect, test } from "bun:test"
import { ApplicationCommandType, type Client, type GuildMember, type Interaction } from "discord.js"
import { example } from "./fixtures"
import { Bot } from "../src/core/bot"
import { CommandRegistry } from "../src/core/commandRegistry"
import { openDatabase } from "../src/database/database"
import { createTranslator } from "../src/localization"
import Exile from "../src/modules/exile"
import Warns from "../src/modules/warns"
import PersistentRoles from "../src/modules/persistentRoles"

const actor = "actor"
const target = "target"
const warning = "warning"
const exiled = "exiled"
const original = "original"
const later = "later"
const unrelated = "unrelated"

let db: ReturnType<typeof openDatabase>
beforeEach(() => { db = openDatabase(example.bot.guildId, ":memory:") })
afterEach(() => db.close())

function setup() {
    const config = structuredClone(example)
    config.persistentRoles.enabled = false
    config.moderation = {
        announcementChannelId: null,
        moderatorRoles: ["mod"],
        warn: { enabled: true, roleId: warning },
        exile: { enabled: true, roleId: exiled, restrictedRoles: [original, later] },
    }

    const state = {
        moderator: true, admin: false, hierarchy: 1, manageable: true,
        manageRoles: true, absent: false, fail: "",
    }
    const calls: string[] = []
    const roles = new Map([warning, exiled, original, later, unrelated, "mod"].map(id => [id, { id, editable: true }]))
    const held = new Map<string, { id: string, editable: boolean }>()
    function grant(id: string) {
        const role = roles.get(id)
        if (!role) throw new Error(`Unknown role: ${id}`)
        held.set(id, role)
    }
    grant(original)
    grant(unrelated)

    const user = (id: string) => ({ id, bot: false, username: id })
    const fakeClient = { users: { fetch: async (id: string) => user(id) } } as unknown as Client
    const guild = {
        id: config.bot.guildId, ownerId: "owner",
        roles: { cache: roles, fetch: async (id: string) => roles.get(id) },
        members: {
            me: { id: "bot", permissions: { has: (name: string) => name !== "ManageRoles" || state.manageRoles } },
            fetch: async (request: string | { user: string, force: true }): Promise<GuildMember> => {
                const id = typeof request === "string" ? request : request.user
                if (id === actor) return moderator
                if (id === target && !state.absent) return member
                throw { code: 10007 }
            },
            ban: async () => { calls.push("ban") },
        },
    }
    const moderator = {
        id: actor, guild, user: user(actor),
        permissions: { has: (name: string) => name === "Administrator" && state.admin },
        roles: {
            get cache() { return new Set(state.moderator ? ["mod"] : []) },
            highest: { comparePositionTo: () => state.hierarchy },
        },
    } as unknown as GuildMember

    async function change(action: "add" | "remove", id: string): Promise<GuildMember> {
        const call = `${action}:${id}`
        calls.push(call)
        if (call === state.fail) throw new Error(`Discord failed: ${call}`)
        if (action === "add") grant(id)
        else held.delete(id)
        return member
    }
    function makeMember(cache: typeof held): GuildMember {
        return {
            id: target, guild, user: user(target),
            get manageable() { return state.manageable },
            bannable: true, kickable: true, moderatable: true,
            ban: guild.members.ban,
            kick: async () => { calls.push("kick") },
            timeout: async () => { calls.push("timeout") },
            roles: {
                cache, highest: { id: "highest" },
                add: (id: string) => change("add", id),
                remove: (id: string) => change("remove", id),
            },
        } as unknown as GuildMember
    }
    const member = makeMember(held)
    const bot = new Bot(config, db, fakeClient)
    Object.defineProperty(bot, "guild", { value: guild })
    return {
        bot, config, moderator, warns: new Warns(bot), exile: new Exile(bot), member, state, calls, held, grant,
        snapshot: () => makeMember(new Map(held)),
    }
}

test("moderation translates service errors for warnings and exiles", async () => {
    const { bot, state } = setup()
    const errors = {
        permissionDenied: "Permesso negato.", cannotModerate: "Non puoi moderare questo membro.",
        invalidReason: "Motivo non valido.", invalidDuration: "Durata non valida.",
        activeExile: "Esilio già attivo.", inactiveCase: "Caso non attivo.",
    }
    Object.defineProperty(bot, "t", { value: createTranslator("it", { errors }) })
    const warns = new Warns(bot)
    const exile = new Exile(bot)
    state.moderator = false
    await expect(warns.history(actor, target)).rejects.toThrow(errors.permissionDenied)
    state.moderator = true
    state.hierarchy = 0
    await expect(exile.add(actor, target, "raid", null)).rejects.toThrow(errors.cannotModerate)
    state.hierarchy = 1
    await expect(warns.add(actor, target, " ", null)).rejects.toThrow(errors.invalidReason)
    await expect(warns.add(actor, target, "spam", 0)).rejects.toThrow(errors.invalidDuration)
    await expect(warns.remove(actor, target, 1)).rejects.toThrow(errors.inactiveCase)
    await exile.add(actor, target, "raid", null)
    await expect(exile.add(actor, target, "raid", null)).rejects.toThrow(errors.activeExile)
})

test("warnings have no capacity or automatic punishment and share one role until the last removal", async () => {
    const { warns, calls, held } = setup()
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        warns.add(actor, target, `warning ${i}`, null)))
    const ids = results.map(({ row }) => row.id)
    expect(new Set(ids).size).toBe(12)
    expect(results.every(result => !result.pending)).toBe(true)
    expect((await warns.history(actor, target)).filter(row => row.ended_at === null)).toHaveLength(12)
    expect(calls).toEqual([`add:${warning}`])
    expect(db.exiles.list(target)).toEqual([])
    expect(warns.ownsRole(target, warning)).toBe(true)

    const selected = ids[5]
    expect(await warns.remove(actor, target, selected)).toMatchObject({
        pending: false, row: { id: selected, ended_by: actor, end_reason: "removed" },
    })
    const history = await warns.history(actor, target)
    expect(history).toHaveLength(12)
    expect(history.filter(row => row.ended_at !== null).map(row => row.id)).toEqual([selected])
    await expect(warns.remove(actor, target, selected)).rejects.toThrow()
    expect(held.has(warning)).toBe(true)
    for (const id of ids) if (id !== selected) await warns.remove(actor, target, id)
    expect(held.has(warning)).toBe(false)
    expect(calls).toEqual([`add:${warning}`, `remove:${warning}`])
})

test("warnings and exile enforce and release their roles independently", async () => {
    const { warns, exile, held } = setup()
    const warn = await warns.add(actor, target, "spam", null)
    const banishment = await exile.add(actor, target, "raid", null)
    expect(held.has(warning)).toBe(true)
    expect(held.has(original)).toBe(false)
    expect(exile.restrictsRole(target, original)).toBe(true)
    expect(exile.restrictsRole(target, later)).toBe(true)
    expect(exile.restrictsRole(target, warning)).toBe(false)
    await warns.remove(actor, target, warn.row.id)
    expect([...held.keys()]).toEqual([unrelated, exiled])
    await warns.add(actor, target, "another warning", null)
    await exile.remove(actor, target, banishment.row.id)
    expect(held.has(exiled)).toBe(false)
    expect(held.has(original)).toBe(true)
    expect(held.has(warning)).toBe(true)
    expect(exile.restrictsRole(target, original)).toBe(false)
})

test("Exiled follows the case even with no original roles, including drift and expiry", async () => {
    const { exile, held, member, snapshot, grant } = setup()
    held.delete(original)
    const { row } = await exile.add(actor, target, "temporary", 60_000)
    expect(exile.ownsRole(target, exiled)).toBe(true)
    expect(exile.restrictsRole(target, exiled)).toBe(false)
    expect(held.has(exiled)).toBe(true)
    expect(exile.roles(row.id)).toEqual([])
    const before = snapshot()
    held.delete(exiled)
    await exile.memberUpdated(before, member)
    expect(held.has(exiled)).toBe(true)
    held.delete(exiled)
    await exile.reconnect()
    expect(held.has(exiled)).toBe(true)
    await exile.checkRoles(row.expires_at!)
    expect(held.has(exiled)).toBe(false)
    const inactive = snapshot()
    grant(exiled)
    await exile.memberUpdated(inactive, member)
    expect([...held.keys()]).toEqual([unrelated])
})

test("failed marker changes retry independently of restricted role changes", async () => {
    const { exile, state, held } = setup()
    state.fail = `add:${exiled}`
    const { row, pending } = await exile.add(actor, target, "test", null)
    expect(pending).toBe(true)
    expect(held.has(original)).toBe(false)
    state.fail = ""
    await exile.checkRoles()
    expect(held.has(exiled)).toBe(true)
    state.fail = `remove:${exiled}`
    expect((await exile.remove(actor, target, row.id)).pending).toBe(true)
    expect(held.has(original)).toBe(true)
    state.fail = ""
    await exile.checkRoles()
    expect(held.has(exiled)).toBe(false)
    expect(db.exiles.isPending(target)).toBe(false)
})

test("role-neutral exile still pauses probation, resuming only once the member returns", async () => {
    const { bot, config, held, state, member } = setup()
    config.whitelist.enabled = true
    const { roleId, ...settings } = config.moderation.exile
    const instance = new Bot({ ...config, moderation: { ...config.moderation, exile: settings } }, db, bot.client)
    Object.defineProperty(instance, "guild", { value: member.guild })
    const exile = new Exile(instance)
    held.delete(original)
    db.whitelist.enroll(target, Date.now() + 120000)
    db.whitelist.synced(target)
    const { row } = await exile.add(actor, target, "temporary", 10000)
    expect(db.whitelist.membership(target)).toMatchObject({ pausedAt: row.created_at, pending: true })
    state.absent = true
    await exile.checkRoles(row.expires_at!)
    expect(db.whitelist.membership(target)?.pausedAt).toBe(row.created_at)
    state.absent = false
    await exile.memberJoined(member)
    expect(db.whitelist.membership(target)?.pausedAt).toBeNull()
})

test("duplicate exile and stale readmission cannot replace or close the current case", async () => {
    const { exile, held } = setup()
    const first = await exile.add(actor, target, "first", null)
    await expect(exile.add(actor, target, "duplicate", null)).rejects.toThrow()
    expect(await exile.history(actor, target)).toEqual([first.row])
    await exile.remove(actor, target, first.row.id)
    const next = await exile.add(actor, target, "second", null)
    await expect(exile.remove(actor, target, first.row.id)).rejects.toThrow()
    expect(db.exiles.getActive(target)).toEqual(next.row)
    expect(held.has(original)).toBe(false)
})

test("only moderators can exile; administrators without a moderator role can manage warnings", async () => {
    const { warns, exile, state, calls } = setup()
    state.moderator = false
    for (const service of [warns, exile]) {
        await expect(service.add(actor, target, "denied", null)).rejects.toThrow()
        await expect(service.history(actor, target)).rejects.toThrow()
    }
    expect(calls).toEqual([])
    state.admin = true
    await expect(exile.add(actor, target, "denied", null)).rejects.toThrow()
    const { row } = await warns.add(actor, target, "spam", null)
    expect(row).toMatchObject({ user_id: target, moderator_id: actor, reason: "spam", expires_at: null })
    expect(await warns.history(actor, target)).toEqual([row])
    state.admin = false
    await expect(warns.remove(actor, target, row.id)).rejects.toThrow()
    expect(db.warnings.hasActive(target)).toBe(true)
    state.admin = true
    expect((await warns.remove(actor, target, row.id)).pending).toBe(false)
})

test("equal hierarchy, an unmanageable target or missing ManageRoles blocks writes before persistence", async () => {
    const { warns, exile, state, calls } = setup()
    for (const service of [warns, exile]) {
        state.hierarchy = 0
        await expect(service.add(actor, target, "peer", null)).rejects.toThrow()
        state.hierarchy = 1
        state.manageable = false
        await expect(service.add(actor, target, "unmanageable", null)).rejects.toThrow()
        state.manageable = true
        state.manageRoles = false
        await expect(service.add(actor, target, "missing permission", null)).rejects.toThrow()
        state.manageRoles = true
    }
    expect(db.warnings.list(target)).toEqual([])
    expect(db.exiles.list(target)).toEqual([])
    expect(calls).toEqual([])
})

test("updates and reconnect repair role drift without expanding the original exile snapshot", async () => {
    const { warns, exile, member, snapshot, held, grant } = setup()
    await warns.add(actor, target, "spam", null)
    const { row } = await exile.add(actor, target, "raid", null)
    expect(db.exiles.roles(row.id)).toEqual([original])
    const before = snapshot()
    held.delete(warning)
    grant(later)
    await warns.memberUpdated(before, member)
    await exile.memberUpdated(before, member)
    expect(held.has(warning)).toBe(true)
    expect(held.has(later)).toBe(false)

    held.delete(warning)
    grant(original)
    grant(later)
    await warns.reconnect()
    await exile.reconnect()
    expect(held.has(warning)).toBe(true)
    expect(held.has(original)).toBe(false)
    expect(held.has(later)).toBe(false)
    expect(db.exiles.roles(row.id)).toEqual([original])
    await exile.remove(actor, target, row.id)
    expect(held.has(original)).toBe(true)
    expect(held.has(later)).toBe(false)
    expect(held.has(unrelated)).toBe(true)
})

test("failed exile removal and restoration retain the case and retry on full sweeps", async () => {
    const { exile, state, held } = setup()
    state.fail = `remove:${original}`
    const { row, pending } = await exile.add(actor, target, "raid", null)
    expect(pending).toBe(true)
    expect(db.exiles.getActive(target)).toEqual(row)
    expect(db.exiles.roles(row.id)).toEqual([original])
    expect(held.has(original)).toBe(true)
    state.fail = ""
    await exile.checkRoles()
    expect(held.has(original)).toBe(false)

    state.fail = `add:${original}`
    const ended = await exile.remove(actor, target, row.id)
    expect(ended).toMatchObject({ pending: true, row: { id: row.id, end_reason: "removed", ended_by: actor } })
    expect(db.exiles.list(target)).toEqual([ended.row])
    expect(db.exiles.pendingRoles(target)).toEqual([original])
    expect(held.has(original)).toBe(false)
    state.fail = ""
    await exile.checkRoles()
    expect(held.has(original)).toBe(true)
    expect(db.exiles.pendingRoles(target)).toEqual([])
    expect(await exile.history(actor, target)).toEqual([ended.row])
})

test("warning expiry leaves permanent warnings in force and retries failed final role removal", async () => {
    const { warns, state, held } = setup()
    const timed = await warns.add(actor, target, "temporary", 60_000)
    const live = await warns.add(actor, target, "permanent", null)
    expect(timed.row.expires_at).toBe(timed.row.created_at + 60_000)
    await warns.checkRoles(timed.row.created_at + 60_000)
    expect(db.warnings.list(target)).toEqual([live.row, expect.objectContaining({ id: timed.row.id, end_reason: "expired" })])
    expect(held.has(warning)).toBe(true)
    state.fail = `remove:${warning}`
    expect((await warns.remove(actor, target, live.row.id)).pending).toBe(true)
    expect(db.warnings.hasActive(target)).toBe(false)
    expect(held.has(warning)).toBe(true)
    state.fail = ""
    await warns.checkRoles()
    expect(held.has(warning)).toBe(false)
})

test("absent members' cases expire and rejoin restores only the exile snapshot without persistent roles", async () => {
    const { warns, exile, state, member, held } = setup()
    await warns.add(actor, target, "temporary", 60_000)
    await exile.add(actor, target, "temporary", 60_000)
    state.absent = true
    held.clear()
    const future = Date.now() + 120_000
    await warns.checkRoles(future)
    await exile.checkRoles(future)
    for (const repository of [db.warnings, db.exiles]) {
        expect(repository.list(target)).toMatchObject([{ end_reason: "expired", ended_by: null }])
    }
    expect(db.exiles.pendingRoles(target)).toEqual([original])
    state.absent = false
    await warns.memberJoined(member)
    await exile.memberJoined(member)
    expect([...held.keys()]).toEqual([original])
    expect(db.exiles.pendingRoles(target)).toEqual([])
})

test("persistent roles handles only unrelated grants while Warn and Exile manage rejoin", async () => {
    const { bot, config, member, warns, exile, held, state, grant } = setup()
    config.persistentRoles.enabled = true
    bot.addModule(Exile)
    bot.addModule(Warns)
    const persistent = new PersistentRoles(bot)
    await warns.add(actor, target, "permanent marker", null)
    await exile.add(actor, target, "limited access", 60_000)
    grant(later)
    await persistent.memberLeft(member)
    expect(db.persistentRoles.list(target)).toEqual([unrelated])
    held.clear()
    await exile.memberJoined(member)
    await warns.memberJoined(member)
    await persistent.memberJoined(member)
    expect([...held.keys()].sort()).toEqual([unrelated, warning, exiled].sort())
    await persistent.memberLeft(member)
    state.absent = true
    held.clear()
    await exile.checkRoles(Date.now() + 120_000)
    expect(bot.ownsRole(target, original)).toBe(true)
    state.absent = false
    await exile.memberJoined(member)
    await warns.memberJoined(member)
    await persistent.memberJoined(member)
    expect([...held.keys()].sort()).toEqual([unrelated, warning, original].sort())
    expect(bot.ownsRole(target, original)).toBe(false)
})

test("partial restoration retries only outstanding roles; enforcement does not create new claims", async () => {
    const { exile, held, state, calls, grant } = setup()
    grant(later)
    const { row } = await exile.add(actor, target, "two roles", null)
    state.fail = `add:${original}`
    expect((await exile.remove(actor, target, row.id)).pending).toBe(true)
    expect(db.exiles.pendingRoles(target)).toEqual([original])
    expect(held.has(later)).toBe(true)
    held.delete(later)
    state.fail = ""
    await exile.tasks.find(t => t.name === "exile.retry")!.run()
    expect(calls.filter(c => c === `add:${later}`)).toHaveLength(1)
    expect(held.has(later)).toBe(false)
    expect(db.exiles.isPending(target)).toBe(false)
})

test("expiry does not regrant a temporary role whose original deadline passed", async () => {
    const { exile, held } = setup()
    db.joinRoles.schedule(target, original, 10, 20)
    db.exiles.add(target, actor, "old", 30, [original], 1)
    held.delete(original)
    await exile.tasks.find(t => t.name === "exile.expire")!.run()
    expect(held.has(original)).toBe(false)
    expect(db.exiles.pendingRoles(target)).toEqual([])
})

test("a suspended role with a pending restoration keeps its deadline through a failed retry", async () => {
    const { exile, state, held } = setup()
    const { row } = await exile.add(actor, target, "temporary", null)
    state.fail = `add:${original}`
    await exile.remove(actor, target, row.id)
    expect(exile.restrictsRole(target, original)).toBe(true)
    expect(exile.restrictsRole(target, later)).toBe(false)
    db.joinRoles.schedule(target, original, 1, 2)
    state.fail = ""
    await exile.checkRoles()
    expect(exile.restrictsRole(target, original)).toBe(false)
    expect(held.has(original)).toBe(false)
})

test("real registry routes slash add to a modal and saves the submitted case once", async () => {
    const { warns, exile, moderator, held, config } = setup()
    const registry = new CommandRegistry()
    for (const command of [...warns.commands, ...exile.commands]) registry.add(command)
    const common = { user: { id: actor }, guildId: config.bot.guildId }
    let customId = ""
    await registry.handle({ ...common,
        isCommand: () => true, commandType: ApplicationCommandType.ChatInput, commandName: "warn",
        options: { getSubcommand: () => "add", getUser: () => ({ id: target }) },
        guild: { members: { cache: new Map([[actor, moderator]]) } },
        showModal: async (modal: { custom_id: string }) => { customId = modal.custom_id },
    } as unknown as Interaction)
    expect(customId).toStartWith("moderation:warn:")
    const submit = { ...common, customId, isButton: () => false, isStringSelectMenu: () => false,
        isModalSubmit: () => true, fields: { getTextInputValue: (key: string) => key === "duration" ? "15m" : "spam" },
        deferReply: async () => {}, editReply: async () => {}, reply: async () => {},
    } as unknown as Interaction
    await exile.handleInteraction(submit)
    await warns.handleInteraction(submit)
    await warns.handleInteraction(submit)
    const rows = db.warnings.list(target)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ reason: "spam", moderator_id: actor, expires_at: rows[0]!.created_at + 900000 })
    expect(held.has(warning)).toBe(true)
    expect(held.has(original)).toBe(true)
    expect(db.exiles.list(target)).toEqual([])
})
