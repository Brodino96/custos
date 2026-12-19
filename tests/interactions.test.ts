import { expect, mock, spyOn, test } from "bun:test"
import { ApplicationCommandOptionType, ApplicationCommandType, ChannelType, ComponentType, MessageFlags, ModalBuilder } from "discord.js"
import type { ChatInputCommandInteraction, Interaction } from "discord.js"
import type { CaseRow } from "../src/database/repositories/cases"
import { ModerationInteractions } from "../src/modules/moderation/interactions"
import { ModerationError, type ModerationService } from "../src/modules/moderation/service"

function row(id: number, fields: Partial<CaseRow> = {}): CaseRow {
    return {
        id, user_id: "target", moderator_id: "mod", reason: "spam", created_at: 123000, expires_at: null,
        ended_at: null, ended_by: null, end_reason: null, ...fields,
    }
}

type Payload = {
    custom_id: string
    flags: number
    embeds: { title: string, description: string }[]
    components: { component?: { custom_id: string }, components: { custom_id: string, required?: boolean, options?: { value: string }[] }[] }[]
}

function control(payload: Payload, action: string) {
    return payload.components.flatMap(r => r.components).find(c => c.custom_id.endsWith(`:${action}`))!
}

function setup(kind: "warn" | "exile" = "warn", rows = [row(1)], channelId?: string) {
    const events: string[] = []
    const service = {
        authorized: mock(() => true),
        history: mock(async (_actor: string, _user: string) => { events.push("history"); return rows }),
        add: mock(async (_actor: string, _user: string, _reason: string, _duration: number | null) => {
            events.push("add")
            return { row: row(7), pending: true }
        }),
        remove: mock(async (_actor: string, _user: string, id: number) => ({ row: row(id), pending: false })),
        roles: mock((_id: number) => ["321"]),
    }
    const ui = new ModerationInteractions(kind, service as unknown as ModerationService, channelId)
    const channel = {
        name: "notices", guildId: "guild", type: ChannelType.GuildText as ChannelType,
        send: mock(async (_message: unknown) => { events.push("posted") }),
    }
    const channels = { cache: new Map([["123", channel]]), fetch: mock(async (_id: string) => channel) }
    const member = { id: "actor" }
    const replies: Payload[] = []
    const interaction = {
        user: { id: "actor" }, guildId: "guild", guild: { channels, members: { cache: new Map([["actor", member]]) } },
        showModal: async (payload: Parameters<typeof ModalBuilder.from>[0]) => {
            events.push("modal")
            replies.push(ModalBuilder.from(payload).toJSON() as unknown as Payload)
        },
        deferReply: async (payload: Payload) => { events.push(`defer:${payload.flags}`) },
        deferUpdate: async () => { events.push("update") },
        editReply: async (payload: Payload) => { events.push("edit"); replies.push(payload) },
        reply: async (payload: Payload) => { events.push("reply"); replies.push(payload) },
    }
    async function command(mode: string) {
        if (!ui.command.interactive) throw new Error("Expected interactive command")
        await ui.command.execute({ ...interaction, options: {
            getSubcommand: () => mode, getUser: () => ({ id: "target" }),
        } } as unknown as ChatInputCommandInteraction)
        return replies.at(-1)!
    }
    async function submit(customId: string, type = "button", value = "1d", extra = {}) {
        await ui.handle({
            ...interaction, customId, isButton: () => type === "button", isStringSelectMenu: () => type === "select",
            isModalSubmit: () => type === "modal", values: [value],
            fields: { getTextInputValue: (name: string) => name === "reason" ? "  spam  " : value, getCheckbox: () => false }, ...extra,
        } as unknown as Interaction)
        return replies.at(-1)!
    }
    return { command, submit, service, events, ui, member, replies, channel, channels }
}

