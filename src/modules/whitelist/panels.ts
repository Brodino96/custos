import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, MessageFlags,
    type APIEmbed, type Message, type TextChannel,
} from "discord.js"
import schema from "../../../whitelist.schema.json"
import type { Bot } from "../../core/bot"
import type { Application } from "../../database/repositories/whitelist"
import Logger, { DiagnosticError } from "../../utils/logger"
import type { WhitelistConfig } from "../../utils/whitelistConfig"

type Panel = "application" | "review"
type AuditEvent = "submitted" | "edited" | "approved" | "denied"
const fieldId = schema.definitions.field.properties.id
const validId = new RegExp(fieldId.pattern)

class PanelError extends Error {}

function errorCode(error: unknown) {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "number" && Number.isSafeInteger(error.code)) {
        return error.code
    }
}

// Discord errors retain requestBody (including private embeds). Never propagate
// their message, stack, cause or other properties to startup or task handlers.
async function checked(operation: string, work: () => Promise<void>) {
    try {
        await work()
    } catch (error) {
        const code = errorCode(error)
        const detail = error instanceof PanelError ? error.message : code == null ? "request failed" : `Discord code ${code}`
        const diagnostic = `Whitelist panels (${operation}): ${detail}`
        Logger.error(diagnostic, "Whitelist", error instanceof PanelError ? undefined : error)
        throw Object.assign(new DiagnosticError(diagnostic), { code })
    }
}

function reviewControls(message: Message) {
    const row = message.components?.[0]
    if (row?.type !== ComponentType.ActionRow || message.components.length !== 1) return false
    const ids = row.components.map(c => c.type === ComponentType.Button ? c.customId : null)
    if (ids.length === 1) return ids[0] === "wl:refresh"
    const token = /^wl:approve:(\d+:\d+)$/.exec(ids[0] ?? "")?.[1]
    return ids.length === 3 && !!token && ids[1] === `wl:deny:${token}` && ids[2] === "wl:refresh"
}

