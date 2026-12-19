import type { GuildMember, PartialGuildMember } from "discord.js"
import type { ConfigType } from "../utils/config"

export class Permissions {
    constructor(private readonly config: ConfigType) {}

    isModerator(member: GuildMember | PartialGuildMember): boolean {
        return this.config.moderation.moderatorRoles.some(id => member.roles.cache.has(id))
    }

    canWarn(actor: GuildMember): boolean {
        return this.isModerator(actor) || actor.permissions.has("Administrator")
    }

    canManageRoles(target: GuildMember): boolean {
        const { ownerId, members } = target.guild
        const me = members.me
        return !!me && target.id !== ownerId && target.id !== me.id &&
            me.permissions.has("ManageRoles") && target.manageable
    }

    canModerate(actor: GuildMember, target: GuildMember): boolean {
        return actor.id !== target.id && this.canManageRoles(target) &&
            (actor.id === target.guild.ownerId || actor.roles.highest.comparePositionTo(target.roles.highest) > 0)
    }

    canBan(target: GuildMember): boolean {
        return target.bannable && !!target.guild.members.me?.permissions.has("BanMembers")
    }
}
