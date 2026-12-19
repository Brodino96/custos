import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { openDatabase } from "../src/database/database"
import { migrate } from "../src/database/migrations"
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
            first.warnings.add(id, "mod", 1)
            using connection = new Database(path)
            expect(connection.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
            expect(connection.query("PRAGMA user_version").get()).toEqual({ user_version: 1 })
            connection.query("VACUUM INTO ?").run(backup)
            first.warnings.clear(id)
        } finally {
            first.close()
        }
        expect(() => openDatabase("different", path)).toThrow("guild")
        for (const file of [path, backup]) {
            const reopened = openDatabase(id, file)
            try {
                expect(reopened.warnings.list(id).map(row => row.user_id)).toEqual(file === path ? [] : [id])
            } finally {
                reopened.close()
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("two connections cannot exceed the warning limit or duplicate active exiles", () => {
    const root = mkdtempSync(join(tmpdir(), "custos-writers-"))
    const path = join(root, "custos.sqlite")
    try {
        const first = openDatabase("guild", path)
        try {
            const second = openDatabase("guild", path)
            try {
                expect(first.warnings.add("member", "actor", 1)).not.toBeNull()
                expect(second.warnings.add("member", "other", 1)).toBeNull()
                expect(second.exiles.add("member", "other", [])).not.toBeNull()
                expect(first.exiles.add("member", "actor", [])).toBeNull()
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
    test(`${entry}: first run generates config; wrong guild stops before Discord login`, () => {
        const cwd = mkdtempSync(join(tmpdir(), "custos-start-"))
        const run = (token = "") => Bun.spawnSync([process.execPath, script], {
            cwd, timeout: 5000, env: { ...process.env, DISCORD_TOKEN: token }
        })
        try {
            expect(run("private-placeholder").exitCode).toBe(1)
            const config = join(cwd, "config", "config.json")
            const path = join(cwd, "data", "custos.sqlite")
            const settings = JSON.parse(readFileSync(config, "utf8"))
            expect(settings.$schema).toBe("../config.schema.json")
            expect(settings.bot.token).not.toBe("private-placeholder")
            expect(run().exitCode).toBe(1)
            writeFileSync(config, '{"bot":{"token":"private-placeholder",}}')
            const malformed = run().stderr.toString()
            expect(malformed).toContain("invalid JSON")
            expect(malformed).not.toContain("private-placeholder")
            expect(existsSync(path)).toBe(false)
            openDatabase("other", path).close()
            settings.bot.guildId = "123456789012345678"
            settings.bot.token = "not-a-real-token"
            writeFileSync(config, JSON.stringify(settings))
            const rejected = run()
            expect(rejected.exitCode).toBe(1)
            expect(rejected.stderr.toString()).toContain("Database guild does not match")
            writeFileSync(config, JSON.stringify({ bot: { guildId: settings.bot.guildId } }))
            expect(run("private-placeholder").stderr.toString()).toContain("Database guild does not match")
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }, 20000)
}
