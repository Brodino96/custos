import { Client, Events, Partials, type Guild, type GuildMember, type Interaction, type PartialGuildMember, type Message, type PartialMessage } from "discord.js"
import type { CustosDatabase } from "../database/database"
import { english, type Translate } from "../localization"
import type { ConfigType } from "../utils/config"
import Logger from "../utils/logger"
import { validateGuildRoles } from "../utils/roles"
import { CommandRegistry } from "./commandRegistry"
import type { BotModule } from "./module"
import { Permissions } from "./permissions"
import { Scheduler } from "./scheduler"

export class Bot {
    readonly permissions: Permissions
    private readonly modules: BotModule[] = []
    private readonly initialized: BotModule[] = []
    private readonly commands: CommandRegistry
    private readonly scheduler = new Scheduler()
    private readonly pending = new Set<Promise<void>>()
    private readonly memberQueues = new Map<string, Promise<void>>()
    private startup?: Promise<void>
    private stopping?: Promise<void>
    private server?: Guild

    constructor(
        readonly config: ConfigType,
        readonly db: CustosDatabase,
        readonly client = new Client({
            intents: config.whitelist.enabled ? ["Guilds", "GuildMembers", "GuildMessages"] : ["Guilds", "GuildMembers"],
            partials: config.whitelist.enabled ? [Partials.Message] : [],
        }),
        readonly t: Translate = english,
    ) {
        this.commands = new CommandRegistry(t)
        this.permissions = new Permissions(config)
    }

    get guild(): Guild {
        if (!this.server) throw new Error("Guild is unavailable before module initialization")
        return this.server
    }

    addModule<Options extends unknown[]>(Module: new (bot: Bot, ...options: Options) => BotModule, ...options: Options) {
        if (this.startup || this.stopping) throw new Error("Register modules before starting Custos")
        this.modules.push(new Module(this, ...options))
    }

    ownsRole(userId: string, roleId: string): boolean {
        return this.modules.some(module => module.ownsRole?.(userId, roleId))
    }

    restrictsRole(userId: string, roleId: string): boolean {
        return this.modules.some(module => module.restrictsRole?.(userId, roleId))
    }

    // Non-reentrant: lock individual operations, never the dispatch calling them.
    async withMember<T>(userId: string, work: () => Promise<T>): Promise<T> {
        const previous = this.memberQueues.get(userId)
        const gate = Promise.withResolvers<void>()
        this.memberQueues.set(userId, gate.promise)
        try {
            if (previous) await previous
            return await work()
        } finally {
            gate.resolve()
            if (this.memberQueues.get(userId) === gate.promise) this.memberQueues.delete(userId)
        }
    }

    init(): Promise<void> {
        if (this.stopping) throw new Error("Custos is shutting down")
        return this.startup ??= this.start()
    }

    private async start() {
        await this.client.login(this.config.bot.token)
        if (this.stopping) return
        this.server = await this.client.guilds.fetch(this.config.bot.guildId)
        if (this.stopping) return
        await validateGuildRoles(this.config, this.server)
        for (const module of this.modules) {
            if (this.stopping) return
            this.initialized.push(module)
            await module.init?.()
            for (const command of module.commands ?? []) this.commands.add(command)
            for (const task of module.tasks ?? []) this.scheduler.add(task)
        }
        if (this.stopping) return
        await this.commands.sync(this.guild)
        if (this.stopping) return
        this.client.on(Events.GuildMemberAdd, this.joined)
        this.client.on(Events.GuildMemberRemove, this.left)
        this.client.on(Events.GuildMemberUpdate, this.updated)
        this.client.on(Events.GuildMemberAvailable, this.available)
        this.client.on(Events.InteractionCreate, this.interaction)
        this.client.on(Events.MessageDelete, this.deleted)
        this.client.on(Events.ShardResume, this.reconnect)
        this.client.on(Events.ShardReady, this.reconnect)
        this.scheduler.start()
        Logger.success(`Bot ready! Logged in as ${this.client.user?.tag}`)
    }

    private readonly joined = (member: GuildMember) =>
        this.track(member.guild.id, () => this.dispatch(module => module.memberJoined?.(member)))
    private readonly left = (member: GuildMember | PartialGuildMember) =>
        this.track(member.guild.id, async () => {
            await this.dispatch(module => { if (module.snapshotBeforeLeave) return module.memberLeft?.(member) })
            await this.dispatch(module => { if (!module.snapshotBeforeLeave) return module.memberLeft?.(member) })
        })
    private readonly available = (member: GuildMember | PartialGuildMember) =>
        this.track(member.guild.id, async () => {
            const current = member.partial ? await member.fetch() : member
            await this.dispatch(module => module.memberAvailable?.(current))
        })
    private readonly updated = (before: GuildMember | PartialGuildMember, after: GuildMember) =>
        this.track(after.guild.id, () => this.dispatch(module => module.memberUpdated?.(before, after)))
    private readonly interaction = (interaction: Interaction) =>
        this.track(interaction.guildId, async () => {
            if (interaction.isCommand()) return this.commands.handle(interaction)
            if (interaction.isModalSubmit() || interaction.isButton() || interaction.isAnySelectMenu()) {
                await this.dispatch(module => module.handleInteraction?.(interaction))
            }
        })
    private readonly reconnect = () =>
        this.track(this.config.bot.guildId, () => this.dispatch(module => module.reconnect?.()))
    private readonly deleted = (message: Message | PartialMessage) =>
        this.track(message.guildId, () => this.dispatch(module => module.messageDeleted?.(message.id, message.channelId)))

    private track(guildId: string | null, work: () => Promise<void>) {
        if (this.stopping || guildId !== this.config.bot.guildId) return
        const job = Promise.resolve().then(work).catch(error => Logger.error(`Discord event: ${error}`))
        this.pending.add(job)
        void job.finally(() => this.pending.delete(job))
    }

    private async dispatch(handle: (module: BotModule) => void | Promise<void>) {
        for (const module of this.modules) {
            try {
                await handle(module)
            } catch (error) {
                Logger.error(`${module.constructor.name}: ${error}`)
            }
        }
    }

    shutdown(): Promise<void> {
        return this.stopping ??= this.stop()
    }

    private async stop() {
        this.client.off(Events.GuildMemberAdd, this.joined)
        this.client.off(Events.GuildMemberRemove, this.left)
        this.client.off(Events.GuildMemberUpdate, this.updated)
        this.client.off(Events.GuildMemberAvailable, this.available)
        this.client.off(Events.InteractionCreate, this.interaction)
        this.client.off(Events.MessageDelete, this.deleted)
        this.client.off(Events.ShardResume, this.reconnect)
        this.client.off(Events.ShardReady, this.reconnect)
        // Startup errors are reported by the caller. Dispose even partially initialized modules.
        await Promise.allSettled([this.startup, this.scheduler.stop(), ...this.pending])
        await Promise.all(this.memberQueues.values())
        for (const module of this.initialized.reverse()) {
            try {
                await module.shutdown?.()
            } catch (error) {
                Logger.error(`${module.constructor.name} shutdown: ${error}`)
            }
        }
        try {
            await this.client.destroy()
        } finally {
            this.db.close()
        }
    }
}
