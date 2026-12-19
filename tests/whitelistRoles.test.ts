import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { Client, GuildMember, PartialGuildMember } from "discord.js"
import { Bot } from "../src/core/bot"
import type { CustosDatabase } from "../src/database/database"
import { migrate } from "../src/database/migrations"
import { ExilesRepository } from "../src/database/repositories/exiles"
import { JoinRolesRepository } from "../src/database/repositories/joinRoles"
import { PersistentRolesRepository } from "../src/database/repositories/persistentRoles"
import { WarningsRepository } from "../src/database/repositories/warnings"
import { WhitelistRepository } from "../src/database/repositories/whitelist"
import { WhitelistRoles } from "../src/modules/whitelist/roles"
import { example } from "./fixtures"

const settings = {
    staffRoles: ["staff"], probationRoleId: "trial", fullRoleId: "full", probationMs: 1000,
    reapplyCooldownMs: 0, applicationChannelId: "apply", reviewChannelId: "review",
    panel: { title: "Whitelist", description: "Apply" }, form: { title: "Apply", fields: [] }
}

let sql: Database
let db: CustosDatabase
beforeEach(() => {
    setSystemTime(10000)
    sql = new Database(":memory:", { strict: true })
    sql.run("PRAGMA foreign_keys = ON")
    migrate(sql, example.bot.guildId)
    db = {
        warnings: new WarningsRepository(sql), whitelist: new WhitelistRepository(sql),
        exiles: new ExilesRepository(sql), joinRoles: new JoinRolesRepository(sql),
        persistentRoles: new PersistentRolesRepository(sql), close: () => sql.close(true),
    }
})
afterEach(() => {
    setSystemTime()
    db.close()
})

function seedDeadline(userId: string, roleId: string, assignedAt: number, dueAt: number) {
    sql.query("INSERT INTO whitelist_legacy_deadlines VALUES (?, ?, ?, ?)").run(userId, roleId, assignedAt, dueAt)
}

function setup(...held: string[]) {
    const store = db.whitelist
    const bot = new Bot(example, db, {} as Client)
    const exiled = {
        add: (id: string, roles: string[] = []) => db.exiles.add(id, "staff", "test", null, roles)!,
        clear: () => {
            for (const id of db.exiles.activeUsers()) db.exiles.end(id, db.exiles.getActive(id)!.id, "staff")
        }
    }
    const restricted = new Set<string>()
    bot.restrictsRole = (_, id) => restricted.has(id)
    const failures = new Set<string>()
    const calls: string[] = []
    const roles = new Map(["staff", "trial", "full"].map(id => [id, { editable: id !== "staff", managed: false }]))
    const cache = new Map<string, GuildMember>()
    const fetched: string[] = []
    const guild = {
        id: example.bot.guildId,
        roles: { fetch: async () => roles },
        members: { cache, fetch: async ({ user, force }: { user: string, force: boolean }) => {
            fetched.push(user)
            if (!user || !force || failures.has("fetch")) throw new Error("fetch")
            if (!cache.has(user)) throw { code: 10007 }
            return cache.get(user)!
        } }
    }
    Object.defineProperty(bot, "guild", { value: guild })
    const ids = new Set(held)
    function change(action: string) {
        calls.push(action)
        if (failures.has(action)) throw new Error(action)
    }
    const member = {
        id: "u", guild, partial: false,
        roles: {
            cache: ids,
            add: async (id: string) => { change(`+${id}`); ids.add(id) },
            remove: async (id: string) => { change(`-${id}`); ids.delete(id) }
        }
    } as unknown as GuildMember
    cache.set(member.id, member)
    const service = new WhitelistRoles(bot, settings)
    return { service, store, bot, member, ids, cache, calls, roles, failures, restricted, exiled, fetched }
}

test("validation precedes migration; only tier roles must be editable", async () => {
    const { service, roles } = setup()
    seedDeadline("u", "trial", 1, 12000)
    roles.get("full")!.editable = false
    await expect(service.init()).rejects.toThrow("full")
    roles.get("full")!.editable = true
    roles.delete("staff")
    await expect(service.init()).rejects.toThrow("staff")
    expect(db.whitelist.legacyDueAt("u", "trial")).toBe(12000)
})

test("legacy probation retains its deadline across repeated startup and updates, independent of other timers", async () => {
    const { service, store, member, ids, calls } = setup("trial")
    seedDeadline("u", "trial", 1, 10500)
    seedDeadline("u", "other", 1, 2)
    await service.init()
    setSystemTime(10499)
    await service.init()
    ids.clear()
    await service.memberUpdated(member, member)
    await service.checkDue()
    expect(calls).toEqual(["+trial"])
    expect(store.members()).toHaveLength(1)
    expect(store.membership("u")?.dueAt).toBe(10500)
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(store.legacyDueAt("u", "other")).toBe(2)
    setSystemTime(10500)
    await Promise.all([service.checkDue(), service.reconcile("u")])
    expect(calls).toEqual(["+trial", "+full", "-trial"])
    expect(store.membership("u")).toMatchObject({ tier: "full", pending: false })
})

