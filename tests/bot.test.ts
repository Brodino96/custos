import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { ApplicationCommandType, Events, type Client } from "discord.js"
import example from "../config.example.json"
import { Bot } from "../src/core/bot"
import { BotModule } from "../src/core/module"
import { openDatabase } from "../src/database/database"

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

test("invalid guild roles abort startup before module initialization or command synchronization", async () => {
    const config = structuredClone(example)
    config.joinRoles.enabled = true
    const { bot, guild, log } = setup(config)
    Object.assign(guild, { roles: { fetch: async () => new Map() } })
    guild.commands.fetch = async () => { log.push("fetch commands"); return new Map() }
    bot.addModule(class extends BotModule { init() { log.push("init") } })
    await expect(bot.init()).rejects.toThrow("joinRoles.roles[0]")
    await bot.shutdown()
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
