import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { ComponentType, MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction,
    type ModalBuilder, type ModalSubmitInteraction } from "discord.js"
import type { Bot } from "../src/core/bot"
import { openDatabase } from "../src/database/database"
import type { Application } from "../src/database/repositories/whitelist"
import { Applicant } from "../src/modules/whitelist/applicant"
import type { WhitelistConfig } from "../src/utils/whitelistConfig"

const close: (() => void)[] = []
afterEach(() => {
    setSystemTime()
    for (const dispose of close.splice(0)) dispose()
})

type Response = {
    messageId: string
    content?: string
    components?: { components: { custom_id: string, label: string }[] }[]
    modal?: { custom_id: string, components: { type: number, component: { value?: string } }[] }
    embeds?: { title?: string, description?: string, fields?: { name: string, value: string }[] }[]
}
type Input = {
    user?: string, guild?: string, message?: string, public?: boolean, failEdit?: boolean, missingSource?: boolean,
    values?: { name?: string, why?: string, choice?: string[] }
    beforeUpdate?: () => Promise<void>
}

function fixture(translation?: string) {
    const db = openDatabase("guild", ":memory:")
    const settings: WhitelistConfig = {
        staffRoles: [], probationRoleId: "trial", fullRoleId: "full", probationMs: 5000, reapplyCooldownMs: 0,
        applicationChannelId: "public", reviewChannelId: "private", panel: { title: "Panel", description: "Info" },
        form: { title: "Form", fields: [
            { id: "name", type: "text", label: "Name", required: true, maxLength: 20 },
            { id: "why", type: "paragraph", label: "Why", description: "Optional", required: false },
            { id: "choice", type: "select", label: "Choice", required: true, options: ["A", "B"] },
        ] },
    }
    const roles = new Set<string>(), cached = new Set<string>()
    const saved: Application[] = []
    const lock = { before: () => {}, active: false }
    const bot = {
        db, t: (key: string, params?: object) => translation ?? key + (params ? JSON.stringify(params) : ""),
        async withMember(id: string, work: () => Promise<unknown>) {
            expect(id).toBe("u")
            lock.active = true
            lock.before()
            try { return await work() } finally { lock.active = false }
        },
    }
    const applicant = new Applicant(bot as unknown as Bot, settings, async app => {
        expect(lock.active).toBe(false)
        expect(db.whitelist.latest("u")).toEqual(app)
        saved.push(app)
    })
    close.push(() => applicant.shutdown(), db.close)
    let serial = 0
    async function send(customId: string, input: Input = {}) {
        const { values, message = "panel" } = input
        const ephemeral = message !== "panel" && !input.public
        const result: Response = { messageId: message }
        let deferred = false
        const update = async (payload: object) => {
            expect(ephemeral).toBe(true)
            expect(payload).toMatchObject({ allowedMentions: { parse: [] } })
            await input.beforeUpdate?.()
            Object.assign(result, JSON.parse(JSON.stringify(payload)))
        }
        const i = {
            customId, guildId: input.guild ?? "guild", user: { id: input.user ?? "u" },
            member: { roles: { cache: roles } }, guild: { members: { cache: new Map([["u", { roles: { cache: cached } }]]) } },
            message: input.missingSource ? null : { id: message, flags: new Set(ephemeral ? [MessageFlags.Ephemeral] : []) },
            isButton: () => !values, isFromMessage: () => !input.missingSource,
            fields: {
                getTextInputValue: (id: string) => id === "name" ? values?.name : values?.why ?? "",
                getStringSelectValues: () => values?.choice ?? [],
            },
            showModal: async (modal: ModalBuilder) => { result.modal = JSON.parse(JSON.stringify(modal.toJSON())) },
            reply: async (payload: object) => {
                expect(payload).toMatchObject({ flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
                Object.assign(result, JSON.parse(JSON.stringify(payload)))
                result.messageId = `private-${++serial}`
                if (input.missingSource) return { resource: null, interaction: { responseMessageId: result.messageId } }
                return { resource: { message: { id: result.messageId } } }
            },
            update, deferUpdate: async () => { deferred = true },
            editReply: async (payload: object) => {
                expect(deferred).toBe(true)
                if (input.failEdit) throw new Error("message removed")
                await update(payload)
            },
        }
        if (customId === "/status") await applicant.status(i as unknown as ChatInputCommandInteraction)
        else await applicant.handle(i as unknown as ButtonInteraction | ModalSubmitInteraction)
        return result
    }
    const click = (r: Response, index = 0, input: Input = {}) => send(r.components![0].components[index].custom_id,
        { message: r.messageId, ...input })
    const submit = (r: Response, name = "Alice", input: Input = {}) => send(r.modal!.custom_id,
        { message: r.messageId, values: { name, choice: ["B"] }, ...input })
    const preview = async () => submit(await send("wl:apply"))
    return { applicant, send, click, submit, preview, settings, saved, roles, cached, lock, store: db.whitelist }
}

test("native labels, private preview, repeated edits rotate controls on the same message, one commit", async () => {
    const { send, click, submit, saved, store } = fixture()
    const start = await send("wl:apply")
    const fields = start.modal!.components
    expect(fields.map(f => f.type)).toEqual(Array(3).fill(ComponentType.Label))
    expect(fields[0].component).toMatchObject({ type: ComponentType.TextInput, style: 1, max_length: 20, required: true })
    expect(fields[1]).toMatchObject({ description: "Optional", component: { style: 2, required: false } })
    expect(fields[2].component).toMatchObject({ type: ComponentType.StringSelect, required: true, max_values: 1 })
    let draft = await submit(start, "@everyone <@456>")
    expect(JSON.stringify(draft)).not.toMatch(/@everyone|<@456>/)
    expect((await submit(start)).content).toContain("stale")
    for (const name of ["Second", "Final"]) {
        const edit = await click(draft, 1)
        expect(edit.modal!.components[2].component).toMatchObject({ options: [
            { value: "A", default: false }, { value: "B", default: true },
        ] })
        const next = await submit(edit, name)
        expect(next.messageId).toBe(draft.messageId)
        expect(JSON.stringify(next.embeds)).toContain(name)
        for (const index of [0, 1, 2]) expect((await click(draft, index)).content).toContain("stale")
        draft = next
    }
    expect(store.latest("u")).toBeNull()
    const results = await Promise.all([click(draft), click(draft)])
    expect(results.map(r => r.content).sort()).toEqual(["whitelist.player.saved", "whitelist.player.stale"])
    expect(saved).toHaveLength(1)
    expect(saved[0].answers).toEqual({ name: "Final", why: "", choice: "B" })
})

test("an edit without a source message binds fresh controls to the private callback ID", async () => {
    const { preview, click, submit, saved } = fixture()
    const first = await preview()
    const next = await submit(await click(first, 1), "Changed", { missingSource: true })
    expect(next.messageId).not.toBe(first.messageId)
    expect((await click(next, 0, { message: first.messageId })).content).toContain("stale")
    await click(next)
    expect(saved[0].answers.name).toBe("Changed")
})

test("sessions reject foreign users, guilds, public or unrelated messages, replay, and expiry", async () => {
    const { send, click, submit, preview, saved } = fixture()
    const form = await send("wl:apply")
    for (const input of [{ user: "other" }, { guild: "other" }]) expect((await submit(form, "x", input)).content).toContain("stale")
    const draft = await submit(form)
    for (const input of [{ user: "other" }, { guild: "other" }, { public: true }, { message: "other" }]) {
        expect((await click(draft, 0, input)).content).toContain("stale")
    }
    expect((await click(draft, 2)).components).toEqual([])
    expect((await click(draft)).content).toContain("stale")
    const expired = await preview()
    setSystemTime(Date.now() + 11 * 60_000)
    expect((await click(expired)).content).toContain("stale")
    expect(saved).toHaveLength(0)
})

test("server validates required, raw lengths and exact single choices; optional fields may be empty", async () => {
    const { send, submit, click, settings, saved } = fixture()
    for (const values of [{ name: "  ", choice: ["B"] }, { name: "x".repeat(21), choice: ["B"] },
        { name: "x", choice: [] }, { name: "x", choice: ["C"] }, { name: "x", choice: ["A", "B"] },
        { choice: ["A"] }]) {
        expect((await submit(await send("wl:apply"), "", { values })).content).toContain("invalid")
    }
    settings.form.fields[2].required = false
    const form = await send("wl:apply")
    expect(form.modal!.components[2].component).toMatchObject({ required: false, min_values: 0 })
    await click(await submit(form, "", { values: { name: "x".repeat(20), why: "*".repeat(800) } }))
    expect(saved[0].answers.choice).toBe("")
})

test("pending status prefills answers; competing drafts cannot overwrite a new revision", async () => {
    const { send, click, submit, preview, store, saved } = fixture()
    const first = store.submit("u", { name: "Before", choice: "A" }, 0, 0, 0)!
    const status = await send("/status")
    expect(JSON.stringify(status.embeds)).toContain("pending")
    const form = await click(status)
    expect(form.modal!.components[0].component.value).toBe("Before")
    const other = await preview()
    await click(await submit(form, "After"))
    expect((await click(other)).content).toContain("stale")
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ id: first.id, revision: 2, answers: { name: "After" } })
})