test("both commands require a member, open immediately and consume exactly one concurrent submission", async () => {
    for (const kind of ["warn", "exile"] as const) {
        const { ui, service, command, submit, events, member, replies } = setup(kind)
        expect(ui.command.data).toMatchObject({ type: ApplicationCommandType.ChatInput, name: kind,
            options: ["add", "remove", "info"].map(name => ({ name, type: ApplicationCommandOptionType.Subcommand,
                options: [{ name: "member", type: ApplicationCommandOptionType.User, required: true }] })),
        })
        const modal = await command("add")
        expect(service.authorized).toHaveBeenCalledWith(member)
        expect(events).toEqual(["modal"])
        expect(modal.components.map(r => r.component)).toEqual([
            expect.objectContaining({ custom_id: "reason", required: true }), expect.objectContaining({ custom_id: "duration", required: true }),
        ])
        await Promise.all([submit(modal.custom_id, "modal", "2h"), submit(modal.custom_id, "modal")])
        expect(events[1]).toBe(`defer:${MessageFlags.Ephemeral}`)
        expect(service.add).toHaveBeenCalledTimes(1)
        expect(service.add).toHaveBeenCalledWith("actor", "target", "spam", 7200000)
        expect(JSON.stringify(replies)).toContain(kind === "warn" ? "W-7" : "E-7")
        expect(JSON.stringify(replies)).toContain("pending")
    }
})

const publish = { fields: {
    getTextInputValue: (key: string) => key === "reason" ? "spam" : "1d",
    getCheckbox: (key: string) => key === "announce",
} }

for (const kind of ["warn", "exile"] as const) {
    test(`${kind}: unchecked cases stay private and a checked submission posts exactly once`, async () => {
        const { command, submit, service, channel, channels } = setup(kind, [], "123")
        const modal = await command("add")
        expect(modal.components[2]).toMatchObject({ type: ComponentType.Label,
            component: { type: ComponentType.Checkbox, custom_id: "announce", default: false } })
        expect(JSON.stringify(modal)).toContain("#notices")
        await submit(modal.custom_id, "modal")
        expect(channels.fetch).not.toHaveBeenCalled()
        const next = await command("add")
        channel.type = kind === "warn" ? ChannelType.GuildText : ChannelType.GuildAnnouncement
        service.add.mockResolvedValueOnce({ row: row(8, { reason: "@everyone spam", expires_at: kind === "warn" ? 160000 : null }), pending: false })
        const receipt = await submit(next.custom_id, "modal", "", publish)
        await submit(next.custom_id, "modal", "", publish)
        expect(receipt.embeds[0].description).toContain("Announced in <#123>")
        expect(channels.fetch).toHaveBeenCalledWith("123")
        expect(channel.send).toHaveBeenCalledTimes(1)
        const sent = channel.send.mock.calls[0][0]
        expect(sent).toMatchObject({ allowedMentions: { parse: [] } })
        const text = JSON.stringify(sent)
        for (const value of ["<@target>", "spam", kind === "warn" ? "W-8" : "E-8", kind === "warn" ? "<t:160:F>" : "Permanent"]) expect(text).toContain(value)
        expect(text).not.toContain("<@mod>")
        expect(service.roles.mock.calls.length).toBe(kind === "exile" ? 2 : 0)
        expect(text).not.toContain("<@&321>")
    })
}

test("delivery errors never retry a case or leak the underlying error", async () => {
    const { command, submit, channel, service } = setup("warn", [], "123")
    channel.send.mockRejectedValueOnce(new Error("private API error"))
    const reply = await submit((await command("add")).custom_id, "modal", "", publish)
    expect(reply.embeds[0].description).toContain("Case saved")
    expect(JSON.stringify(reply)).not.toContain("private API error")
    expect(service.add).toHaveBeenCalledTimes(1)
    channel.guildId = "different"
    await submit((await command("add")).custom_id, "modal", "", publish)
    channel.guildId = "guild"
    channel.type = ChannelType.GuildVoice
    await submit((await command("add")).custom_id, "modal", "", publish)
    expect(channel.send).toHaveBeenCalledTimes(1)
})

