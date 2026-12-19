import { afterEach, beforeEach, expect, test } from "bun:test"
import { ApplicationCommandType, type ChatInputCommandInteraction, type Client, type GuildMember } from "discord.js"
import { example } from "./fixtures"
import { openDatabase } from "../src/database/database"
import { Bot } from "../src/core/bot"
import { createTranslator } from "../src/localization"
import JoinRoles from "../src/modules/joinRoles"
import SwitchingRoles from "../src/modules/switchingRoles"
import PersistentRoles from "../src/modules/persistentRoles"

let db: ReturnType<typeof openDatabase>
beforeEach(() => { db = openDatabase(example.bot.guildId, ":memory:") })
afterEach(() => db.close())

for (const name of ["joinRoles", "switchingRoles"] as const) {
    test(`${name}: duplicate events do not extend timers; completion cannot erase a re-grant`, () => {
        const repo = db[name]
        const user = "999999999999999999"
        const now = 1_800_000_000_123
        expect(repo.schedule(user, "a", now, now + 1)).toBe(true)
        expect(repo.schedule(user, "a", now + 1, now + 2)).toBe(false)
        repo.schedule(user, "b", now, now + 2)
        repo.schedule("other", "a", now, now + 2)
        expect(repo.due(now)).toEqual([])
        const timer = { userId: user, roleId: "a", assignedAt: now, dueAt: now + 1 }
        expect(repo.due(now + 1)).toEqual([timer])
        expect(repo.get(user, "a")).toEqual(timer)
        repo.cancel(user, "a")
        repo.schedule(user, "a", now + 2, now + 3)
        repo.complete(timer)
        expect(repo.get(user, "a")?.dueAt).toBe(now + 3)
        repo.cancelUser(user)
        expect(repo.due(now + 3).map(row => row.userId)).toEqual(["other"])
    })
}

test("snapshot replacement is distinct, atomic and allows an empty snapshot", () => {
    const repo = db.persistentRoles
    repo.replace("u", ["a", "a", "b"])
    repo.replace("other", ["x"])
    expect(repo.list("u")).toEqual(["a", "b"])
    expect(() => repo.replace("u", ["c", null as unknown as string])).toThrow()
    expect(repo.list("u")).toEqual(["a", "b"])
    repo.replace("u", [])
    expect(repo.list("u")).toEqual([])
    expect(repo.list("other")).toEqual(["x"])
})

function setup(...held: string[]) {
    const config = structuredClone(example)
    config.persistentRoles.enabled = true
    config.joinRoles.roles = ["temp", "temp", "second"]
    config.moderation.warn.roleId = "warn"
    Object.assign(config.switchingRoles.roles, { old: ["a", "a", "b"], next: ["c"] })
    config.switchingRoles.temp = { first: "old", second: "a" }
    const failures = new Set<string>()
    const calls: string[] = []
    const cache = new Map(held.map(id => [id, { id, managed: id === "managed" }]))
    function call(action: string) {
        calls.push(action)
        if (failures.has(action)) throw new Error(action)
    }
    const guild = {
        id: config.bot.guildId,
        members: { fetch: async ({ user, force }: { user: string, force: boolean }): Promise<GuildMember> => {
            if (!force || user !== "u") throw new Error("Expected a fresh member fetch")
            call("fetch")
            return member
        } },
        roles: { fetch: async (id: string) => {
            call(`fetch:${id}`)
            return { id, managed: id === "managed" }
        } }
    }
    const member = {
        id: "u", guild,
        roles: {
            cache,
            add: async (id: string) => {
                if (typeof id !== "string") throw new Error("Expected one role ID")
                call(`+${id}`)
                cache.set(id, { id, managed: false })
            },
            remove: async (id: string) => {
                if (typeof id !== "string") throw new Error("Expected one role ID")
                call(`-${id}`)
                cache.delete(id)
            }
        }
    } as unknown as GuildMember
    const restricted = new Set<string>()
    const pending = new Set<string>()
    const bot = new Bot(config, db, {} as Client)
    Object.defineProperty(bot, "guild", { value: guild })
    const join = new JoinRoles(bot, config)
    const switching = new SwitchingRoles(bot, config)
    bot.restrictsRole = (_, id) => restricted.has(id)
    bot.ownsRole = (user, id) => id === config.moderation.warn.roleId || pending.has(id) || restricted.has(id)
        || join.ownsRole(user, id) || switching.ownsRole(user, id)
    const execute = switching.commands[0]!.execute as (interaction: ChatInputCommandInteraction) => Promise<string>
    const updateRole = (guildId = guild.id, id = member.id) => execute({ guildId, user: { id } } as ChatInputCommandInteraction)
    return {
        bot, restricted, pending, calls, failures, cache, member, config, updateRole, switching, join,
        persistent: new PersistentRoles(bot, config)
    }
}

