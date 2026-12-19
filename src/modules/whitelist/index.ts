import {
    ApplicationCommandOptionType, ApplicationCommandType, ComponentType, MessageFlags, TextInputStyle,
    type GuildMember, type PartialGuildMember, type Interaction, type ButtonInteraction,
    type ChatInputCommandInteraction, type ModalSubmitInteraction,
} from "discord.js"
import type { Bot } from "../../core/bot"
import type { Command } from "../../core/commandRegistry"
import { BotModule } from "../../core/module"
import type { ScheduledTask } from "../../core/scheduler"
import type { Application } from "../../database/repositories/whitelist"
import type { WhitelistConfig } from "../../utils/whitelistConfig"
import Logger from "../../utils/logger"
import { Applicant } from "./applicant"
import { WhitelistPanels } from "./panels"
import { WhitelistRoles } from "./roles"

const privacy = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } }
type Control = ButtonInteraction | ModalSubmitInteraction

export default class Whitelist extends BotModule {
    private readonly panels: WhitelistPanels
    private readonly roles: WhitelistRoles
    private readonly player: Applicant
    readonly commands: Command[]

    constructor(bot: Bot, private readonly settings: WhitelistConfig) {
        super(bot)
        this.panels = new WhitelistPanels(bot, settings)
        this.roles = new WhitelistRoles(bot, settings)
        this.player = new Applicant(bot, settings, async app => { await this.publish(app) })
        this.commands = [{
            data: {
                type: ApplicationCommandType.ChatInput, name: "whitelist",
                description: bot.t("whitelist.description").slice(0, 100),
                options: (["status", "review"] as const).map(name => ({
                    type: ApplicationCommandOptionType.Subcommand as const, name,
                    description: bot.t(`whitelist.${name}`).slice(0, 100),
                })),
            },
            interactive: true,
            execute: async i => this.command(i),
        }]
    }

    async init() {
        await this.roles.init()
        await this.panels.init()
    }

    get tasks(): ScheduledTask[] {
        return [
            { name: "whitelist.promote", intervalMs: 15_000, quiet: true, run: () => this.roles.checkDue() },
            { name: "whitelist.reconcile", intervalMs: Math.round(this.config.checkInterval * 3_600_000),
                runOnStart: true, run: () => this.roles.reconcileAll() },
            { name: "whitelist.panels", intervalMs: 300_000, quiet: true, run: () => this.panels.repair() },
        ]
    }

    async reconnect() { await Promise.all([this.roles.reconcileAll(), this.panels.repair()]) }
    shutdown() { this.player.shutdown() }
    ownsRole(user: string, role: string) { return this.roles.ownsRole(user, role) }
    memberJoined(member: GuildMember) { return this.roles.memberJoined(member) }
    memberLeft(member: GuildMember | PartialGuildMember) { return this.roles.memberLeft(member) }
    memberUpdated(before: GuildMember | PartialGuildMember, after: GuildMember) { return this.roles.memberUpdated(before, after) }
    memberAvailable(member: GuildMember) { return this.roles.memberUpdated(member, member) }
    messageDeleted(id: string, channelId: string) {
        if (channelId === this.settings.applicationChannelId || channelId === this.settings.reviewChannelId) return this.panels.deleted(id)
    }

    private async publish(app: Application) {
        const event = app.status === "pending" ? (app.revision === 1 ? "submitted" : "edited") : app.status
        const reviewer = app.reviewerId ? ` by reviewer ${app.reviewerId}` : ""
        Logger.debug(`Application ${app.id} revision ${app.revision} for user ${app.userId} ${event}${reviewer}`, "Whitelist")
        const results = await Promise.allSettled([this.panels.refresh(), this.panels.log(event, app)])
        if (results.every(result => result.status === "fulfilled")) return true
        Logger.error(`Review channel update failed for application ${app.id}`, "Whitelist")
        return false
    }

    private staff(member: GuildMember | undefined) {
        return !!member && this.settings.staffRoles.some(id => member.roles.cache.has(id))
    }

    private async freshStaff(id: string) {
        return this.staff(await this.bot.guild.members.fetch({ user: id, force: true }))
    }

    private async command(i: ChatInputCommandInteraction) {
        if (i.options.getSubcommand() === "status") return this.player.status(i)
        await i.deferReply({ flags: MessageFlags.Ephemeral })
        if (!await this.freshStaff(i.user.id)) return void await i.editReply(this.bot.t("whitelist.forbidden"))
        await this.panels.refresh()
        const ref = this.bot.db.whitelist.message("review")!
        const url = `https://discord.com/channels/${this.bot.guild.id}/${ref.channelId}/${ref.messageId}`
        await i.editReply({ content: this.bot.t("whitelist.open", { url }), allowedMentions: privacy.allowedMentions })
    }