test("disabled announcements and rejected cases never post even if a checkbox value is supplied", async () => {
    for (const id of [undefined, "123"]) {
        const { command, submit, channels, service } = setup("exile", [], id)
        if (id) service.add.mockRejectedValueOnce(new ModerationError("Permission revoked"))
        await submit((await command("add")).custom_id, "modal", "", publish)
        expect(channels.fetch).not.toHaveBeenCalled()
    }
})

test("only explicit permanent durations become null; empty reasons and malformed durations never write", async () => {
    const { command, submit, service } = setup()
    for (const input of ["", "forever?", "0h"]) {
        const result = await submit((await command("add")).custom_id, "modal", input)
        expect(result.embeds[0].description).toContain("permanent")
    }
    await submit((await command("add")).custom_id, "modal", "1h", { fields: { getTextInputValue: () => " " } })
    expect(service.add).not.toHaveBeenCalled()
    for (const input of ["permanent", "infinite"]) await submit((await command("add")).custom_id, "modal", input)
    expect(service.add.mock.calls.map(args => args[3])).toEqual([null, null])
})

test("reject unauthorized modal opens and show only safe service errors after authorization changes", async () => {
    const { command, submit, service, events } = setup()
    service.authorized.mockReturnValueOnce(false)
    expect((await command("add")).flags).toBe(MessageFlags.Ephemeral)
    expect(events).toEqual(["reply"])
    const modal = await command("add")
    service.add.mockRejectedValueOnce(new ModerationError("Permission revoked"))
    expect((await submit(modal.custom_id, "modal")).embeds[0].description).toBe("Permission revoked")
    service.history.mockRejectedValueOnce(new Error("private SQL error"))
    expect(JSON.stringify(await command("info"))).not.toContain("private SQL error")
})

test("wrong namespace is ignored; actor and guild mismatches cannot consume a modal; expired sessions fail closed", async () => {
    const { command, submit, service, events } = setup()
    const modal = await command("add")
    await submit("another:module")
    await submit(modal.custom_id.replace(":warn:", ":exile:"), "modal")
    expect(events).toEqual(["modal"])
    for (const extra of [{ guildId: "other" }, { user: { id: "other" } }]) {
        expect((await submit(modal.custom_id, "modal", "1d", extra)).flags).toBe(MessageFlags.Ephemeral)
    }
    await submit(modal.custom_id, "modal")
    expect(service.add).toHaveBeenCalledTimes(1)
    const late = await command("add")
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 600000)
    try {
        expect((await submit(late.custom_id, "modal")).flags).toBe(MessageFlags.Ephemeral)
        expect(service.add).toHaveBeenCalledTimes(1)
    } finally { clock.mockRestore() }
})

test("warning selection is limited to active cases on the displayed page; cancellation invalidates confirmation", async () => {
    const rows = [1, 2, 3, 4, 5].map(id => row(id))
    rows.push(row(6, { user_id: "other" }), row(7, { ended_at: 200000, end_reason: "removed" }))
    const { command, submit, service, events } = setup("warn", rows)
    const first = await command("remove")
    expect(events).toEqual([`defer:${MessageFlags.Ephemeral}`, "history", "edit"])
    await submit(control(first, "pick").custom_id, "select", "5")
    expect(service.history).toHaveBeenCalledTimes(1)
    const next = control(await command("remove"), "next").custom_id
    const second = await submit(next)
    expect(events.slice(-3)).toEqual(["update", "history", "edit"])
    expect(control(second, "pick").options?.map(o => o.value)).toEqual(["5"])
    expect((await submit(next)).flags).toBe(MessageFlags.Ephemeral)
    const dialog = await submit(control(second, "pick").custom_id, "select", "5")
    expect(dialog.embeds[0].title).toContain("W-5")
    const cancelled = await submit(control(dialog, "cancel").custom_id)
    expect(cancelled.components).toEqual([])
    await submit(control(dialog, "confirm").custom_id)
    expect(service.remove).not.toHaveBeenCalled()
})

