import { Client, Events, type Guild, type GuildMember, type Interaction, type PartialGuildMember } from "discord.js"
import type { CustosDatabase } from "../database/database"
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
    private readonly commands = new CommandRegistry()
    private readonly scheduler = new Scheduler()
    private readonly pending = new Set<Promise<void>>()
    private startup?: Promise<void>
    private stopping?: Promise<void>
    private server?: Guild

    constructor(
        readonly config: ConfigType,
        readonly db: CustosDatabase,
        readonly client = new Client({ intents: ["Guilds", "GuildMembers"] }),
    ) {
        this.permissions = new Permissions(config)
    }

    get guild(): Guild {
        if (!this.server) throw new Error("Guild is unavailable before module initialization")
        return this.server
    }

    addModule(Module: new (bot: Bot, config: ConfigType) => BotModule) {
        if (this.startup || this.stopping) throw new Error("Register modules before starting Custos")
        this.modules.push(new Module(this, this.config))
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
        this.client.on(Events.InteractionCreate, this.interaction)
        this.scheduler.start()
        Logger.success(`Bot ready! Logged in as ${this.client.user?.tag}`)
    }

    private readonly joined = (member: GuildMember) =>
        this.track(member.guild.id, () => this.dispatch(module => module.memberJoined?.(member)))
    private readonly left = (member: GuildMember | PartialGuildMember) =>
        this.track(member.guild.id, () => this.dispatch(module => module.memberLeft?.(member)))
    private readonly updated = (before: GuildMember | PartialGuildMember, after: GuildMember) =>
        this.track(after.guild.id, () => this.dispatch(module => module.memberUpdated?.(before, after)))
    private readonly interaction = (interaction: Interaction) =>
        this.track(interaction.guildId, () => this.commands.handle(interaction))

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
        this.client.off(Events.InteractionCreate, this.interaction)
        // Startup errors are reported by the caller. Dispose even partially initialized modules.
        await Promise.allSettled([this.startup, this.scheduler.stop(), ...this.pending])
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
