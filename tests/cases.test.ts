import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { openDatabase } from "../src/database/database"
import { migrate } from "../src/database/migrations"
import { ExilesRepository } from "../src/database/repositories/exiles"
import { WarningsRepository } from "../src/database/repositories/warnings"

for (const Repository of [WarningsRepository, ExilesRepository]) {
    test(`${Repository.name}: conditional removal, expiry boundaries and durable work`, () => {
        using db = new Database(":memory:", { strict: true })
        migrate(db, "guild")
        const repo = new Repository(db)
        const row = repo.add("u", "mod", "reason", 20, [], 10)!
        expect(row).toEqual({
            id: 1, user_id: "u", moderator_id: "mod", reason: "reason", created_at: 10,
            expires_at: 20, ended_at: null, ended_by: null, end_reason: null,
        })
        expect(repo.pendingUsers()).toEqual(["u"])
        repo.synced("u")
        expect(repo.end("other", row.id, "actor", 11)).toBeNull()
        expect(repo.end("u", 99, "actor", 11)).toBeNull()
        repo.expire(19)
        expect(repo.pendingUsers()).toEqual([])
        const removed = repo.end("u", row.id, "actor", 19)!
        expect(removed).toEqual({ ...row, ended_by: "actor", ended_at: 19, end_reason: "removed" })
        expect(repo.pendingUsers()).toEqual(["u"])
        expect(repo.hasActive("u")).toBe(false)
        repo.synced("u")
        expect(repo.end("u", row.id, "again", 19)).toBeNull()
        expect(repo.pendingUsers()).toEqual([])

        const due = repo.add("u", "mod", "due", 30, [], 20)!
        repo.add("v", "mod", "overdue", 21, [], 21)
        repo.add("w", "mod", "permanent", null, [], 20)
        for (const user of repo.pendingUsers()) repo.synced(user)
        expect(repo.end("u", due.id, "actor", 30)).toBeNull()
        expect(repo.activeUsers()).toEqual(["u", "v", "w"])
        expect(repo.pendingUsers()).toEqual([])
        repo.expire(30)
        expect(repo.activeUsers()).toEqual(["w"])
        expect(repo.pendingUsers()).toEqual(["u", "v"])
        expect(repo.list("u")).toEqual([{ ...due, ended_at: 30, end_reason: "expired" }, removed])
        expect(repo.list("v")[0]?.ended_at).toBe(21)
        repo.synced("u")
        repo.expire(99)
        expect(repo.pendingUsers()).toEqual(["v"])
        repo.markPending("u")
        repo.markPending("u")
        expect(repo.pendingUsers()).toEqual(["u", "v"])
    })

    test(`${Repository.name}: per-user expiry only queues due cases for that user`, () => {
        using db = new Database(":memory:", { strict: true })
        migrate(db, "guild")
        const repo = new Repository(db)
        repo.add("u", "mod", "due", 10, [], 1)
        repo.add("v", "mod", "also due", 9, [], 1)
        repo.add("w", "mod", "permanent", null, [], 1)
        for (const user of repo.pendingUsers()) repo.synced(user)
        expect(repo.dueUsers(9)).toEqual(["v"])
        expect(repo.dueUsers(10)).toEqual(["u", "v"])
        repo.expireUser("u", 9)
        repo.expireUser("w", 12)
        expect(repo.pendingUsers()).toEqual([])
        repo.expireUser("u", 12)
        expect(repo.list("u")[0]).toMatchObject({ ended_at: 10, ended_by: null, end_reason: "expired" })
        expect(repo.isPending("u")).toBe(true)
        expect(repo.isPending("v")).toBe(false)
        expect(repo.dueUsers(12)).toEqual(["v"])
        repo.synced("u")
        repo.expireUser("u", 15)
        expect(repo.isPending("u")).toBe(false)
        expect(repo.activeUsers()).toEqual(["v", "w"])
    })

    test(`${Repository.name}: failed queue writes roll back add, end and expiry`, () => {
        using db = new Database(":memory:")
        migrate(db, "guild")
        const repo = new Repository(db)
        const row = repo.add("u", "mod", "due", 10, [], 1)!
        repo.synced("u")
        db.run(`CREATE TRIGGER reject_sync BEFORE INSERT ON case_sync BEGIN SELECT RAISE(ABORT, 'queue failed'); END`)
        expect(() => repo.add("v", "mod", "new", null)).toThrow("queue failed")
        expect(() => repo.end("u", row.id, "actor", 9)).toThrow("queue failed")
        expect(() => repo.expireUser("u", 12)).toThrow("queue failed")
        expect(() => repo.expire(10)).toThrow("queue failed")
        expect(repo.list("v")).toEqual([])
        expect(repo.list("u")).toEqual([row])
        expect(repo.pendingUsers()).toEqual([])
    })
}