test("unverified joins and unrelated updates create no membership or grants", async () => {
    const { service, member, store, calls } = setup("other")
    expect(service.ownsRole("u", "trial")).toBe(true)
    expect(service.ownsRole("u", "full")).toBe(true)
    expect(service.ownsRole("u", "other")).toBe(false)
    await service.memberJoined(member)
    await service.memberUpdated(member, member)
    expect(await service.reconcile("u")).toBe(false)
    expect(store.members()).toEqual([])
    expect(calls).toEqual([])
})

test("a refused legacy import keeps its exact timer until membership exists", async () => {
    const { service, store } = setup("trial")
    seedDeadline("u", "trial", 9000, 10400)
    const enroll = store.enroll.bind(store)
    const attempts: Array<[string, number | null]> = []
    store.enroll = (id, dueAt) => { attempts.push([id, dueAt]); return false }
    await service.init()
    expect(attempts).toEqual([["u", 10400]])
    expect(sql.query("SELECT * FROM whitelist_legacy_deadlines").values()).toEqual([["u", "trial", 9000, 10400]])
    expect(store.membership("u")).toBeNull()
    store.enroll = enroll
    store.enroll("u", null)
    await service.init()
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(store.membership("u")?.tier).toBe("full")
})

test("a current exile snapshot verifies a suspended timer without fetching or granting", async () => {
    const { service, store, exiled, fetched, calls } = setup()
    exiled.add("u", ["trial"])
    seedDeadline("u", "trial", 9000, 10400)
    await service.init()
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(store.membership("u")).toMatchObject({ dueAt: 10400, pausedAt: 10000, pending: true })
    setSystemTime(12000)
    await service.checkDue()
    expect(fetched).toEqual([])
    expect(calls).toEqual([])
    exiled.clear()
    await service.checkDue()
    expect(store.membership("u")).toMatchObject({ dueAt: 12400, pausedAt: null, pending: false })
    expect(calls).toEqual(["+trial"])
})

test("a stale timer never restores a revoked source, even when already overdue", async () => {
    const { service, store, member, calls, fetched } = setup("other")
    seedDeadline("u", "trial", 1, 2)
    await service.init()
    await service.checkDue()
    await service.reconcileAll()
    await service.memberJoined(member)
    expect(store.membership("u")).toBeNull()
    expect(store.legacyDueAt("u", "trial")).toBe(2)
    expect(fetched).toEqual([])
    expect(calls).toEqual([])
})

test("startup uses cached full over an old trial timer and defers uncached members", async () => {
    const { service, store, calls, fetched } = setup("trial", "full")
    store.enroll("uncached", null)
    seedDeadline("u", "trial", 1, 12000)
    await service.init()
    expect(fetched).toEqual([])
    expect(calls).toEqual([])
    expect(store.membership("u")?.tier).toBe("full")
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    await service.reconcileAll()
    expect(fetched).toEqual(["uncached"])
    expect(calls).toEqual(["-trial"])
})

test("only probation deadlines trigger verification, including a zero deadline", async () => {
    const { service, store, cache, member, ids, fetched, calls } = setup()
    cache.clear()
    seedDeadline("u", "trial", 0, 0)
    seedDeadline("v", "other", 0, 0)
    await service.init()
    await service.checkDue()
    expect(fetched).toEqual(["u"])
    expect(store.members()).toEqual([])
    expect(store.legacyDueAt("u", "trial")).toBe(0)
    ids.add("trial")
    await service.memberJoined(member)
    expect(store.membership("u")?.tier).toBe("full")
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(store.legacyDueAt("v", "other")).toBe(0)
    expect(calls).toEqual(["+full", "-trial"])
})

test("uncached legacy lookup retries a failed fetch without losing the original deadline", async () => {
    const { service, store, cache, member, fetched, failures, calls } = setup("trial")
    cache.clear()
    seedDeadline("u", "trial", 1, 12000)
    failures.add("fetch")
    await service.init()
    expect(fetched).toEqual([])
    await service.checkDue()
    expect(fetched).toEqual(["u"])
    expect(store.membership("u")).toBeNull()
    expect(store.legacyDueAt("u", "trial")).toBe(12000)
    failures.clear()
    cache.set("u", member)
    await service.checkDue()
    expect(fetched).toEqual(["u"])
    expect(store.membership("u")?.dueAt).toBe(12000)
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(calls).toEqual([])
})