test("confirm rechecks ownership and active state; simultaneous dialogs cannot remove twice", async () => {
    const rows = [row(5)]
    const { command, submit, service } = setup("warn", rows)
    async function confirmId() {
        const dialog = await submit(control(await command("remove"), "pick").custom_id, "select", "5")
        return control(dialog, "confirm").custom_id
    }
    for (const changed of [row(5, { user_id: "other" }), row(5, { ended_at: 150000, end_reason: "expired" }), row(9)]) {
        const id = await confirmId()
        rows[0] = changed
        await submit(id)
        rows[0] = row(5)
    }
    expect(service.remove).not.toHaveBeenCalled()
    const a = await confirmId(), b = await confirmId()
    await Promise.all([submit(a), submit(b), submit(a)])
    expect(service.remove).toHaveBeenCalledTimes(1)
    expect(service.remove).toHaveBeenCalledWith("actor", "target", 5)
})

test("a timed open case can be selected and removed", async () => {
    const { command, submit, service } = setup("warn", [row(2, { expires_at: Date.now() + 60000 })])
    const dialog = await submit(control(await command("remove"), "pick").custom_id, "select", "2")
    await submit(control(dialog, "confirm").custom_id)
    expect(service.remove).toHaveBeenCalledWith("actor", "target", 2)
})

test("info reveals full reasons on demand and returns to the same page", async () => {
    const rows = [1, 2, 3, 4, 5].map(id => row(id, { reason: "x".repeat(950) + "end of reason" }))
    const { command, submit } = setup("warn", rows)
    const page = await submit(control(await command("info"), "next").custom_id)
    const detail = await submit(control(page, "detail").custom_id, "select", "5")
    expect(detail.embeds[0].description).toContain("end of reason")
    expect((await submit(control(detail, "back").custom_id)).embeds[0].title).toContain("2/2")
})

test("exile uses a single confirmation with saved roles and never targets a replacement exile", async () => {
    const rows = [row(3)]
    const { command, submit, service } = setup("exile", rows)
    const dialog = await command("remove")
    expect(dialog.embeds[0].description).toContain("<@&321>")
    expect(control(dialog, "pick")).toBeUndefined()
    rows[0] = row(4)
    await submit(control(dialog, "confirm").custom_id)
    expect(service.remove).not.toHaveBeenCalled()
    await submit(control(await command("remove"), "confirm").custom_id)
    expect(service.remove).toHaveBeenCalledWith("actor", "target", 4)
    rows.length = 0
    expect((await command("remove")).components).toEqual([])
})

test("history handles long reasons and snapshots, filters reset pages and render attribution privately", async () => {
    const rows = [1, 2, 3, 4].map(id => row(id, { reason: "@everyone **".repeat(500) }))
    rows.push(row(5, { ended_at: 150000, ended_by: "remover", end_reason: "removed" }),
        row(6, { expires_at: 160000, ended_at: 160000, end_reason: "expired" }))
    const { command, submit, service } = setup("exile", rows)
    service.roles.mockReturnValue(Array(250).fill("123456789012345678"))
    const first = await command("info")
    expect(first).toMatchObject({ allowedMentions: { parse: [] } })
    expect(first.embeds[0].description.length).toBeLessThanOrEqual(4096)
    expect(first.embeds[0].description).toContain("E-4")
    const next = await submit(control(first, "next").custom_id)
    const removed = await submit(control(next, "filter").custom_id, "select", "Removed")
    for (const text of ["E-5", "Removed", "<@mod>", "<@remover>", "<t:123:F>", "<t:150:F>", "spam"]) {
        expect(removed.embeds[0].description).toContain(text)
    }
    expect(removed.embeds[0].description).not.toContain("E-6")
    const expired = await submit(control(removed, "filter").custom_id, "select", "Expired")
    expect(expired.embeds[0].description).toContain("E-6")
    expect(expired.embeds[0].description).toContain("<t:160:F>")
})
