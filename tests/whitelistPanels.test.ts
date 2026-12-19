import { expect, spyOn, test } from "bun:test"
import { ChannelType, ComponentType, MessageFlags, type APIEmbed } from "discord.js"
import type { Bot } from "../src/core/bot"
import type { Application } from "../src/database/repositories/whitelist"
import { WhitelistPanels } from "../src/modules/whitelist/panels"
import Logger, { DiagnosticError } from "../src/utils/logger"
import type { WhitelistConfig } from "../src/utils/whitelistConfig"

type Payload = {
    embeds: APIEmbed[]
    components: { toJSON(): { components: { custom_id: string }[] } }[]
    allowedMentions: { parse: string[] }
    flags?: number
    content?: string
}

function ids(payload: Payload) {
    return payload.components[0].toJSON().components.map(button => button.custom_id)
}

function fixture() {
    const settings = {
        applicationChannelId: "public", reviewChannelId: "staff", staffRoles: ["mod"],
        panel: { title: "Candidatura", description: "Compila il modulo" },
        form: { fields: [{ id: "why", label: "Perché?" }, { id: "when", label: "Quando?" }] },
    }
    const app: Application = {
        id: 17, revision: 3, status: "pending", userId: "123", submittedAt: 1, updatedAt: 2,
        reviewerId: null, decidedAt: null, reason: null,
        answers: { why: "**secret** <@456> @everyone", when: "oggi" },
    }
    const queue: Application[] = [app, { ...app, id: 18, userId: "999", answers: { why: "later" } }]
    const refs = new Map<string, { channelId: string, messageId: string }>()
    const whitelist = {
        oldest: () => queue[0] ?? null, count: () => queue.length,
        message: (key: string) => refs.get(key) ?? null,
        saveMessage: (key: string, channelId: string, messageId: string) => refs.set(key, { channelId, messageId }),
    }
    const me = { id: "bot" }
    function channel(id: string) {
        const state = {
            pins: 0, fetchError: 0,
            beforeEdit: async () => {}, beforeDelete: async () => {}, beforeSend: async () => {},
        }
        function makeMessage(payload: Payload, index: number) {
            const message = {
                id: `${id}-${index}`, channelId: id, author: { ...me }, payload, edits: 0,
                deleted: false, webhookId: null as string | null,
                get components() {
                    return this.payload.components?.map(row => ({ type: ComponentType.ActionRow,
                        components: row.toJSON().components.map(c => ({ type: ComponentType.Button, customId: c.custom_id })) }))
                },
                delete: async () => { await state.beforeDelete(); message.deleted = true },
                pin: async () => { state.pins++ },
                edit: async (next: Payload) => { await state.beforeEdit(); message.payload = next; message.edits++ },
            }
            return message
        }
        const sent: ReturnType<typeof makeMessage>[] = []
        async function send(payload: Payload) {
            await state.beforeSend()
            const message = makeMessage(payload, sent.length)
            sent.push(message)
            return message
        }
        return {
            id, guildId: "guild", type: ChannelType.GuildText as ChannelType, state, sent, send,
            get permissionOverwrites() { throw new Error("Do not inspect channel overrides") },
            permissionsFor() { throw new Error("Do not preflight channel permissions") },
            messages: { fetch: async ({ message, force }: { message: string, force: boolean }) => {
                expect(force).toBe(true)
                const found = sent.find(item => item.id === message && !item.deleted)
                if (!found || state.fetchError) throw { code: state.fetchError || 10008 }
                return found
            } },
        }
    }
    const pub = channel("public"), staff = channel("staff"), next = channel("next")
    const user = { username: "alice", createdTimestamp: 1234567, displayAvatarURL: () => "https://example.org/avatar.png" }
    const guild = {
        id: "guild",
        members: { me, fetch: async () => ({ user, joinedTimestamp: 5678999 }) },
        channels: { fetch: async (id: string) => [pub, staff, next].find(c => c.id === id) ?? null },
    }
    const bot = {
        guild, db: { whitelist }, client: { user: me, users: { fetch: async () => user } },
        t: (key: string, params?: object) => key + (params ? JSON.stringify(params) : ""),
    }
    const start = () => new WhitelistPanels(bot as unknown as Bot, settings as unknown as WhitelistConfig)
    return { pub, staff, next, settings, guild, app, queue, refs, start, panels: start() }
}

