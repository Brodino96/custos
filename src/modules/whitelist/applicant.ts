import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder,
    StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
    type APIEmbed, type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction,
} from "discord.js"
import type { Bot } from "../../core/bot"
import type { Application } from "../../database/repositories/whitelist"
import Logger from "../../utils/logger"
import type { WhitelistConfig } from "../../utils/whitelistConfig"

type Interaction = ButtonInteraction | ModalSubmitInteraction | ChatInputCommandInteraction
type Session = {
    userId: string
    guildId: string
    expires: number
    id: number
    revision: number
    status: Application["status"] | undefined
    answers: Application["answers"]
    step: "start" | "form" | "preview"
    messageId?: string
    edit?: string
    updating?: boolean
}

const privacy = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } }
const date = (ms: number) => `<t:${Math.floor(ms / 1000)}:F>`
const literal = (text: string) => "```\n" + text.replaceAll("```", "``ˋ").replace(/@(everyone|here)|<@/g, m => m.replace("@", "＠")) + "\n```"

function clip(text: string, limit = 2000) {
    if (text.length <= limit) return text
    return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function button(action: string, token: string, label: string, style = ButtonStyle.Secondary) {
    return new ButtonBuilder().setCustomId(`wl:app:${action}:${token}`).setLabel(clip(label, 80)).setStyle(style)
}

export class Applicant {
    private readonly sessions = new Map<string, { session: Session, timer: ReturnType<typeof setTimeout> }>()

    constructor(private readonly bot: Bot, private readonly settings: WhitelistConfig,
        private readonly onSaved: (app: Application) => Promise<void>) {}

    private begin(i: Interaction, app: Application | null): Session {
        return {
            userId: i.user.id, guildId: i.guildId!, expires: Date.now() + 10 * 60_000,
            id: app?.id ?? 0, revision: app?.revision ?? 0, status: app?.status,
            answers: app?.status === "pending" ? app.answers : {}, step: "start",
        }
    }

    shutdown(): void {
        for (const token of this.sessions.keys()) this.discard(token)
    }

    private issue(session: Session, token: string = crypto.randomUUID()) {
        if (this.sessions.size >= 1000) this.discard(this.sessions.keys().next().value!)
        const timer = setTimeout(() => { this.sessions.delete(token) }, session.expires - Date.now())
        timer.unref()
        this.sessions.set(token, { session, timer })
        return token
    }

    private discard(token: string) {
        clearTimeout(this.sessions.get(token)?.timer)
        this.sessions.delete(token)
    }

    private async stale(i: Interaction) {
        await i.reply({ ...privacy, content: clip(this.bot.t("whitelist.player.stale")) })
    }

    private tier(i: Interaction) {
        const roles = i.member?.roles
        const cached = i.guild?.members.cache.get(i.user.id)?.roles.cache
        const has = (id: string) => cached?.has(id) || (Array.isArray(roles) ? roles.includes(id) : roles?.cache.has(id))
        if (has(this.settings.fullRoleId)) return "full"
        if (has(this.settings.probationRoleId)) return "probation"
    }

    private current(i: Interaction, session: Session) {
        const app = this.bot.db.whitelist.latest(i.user.id)
        return session.expires > Date.now() && session.status === app?.status &&
            session.id === (app?.id ?? 0) && session.revision === (app?.revision ?? 0) &&
            !this.bot.db.whitelist.membership(i.user.id) && !this.tier(i)
    }

    async status(i: ChatInputCommandInteraction | ButtonInteraction): Promise<void> {
        if (!i.guildId) return this.stale(i)
        const { db, t } = this.bot
        const app = db.whitelist.latest(i.user.id)
        const member = db.whitelist.membership(i.user.id)
        const tier = member?.tier ?? this.tier(i)
        const embed: APIEmbed = {}
        const components: ActionRowBuilder<ButtonBuilder>[] = []
        let action: string | undefined
        if (member?.dueAt != null) {
            const lines = [t("whitelist.player.probation")]
            if (app?.status === "approved" && app.decidedAt != null) lines.push(t("whitelist.player.started", { date: date(app.decidedAt) }))
            lines.push(t("whitelist.player.due", { date: date(member.dueAt) }))
            if (member.pausedAt != null) lines.push(t("whitelist.player.paused", { date: date(member.pausedAt) }))
            embed.description = lines.join("\n")
        } else if (tier || app?.status === "approved") {
            embed.description = tier === "probation" ? t("whitelist.player.probation") : t("whitelist.player.approved")
        } else if (app?.status === "denied") {
            const until = app.decidedAt! + this.settings.reapplyCooldownMs
            const ready = Date.now() >= until
            // One status field: 256 + 4096 + 256 + 1024 stays below 6000.
            embed.title = clip(t("whitelist.player.denied"), 256)
            embed.description = literal(clip(app.reason ?? "", 4088))
            embed.fields = [{ name: clip(t("whitelist.player.reapply"), 256), value: clip(ready ? t("whitelist.player.ready") :
                t("whitelist.player.cooldown", { date: date(until) }), 1024) }]
            if (ready) action = t("whitelist.player.reapply")
        } else if (app) {
            embed.description = t("whitelist.player.pending", { date: date(app.submittedAt) })
            action = t("whitelist.player.edit")
        } else {
            embed.description = t("whitelist.player.none")
            action = t("whitelist.player.apply")
        }
        embed.description = clip(embed.description, 4096)
        const session = action ? this.begin(i, app) : undefined
        if (session && action) components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
            button("start", this.issue(session), action, ButtonStyle.Primary)))
        const response = await i.reply({ ...privacy, embeds: [embed], components, withResponse: true })
        if (session) session.messageId = response.resource?.message?.id ?? response.interaction.responseMessageId ?? undefined
    }

    private async form(i: ButtonInteraction, session: Session, previewToken?: string) {
        const { title, fields } = this.settings.form
        // Discord sends no dismissal event. Keep only the latest edit nonce on the live preview.
        let token: string
        if (previewToken) {
            session.edit = crypto.randomUUID()
            token = `${previewToken}:${session.edit}`
        } else token = this.issue({ ...session, step: "form" })
        const modal = new ModalBuilder().setTitle(title).setCustomId(`wl:app:form:${token}`)
        for (const field of fields) {
            const label = new LabelBuilder().setLabel(field.label)
            if (field.description) label.setDescription(field.description)
            const value = Object.hasOwn(session.answers, field.id) ? session.answers[field.id] : ""
            if (field.type === "select") {
                label.setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(field.id)
                    .setRequired(field.required).setMinValues(field.required ? 1 : 0).setMaxValues(1)
                    .addOptions(field.options!.map(option => ({ label: option, value: option, default: option === value }))))
            } else {
                const max = field.maxLength ?? 800
                const input = new TextInputBuilder().setCustomId(field.id).setRequired(field.required).setMaxLength(max)
                    .setStyle(field.type === "paragraph" ? TextInputStyle.Paragraph : TextInputStyle.Short)
                if (value) input.setValue(value.slice(0, max).replace(/[\uD800-\uDBFF]$/, ""))
                label.setTextInputComponent(input)
            }
            modal.addLabelComponents(label)
        }
        await i.showModal(modal)
    }

    private answers(i: ModalSubmitInteraction) {
        const answers: Application["answers"] = {}
        for (const field of this.settings.form.fields) {
            try {
                if (field.type === "select") {
                    const values = i.fields.getStringSelectValues(field.id)
                    if (!Array.isArray(values) || values.length > 1 || (values.length && !field.options!.includes(values[0]))) return null
                    answers[field.id] = values[0] ?? ""
                } else {
                    const value = i.fields.getTextInputValue(field.id)
                    if (typeof value !== "string" || value.length > (field.maxLength ?? 800)) return null
                    answers[field.id] = value.trim()
                }
                if (field.required && !answers[field.id]) return null
            } catch (error) {
                Logger.debug(`Could not read form component for user ${i.user.id}`, "Whitelist", error)
                return null
            }
        }
        return answers
    }

    private async preview(i: ModalSubmitInteraction, session: Session, previous: string) {
        const answers = this.answers(i)
        const { t } = this.bot
        if (!answers) {
            if (session.step === "form") this.discard(previous)
            await i.reply({ ...privacy, content: clip(t("whitelist.player.invalid")) })
            return
        }
        const next: Session = { ...session, answers, step: "preview" }
        const token = crypto.randomUUID()
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            button("confirm", token, t("whitelist.player.confirm"), ButtonStyle.Success),
            button("edit", token, t("whitelist.player.edit")),
            button("cancel", token, t("whitelist.player.cancel"), ButtonStyle.Danger))
        const payload = { allowedMentions: privacy.allowedMentions, components: [row], embeds: [{
            // Config limits: 256 + 5 × (45 label + 800 answer + 8 fence) < 6000.
            title: clip(t("whitelist.player.preview"), 256),
            fields: this.settings.form.fields.map(({ id, label }) => ({ name: label, value: answers[id] ? literal(answers[id]) : "—" })),
        }] }
        // Serialize replacement with confirm/cancel. On failure the original preview remains usable.
        session.updating = true
        try {
            if (session.messageId && i.isFromMessage() && i.message.id === session.messageId && i.message.flags.has(MessageFlags.Ephemeral)) {
                await i.update(payload)
            } else {
                const response = await i.reply({ ...privacy, withResponse: true, ...payload })
                next.messageId = response.resource?.message?.id ?? response.interaction.responseMessageId ?? undefined
            }
            // Expiry, eviction or shutdown during the request must not resurrect the session.
            if (this.sessions.has(previous)) {
                this.discard(previous)
                this.issue(next, token)
            }
        } finally {
            session.updating = false
            if (session.step === "form") this.discard(previous)
        }
    }

    private async confirm(i: ButtonInteraction, session: Session) {
        await i.deferUpdate()
        const app = await this.bot.withMember(i.user.id, async () => {
            // A decision changes status without incrementing the revision, even at zero cooldown.
            if (!this.current(i, session)) return null
            return this.bot.db.whitelist.submit(i.user.id, session.answers, session.id, session.revision,
                this.settings.reapplyCooldownMs)
        })
        try {
            await i.editReply({ content: clip(app ? this.bot.t("whitelist.player.saved") : this.bot.t("whitelist.player.stale")),
                embeds: [], components: [], allowedMentions: privacy.allowedMentions })
        } finally {
            if (app) await this.onSaved(app)
        }
    }

    async handle(i: ButtonInteraction | ModalSubmitInteraction): Promise<void> {
        if (!i.guildId) return this.stale(i)
        if (i.isButton()) {
            if (i.customId === "wl:status") return this.status(i)
            if (i.customId === "wl:apply") {
                const store = this.bot.db.whitelist
                const app = store.latest(i.user.id)
                if (this.tier(i) || store.membership(i.user.id) || app?.status === "approved" ||
                    (app?.status === "denied" && Date.now() < app.decidedAt! + this.settings.reapplyCooldownMs)) return this.status(i)
                return this.form(i, this.begin(i, app))
            }
        }
        const match = /^wl:app:(start|form|edit|confirm|cancel):([\da-f-]+)(?::([\da-f-]+))?$/.exec(i.customId)
        if (!match) return this.stale(i)
        const [, action, token, edit] = match
        const session = this.sessions.get(token)?.session
        if (!session || session.updating || session.userId !== i.user.id || session.guildId !== i.guildId) return this.stale(i)
        if (!i.isButton()) {
            if (action !== "form" || session.step !== (edit ? "preview" : "form") || session.edit !== edit ||
                !this.current(i, session)) return this.stale(i)
            session.edit = undefined
            return this.preview(i, session, token)
        }
        if (edit || action === "form" || session.step !== (action === "start" ? "start" : "preview") ||
            !i.message.flags.has(MessageFlags.Ephemeral) || !session.messageId || i.message.id !== session.messageId) return this.stale(i)
        if (action === "edit") {
            if (!this.current(i, session)) return this.stale(i)
            return this.form(i, session, token)
        }

        // Removing the row also invalidates its outstanding edit before any await.
        this.discard(token)
        if (action === "confirm") return this.confirm(i, session)
        if (!this.current(i, session)) return this.stale(i)
        if (action === "cancel") {
            await i.update({ content: clip(this.bot.t("whitelist.player.cancelled")), embeds: [], components: [],
                allowedMentions: privacy.allowedMentions })
            return
        }
        await this.form(i, session)
    }
}
