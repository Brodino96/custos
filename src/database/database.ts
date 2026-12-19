import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { migrate } from "./migrations"
import { Statements } from "./statements"
import { ExilesRepository } from "./repositories/exiles"
import { JoinRolesRepository } from "./repositories/joinRoles"
import { PersistentRolesRepository } from "./repositories/persistentRoles"
import { SwitchingRolesRepository } from "./repositories/switchingRoles"
import { WarningsRepository } from "./repositories/warnings"

export function openDatabase(guildId: string, path = "./data/custos.sqlite") {
    if (!guildId?.trim()) throw new Error("A guild ID is required")
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const db = new Database(path, { create: true, strict: true })
    const statements = new Statements(db)
    try {
        db.run("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")
        migrate(db, guildId)
        return {
            warnings: new WarningsRepository(statements),
            exiles: new ExilesRepository(statements),
            joinRoles: new JoinRolesRepository(statements),
            switchingRoles: new SwitchingRolesRepository(statements),
            persistentRoles: new PersistentRolesRepository(statements),
            close: () => statements.close(),
        }
    } catch (error) {
        statements.close()
        throw error
    }
}

export type CustosDatabase = ReturnType<typeof openDatabase>
