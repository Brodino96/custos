import type { Database, SQLQueryBindings } from "bun:sqlite"

// Bun 1.3.1 only auto-finalizes the first 20 cached queries. Repositories
// prepare their statements once and share this connection's lifetime.
export class Statements {
    private readonly statements: { finalize(): void }[] = []

    constructor(readonly connection: Database) {}

    query<Row, Params extends SQLQueryBindings[]>(sql: string) {
        const statement = this.connection.prepare<Row, Params>(sql)
        this.statements.push(statement)
        return statement
    }

    close() {
        for (const statement of this.statements.splice(0)) statement.finalize()
        this.connection.close(true)
    }
}