test("public copy stays separate from the oldest pending application and revision-bound controls", async () => {
    const { panels, pub, staff, settings, queue } = fixture()
    await panels.init()
    expect(pub.sent[0].payload.embeds).toEqual([settings.panel])
    expect(ids(pub.sent[0].payload)).toEqual(["wl:apply", "wl:status"])
    const review = staff.sent[0].payload
    expect(ids(review)).toEqual(["wl:approve:17:3", "wl:deny:17:3", "wl:refresh"])
    expect(review.allowedMentions.parse).toEqual([])
    const embed = review.embeds[0]
    expect(embed.title).toContain('"count":2')
    expect(embed.thumbnail?.url).toBe("https://example.org/avatar.png")
    for (const value of ["<@123>", "alice", "<t:1234:F>", "<t:5678:F>"]) expect(embed.description).toContain(value)
    expect(embed.fields?.map(field => field.name)).toEqual(["Perché?", "Quando?"])
    expect(embed.fields?.[0].value).toContain("\\*\\*secret\\*\\*")
    expect(embed.fields?.[1].value).toBe("oggi")
    for (const value of ["later", "@everyone", "<@456>"]) expect(JSON.stringify(review)).not.toContain(value)
    queue.length = 0
    await panels.refresh()
    expect(ids(staff.sent[0].payload)).toEqual(["wl:refresh"])
    expect(staff.sent[0].payload.embeds).toEqual([{ description: "whitelist.panel.empty" }])
})

test("invalid channel destinations fail before either send", async () => {
    const invalid: ((f: ReturnType<typeof fixture>) => void)[] = [
        f => { f.settings.applicationChannelId = "staff" },
        f => { f.settings.reviewChannelId = "missing" },
        f => { f.staff.type = ChannelType.PrivateThread },
        f => { f.pub.type = ChannelType.GuildAnnouncement },
    ]
    for (const change of invalid) {
        const f = fixture()
        change(f)
        await expect(f.panels.init()).rejects.toThrow()
        expect(f.pub.sent.length + f.staff.sent.length).toBe(0)
    }
})

test("reuse owned messages across restarts, ignore foreign authors and never follow a review ref into public", async () => {
    const { panels, start, staff, pub, refs } = fixture()
    await panels.init()
    await start().init()
    expect(staff.sent).toHaveLength(1)
    expect(staff.state.pins).toBe(1)
    expect(pub.sent[0].edits).toBe(1)
    staff.sent[0].author.id = "someone-else"
    await panels.refresh()
    expect(staff.sent[0].edits).toBe(1)
    expect(staff.sent).toHaveLength(2)
    refs.set("review", refs.get("application")!)
    await panels.refresh()
    expect(refs.get("review")?.channelId).toBe("staff")
    expect(pub.sent[0].edits).toBe(1)
    expect(pub.sent[0].deleted).toBe(false)
    expect(JSON.stringify(pub.sent)).not.toContain("secret")
})

test("duplicate deletion events and missed deletions create one replacement each", async () => {
    const { panels, pub, staff, refs } = fixture()
    await panels.init()
    const id = staff.sent[0].id
    await Promise.all([panels.deleted(id), panels.deleted(id), panels.deleted("unrelated")])
    expect(staff.sent).toHaveLength(2)
    expect(refs.get("review")?.messageId).toBe(staff.sent[1].id)
    pub.state.fetchError = 10008
    await panels.repair()
    expect(pub.sent).toHaveLength(2)
    expect(refs.get("application")?.messageId).toBe(pub.sent[1].id)
})

