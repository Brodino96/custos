import type { GuildMember, PartialGuildMember } from "discord.js"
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
    init?(): Hook
    shutdown?(): Hook
    memberJoined?(member: GuildMember): Hook
    memberLeft?(member: GuildMember | PartialGuildMember): Hook
    memberUpdated?(before: GuildMember | PartialGuildMember, after: GuildMember): Hook
}
