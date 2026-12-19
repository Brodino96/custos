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
import { parseModerationDuration } from "../../utils/duration"
import Logger from "../../utils/logger"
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
const stale = "This action is invalid or expired. Run the command again."
const durationHelp = "Enter a duration such as 1d, or explicitly enter permanent or infinite."

function clip(text: string, limit: number) {
    return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function message(title: string, description: string, components: Controls = []) {
    return { embeds: [{ title, description: clip(description, 4096) }], components, allowedMentions: { parse: [] } }
}

function failure(error: unknown) {
    return message("Moderation", error instanceof ModerationError ? error.message : "Something went wrong. Check the case history before retrying.")
}

function button(custom_id: string, label: string, disabled = false,
    style: APIButtonComponentWithCustomId["style"] = ButtonStyle.Secondary): APIButtonComponentWithCustomId {
    return { type: ComponentType.Button, custom_id, label, disabled, style }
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
    private readonly noun: string

    constructor(private readonly kind: Kind, private readonly service: ModerationService,
        private readonly channelId?: string | null) {
        this.prefix = `moderation:${kind}:`
        this.noun = kind === "warn" ? "Warning" : "Exile"
        this.command = {
            data: {
                type: ApplicationCommandType.ChatInput, name: kind, description: `Manage member ${this.noun.toLowerCase()}s`,
                options: ["add", "remove", "info"].map(name => ({
                    type: ApplicationCommandOptionType.Subcommand as const, name,
                    description: `${this.noun}: ${name === "info" ? "view history" : name}`,
                    options: [{ type: ApplicationCommandOptionType.User as const, name: "member", description: "Member to moderate", required: true }],
                })),
            },
            interactive: true,
            execute: async (i: ChatInputCommandInteraction) => this.execute(i),
        }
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
                    await i.reply({ ...message("Access denied", "You need moderator permission to do that."), flags: MessageFlags.Ephemeral })
                    return
                }
                const channelName = this.channelId && i.guild?.channels.cache.get(this.channelId)?.name
                await i.showModal({
                    custom_id: this.session(target, { mode }) + "submit", title: `Add ${this.noun.toLowerCase()} · ${target.user}`,
                    components: [
                        { type: ComponentType.Label, label: "Reason", component: {
                            type: ComponentType.TextInput, custom_id: "reason", required: true,
                            style: TextInputStyle.Paragraph, max_length: 1000,
                        } },
                        { type: ComponentType.Label, label: "Duration (e.g. 1d, permanent or infinite)", component: {
                            type: ComponentType.TextInput, custom_id: "duration",
                            style: TextInputStyle.Short, required: true, max_length: 64,
                        } },
                        ...(this.channelId ? [{
                            type: ComponentType.Label as const, label: "Announce in channel",
                            description: `Share the member, case ID, reason and expiry in ${channelName ? `#${clip(channelName, 48)}` : `channel ${this.channelId}`}.`,
                            component: { type: ComponentType.Checkbox as const, custom_id: "announce", default: false },
                        }] : []),
                    ],
                })
            } catch (error) {
                await i.reply({ ...failure(error), flags: MessageFlags.Ephemeral })
            }
            return
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral })
        const view: View = mode === "remove" ? { mode, filter: "Active", page: 0 } : { mode: "info", filter: "All", page: 0 }
        await i.editReply(await this.list(target, view).catch(failure))
    }

    public async handle(i: Interaction): Promise<void> {
        if (!i.isButton() && !i.isStringSelectMenu() && !i.isModalSubmit()) return
        if (!i.customId.startsWith(this.prefix)) return
        const [key, action, extra] = i.customId.slice(this.prefix.length).split(":")
        const session = this.sessions.get(key)
        if (!session || extra !== undefined || session.deadline <= Date.now() ||
            session.target.actor !== i.user.id || session.target.guild !== i.guildId) {
            await i.reply({ ...message("Unavailable", stale), flags: MessageFlags.Ephemeral })
            return
        }
        // Claim the entire view before the first await, including sibling buttons.
        this.sessions.delete(key)
        if (i.isModalSubmit()) await i.deferReply({ flags: MessageFlags.Ephemeral })
        else await i.deferUpdate()
        await i.editReply(await this.advance(i, session, action).catch(failure))
    }

    private async advance(i: Control, { target, step }: Session, action: string) {
        const invalid = message("Unavailable", stale)
        if (step.mode === "add") {
            if (!i.isModalSubmit() || action !== "submit") return invalid
            const reason = i.fields.getTextInputValue("reason").trim()
            const input = i.fields.getTextInputValue("duration").trim()
            if (!reason || reason.length > 1000) return message("Invalid reason", "Enter a reason of 1–1000 characters.")
            let duration: number | null
            try {
                if (!input || input.length > 64) return message("Invalid duration", durationHelp)
                duration = parseModerationDuration(input)
            } catch {
                return message("Invalid duration", durationHelp)
            }
            const announce = this.channelId && i.fields.getCheckbox("announce") === true
            const result = await this.service.add(target.actor, target.user, reason, duration)
            const notice = announce ? await this.announce(i, result.row) : ""
            return this.receipt(target, "added", result, notice)
        }
        if (i.isButton() && action === "cancel") return message("Cancelled", "No changes were made.")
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
                return message(`${this.noun} ${this.label(id)}`, `Member: <@${target.user}>\n${this.details(row, false)}`, [
                    { type: ComponentType.ActionRow, components: [button(base + "back", "Back to history")] },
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
                throw new Error("Invalid announcement destination")
            }
            // Only share the explicitly advertised fields, never the private moderator receipt.
            await channel.send({
                allowedMentions: { parse: [] },
                embeds: [{
                    title: `${this.noun} issued · ${this.label(row.id)}`,
                    color: this.kind === "warn" ? 0xf5a623 : 0xd64545,
                    description: `Member: <@${row.user_id}>\nExpiry: ${row.expires_at === null ? "Permanent" : time(row.expires_at)}\n\n**Reason**\n${escapeMarkdown(row.reason ?? "")}`,
                }],
            })
            return `Announced in <#${id}>.`
        } catch {
            Logger.error(`Could not confirm announcement for ${this.label(row.id)} in channel ${id}`)
            return `Case saved, but announcement delivery could not be confirmed. Check channel ${id} and bot permissions. Do not resubmit the case.`
        }
    }

    private receipt(target: Target, verb: string, { row, pending }: { row: CaseRow, pending: boolean }, notice = "") {
        if (row.user_id !== target.user) throw new Error("Unexpected case owner")
        return message(`${this.noun} ${this.label(row.id)} ${verb}`,
            `Member: <@${target.user}>${pending ? "\nRole updates pending." : ""}${notice ? `\n${notice}` : ""}\n${this.details(row, false)}`)
    }

    private details(row: CaseRow, compact: boolean) {
        const lines = [
            `**${this.label(row.id)} · ${status(row)}**`,
            `Moderator: <@${row.moderator_id}> · Issued: ${time(row.created_at)}`,
            `Expiry: ${row.expires_at === null ? "Permanent" : time(row.expires_at)}`,
        ]
        if (row.ended_at !== null) lines.push(`${status(row)}: ${time(row.ended_at)}${row.ended_by ? ` by <@${row.ended_by}>` : ""}`)
        if (this.kind === "exile") {
            const roles = this.service.roles(row.id).map(id => `<@&${id}>`).join(" ")
            lines.push(`Saved roles: ${clip(roles, compact ? 300 : 1400) || "None"}`)
        }
        lines.push(`Reason: ${clip(escapeMarkdown(row.reason || "Not recorded"), compact ? 400 : 2000)}`)
        return lines.join("\n")
    }

    private confirm(target: Target, row: CaseRow) {
        const base = this.session(target, { mode: "confirm", id: row.id })
        return message(`Remove ${this.label(row.id)}?`, `Member: <@${target.user}>\n${this.details(row, false)}`, [
            { type: ComponentType.ActionRow, components: [
                button(base + "confirm", "Confirm removal", false, ButtonStyle.Danger), button(base + "cancel", "Cancel"),
            ] },
        ])
    }

    private async list(target: Target, view: View) {
        const history = await this.service.history(target.actor, target.user)
        const rows = history.filter(r => r.user_id === target.user && (view.filter === "All" || status(r) === view.filter))
        const removing = view.mode === "remove"
        if (removing && !rows.length) return message(this.noun, `No active cases for <@${target.user}>.`)
        if (removing && this.kind === "exile") return this.confirm(target, rows[0])

        const pages = Math.max(1, Math.ceil(rows.length / pageSize))
        const page = Math.min(view.page, pages - 1)
        const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
        const next = page + 1 < pages
        const base = this.session(target, { ...view, page, next, ids: visible.map(r => r.id) })
        const controls: Controls = [{ type: ComponentType.ActionRow, components: [{
            type: ComponentType.StringSelect, custom_id: base + (removing ? "pick" : "filter"),
            placeholder: removing ? "Choose a warning to remove" : "Filter by status",
            options: removing ? visible.map(r => ({ label: this.label(r.id), value: String(r.id) }))
                : filters.map(value => ({ label: value, value, default: view.filter === value })),
        }] }]
        if (!removing && visible.length) controls.push({ type: ComponentType.ActionRow, components: [{
            type: ComponentType.StringSelect, custom_id: base + "detail", placeholder: "View full case details",
            options: visible.map(r => ({ label: this.label(r.id), value: String(r.id) })),
        }] })
        const buttons = []
        if (pages > 1) buttons.push(button(base + "prev", "Previous", !page), button(base + "next", "Next", !next))
        if (removing) buttons.push(button(base + "cancel", "Cancel"))
        if (buttons.length) controls.push({ type: ComponentType.ActionRow, components: buttons })
        const heading = removing ? "Remove warning" : `${this.noun} history · ${view.filter}`
        const body = visible.map(row => this.details(row, true)).join("\n\n") || "No matching cases."
        const activeCount = history.filter(r => r.user_id === target.user && status(r) === "Active").length
        return message(`${heading} · ${page + 1}/${pages}`, `Member: <@${target.user}> · ${activeCount} active · ${rows.length} matching\n\n${body}`, controls)
    }
}