test("transient errors do not duplicate panels or poison later renders; slow edits cannot win", async () => {
    const { panels, staff, queue } = fixture()
    await panels.init()
    staff.state.fetchError = 50013
    await expect(panels.refresh()).rejects.toMatchObject({ code: 50013 })
    staff.state.fetchError = 0
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    staff.state.beforeEdit = async () => {
        staff.state.beforeEdit = async () => {}
        started.resolve()
        await release.promise
    }
    const slow = panels.refresh()
    await started.promise
    queue.shift()
    const next = panels.refresh()
    await Bun.sleep(0)
    expect(staff.sent[0].edits).toBe(0)
    release.resolve()
    await Promise.all([slow, next])
    expect(staff.sent).toHaveLength(1)
    expect(ids(staff.sent[0].payload)[0]).toBe("wl:approve:18:3")
})

test("audit events omit answers and reasons; review and application destinations remain separate", async () => {
    const { panels, staff, pub, settings, app } = fixture()
    await panels.init()
    for (const event of ["submitted", "edited", "approved", "denied"] as const) {
        await panels.log(event, { ...app, reviewerId: "456", reason: "confidential" })
        const { payload } = staff.sent.at(-1)!
        expect(payload.content).toContain(event)
        expect(payload.allowedMentions.parse).toEqual([])
        expect(payload.flags).toBe(MessageFlags.SuppressNotifications)
        expect(JSON.stringify(payload)).not.toMatch(/secret|confidential|oggi/)
    }
    settings.reviewChannelId = "public"
    await expect(panels.repair()).rejects.toThrow()
    expect(staff.sent).toHaveLength(5)
    expect(pub.sent).toHaveLength(1)
    expect(staff.sent[0].edits).toBe(0)
})

test("long escaped answers share the embed budget without dropping later fields", async () => {
    const { panels, staff, settings, app } = fixture()
    settings.form.fields = Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, label: `Q${i}` }))
    app.answers = {}
    for (const { id } of settings.form.fields) app.answers[id] = "*".repeat(796) + "```" + id
    await panels.init()
    const { embeds } = staff.sent[0].payload
    const fields = embeds.flatMap(e => e.fields ?? [])
    expect(fields.map(f => f.name)).toEqual(settings.form.fields.map(f => f.label))
    for (const [i, field] of fields.entries()) {
        expect(field.value.split("```")).toHaveLength(3)
        expect(field.value).toContain(`${i}\n\`\`\``)
        expect(field.value).not.toContain("…")
    }
    expect(embeds.every(e => e.fields!.length <= 25)).toBe(true)
    expect(fields.every(f => f.value.length <= 1024 && f.value.isWellFormed())).toBe(true)
    const size = embeds[0].title!.length + embeds[0].description!.length
    expect(fields.reduce((n, f) => n + f.name.length + f.value.length, size)).toBeLessThanOrEqual(6000)
})

test("startup, refresh, repair and logs never inspect Discord permission overrides", async () => {
    const { staff, panels, app } = fixture()
    await panels.init()
    await panels.refresh()
    await panels.repair()
    await panels.log("edited", app)
    expect(staff.sent).toHaveLength(2)
    expect(staff.sent[0].edits).toBe(2)
})

test("a channel move removes the verified old review before publishing its replacement", async () => {
    for (const empty of [false, true]) {
        const { queue, panels, start, staff, next, settings, refs } = fixture()
        if (empty) queue.length = 0
        await panels.init()
        settings.reviewChannelId = next.id
        next.state.beforeSend = async () => {
            expect(staff.sent[0].deleted).toBe(true)
            expect(refs.get("review")?.channelId).toBe(staff.id)
        }
        await start().init()
        expect(refs.get("review")?.channelId).toBe(next.id)
        expect(staff.sent[0].edits).toBe(0)
    }
})

