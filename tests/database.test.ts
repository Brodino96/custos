import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import example from "../config.example.json"
import { openDatabase } from "../src/database/database"
import { migrate } from "../src/database/migrations"
import initial from "../src/database/migrations/001_initial"
import cases from "../src/database/migrations/002_cases"
import whitelist from "../src/database/migrations/003_whitelist"
import { ExilesRepository } from "../src/database/repositories/exiles"
import { WarningsRepository } from "../src/database/repositories/warnings"
import { PersistentRolesRepository } from "../src/database/repositories/persistentRoles"

test("failed schema creation rolls back DDL and version, future versions fail closed", () => {
    using db = new Database(":memory:")
    db.run("CREATE TABLE switching_roles (legacy TEXT)")
    expect(() => migrate(db, "guild")).toThrow()
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 })
    expect(db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "switching_roles" }])
    db.run("PRAGMA user_version = 9999")
    expect(() => migrate(db, "guild")).toThrow("Unsupported")
})

test("v1 upgrade rolls back on guild mismatch and preserves deadlines without grants", () => {
    using db = new Database(":memory:", { strict: true })
    db.run(initial)
    db.run(`
        PRAGMA user_version = 1;
        INSERT INTO metadata VALUES ('guild_id', 'guild');
        INSERT INTO warnings VALUES (42, 'u', 'mod', NULL, 1, 2);
        INSERT INTO exiles VALUES (42, 'u', 'mod', NULL, 1, 2, NULL, NULL, '["admin"]');
        INSERT INTO exiles VALUES (43, 'u', 'mod', 'old', 0, NULL, 1, 'other', '["owner"]');
        INSERT INTO exiles VALUES (44, 'permanent', 'mod', NULL, 1, NULL, NULL, NULL, '["admin"]');
        INSERT INTO persistent_roles VALUES ('u', 'kept');
    `)
    const schema = db.query("SELECT name, sql FROM sqlite_master ORDER BY name").all()
    expect(() => migrate(db, "wrong")).toThrow("guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 1 })
    expect(db.query("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema)
    migrate(db, "guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
    expect(new PersistentRolesRepository(db).list("u")).toEqual(["kept"])
    const exiles = new ExilesRepository(db)
    expect(exiles.list("u")[1]).toMatchObject({ id: 43, ended_at: 1, ended_by: "other", end_reason: "removed" })
    for (const repo of [new WarningsRepository(db), exiles]) {
        repo.expire(1)
        expect(repo.pendingUsers()).toEqual([])
        expect(repo.dueUsers(1)).toEqual([])
        expect(repo.dueUsers(2)).toEqual(["u"])
        expect(repo.list("u")[0]).toEqual({
            id: 42, user_id: "u", moderator_id: "mod", reason: null, created_at: 1,
            expires_at: 2, ended_at: null, ended_by: null, end_reason: null,
        })
        expect(repo.end("u", 42, "actor", 2)).toBeNull()
        repo.expire(100)
        expect(repo.list("u")[0]).toMatchObject({ id: 42, ended_at: 2, ended_by: null, end_reason: "expired" })
        expect(repo.pendingUsers()).toEqual(["u"])
        expect(repo.add("u", "mod", "new", 103, [], 102)!.id).toBeGreaterThan(42)
        migrate(db, "guild")
        repo.expire(103)
        expect(repo.list("u")[0]?.end_reason).toBe("expired")
    }
    expect(exiles.getActive("permanent")?.id).toBe(44)
    expect(exiles.isPending("permanent")).toBe(false)
    expect(exiles.end("permanent", 44, "actor", 104)?.end_reason).toBe("removed")
    expect(exiles.roles(44)).toEqual([])
    expect(exiles.pendingRoles("permanent")).toEqual([])
    expect(exiles.roles(42)).toEqual([])
    expect(exiles.roles(43)).toEqual([])
    expect(exiles.pendingRoles("u")).toEqual([])
    expect(db.query("SELECT previous_roles FROM exiles WHERE id = 42").get()).toEqual({ previous_roles: '["admin"]' })
})

test("v2 upgrade preserves case sync, role snapshots and both legacy timers", () => {
    using db = new Database(":memory:")
    db.run(initial)
    db.run(cases)
    db.run(`
        PRAGMA user_version = 2;
        INSERT INTO metadata VALUES ('guild_id', 'guild');
        INSERT INTO join_roles VALUES ('u', 'join', 1, 20);
        INSERT INTO switching_roles VALUES ('u', 'switch', 2, 30);
    `)
    const exiles = new ExilesRepository(db)
    const exile = exiles.add("u", "mod", "reason", null, ["held"], 10)!
    expect(() => migrate(db, "other")).toThrow("guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 })
    migrate(db, "guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
    expect(exiles.getActive("u")).toEqual(exile)
    expect(exiles.roles(exile.id)).toEqual(["held"])
    expect(exiles.pendingUsers()).toEqual(["u"])
    expect(db.query("SELECT * FROM join_roles").values()).toEqual([["u", "join", 1, 20]])
    expect(db.query("SELECT * FROM whitelist_legacy_deadlines").values()).toEqual([["u", "switch", 2, 30]])
    expect(db.query("SELECT * FROM whitelist_memberships").all()).toEqual([])
})

test("v3 upgrade preserves all deadline columns and existing memberships without granting new ones", () => {
    using db = new Database(":memory:")
    db.run(initial)
    db.run(cases)
    db.run(whitelist)
    db.run(`
        PRAGMA user_version = 3;
        INSERT INTO metadata VALUES ('guild_id', 'guild');
        INSERT INTO switching_roles VALUES ('u', 'trial', 1, 20), ('u', 'other', 2, 30), ('v', 'trial', 0, 0);
        INSERT INTO whitelist_memberships VALUES ('v', 50, 10, 1);
    `)
    const rows = db.query("SELECT * FROM switching_roles ORDER BY user_id, role_id").all()
    expect(() => migrate(db, "wrong")).toThrow("guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 })
    expect(db.query("SELECT * FROM switching_roles ORDER BY user_id, role_id").all()).toEqual(rows)
    migrate(db, "guild")
    migrate(db, "guild")
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('switching_roles', 'switching_roles_due')").all()).toEqual([])
    expect(db.query("SELECT * FROM whitelist_legacy_deadlines ORDER BY user_id, role_id").all()).toEqual(rows)
    expect(db.query("SELECT * FROM whitelist_memberships").values()).toEqual([["v", 50, 10, 1]])
})

test("missing owner is not silently replaced", () => {
    using db = new Database(":memory:")
    migrate(db, "guild")
    db.run("DELETE FROM metadata")
    expect(() => migrate(db, "other")).toThrow("guild")
    expect(() => openDatabase("", ":memory:")).toThrow("guild")
})

test("strict disk close releases queries beyond the cache after a snapshot transaction", () => {
    const root = mkdtempSync(join(tmpdir(), "custos-close-"))
    try {
        const path = join(root, "custos.sqlite")
        const db = new Database(path, { create: true, strict: true })
        try {
            migrate(db, "guild")
            const roles = new PersistentRolesRepository(db)
            const queries = Array.from({ length: 40 }, (_, i) => db.query(`SELECT ${i} AS value`))
            for (const query of queries) query.get()
            roles.replace("member", ["role"])
        } finally {
            db.close(true)
        }
        using reopened = new Database(path, { readonly: true })
        expect(new PersistentRolesRepository(reopened).list("member")).toEqual(["role"])
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("disk startup, WAL snapshot recovery, guild isolation and restart", () => {
    const root = mkdtempSync(join(tmpdir(), "custos-"))
    const path = join(root, "data", "custos.sqlite")
    const backup = join(root, "snapshot.sqlite")
    const id = "18446744073709551615"
    try {
        const first = openDatabase(id, path)
        try {
            const warning = first.warnings.add(id, "mod", "reason", null)!
            const exile = first.exiles.add(id, "mod", "reason", null, ["a", "b"])!
            first.exiles.synced(id)
            first.exiles.end(id, exile.id, "actor")
            using connection = new Database(path)
            expect(connection.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
            expect(connection.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
            connection.query("VACUUM INTO ?").run(backup)
            first.warnings.end(id, warning.id, "actor")
            first.warnings.synced(id)
            first.exiles.restored(id, "a")
        } finally {
            first.close()
        }
        expect(() => openDatabase("different", path)).toThrow("guild")
        for (const file of [path, backup]) {
            const reopened = openDatabase(id, file)
            try {
                expect(reopened.warnings.list(id)[0]?.user_id).toBe(id)
                expect(reopened.warnings.hasActive(id)).toBe(file === backup)
                expect(reopened.warnings.pendingUsers()).toEqual(file === path ? [] : [id])
                expect(reopened.warnings.isPending(id)).toBe(file === backup)
                expect(reopened.exiles.isPending(id)).toBe(true)
                expect(reopened.exiles.pendingUsers()).toEqual([id])
                expect(reopened.exiles.pendingRoles(id)).toEqual(file === path ? ["b"] : ["a", "b"])
                expect(reopened.exiles.roles(reopened.exiles.list(id)[0]!.id)).toEqual(["a", "b"])
            } finally {
                reopened.close()
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("two connections share unlimited warnings but cannot duplicate active exiles", () => {
    const root = mkdtempSync(join(tmpdir(), "custos-writers-"))
    const path = join(root, "custos.sqlite")
    try {
        const first = openDatabase("guild", path)
        try {
            const second = openDatabase("guild", path)
            try {
                expect(first.warnings.add("member", "actor", "one", null)).not.toBeNull()
                expect(second.warnings.add("member", "other", "two", null)).not.toBeNull()
                expect(first.warnings.list("member")).toHaveLength(2)
                const exile = second.exiles.add("member", "other", "one", null, ["held"])!
                second.exiles.synced("member")
                expect(first.exiles.add("member", "actor", "two", null, ["other"])).toBeNull()
                expect(first.exiles.pendingUsers()).toEqual([])
                expect(first.exiles.roles(exile.id)).toEqual(["held"])
            } finally {
                second.close()
            }
        } finally {
            first.close()
        }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

for (const entry of ["src/main.ts", "dist/main.js"]) {
    const script = join(import.meta.dir, "..", entry)
    if (entry.startsWith("dist/") && !existsSync(script)) continue
    test(`${entry}: first run generates config, honors English overrides; wrong guild stops before Discord login`, () => {
        const cwd = mkdtempSync(join(tmpdir(), "custos-start-"))
        const run = (token = "") => Bun.spawnSync([process.execPath, script], {
            cwd, timeout: 5000, env: { ...process.env, LOG_LEVEL: "debug", DISCORD_TOKEN: token }
        })
        try {
            const first = run("private-placeholder")
            expect(first.exitCode).toBe(1)
            const config = join(cwd, "config", "config.json")
            const language = join(cwd, "config", "lang", "en.json")
            const message = "Created {path}. Set bot.guildId, set DISCORD_TOKEN in .env or your environment, configure enabled features, then restart Custos."
            const template = readFileSync(language, "utf8")
            expect(JSON.stringify(JSON.parse(template))).toContain(message)
            expect(first.stderr.toString()).toContain(message.replace("{path}", "./config/config.json"))
            expect(first.stderr.toString()).toContain("FATAL [Config]")
            const path = join(cwd, "data", "custos.sqlite")
            const settings = JSON.parse(readFileSync(config, "utf8"))
            expect(settings).toEqual({ ...example, lang: "en", $schema: "../config.schema.json" })
            expect(Object.keys(settings.bot)).toEqual(["guildId"])
            expect(JSON.stringify(settings)).not.toContain("private-placeholder")
            expect(Object.keys(settings.moderation.warn).sort()).toEqual(["enabled", "roleId"])
            expect(Object.keys(settings.moderation.exile).sort()).toEqual(["enabled", "restrictedRoles", "roleId"])
            rmSync(config)
            const custom = "Please configure {path} before restarting."
            writeFileSync(language, template.replace(message, custom))
            const overridden = run()
            expect(overridden.exitCode).toBe(1)
            expect(overridden.stderr.toString()).toContain("Please configure ./config/config.json before restarting.")
            expect(readFileSync(language, "utf8")).toContain(custom)
            expect(existsSync(path)).toBe(false)
            expect(run().exitCode).toBe(1)
            writeFileSync(config, '{"bot":{"token":"private-placeholder",}}')
            const malformed = run().stderr.toString()
            expect(malformed).toContain("invalid JSON")
            expect(malformed).not.toContain("private-placeholder")
            expect(existsSync(path)).toBe(false)
            // Both a previous deployment and current source must reject the same v1 owner.
            mkdirSync(join(cwd, "data"), { recursive: true })
            {
                using owner = new Database(path, { create: true })
                owner.run(initial)
                owner.run("INSERT INTO metadata VALUES ('guild_id', 'other'); PRAGMA user_version = 1;")
            }
            settings.bot.guildId = "123456789012345678"
            settings.bot.token = "not-a-real-token"
            writeFileSync(config, JSON.stringify({ ...settings, whitelist: { enabled: true } }))
            const setup = run()
            expect(setup.exitCode).toBe(1)
            expect(setup.stderr.toString()).toContain("whitelist.json")
            const whitelistFile = join(cwd, "config", "whitelist.json")
            const wl = JSON.parse(readFileSync(whitelistFile, "utf8"))
            expect(wl.form.fields).toHaveLength(5)
            expect(wl.form.fields[2].options).toContain("Guerriero")
            expect(run().stderr.toString()).toContain("replace the example ID")
            settings.lang = "it"
            const italian = join(cwd, "config", "lang", "it.json")
            const partial = JSON.stringify({ common: { cancel: "Annulla" } })
            writeFileSync(italian, partial)
            writeFileSync(config, JSON.stringify(settings))
            const rejected = run()
            expect(rejected.exitCode).toBe(1)
            expect(rejected.stderr.toString()).toMatch(/it: \d+ missing or invalid messages/)
            expect(rejected.stdout.toString()).toContain("DEBUG [Config]")
            expect(rejected.stderr.toString()).toContain("FATAL [Database]")
            expect(rejected.stderr.toString()).not.toContain(" at ")
            expect(rejected.stdout.toString() + rejected.stderr.toString()).not.toContain("not-a-real-token")
            expect(readFileSync(italian, "utf8")).toBe(partial)
            expect(rejected.stderr.toString()).toContain("Database guild does not match")
            writeFileSync(config, JSON.stringify({ bot: { guildId: settings.bot.guildId } }))
            expect(run("private-placeholder").stderr.toString()).toContain("Database guild does not match")
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }, 20000)
}
