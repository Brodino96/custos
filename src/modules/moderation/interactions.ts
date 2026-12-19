import {
    ApplicationCommandOptionType, ApplicationCommandType, ButtonStyle, ChannelType, ComponentType,
    MessageFlags, TextInputStyle, escapeMarkdown,
} from "discord.js"
import type {
    APIActionRowComponent, APIButtonComponentWithCustomId, APIComponentInMessageActionRow,
    ButtonInteraction, ChatInputCommandInteraction, Interaction, ModalSubmitInteraction, StringSelectMenuInteraction,
} from "discord.js"
import type { Command } from "../../core/commandRegistry"
import type { CaseRow } from "../../database/repositories/cases"
import { english, type Translate } from "../../localization"
import { parseModerationDuration } from "../../utils/duration"
import Logger, { DiagnosticError } from "../../utils/logger"
import { ModerationError } from "./service"
import type { ModerationService } from "./service"

type Kind = "warn" | "exile"
type Control = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
type Controls = APIActionRowComponent<APIComponentInMessageActionRow>[]
type Target = { actor: string, guild: string, user: string }
const filters = ["All", "Active", "Removed", "Expired"] as const
type Filter = typeof filters[number]
type View = { mode: "info" | "remove", filter: Filter, page: number }
type Step = { mode: "add" } | { mode: "confirm", id: number } | { mode: "detail", back: View } | (View & { ids: number[], next: boolean })
type Session = { target: Target, step: Step, deadline: number }
const pageSize = 4