    async handleInteraction(i: Interaction) {
        if ((!i.isButton() && !i.isModalSubmit()) || !i.customId.startsWith("wl:") || i.guildId !== this.bot.guild.id) return
        try {
            if (i.customId.startsWith("wl:app:")) return await this.player.handle(i)
            const applicant = i.customId === "wl:apply" || i.customId === "wl:status"
            const ref = this.bot.db.whitelist.message(applicant ? "application" : "review")
            const channel = applicant ? this.settings.applicationChannelId : this.settings.reviewChannelId
            if (!ref || i.channelId !== channel || ref.channelId !== channel || i.message?.id !== ref.messageId) {
                return void await i.reply({ ...privacy, content: this.bot.t("whitelist.stale") })
            }
            if (applicant && i.isButton()) return await this.player.handle(i)
            await this.review(i)
        } catch (error) {
            Logger.error(`Interaction failed for user ${i.user.id}; check the queue before retrying`, "Whitelist", error)
            const content = this.bot.t("errors.unexpected")
            if (!i.deferred && !i.replied) await i.reply({ ...privacy, content })
            else await i.followUp({ ...privacy, content })
        }
    }

    private async review(i: Control) {
        const { db, t, guild } = this.bot
        const reject = async (content: string) => { await i.reply({ ...privacy, content }) }
        const reviewer = guild.members.cache.get(i.user.id) ?? (i.inCachedGuild?.() ? i.member : undefined)
        if (!this.staff(reviewer)) return reject(t("whitelist.forbidden"))
        if (i.isButton() && i.customId === "wl:refresh") {
            await i.deferReply({ flags: MessageFlags.Ephemeral })
            if (!await this.freshStaff(i.user.id)) return void await i.editReply(t("whitelist.forbidden"))
            await this.panels.refresh()
            return void await i.editReply(t("whitelist.refresh"))
        }
        const head = db.whitelist.oldest()
        const token = head && `${head.id}:${head.revision}`
        const approve = i.isButton() && i.customId === `wl:approve:${token}`
        const deny = i.customId === `wl:deny:${token}`
        if (!head || (!approve && !deny)) {
            await reject(t("whitelist.stale"))
            return this.panels.refresh()
        }
        if (i.user.id === head.userId) return reject(t("whitelist.self"))
        if (deny && i.isButton()) {
            await i.showModal({
                custom_id: i.customId, title: t("whitelist.denyTitle", { id: String(head.id) }).slice(0, 45),
                components: [{ type: ComponentType.Label, label: t("whitelist.reason").slice(0, 45),
                    component: { type: ComponentType.TextInput, custom_id: "reason", style: TextInputStyle.Paragraph,
                        required: true, max_length: 800 } }],
            })
            return
        }
        const reason = i.isModalSubmit() ? i.fields.getTextInputValue("reason").trim() : null
        if (deny && (!reason || reason.length > 800)) return reject(t("whitelist.invalidReason"))
        await i.deferReply({ flags: MessageFlags.Ephemeral })
        const decision = await this.bot.withMember(head.userId, async () => {
            if (approve) {
                try { await guild.members.fetch({ user: head.userId, force: true }) }
                catch (error) {
                    if (error && typeof error === "object" && "code" in error && error.code === 10007) return t("whitelist.absent")
                    throw error
                }
            }
            if (!await this.freshStaff(i.user.id)) return t("whitelist.forbidden")
            if (approve && this.roles.activeExile(head.userId)) return t("whitelist.blocked")
            return db.whitelist.decide(head.id, head.revision, i.user.id, approve, reason, this.settings.probationMs)
        })
        if (typeof decision === "string") return void await i.editReply(decision)
        if (!decision) {
            await i.editReply(t("whitelist.stale"))
            return this.panels.refresh()
        }
        const [published, pending] = await Promise.all([
            this.publish(decision), approve && this.roles.reconcile(head.userId),
        ])
        const id = String(head.id)
        const receipt = !approve ? t("whitelist.denied", { id }) : pending ? t("whitelist.pending", { id }) : t("whitelist.approved", { id })
        await i.editReply({ content: published ? receipt : `${receipt}\n${t("whitelist.syncFailed")}`, allowedMentions: privacy.allowedMentions })
    }
}