test("join tracks only successful temporary grants and retries failed grants independently", async () => {
    const { join, member, calls, failures, config } = setup()
    failures.add("+temp")
    await join.memberJoined(member)
    expect(db.joinRoles.get("u", "temp")).toBeNull()
    const second = db.joinRoles.get("u", "second")!
    expect(second.dueAt - second.assignedAt).toBe(config.joinRoles.duration * 86_400_000)
    failures.clear()
    await join.memberJoined(member)
    expect(calls).toEqual(["+temp", "+second", "+temp"])
    expect(db.joinRoles.get("u", "second")).toEqual(second)
    await join.memberLeft(member)
    expect(db.joinRoles.due(Number.MAX_SAFE_INTEGER)).toEqual([])
})

test("permanent joins never create expiry work", async () => {
    const { join, member, config, calls } = setup()
    config.joinRoles.expires = false
    await join.memberJoined(member)
    expect(calls).toEqual(["+temp", "+second"])
    expect(db.joinRoles.due(Number.MAX_SAFE_INTEGER)).toEqual([])
})

test("expiry isolates failed removes, retains fetch failures and leaves future grants alone", async () => {
    const { join, failures, cache } = setup("a", "b", "future", "unrelated")
    for (const id of ["a", "b", "future"]) db.joinRoles.schedule("u", id, 0, id === "future" ? 3 : 2)
    failures.add("-a")
    await join.checkRoles(2)
    expect(db.joinRoles.due(2).map(row => row.roleId)).toEqual(["a"])
    failures.clear()
    failures.add("fetch")
    await join.checkRoles(2)
    expect(db.joinRoles.due(2)).toHaveLength(1)
    failures.clear()
    await join.checkRoles(2)
    expect(db.joinRoles.due(2)).toEqual([])
    expect([...cache.keys()]).toEqual(["future", "unrelated"])
})

test("equal-count swaps cancel lost roles, ignore other guilds and do not extend duplicate events", async () => {
    const { join, switching, member, config } = setup("next")
    const before = setup("old").member
    async function update(after: GuildMember) {
        await join.memberUpdated(before, after)
        await switching.memberUpdated(before, after)
    }
    db.switchingRoles.schedule("u", "old", 1, 2)
    db.joinRoles.schedule("u", "old", 1, 2)
    await update({ ...member, guild: { id: "elsewhere" } } as unknown as GuildMember)
    expect(db.joinRoles.get("u", "old")).not.toBeNull()
    expect(db.switchingRoles.get("u", "old")).not.toBeNull()
    expect(db.switchingRoles.get("u", "next")).toBeNull()
    await update(member)
    expect(db.joinRoles.get("u", "old")).toBeNull()
    expect(db.switchingRoles.get("u", "old")).toBeNull()
    const timer = db.switchingRoles.get("u", "next")!
    expect(timer.dueAt - timer.assignedAt).toBe(config.switchingRoles.duration * 86_400_000)
    await update(member)
    expect(db.switchingRoles.get("u", "next")).toEqual(timer)
    await switching.memberLeft(member)
    expect(db.switchingRoles.get("u", "next")).toBeNull()
})