test("migration never deletes a foreign, webhook, cross-guild or unrelated bot message", async () => {
    for (const kind of ["foreign", "webhook", "guild", "other", "mismatched"]) {
        const { panels, staff, next, pub, settings } = fixture()
        await panels.init()
        const old = staff.sent[0]
        if (kind === "foreign") old.author.id = "another"
        if (kind === "webhook") old.webhookId = "webhook"
        if (kind === "guild") staff.guildId = "another"
        if (kind === "other") old.payload = pub.sent[0].payload
        if (kind === "mismatched") old.channelId = pub.id
        settings.reviewChannelId = next.id
        await panels.refresh()
        expect(old.deleted).toBe(false)
        expect(next.sent).toHaveLength(1)
    }
})

test("missing old channels or messages are harmless; failed cleanup keeps the old ref for retry", async () => {
    for (const code of [10003, 10008, 50013]) {
        const { panels, staff, next, settings, refs, guild } = fixture()
        await panels.init()
        settings.reviewChannelId = next.id
        if (code === 10003) {
            const fetch = guild.channels.fetch
            guild.channels.fetch = async id => { if (id === staff.id) throw { code }; return fetch(id) }
        } else if (code === 10008) staff.state.fetchError = code
        else {
            staff.state.beforeDelete = async () => { throw { code } }
            await expect(panels.repair()).rejects.toMatchObject({ code })
            expect(refs.get("review")?.channelId).toBe(staff.id)
            expect(next.sent).toHaveLength(0)
            staff.state.beforeDelete = async () => {}
        }
        await panels.repair()
        expect(refs.get("review")?.channelId).toBe(next.id)
    }
})

test("startup, edits and audit failures expose only safe diagnostics, not Discord request bodies", async () => {
    const { panels, staff, app } = fixture()
    const original = Object.assign(new Error("private detail"), {
        code: 50035, requestBody: { json: app.answers }, rawError: "private detail", cause: new Error("private cause"),
    })
    const fail = async () => { throw original }
    const logger = spyOn(Logger, "error").mockImplementation(() => {})
    async function safe(result: Promise<void>) {
        const error = await result.catch(err => err)
        expect(error).toBeInstanceOf(DiagnosticError)
        expect(error.code).toBe(50035)
        expect(error.message).toContain("50035")
        expect(Bun.inspect(error) + JSON.stringify(error)).not.toMatch(/requestBody|secret|private|rawError/)
        expect(error.cause).toBeUndefined()
    }
    try {
        staff.state.beforeSend = fail
        await safe(panels.init())
        staff.state.beforeSend = async () => {}
        await panels.init()
        staff.state.beforeEdit = fail
        await safe(panels.refresh())
        staff.state.beforeSend = fail
        await safe(panels.log("submitted", app))
        expect(logger).toHaveBeenCalledTimes(3)
        for (const [text, scope, error] of logger.mock.calls) {
            expect(scope).toBe("Whitelist")
            expect(error).toBe(original)
            expect(text).toContain("50035")
            expect(text).not.toMatch(/requestBody|secret|private|rawError/)
        }
    } finally { logger.mockRestore() }
})

test("restart shows retired submitted fields by ID, never new, inherited or hidden data", async () => {
    const { panels, start, settings, app, staff, pub } = fixture()
    await panels.init()
    settings.form.fields = [{ id: "when", label: "When?" }, { id: "new", label: "Unanswered" }]
    Object.setPrototypeOf(app.answers, { new: "inherited" })
    Object.defineProperty(app.answers, "hidden", { value: "hidden" })
    app.answers["invalid:key"] = "invalid"
    app.reason = "outside"
    await start().init()
    const review = staff.sent[0].payload
    expect(review.embeds[0].fields?.map(field => field.name)).toEqual(["When?", "why"])
    expect(review.embeds[0].fields?.[1].value).toContain("\\*\\*secret\\*\\*")
    expect(JSON.stringify(review)).not.toMatch(/Unanswered|inherited|hidden|outside|invalid/)
    expect(JSON.stringify(pub.sent)).not.toContain("secret")
})