function clip(text: string, limit: number) {
    return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function embed(title: string, description: string) {
    return { title: clip(title, 256), description: clip(description, 4096) }
}

function message(title: string, description: string, components: Controls = []) {
    return { embeds: [embed(title, description)], components, allowedMentions: { parse: [] } }
}

function button(custom_id: string, label: string, disabled = false,
    style: APIButtonComponentWithCustomId["style"] = ButtonStyle.Secondary): APIButtonComponentWithCustomId {
    return { type: ComponentType.Button, custom_id, label: clip(label, 80), disabled, style }
}

function time(ms: number) {
    return `<t:${Math.floor(ms / 1000)}:F>`
}

// The repository expires due cases before returning history.
function status(row: CaseRow): Exclude<Filter, "All"> {
    if (row.end_reason === "expired") return "Expired"
    if (row.ended_at !== null || row.end_reason === "removed") return "Removed"
    return "Active"
}

export class ModerationInteractions {
    public readonly command: Command
    private readonly sessions = new Map<string, Session>()
    private readonly removing = new Set<number>()
    private readonly prefix: string

    constructor(private readonly kind: Kind, private readonly service: ModerationService,
        private readonly channelId?: string | null, private readonly t: Translate = english) {
        this.prefix = `moderation:${kind}:`
        this.command = {
            data: {
                type: ApplicationCommandType.ChatInput, name: kind, description: clip(t(`moderation.${kind}.description`), 100),
                options: (["add", "remove", "info"] as const).map(name => ({
                    type: ApplicationCommandOptionType.Subcommand as const, name,
                    description: clip(t(`moderation.${kind}.${name}`), 100),
                    options: [{ type: ApplicationCommandOptionType.User as const, name: "member",
                        description: clip(t("moderation.memberOption"), 100), required: true }],
                })),
            },
            interactive: true,
            execute: async (i: ChatInputCommandInteraction) => this.execute(i),
        }
    }

    private readonly failure = (error: unknown) => {
        if (!(error instanceof ModerationError)) Logger.error(`${this.kind} interaction failed`, "Moderation", error)
        return message(this.t("moderation.errors.title"),
            error instanceof ModerationError ? error.message : this.t("moderation.errors.unexpected"))
    }

    private stale() {
        return message(this.t("moderation.errors.unavailable"), this.t("moderation.errors.stale"))
    }

    private session(target: Target, step: Step) {
        const now = Date.now()
        // Insertion order is expiry order. Also bound storage for abandoned modals.
        for (const [key, session] of this.sessions) {
            if (session.deadline > now && this.sessions.size < 2000) break
            this.sessions.delete(key)
        }
        const key = crypto.randomUUID()
        this.sessions.set(key, { target, step, deadline: now + 5 * 60_000 })
        return `${this.prefix}${key}:`
    }

    private async execute(i: ChatInputCommandInteraction): Promise<void> {
        if (!i.guildId) return
        const target = { actor: i.user.id, guild: i.guildId, user: i.options.getUser("member", true).id }
        const mode = i.options.getSubcommand()
        if (mode === "add") {
            try {
                const member = i.guild?.members.cache.get(target.actor) ?? (i.inCachedGuild?.() ? i.member : null)
                if (!member || !this.service.authorized(member)) {
                    await i.reply({ ...message(this.t("moderation.errors.denied"), this.t("moderation.errors.permission")), flags: MessageFlags.Ephemeral })
                    return
                }
                const channelName = this.channelId && i.guild?.channels.cache.get(this.channelId)?.name
                await i.showModal({
                    custom_id: this.session(target, { mode }) + "submit",
                    title: clip(this.t(`moderation.${this.kind}.modal`, { userId: target.user }), 45),
                    components: [
                        { type: ComponentType.Label, label: clip(this.t("moderation.modal.reason"), 45), component: {
                            type: ComponentType.TextInput, custom_id: "reason", required: true,
                            style: TextInputStyle.Paragraph, max_length: 1000,
                        } },
                        { type: ComponentType.Label, label: clip(this.t("moderation.modal.duration"), 45), component: {
                            type: ComponentType.TextInput, custom_id: "duration",
                            style: TextInputStyle.Short, required: true, max_length: 64,
                        } },
                        ...(this.channelId ? [{
                            type: ComponentType.Label as const, label: clip(this.t("moderation.modal.announce"), 45),
                            description: clip(channelName
                                ? this.t("moderation.modal.namedChannel", { channel: `#${clip(channelName, 48)}` })
                                : this.t("moderation.modal.channelById", { channelId: this.channelId }), 100),
                            component: { type: ComponentType.Checkbox as const, custom_id: "announce", default: false },
                        }] : []),
                    ],
                })
            } catch (error) {
                await i.reply({ ...this.failure(error), flags: MessageFlags.Ephemeral })
            }
            return
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral })
        const view: View = mode === "remove" ? { mode, filter: "Active", page: 0 } : { mode: "info", filter: "All", page: 0 }
        await i.editReply(await this.list(target, view).catch(this.failure))
    }

    public async handle(i: Interaction): Promise<void> {
        if (!i.isButton() && !i.isStringSelectMenu() && !i.isModalSubmit()) return
        if (!i.customId.startsWith(this.prefix)) return
        const [key, action, extra] = i.customId.slice(this.prefix.length).split(":")
        const session = this.sessions.get(key)
        if (!session || extra !== undefined || session.deadline <= Date.now() ||
            session.target.actor !== i.user.id || session.target.guild !== i.guildId) {
            await i.reply({ ...this.stale(), flags: MessageFlags.Ephemeral })
            return
        }
        // Claim the entire view before the first await, including sibling buttons.
        this.sessions.delete(key)
        if (i.isModalSubmit()) await i.deferReply({ flags: MessageFlags.Ephemeral })
        else await i.deferUpdate()
        await i.editReply(await this.advance(i, session, action).catch(this.failure))
    }

    private async advance(i: Control, { target, step }: Session, action: string) {
        const invalid = this.stale()
        if (step.mode === "add") {
            if (!i.isModalSubmit() || action !== "submit") return invalid
            const reason = i.fields.getTextInputValue("reason").trim()
            const input = i.fields.getTextInputValue("duration").trim()
            if (!reason || reason.length > 1000) return message(this.t("moderation.errors.invalidReason"), this.t("moderation.errors.reasonHelp"))
            const invalidDuration = () => message(this.t("moderation.errors.invalidDuration"), this.t("moderation.errors.durationHelp"))
            let duration: number | null
            try {
                if (!input || input.length > 64) return invalidDuration()
                duration = parseModerationDuration(input)
            } catch {
                return invalidDuration()
            }
            const announce = this.channelId && i.fields.getCheckbox("announce") === true
            const result = await this.service.add(target.actor, target.user, reason, duration)
            const notice = announce ? await this.announce(i, result.row) : ""
            return this.receipt(target, "added", result, notice)
        }
        if (i.isButton() && action === "cancel") return message(this.t("moderation.dialog.cancelled"), this.t("moderation.dialog.unchanged"))
        if (step.mode === "detail") return i.isButton() && action === "back" ? this.list(target, step.back) : invalid
        if (step.mode === "confirm") {
            if (!i.isButton() || action !== "confirm") return invalid
            if (this.removing.has(step.id)) return invalid
            this.removing.add(step.id)
            try {
                if (!await this.active(target, step.id)) return invalid
                const result = await this.service.remove(target.actor, target.user, step.id)
                return this.receipt(target, "removed", result)
            } finally {
                this.removing.delete(step.id)
            }
        }
        if (i.isStringSelectMenu() && i.values.length === 1) {
            const value = i.values[0]
            if (step.mode === "info" && action === "filter") {
                const filter = filters.find(f => f === value)
                if (filter) return this.list(target, { mode: "info", filter, page: 0 })
            }
            if (step.mode === "info" && action === "detail") {
                const id = step.ids.find(id => String(id) === value)
                if (id === undefined) return invalid
                const row = (await this.service.history(target.actor, target.user)).find(r => r.user_id === target.user && r.id === id)
                if (!row) return invalid
                const base = this.session(target, { mode: "detail", back: { mode: "info", filter: step.filter, page: step.page } })
                return message(this.t(`moderation.${this.kind}.detail`, { caseId: this.label(id) }), this.caseBody(row), [
                    { type: ComponentType.ActionRow, components: [button(base + "back", this.t("moderation.history.back"))] },
                ])
            }
            if (step.mode === "remove" && action === "pick") {
                const id = step.ids.find(id => String(id) === value)
                if (id === undefined) return invalid
                const row = await this.active(target, id)
                if (row) return this.confirm(target, row)
            }
        }
        if (i.isButton() && ((action === "next" && step.next) || (action === "prev" && step.page > 0))) {
            return this.list(target, { ...step, page: step.page + (action === "next" ? 1 : -1) })
        }
        return invalid
    }

    private async active(target: Target, id: number) {
        const rows = await this.service.history(target.actor, target.user)
        return rows.find(r => r.user_id === target.user && r.id === id && status(r) === "Active")
    }

    private label(id: number) {
        return `${this.kind === "warn" ? "W" : "E"}-${id}`
    }

    private async announce(i: ModalSubmitInteraction, row: CaseRow): Promise<string> {
        const id = this.channelId
        if (!id) return ""
        try {
            const channel = await i.guild?.channels.fetch(id)
            if (!channel || channel.guildId !== i.guildId ||
                (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
                throw new DiagnosticError("Expected a text or announcement channel in the configured guild")
            }
            // Only share the explicitly advertised fields, never the private moderator receipt.
            await channel.send({
                allowedMentions: { parse: [] },
                embeds: [{
                    ...embed(this.t(`moderation.${this.kind}.issued`, { caseId: this.label(row.id) }),
                        this.t("moderation.announcement.body", {
                            member: `<@${row.user_id}>`, expiry: this.expiry(row), reason: escapeMarkdown(row.reason ?? ""),
                        })),
                    color: this.kind === "warn" ? 0xf5a623 : 0xd64545,
                }],
            })
            return this.t("moderation.announcement.sent", { channel: `<#${id}>` })
        } catch (error) {
            Logger.error(`Could not confirm announcement for ${this.label(row.id)} in channel ${id}`, "Moderation", error)
            return this.t("moderation.announcement.failed", { channelId: id })
        }
    }

    private receipt(target: Target, verb: "added" | "removed", { row, pending }: { row: CaseRow, pending: boolean }, notice = "") {
        if (row.user_id !== target.user) throw new Error("Unexpected case owner")
        return message(this.t(`moderation.${this.kind}.${verb}`, { caseId: this.label(row.id) }), this.caseBody(row, pending, notice))
    }

    private caseBody(row: CaseRow, pending = false, notice = "") {
        const details = [pending && this.t("moderation.details.pending"), notice, this.details(row, false)].filter(Boolean).join("\n")
        return this.t("moderation.details.body", { member: `<@${row.user_id}>`, details })
    }

    private expiry(row: CaseRow) {
        return row.expires_at === null ? this.t("common.permanent") : time(row.expires_at)
    }

    private details(row: CaseRow, compact: boolean) {
        const state = this.t(`moderation.filters.${status(row)}`)
        const lines = [
            this.t("moderation.details.heading", { caseId: this.label(row.id), status: state }),
            this.t("moderation.details.issued", { moderator: `<@${row.moderator_id}>`, time: time(row.created_at) }),
            this.t("moderation.details.expiry", { expiry: this.expiry(row) }),
        ]
        if (row.ended_at !== null) {
            const ended = { status: state, time: time(row.ended_at) }
            lines.push(row.ended_by
                ? this.t("moderation.details.endedBy", { ...ended, moderator: `<@${row.ended_by}>` })
                : this.t("moderation.details.ended", ended))
        }
        if (this.kind === "exile") {
            const roles = this.service.roles(row.id).map(id => `<@&${id}>`).join(" ")
            lines.push(this.t("moderation.details.roles", { roles: clip(roles, compact ? 300 : 1400) || this.t("common.none") }))
        }
        const reason = row.reason ? escapeMarkdown(row.reason) : this.t("moderation.details.notRecorded")
        lines.push(this.t("moderation.details.reason", { reason: clip(reason, compact ? 400 : 2000) }))
        return lines.join("\n")
    }

    private confirm(target: Target, row: CaseRow) {
        const base = this.session(target, { mode: "confirm", id: row.id })
        return message(this.t("moderation.dialog.remove", { caseId: this.label(row.id) }), this.caseBody(row), [
            { type: ComponentType.ActionRow, components: [
                button(base + "confirm", this.t("moderation.dialog.confirm"), false, ButtonStyle.Danger),
                button(base + "cancel", this.t("common.cancel")),
            ] },
        ])
    }

    private filterOptions(selected: Filter) {
        const labels = filters.map(value => clip(this.t(`moderation.filters.${value}`).trim(), 100))
        // Prefix every option on collision so even a translated suffix cannot clash.
        const distinct = new Set(labels).size === labels.length
        return filters.map((value, index) => ({
            label: distinct ? labels[index] : clip(`${index + 1}. ${labels[index]}`, 100),
            value, default: selected === value,
        }))
    }

    private async list(target: Target, view: View) {
        const history = await this.service.history(target.actor, target.user)
        const rows = history.filter(r => r.user_id === target.user && (view.filter === "All" || status(r) === view.filter))
        const removing = view.mode === "remove"
        const member = `<@${target.user}>`
        if (removing && !rows.length) return message(this.t(`moderation.${this.kind}.title`), this.t("moderation.dialog.noActive", { member }))
        if (removing && this.kind === "exile") return this.confirm(target, rows[0])

        const pages = Math.max(1, Math.ceil(rows.length / pageSize))
        const page = Math.min(view.page, pages - 1)
        const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
        const next = page + 1 < pages
        const base = this.session(target, { ...view, page, next, ids: visible.map(r => r.id) })
        const controls: Controls = [{ type: ComponentType.ActionRow, components: [{
            type: ComponentType.StringSelect, custom_id: base + (removing ? "pick" : "filter"),
            placeholder: clip(removing ? this.t("moderation.warn.pick") : this.t("moderation.history.filter"), 150),
            options: removing ? visible.map(r => ({ label: this.label(r.id), value: String(r.id) }))
                : this.filterOptions(view.filter),
        }] }]
        if (!removing && visible.length) controls.push({ type: ComponentType.ActionRow, components: [{
            type: ComponentType.StringSelect, custom_id: base + "detail", placeholder: clip(this.t("moderation.history.detail"), 150),
            options: visible.map(r => ({ label: this.label(r.id), value: String(r.id) })),
        }] })
        const buttons = []
        if (pages > 1) buttons.push(button(base + "prev", this.t("common.previous"), !page), button(base + "next", this.t("common.next"), !next))
        if (removing) buttons.push(button(base + "cancel", this.t("common.cancel")))
        if (buttons.length) controls.push({ type: ComponentType.ActionRow, components: buttons })
        const pagination = { page: String(page + 1), pages: String(pages) }
        const heading = removing ? this.t("moderation.warn.removeTitle", pagination)
            : this.t(`moderation.${this.kind}.history`, { ...pagination, filter: this.t(`moderation.filters.${view.filter}`) })
        const cases = visible.map(row => this.details(row, true)).join("\n\n") || this.t("moderation.history.empty")
        const activeCount = history.filter(r => r.user_id === target.user && status(r) === "Active").length
        return message(heading, this.t("moderation.history.body", {
            member, cases,
            active: this.t("moderation.history.active", { count: activeCount }),
            matching: this.t("moderation.history.matching", { count: rows.length }),
        }), controls)
    }
}