test("timed role tasks run at startup and convert fractional hours to milliseconds", async () => {
    const { join, switching, config, calls } = setup("temp", "old")
    config.checkInterval = 0.25
    db.joinRoles.schedule("u", "temp", 1, 2)
    db.switchingRoles.schedule("u", "old", 1, 2)
    const tasks = [...join.tasks, ...switching.tasks]
    expect(tasks).toHaveLength(2)
    expect(new Set(tasks.map(task => task.name)).size).toBe(2)
    for (const task of tasks) {
        expect(task.intervalMs).toBe(900_000)
        expect(task.runOnStart).toBe(true)
        await task.run()
    }
    expect(calls).toEqual(["fetch", "-temp", "fetch", "+a", "+b", "-old"])
})

test("updaterole translates its description and replies, falling back to English for missing keys", async () => {
    const { bot, config, member } = setup("old")
    const t = createTranslator("it", { switching: {
        description: "Controlla il tuo ruolo temporaneo.", noTimer: "Nessun timer attivo.", updated: "Ruolo aggiornato!",
    } })
    Object.defineProperty(bot, "t", { value: t })
    const command = new SwitchingRoles(bot, config).commands[0]!
    expect(command.data).toMatchObject({ name: "updaterole", description: "Controlla il tuo ruolo temporaneo." })
    const execute = command.execute as (interaction: ChatInputCommandInteraction) => Promise<string>
    const request = (guildId: string) => execute({ guildId, user: { id: member.id } } as ChatInputCommandInteraction)
    expect(await request("elsewhere")).toBe("This command is not available here.")
    expect(await request(config.bot.guildId)).toBe("Nessun timer attivo.")
    db.switchingRoles.schedule(member.id, "old", 1, 2)
    expect(await request(config.bot.guildId)).toBe("Ruolo aggiornato!")
})

test("updaterole accepts 100-character descriptions but replaces oversized translations", () => {
    for (const length of [100, 101]) {
        const { bot, config } = setup()
        const description = "a".repeat(length)
        Object.defineProperty(bot, "t", { value: createTranslator("it", { switching: { description } }) })
        expect(new SwitchingRoles(bot, config).commands[0]!.data).toMatchObject({
            description: length === 100 ? description : "Check whether your timed role is ready to switch.",
        })
    }
})

test("updaterole requires the caller's own due timer and a matching configured pair", async () => {
    const { switching, config, updateRole, calls } = setup("old")
    expect(switching.commands[0]!.data).toMatchObject({ type: ApplicationCommandType.ChatInput, name: "updaterole" })
    db.switchingRoles.schedule("other", "old", 1, 2)
    db.switchingRoles.schedule("u", "next", 1, 2)
    expect(await updateRole()).toMatch(/no active timer/i)
    db.switchingRoles.schedule("u", "old", 1, Number.MAX_SAFE_INTEGER)
    expect(await updateRole()).toMatch(/not ready/i)
    db.switchingRoles.cancel("u", "old")
    db.switchingRoles.schedule("u", "old", 1, 2)
    await updateRole("elsewhere")
    config.switchingRoles.temp.second = "unmapped"
    expect(await updateRole()).toMatch(/not configured/i)
    expect(calls).toEqual([])
    expect(db.switchingRoles.get("u", "old")).not.toBeNull()
})

test("updaterole rechecks the source and rejects timers replaced during fetch", async () => {
    const { updateRole, calls, cache } = setup()
    db.switchingRoles.schedule("u", "old", 1, 2)
    await updateRole()
    expect(db.switchingRoles.get("u", "old")).toBeNull()
    cache.set("old", { id: "old", managed: false })
    db.switchingRoles.schedule("u", "old", 3, 4)
    const pending = updateRole()
    db.switchingRoles.cancel("u", "old")
    db.switchingRoles.schedule("u", "old", 5, 6)
    await pending
    expect(calls).toEqual(["fetch", "fetch"])
    expect(db.switchingRoles.get("u", "old")?.dueAt).toBe(6)
})

