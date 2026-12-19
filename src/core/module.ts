import type { GuildMember, Interaction, PartialGuildMember } from "discord.js"
import type { ConfigType } from "../utils/config"
import type { Bot } from "./bot"
import type { Command } from "./commandRegistry"
import type { ScheduledTask } from "./scheduler"

type Hook = void | Promise<void>

export abstract class BotModule {
    constructor(protected readonly bot: Bot, protected readonly config: ConfigType = bot.config) {}
}

// Type-only hooks let modules supply fields or getters without emitting empty methods.
export interface BotModule {
    readonly commands?: readonly Command[]
    readonly tasks?: readonly ScheduledTask[]
    /** Snapshot ownership before leave handlers cancel timers. */
    readonly snapshotBeforeLeave?: boolean
    init?(): Hook
    shutdown?(): Hook
    reconnect?(): Hook
    handleInteraction?(interaction: Interaction): Hook
    messageDeleted?(id: string, channelId: string): Hook
    ownsRole?(userId: string, roleId: string): boolean
    restrictsRole?(userId: string, roleId: string): boolean
    memberJoined?(member: GuildMember): Hook
    memberAvailable?(member: GuildMember): Hook
    memberLeft?(member: GuildMember | PartialGuildMember): Hook
    memberUpdated?(before: GuildMember | PartialGuildMember, after: GuildMember): Hook
}