test("denial inside member queue never turns an edit into a reapplication at zero cooldown", async () => {
    const { store, lock, preview, click, send, submit, saved } = fixture()
    const app = store.submit("u", { name: "Before" }, 0, 0, 0)!
    const draft = await preview()
    lock.before = () => { store.decide(app.id, 1, "staff", false, "Incomplete", 0) }
    expect((await click(draft)).content).toContain("stale")
    expect(store.latest("u")?.status).toBe("denied")
    lock.before = () => {}
    const form = await click(await send("wl:status"))
    expect(form.modal!.components[0].component.value).toBeUndefined()
    await click(await submit(form))
    expect(saved).toHaveLength(1)
    expect(saved[0].id).not.toBe(app.id)
})

test("denial reason and exact cooldown boundary are private and actionable", async () => {
    const { store, send, settings, click } = fixture()
    settings.reapplyCooldownMs = 5000
    const app = store.submit("u", {}, 0, 0, 0)!
    const now = Date.now()
    store.decide(app.id, 1, "staff", false, "Reason @everyone", 0, now)
    setSystemTime(now + 4999)
    const blocked = await send("wl:apply")
    expect(blocked.components).toEqual([])
    expect(JSON.stringify(blocked.embeds)).toContain("Reason")
    expect(JSON.stringify(blocked.embeds)).not.toContain("@everyone")
    expect(JSON.stringify(blocked.embeds)).toContain("cooldown")
    setSystemTime(now + 5000)
    expect((await click(await send("/status"))).modal).toBeDefined()
})

