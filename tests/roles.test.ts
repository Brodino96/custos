import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Client, GuildMember } from "discord.js"
import { example } from "./fixtures"
import { openDatabase } from "../src/database/database"
import { Bot } from "../src/core/bot"
import JoinRoles from "../src/modules/joinRoles"
import PersistentRoles from "../src/modules/persistentRoles"

let db: ReturnType<typeof openDatabase>
beforeEach(() => { db = openDatabase(example.bot.guildId, ":memory:") })
afterEach(() => db.close())

test("joinRoles: duplicate events do not extend timers; completion cannot erase a re-grant", () => {
    const repo = db.joinRoles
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
    bot.restrictsRole = (_, id) => restricted.has(id)
    bot.ownsRole = (user, id) => id === config.moderation.warn.roleId || pending.has(id) || restricted.has(id)
        || join.ownsRole(user, id)
    return {
        bot, restricted, pending, calls, failures, cache, member, config, join,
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

test("equal-count swaps cancel lost join roles only in the configured guild", async () => {
    const { join, member } = setup("second")
    const before = setup("old").member
    db.joinRoles.schedule("u", "old", 1, 2)
    await join.memberUpdated(before, { ...member, guild: { id: "elsewhere" } } as unknown as GuildMember)
    expect(db.joinRoles.get("u", "old")).not.toBeNull()
    await join.memberUpdated(before, member)
    expect(db.joinRoles.get("u", "old")).toBeNull()
    expect(db.joinRoles.get("u", "second")).toBeNull()
})

test("join expiry runs at startup and converts fractional hours to milliseconds", async () => {
    const { join, config, calls } = setup("temp")
    config.checkInterval = 0.25
    db.joinRoles.schedule("u", "temp", 1, 2)
    const tasks = join.tasks
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ name: "joinRoles.checkRoles", intervalMs: 900_000, runOnStart: true })
    await tasks[0]!.run()
    expect(calls).toEqual(["fetch", "-temp"])
})

test("join expiry clears missing roles and skips timers replaced during fetch", async () => {
    const { join, calls, cache } = setup()
    db.joinRoles.schedule("u", "temp", 1, 2)
    await join.checkRoles(2)
    expect(db.joinRoles.due(2)).toEqual([])
    cache.set("temp", { id: "temp", managed: false })
    db.joinRoles.schedule("u", "temp", 3, 4)
    const pending = join.checkRoles(4)
    db.joinRoles.cancel("u", "temp")
    db.joinRoles.schedule("u", "temp", 5, 6)
    await pending
    expect(calls).toEqual(["fetch", "fetch"])
    expect(db.joinRoles.get("u", "temp")?.dueAt).toBe(6)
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

test("fallback snapshots respect permanent joins, other owners and restrictions", async () => {
    const { member, persistent, join, pending, restricted, cache, config } = setup(
        "temp", "warn", "pending", "blocked", "other",
    )
    config.joinRoles.expires = false
    pending.add("pending")
    restricted.add("blocked")
    expect(join.ownsRole("u", "temp")).toBe(true)
    await persistent.memberLeft(member)
    pending.clear()
    restricted.clear()
    cache.clear()
    await persistent.memberJoined(member)
    expect([...cache.keys()]).toEqual(["other"])
})

test("queued grants observe restrictions at execution and cannot turn skipped roles into retry claims", async () => {
    const { bot, member, join, persistent, restricted, cache, failures, calls } = setup()
    db.persistentRoles.replace("u", ["blocked", "ok"])
    failures.add("+ok")
    const release = Promise.withResolvers<void>()
    const moderation = bot.withMember("u", async () => {
        await release.promise
        for (const id of ["temp", "blocked"]) restricted.add(id)
    })
    const grants = [join.memberJoined(member), persistent.memberJoined(member)]
    await Promise.resolve()
    expect(calls).toEqual([])
    release.resolve()
    await Promise.all([moderation, ...grants])
    expect(db.joinRoles.get("u", "temp")).toBeNull()
    expect(db.persistentRoles.list("u")).toEqual(["ok"])
    restricted.clear()
    failures.clear()
    await persistent.memberJoined(member)
    expect([...cache.keys()]).toEqual(["second", "ok"])
})

test("restricted removals, departure and regrant preserve the original join deadline", async () => {
    const { member, join, restricted, calls, cache } = setup()
    const before = setup("temp").member
    db.joinRoles.schedule("u", "temp", 1, 2)
    restricted.add("temp")
    restricted.add("second")
    await join.memberUpdated(before, member)
    await join.memberLeft(member)
    await join.checkRoles(2)
    await join.memberJoined(member)
    expect(calls).toEqual([])
    restricted.clear()
    cache.set("temp", { id: "temp", managed: false })
    await join.memberUpdated(setup().member, member)
    expect(db.joinRoles.get("u", "temp")?.dueAt).toBe(2)
    await join.checkRoles(2)
    expect(calls).toEqual(["fetch", "-temp"])
    expect(db.joinRoles.get("u", "temp")).toBeNull()
})