function clip(text: string, limit: number) {
    if (text.length <= limit) return text
    return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function plain(text: string) {
    return text.trim().replace(/[\\`*_~|>#[\]()\-+]/g, "\\$&").replace(/[@<]/g, "$&\u200b") || "—"
}

function button(id: string, label: string, style = ButtonStyle.Secondary) {
    return new ButtonBuilder().setCustomId(id).setLabel(clip(label, 80)).setStyle(style)
}

function panel(embeds: APIEmbed[], ...buttons: ButtonBuilder[]) {
    return { embeds, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)], allowedMentions: { parse: [] } }
}

// Five 800-character answers fit, but backslash escaping can double their size.
// Use literal blocks when needed, breaking any embedded closing fence.
function answer(text: string, limit: number) {
    const escaped = plain(text)
    if (escaped.length <= limit) return escaped
    const literal = text.replaceAll("```", "``ˋ")
    return "```\n" + clip(literal, limit - 8) + "\n```"
}

export class WhitelistPanels {
    private queue = Promise.resolve()

    constructor(private readonly bot: Bot, private readonly settings: WhitelistConfig) {}

    private serialize(operation: string, work: () => Promise<void>) {
        const result = this.queue.then(() => checked(operation, work))
        this.queue = result.catch(() => {})
        return result
    }

    private async channel(key: Panel) {
        const { applicationChannelId, reviewChannelId } = this.settings
        if (applicationChannelId === reviewChannelId) throw new PanelError("Whitelist requires distinct channels")
        const id = key === "review" ? reviewChannelId : applicationChannelId
        const channel = await this.bot.guild.channels.fetch(id, { force: true })
        if (channel?.type !== ChannelType.GuildText || channel.id !== id) throw new PanelError(`Whitelist ${key} requires a guild text channel`)
        return channel
    }

    private application() {
        const { title, description } = this.settings.panel
        return panel([{ title: clip(title, 256), description: clip(description, 4096) }],
            button("wl:apply", this.bot.t("whitelist.panel.apply"), ButtonStyle.Primary),
            button("wl:status", this.bot.t("whitelist.panel.status")))
    }

    private async review() {
        const { db, t, guild, client } = this.bot
        const app: Application | null = db.whitelist.oldest()
        const count = db.whitelist.count()
        const refresh = button("wl:refresh", t("whitelist.panel.refresh"))
        if (!app || app.status !== "pending") return panel([{ description: clip(t("whitelist.panel.empty"), 4096) }], refresh)

        const member = await guild.members.fetch(app.userId).catch(error => {
            if (errorCode(error) !== 10007) Logger.warn(`Member lookup failed for application ${app.id}`, "Whitelist", error)
            return null
        })
        const user = member?.user ?? await client.users.fetch(app.userId).catch(error => {
            if (errorCode(error) !== 10013) Logger.warn(`User lookup failed for application ${app.id}`, "Whitelist", error)
            return null
        })
        const date = (ms?: number | null) => ms == null ? "—" : `<t:${Math.floor(ms / 1000)}:F>`
        const header: APIEmbed = {
            title: clip(t("whitelist.panel.review", { id: String(app.id), revision: String(app.revision), count }), 256),
            description: [
                `<@${app.userId}> · ${user ? plain(user.username) : "—"}`,
                `${clip(t("whitelist.panel.created"), 100)}: ${date(user?.createdTimestamp)}`,
                `${clip(t("whitelist.panel.joined"), 100)}: ${date(member?.joinedTimestamp)}`,
            ].join("\n"),
            thumbnail: user ? { url: user.displayAvatarURL() } : undefined,
        }
        // The saved revision contains only submitted answers, not a snapshot of
        // their labels. Keep configured order, then identify retired fields by ID.
        const submitted = new Set(Object.keys(app.answers).filter(id => validId.test(id) &&
            !fieldId.not.enum.includes(id) && typeof app.answers[id] === "string"))
        const fields = this.settings.form.fields.filter(field => submitted.delete(field.id))
            .map(({ id, label }) => ({ id, label }))
        for (const id of submitted) fields.push({ id, label: id })
        if (fields.length > 5) throw new PanelError("Invalid whitelist answer count")
        const names = fields.map(field => clip(plain(field.label), 256))
        const remaining = 6000 - header.title!.length - header.description!.length - names.join("").length
        const limit = Math.min(1024, Math.floor(remaining / Math.max(1, fields.length)))
        header.fields = fields.map(({ id }, index) => ({
            name: names[index], value: answer(app.answers[id], limit),
        }))
        const token = `${app.id}:${app.revision}`
        return panel([header],
            button(`wl:approve:${token}`, t("whitelist.panel.approve"), ButtonStyle.Success),
            button(`wl:deny:${token}`, t("whitelist.panel.deny"), ButtonStyle.Danger), refresh)
    }

    private async retireReview(ref: { channelId: string, messageId: string }) {
        const { guild, db } = this.bot
        if (db.whitelist.message("application")?.messageId === ref.messageId) return
        try {
            const old = await guild.channels.fetch(ref.channelId, { force: true })
            if (!old || old.type !== ChannelType.GuildText || old.id !== ref.channelId || old.guildId !== guild.id) return
            const message = await old.messages.fetch({ message: ref.messageId, force: true })
            if (message.id !== ref.messageId || message.channelId !== old.id || message.webhookId ||
                message.author.id !== guild.members.me?.id || !reviewControls(message)) return
            await message.delete()
        } catch (error) {
            // Unknown Channel / Unknown Message: nothing remains to remove.
            // Keep the reference for retry on any other failure.
            const code = errorCode(error)
            if (code !== 10003 && code !== 10008) throw error
        }
    }

    private async ensure(key: Panel, channel: TextChannel, deletedId?: string) {
        const store = this.bot.db.whitelist
        const ref = store.message(key)
        const payload = key === "review" ? await this.review() : this.application()
        if (key === "review" && ref && ref.channelId !== channel.id && ref.messageId !== deletedId) {
            await this.retireReview(ref)
        }
        // A persisted ID is only meaningful in the currently validated destination.
        if (ref?.channelId === channel.id && ref.messageId !== deletedId) {
            try {
                const message = await channel.messages.fetch({ message: ref.messageId, force: true })
                if (message.channelId === channel.id && message.author.id === this.bot.guild.members.me?.id) {
                    await message.edit(payload)
                    return
                }
            } catch (error) {
                // Only Unknown Message proves that a replacement is needed.
                if (errorCode(error) !== 10008) throw error
            }
        }
        const message = await channel.send({ ...payload, flags: MessageFlags.SuppressNotifications })
        store.saveMessage(key, channel.id, message.id)
        if (!message.pinned && message.pin) {
            await message.pin().catch(error => {
                Logger.warn(`Could not pin ${key} panel ${message.id} in channel ${channel.id}`, "Whitelist", error)
            })
        }
    }

    init(): Promise<void> { return this.repair() }

    repair(): Promise<void> {
        return this.serialize("repair", async () => {
            const [application, review] = await Promise.all([this.channel("application"), this.channel("review")])
            await this.ensure("review", review)
            await this.ensure("application", application)
        })
    }

    refresh(): Promise<void> {
        return this.serialize("refresh", async () => this.ensure("review", await this.channel("review")))
    }

    deleted(messageId: string): Promise<void> {
        return this.serialize("deleted", async () => {
            for (const key of ["application", "review"] as const) {
                if (this.bot.db.whitelist.message(key)?.messageId === messageId) {
                    await this.ensure(key, await this.channel(key), messageId)
                }
            }
        })
    }

    log(event: AuditEvent, app: Application): Promise<void> {
        return checked("audit", async () => {
            const channel = await this.channel("review")
            const action = this.bot.t(`whitelist.panel.${event}`)
            const reviewer = app.reviewerId ? ` · <@${app.reviewerId}>` : ""
            await channel.send({
                content: `${clip(action, 100)} · #${app.id} v${app.revision} · <@${app.userId}>${reviewer}`,
                allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications,
            })
        })
    }
}