test("updaterole propagates errors to the registry and shares retry and exclusion with ticks", async () => {
    const { switching, updateRole, failures, calls, cache } = setup("old")
    db.switchingRoles.schedule("u", "old", 1, 2)
    failures.add("+b")
    await expect(updateRole()).rejects.toThrow("+b")
    expect(cache.has("old")).toBe(true)
    expect(db.switchingRoles.get("u", "old")).not.toBeNull()
    failures.clear()
    const [result] = await Promise.all([updateRole(), switching.tasks[0]!.run(), updateRole()])
    expect(result).toBe("Role updated!")
    expect(calls).toEqual(["fetch", "+a", "+b", "fetch", "+b", "-old"])
    expect(db.switchingRoles.get("u", "old")).toBeNull()
})

test("partial switches retry safely, without stripping the source or replaying successful grants", async () => {
    const { switching, calls, failures, cache } = setup("old", "unrelated")
    db.switchingRoles.schedule("u", "old", 1, 2)
    failures.add("+b")
    await switching.checkRoles(2)
    expect(cache.has("old")).toBe(true)
    expect(db.switchingRoles.due(2)).toHaveLength(1)
    failures.clear()
    failures.add("-old")
    await switching.checkRoles(2)
    expect(db.switchingRoles.due(2)).toHaveLength(1)
    failures.clear()
    await switching.checkRoles(2)
    expect(calls).toEqual(["fetch", "+a", "+b", "fetch", "+b", "-old", "fetch", "-old"])
    expect([...cache.keys()]).toEqual(["unrelated", "a", "b"])
    expect(db.switchingRoles.due(2)).toEqual([])
})

test("a missing source or a cancellation during fetch never grants replacements", async () => {
    const { switching, calls, cache } = setup()
    db.switchingRoles.schedule("u", "old", 1, 2)
    await switching.checkRoles(2)
    expect(db.switchingRoles.due(2)).toEqual([])
    cache.set("old", { id: "old", managed: false })
    db.switchingRoles.schedule("u", "old", 3, 4)
    const pending = switching.checkRoles(4)
    db.switchingRoles.cancel("u", "old")
    db.switchingRoles.schedule("u", "old", 5, 6)
    await pending
    expect(calls).toEqual(["fetch", "fetch"])
    expect(db.switchingRoles.get("u", "old")?.dueAt).toBe(6)
})

test("losing the source during a grant stops that switch but not other due work", async () => {
    const { switching, cache, calls } = setup("old", "next")
    db.switchingRoles.schedule("u", "old", 0, 1)
    db.switchingRoles.schedule("u", "next", 0, 2)
    const pending = switching.checkRoles(2)
    // The fetch continuation starts the first grant before this microtask runs.
    await Promise.resolve()
    cache.delete("old")
    db.switchingRoles.cancel("u", "old")
    await pending
    expect(calls).toEqual(["fetch", "+a", "fetch", "+c", "-next"])
    expect(db.switchingRoles.due(2)).toEqual([])
})

test("snapshots exclude temporary, managed, warning and everyone roles; partial departures cannot clear them", async () => {
    const { persistent, member, cache } = setup(example.bot.guildId, "warn", "temp", "managed", "keep")
    await persistent.memberLeft(member)
    expect(db.persistentRoles.list("u")).toEqual(["keep"])
    cache.clear()
    await persistent.memberLeft({ ...member, partial: true } as unknown as GuildMember)
    expect(db.persistentRoles.list("u")).toEqual(["keep"])
    await persistent.memberLeft(member)
    expect(db.persistentRoles.list("u")).toEqual([])
})

test("failed role fetches and adds preserve the snapshot without resurrecting temporary roles", async () => {
    const { persistent, member, calls, failures } = setup()
    const snapshot = ["a", "b", "c", "temp", "warn"]
    db.persistentRoles.replace("u", snapshot)
    failures.add("fetch:a")
    failures.add("+b")
    await persistent.memberJoined(member)
    expect(db.persistentRoles.list("u")).toEqual(snapshot)
    expect(calls).toEqual(["fetch:a", "fetch:b", "+b", "fetch:c", "+c"])
    failures.clear()
    calls.length = 0
    await persistent.memberJoined(member)
    expect(calls).toEqual(["fetch:a", "+a", "fetch:b", "+b"])
    expect(db.persistentRoles.list("u")).toEqual([])
})

