import type { GuildMember } from "discord.js"
import type { Bot } from "../core/bot"
import { ModerationService } from "./moderation/service"

export default class Warns extends ModerationService {
    private readonly marker = this.config.moderation.warn.roleId

    constructor(bot: Bot) { super(bot, "warn", bot.db.warnings) }

    authorized(actor: GuildMember) { return this.bot.permissions.canWarn(actor) }
    ownsRole(_userId: string, id: string) { return id === this.marker }
    restrictsRole(_userId: string, _id: string) { return false }

    protected needsSync(member: GuildMember) {
        return member.roles.cache.has(this.marker) !== this.cases.hasActive(member.id)
    }

    protected apply(member: GuildMember) {
        return this.change(member, this.marker, this.cases.hasActive(member.id))
    }
}