test("unrelated exile snapshots and restrictions cannot verify a revoked source", async () => {
    const { service, store, exiled, restricted, calls } = setup()
    exiled.add("u", ["other"])
    restricted.add("trial")
    seedDeadline("u", "trial", 1, 12000)
    await service.init()
    expect(store.membership("u")).toBeNull()
    exiled.clear()
    await service.reconcileAll()
    expect(store.membership("u")).toBeNull()
    expect(store.legacyDueAt("u", "trial")).toBe(12000)
    expect(calls).toEqual([])
})

test("an outstanding restoration verifies the source but cannot bypass role restrictions", async () => {
    const { service, store, exiled, restricted, calls } = setup()
    exiled.add("u", ["trial"])
    exiled.clear()
    restricted.add("trial")
    seedDeadline("u", "trial", 1, 12000)
    await service.init()
    await service.checkDue()
    expect(store.membership("u")).toMatchObject({ dueAt: 12000, pending: true })
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(calls).toEqual([])
    db.exiles.restored("u", "trial")
    restricted.clear()
    await service.checkDue()
    expect(calls).toEqual(["+trial"])
})

test("disabled Exile ignores an overdue open case without closing it or trusting its snapshot", async () => {
    const { service, store, calls } = setup()
    const row = db.exiles.add("u", "staff", "test", 10000, ["trial"], 9000)!
    seedDeadline("u", "trial", 1, 12000)
    await service.init()
    expect(store.membership("u")).toBeNull()
    store.enroll("u", null)
    expect(await service.reconcile("u")).toBe(false)
    expect(calls).toEqual(["+full"])
    expect(db.exiles.getActive("u")).toEqual(row)
})

test("external tier assignments during exile cannot create membership on any event path", async () => {
    const { service, store, member, exiled, ids, calls } = setup("full")
    exiled.add("u")
    await service.memberJoined(member)
    await service.reconcileAll()
    ids.clear()
    ids.add("trial")
    await service.memberUpdated(member, member)
    await service.memberLeft(member)
    expect(store.membership("u")).toBeNull()
    exiled.clear()
    ids.clear()
    await service.memberJoined(member)
    expect(calls).toEqual([])
})

test("pending review takes precedence over staff-assigned tiers and former snapshots", async () => {
    const { service, store, member, ids, calls } = setup("full")
    const application = store.submit("u", { answer: "test" }, 0, 0, 0)!
    await service.memberUpdated(member, member)
    await service.reconcileAll()
    ids.clear()
    db.persistentRoles.replace("u", ["full"])
    await service.memberJoined(member)
    ids.add("trial")
    await service.memberLeft(member)
    expect(store.membership("u")).toBeNull()
    expect(calls).toEqual([])
    expect(store.decide(application.id, application.revision, "staff", true, null, 1000)?.status).toBe("approved")
})

test("probation first discovered on departure pauses immediately and preserves the entire term", async () => {
    const { service, store, member, ids, calls } = setup("trial")
    await service.memberLeft(member)
    expect(store.membership("u")).toMatchObject({ pausedAt: 10000, dueAt: 11000 })
    setSystemTime(15000)
    ids.clear()
    await service.memberJoined(member)
    expect(store.membership("u")).toMatchObject({ pausedAt: null, dueAt: 16000 })
    expect(calls).toEqual(["+trial"])
})

test("live probation wins over a stale snapshot and never upgrades early", async () => {
    const { service, store, member, ids } = setup("trial")
    db.persistentRoles.replace("u", ["full"])
    await service.memberJoined(member)
    ids.add("full")
    await service.memberUpdated(member, member)
    expect(store.membership("u")).toMatchObject({ tier: "probation", dueAt: 11000 })
    expect([...ids]).toEqual(["trial"])
})

test("existing full holders are adopted and restored even after a partial departure", async () => {
    const { service, member, store, ids, calls } = setup("full")
    await service.reconcileAll()
    await service.memberLeft({ id: "u", guild: member.guild, partial: true } as PartialGuildMember)
    ids.clear()
    await service.memberJoined(member)
    ids.clear()
    await service.memberUpdated(member, member)
    expect(store.membership("u")?.tier).toBe("full")
    expect(calls).toEqual(["+full", "+full"])
})

test("former full snapshot survives exile on rejoin without consuming unrelated roles", async () => {
    const { service, store, member, exiled, calls } = setup()
    db.persistentRoles.replace("u", ["other", "full"])
    exiled.add("u")
    await service.memberJoined(member)
    expect(store.membership("u")?.tier).toBe("full")
    expect(calls).toEqual([])
    expect(db.persistentRoles.list("u")).toContain("other")
    exiled.clear()
    expect(await service.reconcile("u")).toBe(false)
    expect(calls).toEqual(["+full"])
})

