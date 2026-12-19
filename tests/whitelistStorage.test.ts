import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "../src/database/database"
import { migrate } from "../src/database/migrations"
import { WhitelistRepository } from "../src/database/repositories/whitelist"

function withDatabase(run: (path: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "custos-whitelist-"))
    try {
        run(join(root, "custos.sqlite"))
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

test("edits retain FIFO and answer history; denial cooldown starts at decision", () => {
    using db = new Database(":memory:", { strict: true })
    migrate(db, "guild")
    const w = new WhitelistRepository(db)
    expect(w.oldest()).toBeNull()
    expect(w.latest("u")).toBeNull()
    expect(w.submit("u", {}, 0, 1, 10, 1)).toBeNull()
    const first = w.submit("u", { q: "one" }, 0, 0, 10, 1)!
    const next = w.submit("v", {}, 0, 0, 10, 1)!
    const edit = w.submit("u", { q: "two" }, first.id, 1, 10, 5)!
    expect(edit).toEqual({
        id: first.id, revision: 2, userId: "u", answers: { q: "two" }, status: "pending",
        submittedAt: 1, updatedAt: 5, decidedAt: null, reviewerId: null, reason: null,
    })
    expect(w.count()).toBe(2)
    expect(w.oldest()).toEqual(edit)
    expect(w.decide(next.id, 1, "mod", true, null, 10, 6)).toBeNull()
    expect(w.decide(first.id, 2, "u", true, null, 10, 6)).toBeNull()
    for (const reason of [null, "  "]) expect(w.decide(first.id, 2, "mod", false, reason, 10, 6)).toBeNull()
    const denied = w.decide(first.id, 2, "mod", false, "incomplete", 10, 20)
    expect(denied).toEqual({ ...edit, status: "denied", reviewerId: "mod", reason: "incomplete", decidedAt: 20, updatedAt: 20 })
    expect(w.membership("u")).toBeNull()
    expect(w.count()).toBe(1)
    expect(w.submit("u", {}, first.id, 2, 10, 29)).toBeNull()
    expect(w.submit("u", {}, 0, 0, 10, 30)).toBeNull()
    expect(w.submit("u", {}, first.id, 1, 10, 30)).toBeNull()
    const again = w.submit("u", {}, first.id, 2, 10, 30)!
    expect(again.id).toBeGreaterThan(next.id)
    expect(again).toMatchObject({ revision: 1, status: "pending", submittedAt: 30, reason: null })
    expect(w.oldest()).toEqual(next)
    expect(db.query(`SELECT revision, json_extract(answers, '$.q'), created_at FROM whitelist_revisions
        WHERE application_id = ? ORDER BY revision`).values(first.id)).toEqual([[1, "one", 1], [2, "two", 5]])
})

test("two connections racing on the same snapshots cannot overwrite edits or decide twice", () => {
    withDatabase(path => {
        const first = openDatabase("guild", path)
        try {
            const second = openDatabase("guild", path)
            try {
                const a = first.whitelist, b = second.whitelist
                expect(b.latest("u")).toBeNull()
                const { id } = a.submit("u", {}, 0, 0, 0, 1)!
                expect(b.submit("u", {}, 0, 0, 0, 2)).toBeNull()
                const stale = b.oldest()!
                const edited = a.submit("u", { q: "changed" }, id, 1, 0, 3)!
                expect(b.submit("u", {}, stale.id, stale.revision, 0, 4)).toBeNull()
                expect(b.decide(id, stale.revision, "mod", true, null, 10, 4)).toBeNull()
                expect(b.oldest()).toEqual(edited)
                const approved = b.decide(id, 2, "mod", true, null, 10, 5)
                expect(approved).toEqual({ ...edited, status: "approved", reviewerId: "mod", updatedAt: 5, decidedAt: 5 })
                expect(a.decide(id, 2, "other", false, "late", 10, 6)).toBeNull()
                expect(a.submit("u", {}, id, 2, 0, 6)).toBeNull()
                expect(a.latest("u")).toEqual(approved)
                expect(a.count()).toBe(0)
                expect(a.members()).toEqual([{ userId: "u", tier: "probation", dueAt: 15, pausedAt: null, pending: true }])
                const imported = a.submit("v", {}, 0, 0, 0, 7)!
                expect(b.enroll("v", null)).toBe(false)
                expect(a.oldest()).toEqual(imported)
                expect(a.decide(imported.id, 1, "mod", true, null, 10, 8)?.status).toBe("approved")
                expect(a.submit("v", {}, imported.id, 1, 0, 8)).toBeNull()
                expect(a.oldest()).toBeNull()
            } finally {
                second.close()
            }
        } finally {
            first.close()
        }
    })
})

test("failed membership insertion rolls back the review", () => {
    using db = new Database(":memory:")
    migrate(db, "guild")
    const w = new WhitelistRepository(db)
    const entry = w.submit("u", {}, 0, 0, 0)!
    db.run(`CREATE TRIGGER reject_member BEFORE INSERT ON whitelist_memberships
        BEGIN SELECT RAISE(ABORT, 'blocked'); END;`)
    expect(() => w.decide(entry.id, 1, "mod", true, null, 1)).toThrow("blocked")
    expect(w.oldest()).toEqual(entry)
    expect(w.members()).toEqual([])
})

test("paused probation, pending sync and message replacements survive restart", () => {
    withDatabase(path => {
        const first = openDatabase("guild", path)
        try {
            const w = first.whitelist
            expect(w.message("review")).toBeNull()
            w.saveMessage("review", "channel", "old")
            w.saveMessage("application", "a", "1")
            w.saveMessage("review", "b", "2")
            expect(w.enroll("u", 100)).toBe(true)
            expect(w.enroll("u", null)).toBe(false)
            expect(w.enroll("v", null)).toBe(true)
            w.synced("v")
            w.pause("v", 10)
            w.pause("u", 20)
            w.pause("u", 40)
            expect(w.dueUsers(50)).toEqual(["u"])
        } finally {
            first.close()
        }
        const reopened = openDatabase("guild", path)
        try {
            const w = reopened.whitelist
            expect(w.message("application")).toEqual({ channelId: "a", messageId: "1" })
            expect(w.message("review")).toEqual({ channelId: "b", messageId: "2" })
            expect(w.members()).toEqual([
                { userId: "u", tier: "probation", dueAt: 100, pausedAt: 20, pending: true },
                { userId: "v", tier: "full", dueAt: null, pausedAt: null, pending: false },
            ])
            w.synced("u")
            expect(w.dueUsers(200)).toEqual([])
            expect(w.promote("u", 200)).toBe(false)
            w.resume("u", 200)
            w.resume("u", 210)
            expect(w.membership("u")?.dueAt).toBe(280)
            expect(w.promote("u", 279)).toBe(false)
            expect(w.dueUsers(279)).toEqual([])
            expect(w.dueUsers(280)).toEqual(["u"])
            expect(w.promote("u", 280)).toBe(true)
            expect(w.promote("u", 281)).toBe(false)
            expect(w.membership("u")).toEqual({ userId: "u", tier: "full", dueAt: null, pausedAt: null, pending: true })
            w.markPending("v")
            expect(w.dueUsers(300)).toEqual(["u", "v"])
            w.synced("u")
            w.synced("v")
            expect(w.dueUsers(300)).toEqual([])
        } finally {
            reopened.close()
        }
    })
})
