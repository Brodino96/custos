import { afterEach, beforeEach, expect, test } from "bun:test"
import type { GuildMember, Interaction } from "discord.js"
import example from "../config.example.json"
import type { Bot } from "../src/modules/bot"
import Warns from "../src/modules/warns"
import Exile from "../src/modules/exile"
import { openDatabase } from "../src/database/database"

let db: ReturnType<typeof openDatabase>
beforeEach(() => { db = openDatabase("111111111111111111", ":memory:") })
afterEach(() => db.close())

test("warnings enforce per-user capacity, stable FIFO order and inclusive, non-destructive expiry", () => {
    const warnings = db.warnings
    const user = "999999999999999999"
    const now = 1_750_000_000_123
    expect(warnings.add(user, "mod", 0)).toBeNull()
    const first = warnings.add(user, "mod", 2, now, now + 1, "don't spam")!
    const second = warnings.add(user, "mod", 2, now)!
    expect(first).toMatchObject({ user_id: user, moderator_id: "mod", created_at: now, reason: "don't spam" })
    expect(warnings.add(user, "mod", 2)).toBeNull()
    expect(warnings.add("other", "mod", 1)).not.toBeNull()
    expect(warnings.dueUsers(now)).toEqual([])
    expect(warnings.dueUsers(now + 1)).toEqual([user])
    expect(warnings.list(user)).toEqual([first, second])
    expect(warnings.remove(first.id)).toBe(true)
    expect(warnings.remove(first.id)).toBe(false)
    expect(warnings.dueUsers(now + 2)).toEqual([])
    expect(warnings.clear(user)).toBe(1)
    expect(warnings.list("other")).toHaveLength(1)
})

test("only one active exile; stale readmission cannot end a later exile", () => {
    const exiles = db.exiles
    const first = exiles.add("u", "mod", ["a", "b"], 10, "spam")!
    expect(exiles.add("u", "other", [])).toBeNull()
    expect(exiles.getActive("u")).toEqual(first)
    expect(JSON.parse(first.previous_roles)).toEqual(["a", "b"])
    expect(exiles.end(first.id, "other", 20)).toMatchObject({ ended_by: "other", ended_at: 20, reason: "spam" })
    expect(exiles.getActive("u")).toBeNull()
    const next = exiles.add("u", "mod", [])!
    expect(exiles.end(first.id, "other")).toBeNull()
    expect(exiles.getActive("u")).toEqual(next)
})

async function setup() {
    const config = structuredClone(example)
    config.moderation.warn.roles = ["w1", "w2", "w3"]
    config.moderation.warn.canExpire = false
    config.moderation.warn.ban.enabled = true
    config.moderation.exile.roles = ["e1", "e2"]
    config.moderation.exile.stripRoles = true
    const state = { mod: true, admin: false, fail: "" }
    const calls: string[] = []
    const registered: string[] = []
    const cache = new Map<string, { id: string }>()
    function call(method: string) {
        calls.push(method)
        if (state.fail === method) throw new Error(`Discord ${method} failed`)
    }
    function change(method: string, roles: { id: string } | { id: string }[]): GuildMember {
        call(method)
        if (method === "set") cache.clear()
        for (const role of Array.isArray(roles) ? roles : [roles]) {
            if (method === "remove") cache.delete(role.id)
            else cache.set(role.id, role)
        }
        return member
    }
    const member = {
        id: "target",
        ban: async () => call("ban"),
        roles: {
            cache,
            add: async (role: { id: string }) => change("add", role),
            remove: async (role: { id: string }) => change("remove", role),
            set: async (roles: { id: string }[]) => change("set", roles)
        }
    } as unknown as GuildMember
    const bot = {
        db,
        isModerator: () => state.mod,
        guild: {
            id: "guild",
            commands: { create: async ({ name }: { name: string }) => registered.push(name) },
            roles: { fetch: async (id: string) => ({ id }) },
            members: { fetch: async (id: string) => {
                call(`fetch:${id}`)
                return id === "actor" ? { id, permissions: { has: () => state.admin } } : member
            } }
        }
    } as unknown as Bot
    const warns = new Warns(bot, config)
    const exile = new Exile(bot, config)
    await Promise.all([warns.init(), exile.init()])
    async function command(commandName: string) {
        const replies: string[] = []
        const interaction = {
            commandName, user: { id: "actor" }, targetId: member.id,
            isUserContextMenuCommand: () => true,
            reply: async ({ content }: { content: string }) => replies.push(content)
        } as unknown as Interaction
        await Promise.all([warns.contextInteraction(interaction), exile.contextInteraction(interaction)])
        return replies
    }
    return { warns, command, member, state, cache, calls, registered, config }
}