test("a former full snapshot beats a stale timer on rejoin but waits for grant permission", async () => {
    const { service, member, store, calls, restricted } = setup()
    db.persistentRoles.replace("u", ["full", "other"])
    seedDeadline("u", "trial", 1, 12000)
    restricted.add("full")
    await service.init()
    expect(store.membership("u")).toBeNull()
    await service.memberJoined(member)
    expect(store.membership("u")).toMatchObject({ tier: "full", pending: true })
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(calls).toEqual([])
    restricted.clear()
    await service.checkDue()
    expect(calls).toEqual(["+full"])
    expect(db.persistentRoles.list("u")).toContain("other")
})

test("absent unverified timers survive until the source is confirmed on rejoin", async () => {
    const { service, store, cache, member, ids, calls } = setup()
    cache.clear()
    seedDeadline("u", "trial", 9000, 10200)
    await service.init()
    await service.checkDue()
    expect(store.membership("u")).toBeNull()
    expect(store.legacyDueAt("u", "trial")).toBe(10200)
    cache.set("u", member)
    await service.memberJoined(member)
    expect(store.membership("u")).toBeNull()
    ids.add("trial")
    await service.memberUpdated(member, member)
    expect(store.membership("u")?.dueAt).toBe(10200)
    expect(store.legacyDueAt("u", "trial")).toBeNull()
    expect(calls).toEqual([])
})

test("ending exile while absent does not resume probation until rejoin", async () => {
    const { service, store, cache, member, exiled, ids } = setup("trial")
    await service.memberJoined(member)
    exiled.add("u")
    await service.reconcile("u")
    setSystemTime(10500)
    cache.clear()
    await service.memberLeft(member)
    ids.clear()
    exiled.clear()
    await service.reconcileAll()
    expect(store.membership("u")?.pausedAt).toBe(10000)
    setSystemTime(12000)
    cache.set("u", member)
    await service.memberJoined(member)
    expect(store.membership("u")?.dueAt).toBe(13000)
    expect([...ids]).toEqual(["trial"])
})

test("fast retries skip known departures but a sweep recovers a missed rejoin", async () => {
    const { service, store, member, cache, fetched, calls } = setup()
    store.enroll("u", null)
    cache.clear()
    expect(await service.reconcile("u")).toBe(true)
    await service.checkDue()
    expect(fetched).toEqual(["u"])
    cache.set("u", member)
    await service.reconcileAll()
    expect(calls).toEqual(["+full"])
    expect(store.membership("u")?.pending).toBe(false)
})

test("active exile blocks due promotion even when neither tier is explicitly restricted", async () => {
    const { service, store, exiled, calls, fetched } = setup("trial")
    store.enroll("u", 10000)
    exiled.add("u")
    await service.checkDue()
    await service.checkDue()
    expect(fetched).toEqual([])
    expect(store.membership("u")).toMatchObject({ tier: "probation", pausedAt: 10000 })
    expect(calls).toEqual([])
    setSystemTime(10500)
    exiled.clear()
    await service.checkDue()
    expect(fetched).toEqual(["u"])
    expect(calls).toEqual(["+full", "-trial"])
})

test("queued sync sees restrictions under the lock, including after exile has ended", async () => {
    const { service, store, bot, calls, restricted } = setup()
    store.enroll("u", 11000)
    const gate = Promise.withResolvers<void>()
    const lock = bot.withMember("u", async () => { await gate.promise; restricted.add("trial") })
    const pending = service.reconcile("u")
    gate.resolve()
    await lock
    expect(await pending).toBe(true)
    expect(calls).toEqual([])
    restricted.clear()
    await service.checkDue()
    restricted.add("full")
    setSystemTime(11000)
    expect(await service.reconcile("u")).toBe(true)
    expect(calls).toEqual(["+trial"])
    restricted.clear()
    await service.checkDue()
    expect(calls).toEqual(["+trial", "+full", "-trial"])
})

test("transient lookup and partial promotion failures retry only missing changes", async () => {
    const { service, store, failures, ids, calls } = setup("trial", "other")
    store.enroll("u", 10000)
    for (const failure of ["fetch", "+full", "-trial"]) {
        failures.add(failure)
        expect(await service.reconcile("u")).toBe(true)
        expect(store.membership("u")).toMatchObject({ pending: true, pausedAt: null })
        expect(ids.has("trial")).toBe(true)
        failures.clear()
    }
    await service.checkDue()
    expect(calls).toEqual(["+full", "+full", "-trial", "-trial"])
    expect([...ids]).toEqual(["other", "full"])
    expect(store.dueUsers()).toEqual([])
})