test("fallback snapshots respect owners, including permanent joins, but not inactive mappings or completed targets", async () => {
    const { member, persistent, switching, join, pending, restricted, cache, config } = setup(
        "temp", "old", "next", "a", "warn", "pending", "blocked", "other",
    )
    config.joinRoles.expires = false
    db.switchingRoles.schedule("u", "old", 1, 2)
    pending.add("pending")
    restricted.add("blocked")
    expect(join.ownsRole("u", "temp")).toBe(true)
    expect(switching.ownsRole("u", "old")).toBe(true)
    expect(switching.ownsRole("v", "old")).toBe(false)
    await persistent.memberLeft(member)
    await switching.memberLeft(member)
    cache.clear()
    await persistent.memberJoined(member)
    expect([...cache.keys()].sort()).toEqual(["a", "next", "other"])
    expect(switching.ownsRole("u", "old")).toBe(false)
})

test("queued grants observe restrictions at execution and cannot turn skipped roles into retry claims", async () => {
    const { bot, member, join, persistent, switching, restricted, cache, failures, calls } = setup()
    db.persistentRoles.replace("u", ["blocked", "ok"])
    failures.add("+ok")
    const release = Promise.withResolvers<void>()
    const moderation = bot.withMember("u", async () => {
        await release.promise
        for (const id of ["temp", "blocked", "old"]) restricted.add(id)
    })
    const grants = [join.memberJoined(member), persistent.memberJoined(member), switching.memberUpdated(member, setup("old").member)]
    await Promise.resolve()
    expect(calls).toEqual([])
    release.resolve()
    await Promise.all([moderation, ...grants])
    expect(db.joinRoles.get("u", "temp")).toBeNull()
    expect(db.switchingRoles.get("u", "old")).toBeNull()
    expect(db.persistentRoles.list("u")).toEqual(["ok"])
    restricted.clear()
    failures.clear()
    await persistent.memberJoined(member)
    expect([...cache.keys()]).toEqual(["second", "ok"])
})

test("restricted removals, departure and regrant preserve original deadlines without bypassing the source", async () => {
    const { member, join, switching, restricted, updateRole, calls, cache } = setup()
    const before = setup("temp", "old").member
    db.joinRoles.schedule("u", "temp", 1, 2)
    db.switchingRoles.schedule("u", "old", 1, 2)
    restricted.add("temp")
    restricted.add("old")
    restricted.add("second")
    for (const module of [join, switching]) {
        await module.memberUpdated(before, member)
        await module.memberLeft(member)
        await module.checkRoles(2)
    }
    await join.memberJoined(member)
    expect(await updateRole()).not.toBe("Role updated!")
    expect(calls).toEqual([])
    restricted.clear()
    cache.set("old", { id: "old", managed: false })
    cache.set("temp", { id: "temp", managed: false })
    await switching.memberUpdated(setup().member, member)
    expect(db.switchingRoles.get("u", "old")?.dueAt).toBe(2)
    expect(db.joinRoles.get("u", "temp")?.dueAt).toBe(2)
    await join.checkRoles(2)
    await switching.checkRoles(2)
    expect([...cache.keys()]).toEqual(["a", "b"])
})

test("a blocked destination pauses the whole switch under the same member lock for command and tick", async () => {
    const { member, bot, updateRole, switching, restricted, calls, cache } = setup("old")
    db.switchingRoles.schedule(member.id, "old", 1, 2)
    const release = Promise.withResolvers<void>()
    const moderation = bot.withMember(member.id, async () => { await release.promise; restricted.add("b") })
    const command = updateRole()
    const tick = switching.checkRoles(2)
    await Promise.resolve()
    expect(calls).toEqual([])
    release.resolve()
    await Promise.all([moderation, tick])
    expect(await command).not.toBe("Role updated!")
    expect([...cache.keys()]).toEqual(["old"])
    expect(db.switchingRoles.due(2).map(timer => timer.roleId)).toEqual(["old"])
    restricted.clear()
    await switching.checkRoles(2)
    expect([...cache.keys()]).toEqual(["a", "b"])
})
