import { expect, spyOn, test } from "bun:test"
import { EventEmitter } from "node:events"
import { ApplicationCommandType, Events, type Client, type Interaction } from "discord.js"
import { example } from "./fixtures"
import { Bot } from "../src/core/bot"
import { BotModule } from "../src/core/module"
import { openDatabase } from "../src/database/database"
import PersistentRoles from "../src/modules/persistentRoles"
import Logger from "../src/utils/logger"

function setup(config = example) {
    const log: string[] = []
    const guild = {
        id: example.bot.guildId,
        commands: {
            fetch: async () => new Map(),
            set: async () => { log.push("sync") },
        },
    }
    const client = Object.assign(new EventEmitter(), {
        login: async () => { log.push("login") },
        guilds: { fetch: async () => guild },
        destroy: async () => { log.push("destroy") },
    })
    const db = openDatabase(guild.id, ":memory:")
    const close = db.close
    db.close = () => { close(); log.push("close") }
    return { bot: new Bot(config, db, client as unknown as Client), client, guild, log }
}

test("Discord diagnostics use only routing metadata and detach on shutdown", async () => {
    const { bot, guild, client } = setup()
    const info = spyOn(Logger, "info").mockImplementation(() => {})
    const debug = spyOn(Logger, "debug").mockImplementation(() => {})
    const warn = spyOn(Logger, "warn").mockImplementation(() => {})
    const errors = spyOn(Logger, "error").mockImplementation(() => {})
    try {
        const failure = new Error("private detail")
        Object.assign(guild, { name: "private guild" })
        Object.assign(client, { user: { tag: "private tag" } })
        client.login = async () => {
            client.emit(Events.Error, failure)
            client.emit(Events.ShardError, failure, 2)
        }
        bot.addModule(class Feature extends BotModule {})
        await bot.init()
        client.emit(Events.ShardDisconnect, { code: 1006, reason: "private reason" }, 2)
        client.emit(Events.ShardReconnecting, 2)
        client.emit(Events.ShardResume, 2, 4)
        client.emit(Events.InteractionCreate, {
            guildId: guild.id, id: "42", type: 3, customId: "private id", token: "private token",
            isCommand: () => false, isModalSubmit: () => false, isButton: () => true,
        })
        await bot.shutdown()
        expect(client.eventNames()).toEqual([])
        expect(errors).toHaveBeenCalledWith("Discord client error", "Bot", failure)
        expect(errors).toHaveBeenCalledWith("Shard 2 error", "Bot", failure)
        expect(warn.mock.calls).toEqual([["Shard 2 disconnected (code 1006)", "Bot"]])
        expect(info).toHaveBeenCalledWith(`Starting for guild ${guild.id}; enabled modules: Feature`, "Bot")
        expect(info).toHaveBeenCalledWith("Connected to Discord", "Bot")
        expect(info).toHaveBeenCalledWith(`Synced 0 commands for guild ${guild.id} (unchanged)`, "CommandRegistry")
        expect(info).toHaveBeenCalledWith(`Ready for guild ${guild.id}`, "Bot")
        expect(info).toHaveBeenCalledWith("Shard 2 reconnecting", "Bot")
        expect(info).toHaveBeenCalledWith("Shard 2 resumed (4 events replayed)", "Bot")
        expect(debug).toHaveBeenCalledWith(`Routing interactionCreate interaction=42 type=3 guild=${guild.id}`, "Bot")
        expect(JSON.stringify([info.mock.calls, debug.mock.calls])).not.toContain("private")
    } finally {
        info.mockRestore()
        debug.mockRestore()
        warn.mockRestore()
        errors.mockRestore()
        await bot.shutdown()
    }
})

test("member operations serialize per user, survive rejection and drain on shutdown", async () => {
    const { bot, log } = setup()
    const release = Promise.withResolvers<void>()
    const first = bot.withMember("u", async () => { await release.promise; throw new Error("failed") })
    const second = bot.withMember("u", async () => { log.push("second"); return 42 })
    const third = bot.withMember("u", async () => { log.push("third") })
    await bot.withMember("v", async () => { log.push("other") })
    const stop = bot.shutdown()
    expect(log).toEqual(["other"])
    release.resolve()
    await expect(first).rejects.toThrow("failed")
    expect(await second).toBe(42)
    await Promise.all([third, stop])
    expect(log).toEqual(["other", "second", "third", "destroy", "close"])
})

test("only guild components and modals reach hooks; reconnects and member work drain before disposal", async () => {
    const { bot, guild, client, log } = setup()
    const release = Promise.withResolvers<void>()
    bot.addModule(class extends BotModule {
        ownsRole() { return false }
        restrictsRole() { return false }
    })
    bot.addModule(class extends BotModule {
        ownsRole(user: string, role: string) { return user === "u" && role === "owned" }
        restrictsRole(user: string, role: string) { return user === "u" && role === "blocked" }
        async memberJoined() { await this.bot.withMember("u", async () => { log.push("join") }) }
        async handleInteraction(i: Interaction) {
            await this.bot.withMember("u", async () => { log.push(i.user.id) })
        }
        async reconnect() { await release.promise; log.push("reconnect") }
        shutdown() { log.push("disposed") }
    })
    expect(bot.ownsRole("u", "owned")).toBe(true)
    expect(bot.restrictsRole("u", "owned")).toBe(false)
    expect(bot.restrictsRole("u", "blocked")).toBe(true)
    expect(bot.ownsRole("v", "owned")).toBe(false)
    client.emit(Events.ShardReady, 0)
    await bot.init()
    client.emit(Events.ShardReady, 0)
    client.emit(Events.ShardResume, 0, 1)
    client.emit(Events.GuildMemberAdd, { guild, id: "u" })
    for (const kind of ["modal", "button", "select", "autocomplete", "command", "otherGuild"]) {
        client.emit(Events.InteractionCreate, {
            guildId: kind === "otherGuild" ? "other" : guild.id, user: { id: kind },
            isCommand: () => kind === "command", isModalSubmit: () => kind === "modal",
            isButton: () => kind === "button" || kind === "otherGuild", isAnySelectMenu: () => kind === "select",
        })
    }
    const stop = bot.shutdown()
    expect(client.listenerCount(Events.ShardReady)).toBe(0)
    expect(client.listenerCount(Events.ShardResume)).toBe(0)
    release.resolve()
    await stop
    expect(log.slice(1, -3).sort()).toEqual(["button", "join", "modal", "reconnect", "reconnect", "select"])
    expect(log.slice(-3)).toEqual(["disposed", "destroy", "close"])
})

