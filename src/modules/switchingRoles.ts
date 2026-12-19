import type { GuildMember, Interaction, Message, PartialGuildMember } from "discord.js"
import { AuditLogEvent, ChatInputCommandInteraction, MessageFlags, SlashCommandBuilder } from "discord.js"
import type { RoleTimer } from "../database/repositories/joinRoles"
import Logger from "../utils/logger"
import { TimedRoles } from "./joinRoles"

export default class SwitchingRoles extends TimedRoles {
    protected readonly timers = this.bot.db.switchingRoles
    private readonly roles = new Map(Object.entries(this.bot.config.switchingRoles.roles))

    private async registerCommands() {
        const command = new SlashCommandBuilder()
            .setName("updaterole")
            .setDescription("Checks for how long you had ElysiumNewPlayer and updates it to ElysiumCraft")

        await this.bot.guild?.commands.create(command)
        Logger.info("switchingRoles: Registered commands")
    }

    protected rolesAdded(before: GuildMember | PartialGuildMember, after: GuildMember): void {
        const now = Date.now()
        const due = now + Math.round(this.bot.config.switchingRoles.duration * 86_400_000)
        for (const id of this.roles.keys()) {
            if (!before.roles.cache.has(id) && after.roles.cache.has(id)) {
                this.timers.schedule(after.id, id, now, due)
            }
        }
    }

    protected async applyTimer(member: GuildMember, timer: RoleTimer): Promise<void> {
        const targets = new Set(this.roles.get(timer.roleId))
        targets.delete(timer.roleId)
        if (!targets.size) throw new Error(`No replacements configured for ${timer.roleId}`)

        // Keep the source until every grant succeeds. Single-ID PUTs are safe to retry.
        for (const id of targets) {
            if (!member.roles.cache.has(id)) await member.roles.add(id)
            if (!this.timers.isCurrent(timer) || !member.roles.cache.has(timer.roleId)) return
        }
        await member.roles.remove(timer.roleId)
    }

    public async contextInteraction(interaction: Interaction): Promise<void> {
        if (!interaction.isChatInputCommand() || interaction.guildId !== this.bot.config.bot.guildId) return
        if (interaction.commandName === "updaterole") await this.handleCommand(interaction)
    }

    private async handleCommand(interaction: ChatInputCommandInteraction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
        const { temp, duration } = this.bot.config.switchingRoles
        try {
            const member = interaction.member as GuildMember
            const guild = interaction.guild
            if (!guild) {
                await interaction.editReply("This command can only be used in a server.")
                return
            }

            if (!member.roles.cache.has(temp.first)) {
                await interaction.editReply("You do not have the target role.")
                return
            }

            const auditLogs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 100 })
            let daysSinceAdded = 200
            for (const [, log] of auditLogs.entries) {
                if (log.target?.id === member.id && log.changes?.some(change =>
                    change.key === "$add" && Array.isArray(change.new) &&
                    change.new.some(role => role.id === temp.first)
                )) {
                    daysSinceAdded = Math.floor((Date.now() - log.createdAt.getTime()) / 86_400_000)
                    break
                }
            }

            if (daysSinceAdded >= duration) {
                try {
                    const current = await guild.members.fetch({ user: member.id, force: true })
                    if (!current.roles.cache.has(temp.first)) {
                        await interaction.editReply("You do not have the target role.")
                        return
                    }
                    await current.roles.add(temp.second)
                    await current.roles.remove(temp.first)
                    await interaction.editReply(
                        `Role updated! You had the target role for ${daysSinceAdded} days (threshold: ${duration} days). ` +
                        "Target role removed and replacement role added."
                    )
                } catch (error) {
                    console.error("Error updating roles:", error)
                    await interaction.editReply("Error: Could not update roles. Check bot permissions.")
                }
            } else {
                await interaction.editReply(
                    `You have had the target role for ${daysSinceAdded} days. ` +
                    `You need to wait ${duration - daysSinceAdded} more days before it can be updated.`
                )
            }
        } catch (error) {
            console.error("Error in updaterole command:", error)
            await interaction.editReply("An error occurred while processing the command.")
        }
    }

    async memberJoined(member: GuildMember): Promise<void> {}
    async messageCreate(message: Message): Promise<void> {}
}