test("register once per command, ignore unrelated commands and distinguish admins from moderators", async () => {
    const { command, registered, calls, state } = await setup()
    expect(registered.sort()).toEqual(["Add Warn", "Exile add", "Exile info", "Exile remove", "Remove Warn"])
    expect(await command("Other")).toEqual([])
    expect(calls).toEqual([])
    state.mod = false
    expect(await command("Add Warn")).toHaveLength(1)
    expect(calls).toEqual(["fetch:actor"])
    state.admin = true
    await command("Exile add")
    expect(db.exiles.getActive("target")).toBeNull()
    expect(await command("Add Warn")).toEqual(["User warned"])
    expect(db.warnings.list("target")[0]?.moderator_id).toBe("actor")
})

test("failed role writes do not add or remove warnings; removal is oldest first", async () => {
    const { command, state } = await setup()
    state.fail = "add"
    await command("Add Warn")
    expect(db.warnings.list("target")).toEqual([])
    state.fail = "remove"
    await command("Add Warn")
    await command("Add Warn")
    const rows = db.warnings.list("target")
    expect(rows).toHaveLength(2)
    await command("Remove Warn")
    expect(db.warnings.list("target")).toEqual(rows)
    state.fail = ""
    await command("Remove Warn")
    expect(db.warnings.list("target")).toEqual([rows[1]])
})

test("only a successful over-limit ban clears warnings", async () => {
    const { command, state, calls } = await setup()
    for (let i = 0; i < 3; i++) await command("Add Warn")
    expect(calls).not.toContain("ban")
    state.fail = "ban"
    await command("Add Warn")
    expect(calls).toContain("ban")
    expect(db.warnings.list("target")).toHaveLength(3)
    state.fail = ""
    await command("Add Warn")
    expect(db.warnings.list("target")).toEqual([])
})

test("expiry survives fetch and removal failures and retries only the due rows", async () => {
    const { warns, state, cache, config } = await setup()
    config.moderation.warn.canExpire = true
    db.warnings.add("target", "mod", 3, 1, 2)
    db.warnings.add("target", "mod", 3, 2, 3)
    const live = db.warnings.add("target", "mod", 3)!
    for (const id of ["w1", "w2", "w3"]) cache.set(id, { id })
    for (const failure of ["fetch:target", "remove"]) {
        state.fail = failure
        await warns.checkRoles()
        expect(db.warnings.list("target")).toHaveLength(3)
        expect(db.warnings.dueUsers()).toEqual(["target"])
    }
    state.fail = ""
    await warns.checkRoles()
    expect(db.warnings.list("target")).toEqual([live])
    expect(cache.size).toBe(1)
})

test("rejoin applies one distinct role per live warning and skips held roles", async () => {
    const { warns, member, calls, cache, config } = await setup()
    config.moderation.warn.canExpire = true
    db.warnings.add(member.id, "mod", 3, 1, 2)
    db.warnings.add(member.id, "mod", 3)
    db.warnings.add(member.id, "mod", 3)
    await warns.memberJoined(member)
    await warns.memberJoined(member)
    expect(calls).toEqual(["add", "add"])
    expect([...cache.keys()]).toEqual(["w1", "w2"])
})

test("exile retries failed assignment, snapshots once and ends only on successful removal", async () => {
    const { command, state, calls, cache } = await setup()
    cache.set("old", { id: "old" })
    state.fail = "set"
    await command("Exile add")
    expect(db.exiles.getActive("target")).toBeNull()
    state.fail = "remove"
    await command("Exile add")
    await command("Exile add")
    const active = db.exiles.getActive("target")!
    expect(JSON.parse(active.previous_roles)).toEqual(["old"])
    expect(calls.filter(call => call === "set")).toHaveLength(2)
    expect((await command("Exile info"))[0]).toContain(String(Math.floor(active.created_at / 1000)))
    await command("Exile remove")
    expect(db.exiles.getActive("target")).toEqual(active)
    state.fail = ""
    await command("Exile remove")
    expect(db.exiles.getActive("target")).toBeNull()
    expect(cache.size).toBe(0)
})

test("expiry uses milliseconds and a disabled ban never clears capacity", async () => {
    const { command, config, calls } = await setup()
    config.moderation.warn.canExpire = true
    config.moderation.warn.expiresAfter = 2
    config.moderation.warn.ban.enabled = false
    for (let i = 0; i < 4; i++) await command("Add Warn")
    const rows = db.warnings.list("target")
    expect(rows).toHaveLength(3)
    expect(rows[0]!.expires_at).toBe(rows[0]!.created_at + 172_800_000)
    expect(calls).not.toContain("ban")
})

test("non-stripping exile leaves unrelated roles untouched", async () => {
    const { command, config, cache } = await setup()
    config.moderation.exile.stripRoles = false
    cache.set("old", { id: "old" })
    await command("Exile add")
    expect([...cache.keys()]).toEqual(["old", "e1", "e2"])
    await command("Exile remove")
    expect([...cache.keys()]).toEqual(["old"])
})