test("due warnings are grouped by user and expire at their individual deadlines", () => {
    using db = new Database(":memory:")
    migrate(db, "guild")
    const warnings = new WarningsRepository(db)
    for (const deadline of [10, 20, 30, null]) warnings.add("u", "mod", "reason", deadline, [], 1)
    warnings.synced("u")
    expect(warnings.dueUsers(25)).toEqual(["u"])
    warnings.expireUser("u", 25)
    expect(warnings.list("u").map(row => [row.expires_at, row.ended_at])).toEqual([
        [null, null], [30, null], [20, 20], [10, 10],
    ])
    expect(warnings.pendingUsers()).toEqual(["u"])
    expect(warnings.dueUsers(25)).toEqual([])
    expect(warnings.dueUsers(30)).toEqual(["u"])
})

test("unlimited warnings sort open first, then newest with ID ties; queues are independent", () => {
    const db = openDatabase("guild", ":memory:")
    try {
        const { warnings, exiles } = db
        const rows = Array.from({ length: 50 }, (_, i) => warnings.add("u", "mod", String(i), null, ["ignored"], 1)!)
        const latest = warnings.add("u", "mod", "newer", null, [], 2)!
        const ended = warnings.end("u", latest.id, "actor", 3)!
        expect(warnings.list("u")).toEqual([...rows.reverse(), ended])
        expect(warnings.activeUsers()).toEqual(["u"])
        expect(warnings.pendingUsers()).toEqual(["u"])
        expect(exiles.pendingUsers()).toEqual([])
        const exile = exiles.add("u", "mod", "reason", null)!
        expect(exiles.roles(exile.id)).toEqual([])
        warnings.synced("u")
        expect(exiles.pendingUsers()).toEqual(["u"])
        expect(warnings.pendingUsers()).toEqual([])
    } finally {
        db.close()
    }
})

test("restoration acknowledges only matching ended snapshots, never active or other users' roles", () => {
    using db = new Database(":memory:")
    migrate(db, "guild")
    const repo = new ExilesRepository(db)
    const first = repo.add("u", "mod", "one", 2, ["b", "a", "b"], 1)!
    expect(repo.getActive("u")).toEqual(first)
    expect(repo.pendingRoles("u")).toEqual([])
    repo.expire(2)
    expect(repo.getActive("u")).toBeNull()
    expect(repo.pendingRoles("u")).toEqual(["a", "b"])
    for (const user of ["u", "v"]) {
        const row = repo.add(user, "mod", "two", null, ["a"], 3)!
        repo.end(user, row.id, "actor", 4)
    }
    const active = repo.add("u", "mod", "three", null, ["a", "c"], 5)!
    expect(repo.pendingRoles("u")).toEqual(["a", "b"])
    repo.restored("u", "a")
    expect(repo.pendingRoles("u")).toEqual(["b"])
    expect(repo.pendingRoles("v")).toEqual(["a"])
    expect(repo.roles(first.id)).toEqual(["b", "a"])
    repo.end("u", active.id, "actor", 6)
    expect(repo.pendingRoles("u")).toEqual(["a", "b", "c"])
})

test("a failed snapshot rolls back the case, earlier roles and pending sync", () => {
    using db = new Database(":memory:")
    migrate(db, "guild")
    const repo = new ExilesRepository(db)
    db.run(`CREATE TRIGGER reject_role BEFORE INSERT ON exile_roles WHEN NEW.role_id = 'bad'
            BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END`)
    expect(() => repo.add("u", "mod", "reason", null, ["good", "bad"])).toThrow("snapshot failed")
    expect(repo.list("u")).toEqual([])
    expect(repo.roles(1)).toEqual([])
    expect(repo.pendingUsers()).toEqual([])
})