test("departure snapshots see live role owners before cleanup even if registered last", async () => {
    const config = structuredClone(example)
    config.persistentRoles.enabled = true
    const { bot, client, guild } = setup(config)
    const left = Promise.withResolvers<void>()
    bot.addModule(class extends BotModule {
        private active = true
        ownsRole(user: string, role: string) { return this.active && user === "u" && role === "owned" }
        memberLeft() { this.active = false; left.resolve() }
    })
    bot.addModule(PersistentRoles)
    await bot.init()
    expect(bot.ownsRole("u", "owned")).toBe(true)
    const cache = new Map(["owned", "keep"].map(id => [id, { id, managed: false }]))
    client.emit(Events.GuildMemberRemove, { id: "u", guild, roles: { cache } })
    await left.promise
    expect(bot.db.persistentRoles.list("u")).toEqual(["keep"])
    expect(bot.ownsRole("u", "owned")).toBe(false)
    await bot.shutdown()
})

test("invalid guild roles abort startup before module initialization or command synchronization", async () => {
    const config = structuredClone(example)
    config.joinRoles.enabled = true
    const { bot, guild, log, client } = setup(config)
    Object.assign(guild, { roles: { fetch: async () => new Map() } })
    guild.commands.fetch = async () => { log.push("fetch commands"); return new Map() }
    bot.addModule(class extends BotModule { init() { log.push("init") } })
    await expect(bot.init()).rejects.toThrow("joinRoles.roles[0]")
    await bot.shutdown()
    expect(client.eventNames()).toEqual([])
    expect(log).toEqual(["login", "destroy", "close"])
})

test("startup syncs once; shutdown drains command, member and scheduler work before disposing modules", async () => {
    const { bot, guild, client, log } = setup()
    const release = Promise.withResolvers<void>()
    const executing = Promise.withResolvers<void>()
    class Feature extends BotModule {
        init() { log.push("init") }
        readonly commands = [{
            data: { name: "Inspect", type: ApplicationCommandType.User } as const,
            execute: async () => {
                executing.resolve()
                await release.promise
                return "done"
            },
        }]
        readonly tasks = [{ name: "job", intervalMs: 60_000, runOnStart: true, run: async () => {
            log.push("job")
            await release.promise
            log.push("job done")
        } }]
        async memberJoined() {
            await release.promise
            this.bot.db.persistentRoles.list("member")
            log.push("joined")
        }
        shutdown() { log.push("dispose") }
    }
    bot.addModule(Feature)
    await Promise.all([bot.init(), bot.init()])
    expect(log).toEqual(["login", "init", "sync", "job"])
    expect(() => bot.addModule(Feature)).toThrow()
    client.emit(Events.GuildMemberAdd, { guild: { id: "elsewhere" } })
    client.emit(Events.GuildMemberAdd, { guild })
    client.emit(Events.InteractionCreate, {
        guildId: guild.id, isCommand: () => true, commandType: ApplicationCommandType.User,
        commandName: "Inspect", deferReply: async () => log.push("defer"),
        editReply: async (content: string) => log.push(content),
    })
    await executing.promise
    const stop = bot.shutdown()
    expect(bot.shutdown()).toBe(stop)
    expect(client.emit(Events.GuildMemberAdd, { guild })).toBe(false)
    expect(log).not.toContain("dispose")
    release.resolve()
    await stop
    expect(log.slice(4, -3).sort()).toEqual(["defer", "done", "job done", "joined"])
    expect(log.slice(-3)).toEqual(["dispose", "destroy", "close"])
})

test("partial initialization disposes in reverse order even when teardown throws", async () => {
    const { bot, log } = setup()
    bot.addModule(class extends BotModule { shutdown() { log.push("first") } })
    bot.addModule(class extends BotModule {
        init() { throw new Error("bad config") }
        shutdown() { log.push("second"); throw new Error("failed teardown") }
    })
    bot.addModule(class extends BotModule { shutdown() { log.push("never started") } })
    await expect(bot.init()).rejects.toThrow("bad config")
    await bot.shutdown()
    expect(log).toEqual(["login", "second", "first", "destroy", "close"])
})

test("stop during startup waits for initialization but never attaches listeners or starts jobs", async () => {
    const { bot, log, client } = setup()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    bot.addModule(class extends BotModule {
        async init() { started.resolve(); await release.promise }
        shutdown() { log.push("dispose") }
        readonly tasks = [{ name: "job", intervalMs: 10, runOnStart: true, run: () => { log.push("job") } }]
    })
    const startup = bot.init()
    await started.promise
    const stop = bot.shutdown()
    release.resolve()
    await Promise.all([startup, stop])
    expect(client.listenerCount(Events.InteractionCreate)).toBe(0)
    expect(log).toEqual(["login", "dispose", "destroy", "close"])
})