test("probation dates, pause and full membership block applications", async () => {
    const { store, send } = fixture()
    const app = store.submit("u", {}, 0, 0, 0)!
    store.decide(app.id, 1, "staff", true, null, 5000, 10000)
    store.pause("u", 12000)
    const status = await send("wl:apply")
    for (const time of [10, 12, 15]) expect(JSON.stringify(status.embeds)).toContain(`<t:${time}:F>`)
    expect(status.components).toEqual([])
    store.resume("u", 13000)
    store.promote("u", 16000)
    expect(JSON.stringify((await send("wl:apply")).embeds)).toContain("approved")
})

test("both cached tiers block opening and are checked again after acquiring the lock", async () => {
    for (const role of ["trial", "full"]) {
        const { roles, cached, send, preview, click, lock, saved } = fixture()
        roles.add(role)
        expect((await send("wl:apply")).components).toEqual([])
        roles.clear()
        const draft = await preview()
        lock.before = () => { cached.add(role) }
        expect((await click(draft)).content).toContain("stale")
        expect(saved).toHaveLength(0)
    }
})

test("failed response after commit still notifies once", async () => {
    const { click, preview, saved } = fixture()
    const draft = await preview()
    await expect(click(draft, 0, { failEdit: true })).rejects.toThrow("message removed")
    expect((await click(draft)).content).toContain("stale")
    expect(saved).toHaveLength(1)
})

