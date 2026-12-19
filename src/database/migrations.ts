import type { Database } from "bun:sqlite"
import Logger, { DiagnosticError } from "../utils/logger"
import initial from "./migrations/001_initial"
import cases from "./migrations/002_cases"
import whitelist from "./migrations/003_whitelist"
import whitelistImport from "./migrations/004_whitelist_import"

// Append only: each position is a deployed user_version.
const migrations = [initial, cases, whitelist, whitelistImport]

export function migrate(db: Database, guildId: string) {
    db.transaction(() => {
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version
        if (version < 0 || version > migrations.length) {
            throw new DiagnosticError(`Unsupported Custos database version ${version}`)
        }
        for (let i = version; i < migrations.length; i++) {
            db.run(migrations[i]!)
            db.run(`PRAGMA user_version = ${i + 1}`)
        }
        if (version === 0) {
            db.query("INSERT INTO metadata (key, value) VALUES ('guild_id', ?)").run(guildId)
        }
        const owner = db.query<{ value: string }, []>("SELECT value FROM metadata WHERE key = 'guild_id'").get()
        if (owner?.value !== guildId) {
            throw new DiagnosticError("Database guild does not match config. Check bot.guildId and the data directory.")
        }
    }).immediate()
    Logger.debug(`SQLite ready schema=${migrations.length}`, "Database")
}
