import type { Database } from "bun:sqlite"

// Bun 1.3.1's db.transaction retains internal statements after close on Windows.
// Keep these writes synchronous and release the connection deterministically.
export function writeTransaction(db: Database, write: () => undefined): void {
    db.run("BEGIN IMMEDIATE")
    try {
        write()
        db.run("COMMIT")
    } catch (error) {
        if (db.inTransaction) db.run("ROLLBACK")
        throw error
    }
}