test("dismissing edits keeps the original preview live; confirm and cancel revoke open forms immediately", async () => {
    for (const action of [0, 2]) {
        const { preview, click, submit, saved } = fixture()
        const draft = await preview()
        const dismissed = await click(draft, 1)
        const reopened = await click(draft, 1)
        expect(reopened.modal!.custom_id).not.toBe(dismissed.modal!.custom_id)
        expect(reopened.modal!.custom_id.length).toBeLessThanOrEqual(100)
        expect((await submit(dismissed, "Old")).content).toContain("stale")
        const finishing = click(draft, action)
        expect((await submit(reopened, "Late")).content).toContain("stale")
        expect((await finishing).content).toContain(action === 0 ? "saved" : "cancelled")
        expect(saved.map(app => app.answers.name)).toEqual(action === 0 ? ["Alice"] : [])
    }
})

test("invalid or failed edits consume only the form and preserve the original answers", async () => {
    const { preview, click, submit, saved } = fixture()
    const draft = await preview()
    const edit = await click(draft, 1)
    expect((await submit(edit, " ")).content).toContain("invalid")
    expect((await submit(edit)).content).toContain("stale")
    const retry = await click(draft, 1)
    await expect(submit(retry, "Not delivered", {
        beforeUpdate: async () => { throw new Error("update failed") },
    })).rejects.toThrow("update failed")
    expect((await submit(retry)).content).toContain("stale")
    await click(draft)
    expect(saved[0].answers.name).toBe("Alice")
})

test("shutdown clears one timer per live session and an in-flight edit cannot recreate controls", async () => {
    const { applicant, preview, click, submit, send, saved } = fixture()
    const draft = await preview()
    const start = await send("/status")
    const form = await send("wl:apply")
    const edit = await click(draft, 1)
    const gate = Promise.withResolvers<void>()
    const pending = submit(edit, "Changed", { beforeUpdate: () => gate.promise })
    expect((await click(draft)).content).toContain("stale")
    expect((await submit(edit)).content).toContain("stale")
    const clear = spyOn(globalThis, "clearTimeout")
    try {
        applicant.shutdown()
        applicant.shutdown()
        expect(clear).toHaveBeenCalledTimes(3)
    } finally {
        clear.mockRestore()
        gate.resolve()
    }
    const replaced = await pending
    for (const item of [replaced, draft, start]) expect((await click(item)).content).toContain("stale")
    expect((await submit(form)).content).toContain("stale")
    expect(saved).toHaveLength(0)
})

test("oversized translations fit Discord limits without splitting Unicode or truncating valid answers", async () => {
    const long = "😀".repeat(5000)
    const { settings, send, submit, click, store } = fixture(long)
    function fits(text: string, max: number) {
        expect(text.length).toBeGreaterThan(0)
        expect(text.length).toBeLessThanOrEqual(max)
        expect(text.isWellFormed()).toBe(true)
        return text.length
    }
    function check(r: Response) {
        if (r.content !== undefined) fits(r.content, 2000)
        let size = 0
        for (const embed of r.embeds ?? []) {
            if (embed.title !== undefined) size += fits(embed.title, 256)
            if (embed.description !== undefined) size += fits(embed.description, 4096)
            for (const field of embed.fields ?? []) size += fits(field.name, 256) + fits(field.value, 1024)
        }
        expect(size).toBeLessThanOrEqual(6000)
        for (const row of r.components ?? []) for (const button of row.components) fits(button.label, 80)
    }
    check(await send("/status"))
    check(await submit(await send("wl:apply"), " "))
    settings.form.fields = Array.from({ length: 5 }, (_, n) => ({
        id: `field${n}`, type: "paragraph", required: true, label: "x".repeat(45), maxLength: 800,
    }))
    const answer = "😀".repeat(400)
    const draft = async () => submit(await send("wl:apply"), "", { values: { why: answer } })
    const first = await draft()
    check(first)
    expect(first.embeds![0].fields!.map(f => f.value)).toEqual(Array(5).fill(`\`\`\`\n${answer}\n\`\`\``))
    check(await click(first, 2))
    check(await click(first))
    check(await click(await draft()))
    check(await send("/status"))
    const app = store.latest("u")!
    store.decide(app.id, 1, "staff", false, "x" + long, 0)
    check(await send("/status"))
    settings.reapplyCooldownMs = 60_000
    check(await send("wl:apply"))
})
