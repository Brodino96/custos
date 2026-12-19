# 🤖 Custos – The Open-Source Discord Moderation Bot

Custos (Latin for "guardian") is a fast, lightweight, and customizable moderation bot for Discord.
Built with [TypeScript](https://www.typescriptlang.org/) and [Bun](https://bun.sh/), Custos provides powerful tools to help keep your community safe while staying easy to run and
extend.

## Self-hosting: one guild, one SQLite database

Run one Custos process per deployment. Paths are relative to the working directory:
`./config/config.json` holds the Discord credentials and `./data/custos.sqlite`
holds bot state. Run native commands from the project root. Compose mounts those
same two directories into the container's working directory.

**Before replacing an old deployment:** This is a fresh start, not a PostgreSQL
migration. There is no data import. The old Compose file mounted an initialization
script, not a PostgreSQL data directory. Before removing or recreating the old
database container, inspect its mounts, record any anonymous volume IDs, and make
and verify an independent PostgreSQL backup. Unmounted data in a container's
writable layer can be lost when it is removed. Preserve the old volumes; avoid
`down -v`, volume pruning and orphan removal. Use a separate project directory
and Compose project name for a fresh installation. Never run two bots for the
same guild at once.

### First start

Choose one method:

- **Native:** Install Bun 1.5.0 or later, run `bun install --frozen-lockfile`, then `bun run start`.
- **Docker Compose:** Run `docker compose up --build` in the foreground. Only
  Custos runs; no database server, admin UI or published port is needed.

If the config is missing, Custos creates it from `config.example.json` and exits
with status 1. This is intentional. Compose has automatic restarts disabled.
Edit `./config/config.json` on the host: set `bot.token`, `bot.clientId`,
`bot.guildId` and the role IDs for enabled features. Keep Discord IDs as strings.
Then run `bun run start` or `docker compose up -d`.

`joinRoles.duration`, `switchingRoles.duration` and `moderation.warn.expiresAfter`
are in **days**. `checkInterval` is in **hours** and controls how often expiry
checks run, not how long roles or warnings last.

Warning commands accept configured moderator roles or Discord administrators.
Exile commands require a configured moderator role. Exile records capture previous
roles for reference; readmission does not automatically restore stripped roles.

Enable the **Server Members Intent** in the Discord Developer Portal. Message
Content is not required. Give Custos Manage Roles, place its highest role above
the roles and members it manages, and grant Ban Members if using automatic bans.
Moderators cannot act on themselves, the owner, the bot or peers and superiors
in the role hierarchy (the guild owner bypasses the actor hierarchy check).

Use a dedicated Discord application. Custos synchronizes **all of this application's
guild commands** on startup, removing commands not declared by enabled modules.
Global commands are not changed. `/updaterole` checks the configured
`switchingRoles.temp` pair against `switchingRoles.roles` and requires a due
SQLite timer. It never infers eligibility from missing audit history.

### Module lifecycle

Extend `BotModule` from `src/core/module.ts` and register the class in `src/main.ts`.
Use `init()` for guild-dependent setup, not the constructor. Only implement the
member hooks you need (`memberJoined`, `memberLeft`, `memberUpdated`). The core
runs handlers in registration order for each event and isolates failures.

Declare `commands` with a type, name and async handler returning a response string.
The registry defers the interaction privately before executing the handler and
edits the reply for you. Declare recurring `tasks` with unique names, `intervalMs`,
`run` and optional `runOnStart`. The scheduler skips ticks while that task is busy.
On SIGINT or SIGTERM, Custos stops taking events and scheduling work, waits for
pending handlers and tasks, then calls `shutdown()` in reverse initialization
order before disconnecting Discord and closing SQLite. Allow sufficient time
for in-flight Discord requests when stopping your container.

### Verification

Run `bun run bundle` and then `bun test` to type-check, bundle and exercise both
native and bundled startup. Tests use isolated SQLite files or memory databases
and mock Discord operations, including intentional failures to verify retries.

### Storage and permissions

Startup creates the data directory and database if absent, applies versioned
SQLite schema migrations automatically, and uses WAL with `synchronous=FULL`.
The database is bound to `bot.guildId`. A different guild ID fails the ownership
check. Use a separate empty data directory for another guild, not a renamed copy.

Use a persistent **local** filesystem, not a network share. Mount the whole data
directory, not just the database: SQLite must create, update and remove `-wal`
and `-shm` files alongside it. The runtime user needs write access to `config/`
on first start, read access to the config thereafter, and read/write access to
`data/` and its files. Check the host UID/GID on Linux; Docker-created files can
be root-owned. Restrict directories to the owner (0700) and secrets, database
files and backups to 0600 or equivalent ACLs. Do not commit or share the token.

### Manual backup and restore

**Custos does not schedule backups.** Use the host's `sqlite3` CLI from the
project directory. Choose a new snapshot name each time. `.backup` includes
committed WAL changes even while Custos runs; copying just the live `.sqlite`
file can lose data.

```sh
umask 077
mkdir -p ./backups
sqlite3 -readonly ./data/custos.sqlite ".backup './backups/custos-01.sqlite'"
sqlite3 -readonly ./backups/custos-01.sqlite 'PRAGMA integrity_check;'
```

Confirm `ok`, store a protected copy off-host and save the config separately.
Back up before upgrading. To restore, stop Custos (`docker compose stop custos`
or stop the native process) and close other database clients. Verify the snapshot
as above. Move the old data directory **including all sidecars** to a safe, unused
location and create an empty `./data/` with the correct ownership. Restore into
that empty directory using the snapshot as the source:

```sh
sqlite3 -readonly ./backups/custos-01.sqlite ".backup './data/custos.sqlite'"
sqlite3 -readonly ./data/custos.sqlite 'PRAGMA integrity_check;'
```

Confirm `ok`, check file permissions and restart with the original guild ID.
Never mix a restored database with old WAL or shared-memory files.

