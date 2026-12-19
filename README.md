# 🤖 Custos – The Open-Source Discord Moderation Bot

Custos (Latin for "guardian") is a fast, lightweight, and customizable moderation bot for Discord.
Built with [TypeScript](https://www.typescriptlang.org/) and [Bun](https://bun.sh/), Custos provides powerful tools to help keep your community safe while staying easy to run and
extend.

## Self-hosting: one guild, one SQLite database

Run one Custos process per deployment. Paths are relative to the working directory:
`./config/config.json` holds the guild and feature settings and `./data/custos.sqlite`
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
Edit `./config/config.json` on the host: set `bot.guildId`, supply the token as
described below, and enable the features you want. Replace example role IDs for
those features. Keep Discord IDs as strings. A client ID is not needed.
Then run `bun run start` or `docker compose up -d`.

### Configuration

Set `DISCORD_TOKEN` in the environment or in a private `.env` file beside
`docker-compose.yml`. Both Bun and Compose load it. Never commit credentials.
New configurations generate only `bot.guildId` under `bot`. Older `bot.token`
values still work if `DISCORD_TOKEN` is empty or unset. To migrate, set the
environment variable first, then remove `bot.token` and the unused `bot.clientId`.
Custos never overwrites an existing `config/config.json` on startup.

Minimal `config/config.json` with `DISCORD_TOKEN` set (replace the guild ID):

```json
{
  "$schema": "../config.schema.json",
  "bot": { "guildId": "123456789012345678" }
}
```

The optional `$schema` line enables editor hints. Existing configuration files
are not rewritten. Omitted modules and new example modules are **disabled**;
turn on each desired feature with `enabled: true`. Starting with all features
disabled removes this application's guild commands during synchronization.

| Setting | Default | Legacy numeric unit |
| --- | --- | --- |
| `checkInterval` | `2h` | hours |
| `joinRoles.duration` | `30d` | days |
| `switchingRoles.duration` | `30d` | days |

Use a positive number or a single duration such as `"30s"`, `"15m"`, `"1.5h"`,
`"30d"` or `"2w"`. Durations must be at least 1 ms. The polling interval is
limited to 2,147,483,647 ms (about 24.85 days). Join and switch timers run on
the next check, not necessarily at the exact deadline. `joinRoles.expires`
defaults to true. Moderation checks its own case deadlines every second.

**When upgrading:** unknown keys, invalid IDs, duplicate roles, conflicting
assignments and cyclic switches now stop startup. Check the reported field.
Enabled join roles require a nonempty role list. A join role can start a switch
chain but cannot be a destination.
`switchingRoles.roles` maps source IDs to nonempty destination lists. Omit
`switchingRoles.temp` to disable `/updaterole` while keeping scheduled switches.
If provided, `first` and `second` must match a configured mapping.

Custos validates local settings before opening SQLite. After login it checks
referenced roles before initializing modules or synchronizing commands. Roles
the bot assigns or removes must be editable and not managed by an integration.

Enable the **Server Members Intent** in the Discord Developer Portal. Message
Content is not required. Give Custos Manage Roles and place its highest role above
the roles and members it manages. No Ban Members permission is needed.
Moderators cannot act on themselves, the owner, the bot or peers and superiors
in the role hierarchy (the guild owner bypasses the actor hierarchy check).

Use a dedicated Discord application. Custos synchronizes **all of this application's
guild commands** on startup, removing commands not declared by enabled modules.
Global commands are not changed. `/updaterole` checks the configured
`switchingRoles.temp` pair against `switchingRoles.roles` and requires a due
SQLite timer. It never infers eligibility from missing audit history.

### Language and translations

Set the top-level `lang` in `config/config.json` to choose one language for the
whole guild. It defaults to `"en"`. Custos translates messages and command
descriptions, but command names stay the same. It doesn't switch languages based
on individual Discord locales. Diagnostic logs and technical configuration errors
remain in English.

On first start, Custos creates `config/lang/en.json` outside the bundle. Edit it
to customize English, including the first-start instructions. On later starts,
Custos adds only missing keys and preserves your custom text.

For Italian, set `"lang": "it"` and copy just the entries you want to translate
from `config/lang/en.json` into `config/lang/it.json`, keeping the same keys.
Missing translations fall back to English. Restart Custos to apply edits; no
rebuild is needed. There is no language whitelist. Use a valid language tag of
at most 35 characters (such as `pt-BR`) and match its casing in the filename.

Keep named placeholders such as `{caseId}` intact. For plural messages, translate
both `one` and `other` and keep `{count}`, for example
`{"one": "{count} avviso", "other": "{count} avvisi"}`.
Languages can also supply `zero`, `two`, `few` and `many` as appropriate for
their plural rules. Invalid entries fall back individually; malformed files are
left untouched. Case identifiers, duration input (`7d`, `permanent`, `infinite`)
and member-provided text are not translated.

For development, add new English messages to `src/localization/en.json`, then
run `bun run lang:types` (also run by `bun run bundle`). Commit the generated
`parameters.ts` with the dictionary. Use `bot.t` with a dotted key and its named
values; numeric arguments use locale formatting, so pass IDs as strings.
Keep interaction IDs, option values and persisted status identifiers stable;
translate only their displayed labels. Use complete messages instead of joining
translated fragments, so translations can change the order of the arguments.

### Moderation

Create dedicated **Warned** and **Exiled** roles in Discord and use their IDs
below. Replace the `moderation` section in `config/config.json`
with your settings (example IDs only):

```json
{
  "moderation": {
    "announcementChannelId": null,
    "moderatorRoles": ["444444444444444444"],
    "warn": { "enabled": true, "roleId": "555555555555555555" },
    "exile": { "enabled": true, "roleId": "999999999999999999", "restrictedRoles": ["666666666666666666"] }
  }
}
```

Warnings accept configured moderators or Discord administrators. Exiles require
a configured moderator role, even for admins. Without exile, an empty moderator
list gives admin-only warnings. Both markers and moderator roles must be
distinct from automation and restricted roles. Exile may restrict join and
switching roles. `restrictedRoles` must be nonempty when exile is enabled.

| Command | Action |
| --- | --- |
| `/warn add member` | Enter a reason and duration for a new independent warning. |
| `/warn remove member` | Select a specific active warning and confirm removal. |
| `/warn info member` | Browse all warnings, including removed and expired cases. |
| `/exile add member` | Enter a reason and duration; suspend restricted roles. Only one active exile is allowed. |
| `/exile remove member` | Review the active case and confirm early readmission. |
| `/exile info member` | Browse exile history and original restricted-role snapshots. |

Use an explicit duration such as `30m`, `12h`, `7d`, `2w`, `permanent` or
`infinite`. Reasons are required (1–1000 characters). Replies are private to
the moderator. History supports status filters, pagination and case details.
Controls expire after five minutes per view or on restart. Rerun the command
if a control expires. Removal closes the case; it does not delete history.

**Optional announcements:** Set `moderation.announcementChannelId` to the quoted
ID of a text or announcement channel in this guild and restart Custos. Give the
bot View Channel, Send Messages and Embed Links there. Omit the setting or use
`null` to disable it. Both add modals show an unchecked **Announce in channel**
box when configured. Checking it posts the member, case ID, **reason** and
expiry to the channel, without pinging anyone or naming the moderator. Keep
sensitive reasons private. This does not crosspost to other servers. History,
removals and expirations never post. If delivery cannot be confirmed, the
private receipt warns you; the case is still saved. Do not submit it again.

**Warnings** only manage the Warned role. Members keep that marker until their
last active warning ends. There is no warning limit, automatic ban or escalation.

**Exile** assigns `moderation.exile.roleId` (Exiled) during an active case and
removes it on readmission or expiry. The marker belongs to Exile, not Persistent
Roles. Keep it out of `restrictedRoles`. Existing configurations without
`roleId` continue to enforce restrictions without a marker until you add the ID.

Custos removes only listed restricted roles and records which ones the member held at
issuance. Custos blocks its own grants, removes external re-grants on member
updates, and rechecks on rejoin, startup, reconnect and `checkInterval` sweeps.
Discord does not support vetoing an external grant before it happens: the role
may appear briefly, and permission failures or outages can delay removal.
An attempted re-grant does not add to the snapshot. On expiry or readmission,
Custos restores only saved roles still configured and eligible, excluding expired
temporary join roles. Each restoration is tracked separately. A case marked
“Role updates pending” is already recorded; don't submit it again. Failed role
updates retry every 30 seconds; absent members are checked on return and full sweeps.
Persistent Roles handles the remaining roles. Neither moderation feature depends
on Persistent Roles being enabled. Disabling a module stops its enforcement.

**Upgrade from SQLite v1:** Back up the database before deploying. Remove
`warn.roles`, `warn.canExpire`, `warn.expiresAfter`, `warn.ban`, `exile.roles`
and `exile.stripRoles`, even from disabled sections. Old exile roles were
**granted**, so do not blindly copy those IDs into `restrictedRoles`. Startup
automatically migrates stored cases to v2 and keeps their existing deadlines.
The old context commands are replaced by the slash commands. Review existing
exiles and obsolete numbered warning roles manually. Old `previous_roles`
snapshots may include unrelated or privileged roles and are never automatically
granted. Open legacy exiles enforce the new restrictions but have no automatic
restoration snapshot. Previously deleted warnings cannot be recovered.

### Module lifecycle

Extend `BotModule` from `src/core/module.ts` and register the class in `src/main.ts`.
Use `init()` for guild-dependent setup, not the constructor. Only implement the
member hooks you need (`memberJoined`, `memberLeft`, `memberUpdated`). The core
runs handlers in registration order for each event and isolates failures.

Declare `commands` with a type, name and async handler returning a response string.
The registry defers the interaction privately before executing the handler and
edits the reply for you. Interactive slash commands set `interactive: true` and
acknowledge their own interactions so they can open a modal immediately. Handle
component and modal submissions through `handleInteraction`. Use `ownsRole` and
`restrictsRole` for role policy and `bot.withMember` to serialize per-member
changes (do not acquire the same lock recursively).
Declare recurring `tasks` with unique names, `intervalMs`,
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
on first start, read access to `config/config.json` thereafter, write access to
`config/lang/` and its English template for updates, and read/write access to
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

