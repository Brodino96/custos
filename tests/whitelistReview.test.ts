import { afterEach, expect, test } from "bun:test"
import { ChannelType, ComponentType, MessageFlags, type ChatInputCommandInteraction, type Client, type Interaction } from "discord.js"
import { Bot } from "../src/core/bot"
import { openDatabase } from "../src/database/database"
import { english as t } from "../src/localization"
import Whitelist from "../src/modules/whitelist"
import type { WhitelistConfig } from "../src/utils/whitelistConfig"
import { example } from "./fixtures"

const settings: WhitelistConfig = {
    staffRoles: ["staff"], probationRoleId: "trial", fullRoleId: "full", probationMs: 86_400_000,
    reapplyCooldownMs: 60_000, applicationChannelId: "public", reviewChannelId: "private",
    panel: { title: "Whitelist", description: "Apply" },
    form: { title: "Apply", fields: [{ id: "name", label: "Name", type: "text", required: true }] },
}
const guildId = example.bot.guildId
const close: (() => void)[] = []
afterEach(() => { for (const dispose of close.splice(0)) dispose() })

type Panel = {
    components: { components: { custom_id: string }[] }[]
    embeds: { fields: { value: string }[] }[]
}
type Response = {
    flags?: number, content?: string, deferred?: boolean,
    modal?: { custom_id: string, components: { component: { custom_id: string } }[] },
    embeds?: { description: string }[], components?: unknown[]
}
type Input = { user?: string, channel?: string, message?: string | null, reason?: string, field?: string }

async function fixture() {
    const db = openDatabase(guildId, ":memory:")
    close.push(db.close)
    const store = db.whitelist
    const first = store.submit("player", { name: "Original" }, 0, 0, 0, 1000)!
    const second = store.submit("next", { name: "Next" }, 0, 0, 0, 1000)!
    const bot = new Bot(example, db, {} as Client, t)
    const changes: string[] = [], forced: string[] = [], logs: string[] = []
    const fail = new Set<string>()
    function member(id: string, ...roles: string[]) {
        const cache = new Set(roles)
        return {
            id, user: { username: id, displayAvatarURL: () => "https://example.org/avatar.png" },
            roles: {
                cache,
                async add(role: string) {
                    changes.push(`${id}+${role}`)
                    if (fail.has("grant")) throw new Error("grant failed")
                    cache.add(role)
                },
                async remove(role: string) { changes.push(`${id}-${role}`); cache.delete(role) },
            },
        }
    }
    const people = [member("player"), member("next"), member("alice", "staff"), member("bob", "staff"), member("visitor")]
    const cache = new Map(people.map(m => [m.id, m]))
    const live = new Map(people.map(m => [m.id, member(m.id, ...m.roles.cache)]))
    const hooks = { onFetch: (_id: string) => {} }
    const everyone = { id: guildId }
    const roles = new Map(["staff", "trial", "full"].map(id => [id, { id, editable: true }]))
    const panels: Panel[] = []
    function channel(id: string) {
        function render(payload: object) {
            // Preserve the controls Discord actually received, not a view of the current DB head.
            if (id === settings.reviewChannelId) panels.push(JSON.parse(JSON.stringify(payload)))
        }
        const message = {
            id: `${id}-panel`, channelId: id, author: { id: "bot" },
            async edit(payload: object) {
                if (fail.has("edit")) throw new Error("edit failed")
                render(payload)
            },
        }
        return {
            id, type: ChannelType.GuildText, permissionsFor: (target: object) => ({ has: () => target !== everyone }),
            messages: { fetch: async (query: { message: string }) => {
                if (query.message !== message.id) throw { code: 10008 }
                return message
            } },
            async send(payload: { content?: string }) {
                if (payload.content !== undefined) {
                    logs.push(payload.content)
                    if (fail.has("log")) throw new Error("log failed")
                } else render(payload)
                return message
            },
        }
    }
    const guild = {
        id: guildId, roles: { everyone, cache: roles, fetch: async () => roles },
        channels: { fetch: async (id: string) => channel(id) },
        members: { me: { id: "bot" }, cache, async fetch(query: string | { user: string, force: boolean }) {
            if (typeof query === "string") return cache.get(query)
            if (!query.force) return cache.get(query.user)
            forced.push(query.user)
            hooks.onFetch(query.user)
            if (!live.has(query.user)) throw { code: 10007 }
            return live.get(query.user)
        } },
    }
    Object.defineProperty(bot, "guild", { value: guild })
    const whitelist = new Whitelist(bot, settings)
    await whitelist.init()

    function controls() {
        const panel = panels.at(-1)!
        const ids = panel.components[0].components.map(b => b.custom_id)
        return { approve: ids.find(id => id.startsWith("wl:approve:"))!, deny: ids.find(id => id.startsWith("wl:deny:"))!,
            refresh: ids.find(id => id === "wl:refresh")!, answer: panel.embeds[0].fields[0].value }
    }
    async function send(customId: string, input: Input = {}) {
        const { user = "alice", channel = "private", message = "private-panel", reason, field = "reason" } = input
        const result: Response = {}
        const i = {
            customId, guild, guildId, channelId: channel, message: message === null ? null : { id: message },
            user: { id: user }, member: cache.get(user), options: { getSubcommand: () => customId.slice(1) },
            isButton: () => reason === undefined, isModalSubmit: () => reason !== undefined,
            fields: { getTextInputValue(id: string) {
                if (id !== field) throw new Error("missing field")
                return reason
            } },
            showModal: async (modal: Response["modal"]) => { result.modal = modal },
            reply: async (payload: object) => { Object.assign(result, payload) },
            deferReply: async (payload: object) => { Object.assign(result, payload, { deferred: true }) },
            editReply: async (payload: string | object) => {
                Object.assign(result, typeof payload === "string" ? { content: payload } : payload)
            },
        }
        if (customId.startsWith("/")) {
            const command = whitelist.commands.find(c => c.data.name === "whitelist")
            if (!command?.interactive) throw new Error("missing interactive whitelist command")
            await command.execute(i as unknown as ChatInputCommandInteraction)
        } else await whitelist.handleInteraction(i as unknown as Interaction)
        if (!result.modal) expect(result.flags).toBe(MessageFlags.Ephemeral)
        return result
    }
    function unchanged() {
        expect(store.oldest()).toEqual(first)
        expect(store.latest("next")).toEqual(second)
        expect(store.members()).toEqual([])
        expect(changes).toEqual([])
        expect(logs).toEqual([])
    }
    return { db, store, whitelist, first, second, controls, send, unchanged, live, cache, hooks, forced, changes, logs, panels, fail }
}

test("review buttons and modal submissions require the staff channel and original review message", async () => {
    const { send, controls, unchanged, forced } = await fixture()
    const { approve, deny, refresh } = controls()
    const modal = (await send(deny)).modal!
    for (const source of [{ channel: "public" }, { message: "copy" }, { message: null }]) {
        for (const id of [approve, deny, refresh]) expect((await send(id, source)).content).toBe(t("whitelist.stale"))
        expect((await send(modal.custom_id, { ...source, reason: "No" })).content).toBe(t("whitelist.stale"))
    }
    expect(forced).toEqual([])
    unchanged()
})

test("only staff can operate controls; cached staff lose decision and refresh access after revocation", async () => {
    const { send, controls, live, forced, unchanged, panels } = await fixture()
    const { approve, deny, refresh } = controls()
    for (const id of [approve, deny, refresh]) expect((await send(id, { user: "visitor" })).content).toBe(t("whitelist.forbidden"))
    const modal = (await send(deny)).modal!
    live.get("alice")!.roles.cache.clear()
    for (const response of [await send(approve), await send(modal.custom_id, { reason: "No" }), await send(refresh)]) {
        expect(response.content).toBe(t("whitelist.forbidden"))
    }
    expect(forced.filter(id => id === "alice")).toHaveLength(3)
    expect(panels).toHaveLength(1)
    unchanged()
})

test("staff cannot approve, open a denial, or submit a denial for themselves", async () => {
    const { send, controls, live, cache, unchanged } = await fixture()
    for (const members of [cache, live]) members.get("player")!.roles.cache.add("staff")
    const { approve, deny } = controls()
    for (const id of [approve, deny]) expect((await send(id, { user: "player" })).content).toBe(t("whitelist.self"))
    expect((await send(deny, { user: "player", reason: "No" })).content).toBe(t("whitelist.self"))
    unchanged()
})

test("oldest first: later IDs and controls from before an edit cannot decide the revised head", async () => {
    const { send, controls, store, first, second, logs } = await fixture()
    const snapshot = controls()
    expect(snapshot.answer).toBe("Original")
    const modal = (await send(snapshot.deny)).modal!
    const later = `wl:approve:${second.id}:${second.revision}`
    expect((await send(later)).content).toBe(t("whitelist.stale"))
    const revised = store.submit("player", { name: "Revised" }, first.id, first.revision, 0)!
    expect(controls()).toEqual(snapshot)
    expect((await send(snapshot.approve)).content).toBe(t("whitelist.stale"))
    expect((await send(modal.custom_id, { reason: "No" })).content).toBe(t("whitelist.stale"))
    expect(store.oldest()).toEqual(revised)
    expect(controls().answer).toBe("Revised")
    expect(logs).toEqual([])
    await send(controls().approve)
    expect(store.latest("player")).toMatchObject({ status: "approved", revision: 2, answers: revised.answers })
    expect(store.oldest()).toEqual(second)
    expect(controls().approve).toBe(later)
})

test("concurrent staff clicks both defer but only one decides, logs and grants", async () => {
    const { send, controls, store, first, second, changes, logs } = await fixture()
    const { approve } = controls()
    const replies = await Promise.all([send(approve), send(approve, { user: "bob" })])
    expect(replies.every(r => r.deferred)).toBe(true)
    const winner = replies.findIndex(r => r.content === t("whitelist.approved", { id: String(first.id) }))
    expect(winner).not.toBe(-1)
    expect(replies[1 - winner].content).toBe(t("whitelist.stale"))
    expect(store.latest("player")).toMatchObject({ status: "approved", reviewerId: ["alice", "bob"][winner] })
    expect(store.oldest()).toEqual(second)
    expect(changes).toEqual(["player+trial"])
    expect(logs).toHaveLength(1)
})

test("a revision committed during forced reviewer fetch invalidates the in-flight decision", async () => {
    const { send, controls, hooks, first, store, changes, logs } = await fixture()
    const snapshot = controls()
    hooks.onFetch = id => {
        if (id === "alice") store.submit("player", { name: "Changed" }, first.id, first.revision, 0)
    }
    expect(await send(snapshot.approve)).toMatchObject({ deferred: true, content: t("whitelist.stale") })
    expect(store.oldest()).toMatchObject({ id: first.id, revision: 2, status: "pending", answers: { name: "Changed" } })
    expect(controls().answer).toBe("Changed")
    expect(controls().approve).not.toBe(snapshot.approve)
    expect(store.members()).toEqual([])
    expect(changes).toEqual([])
    expect(logs).toEqual([])
})

test("denial parses the emitted modal, rejects invalid reasons and records a trimmed reason once", async () => {
    const { send, controls, store, unchanged, logs, first, second } = await fixture()
    const { deny, approve } = controls()
    const modal = (await send(deny)).modal!
    expect(modal.custom_id).toBe(deny)
    const input = modal.components[0].component
    expect(input).toMatchObject({ type: ComponentType.TextInput, required: true, max_length: 800 })
    const submit = (reason: string) => send(modal.custom_id, { field: input.custom_id, reason })
    for (const reason of ["", " \n\t", "x".repeat(801)]) {
        expect((await submit(reason)).content).toBe(t("whitelist.invalidReason"))
    }
    expect((await send(approve, { reason: "Not a button" })).content).toBe(t("whitelist.stale"))
    unchanged()
    const reason = "Missing details\nPlease clarify"
    expect((await submit(`  ${reason}\n`)).content).toBe(t("whitelist.denied", { id: String(first.id) }))
    const denied = store.latest("player")
    expect(denied).toMatchObject({ id: first.id, status: "denied", reviewerId: "alice", reason })
    expect((await submit("Different reason")).content).toBe(t("whitelist.stale"))
    expect(store.latest("player")).toEqual(denied)
    expect(store.members()).toEqual([])
    expect(store.oldest()).toEqual(second)
    expect(controls().answer).toBe("Next")
    expect(logs).toHaveLength(1)
    expect(logs[0]).not.toContain(reason)
    const status = await send("/status", { user: "player" })
    expect(status.embeds![0].description).toContain(reason)
    expect(status.components).toEqual([])
})

test("a cached applicant who left the guild cannot be approved", async () => {
    const { send, controls, live, unchanged } = await fixture()
    live.delete("player")
    expect((await send(controls().approve)).content).toBe(t("whitelist.absent"))
    unchanged()
})

test("active exile blocks approval but does not prevent a staff denial", async () => {
    const { db, send, controls, unchanged, store } = await fixture()
    db.exiles.add("player", "bob", "active", null)
    expect((await send(controls().approve)).content).toBe(t("whitelist.blocked"))
    unchanged()
    const modal = (await send(controls().deny)).modal!
    await send(modal.custom_id, { reason: "x".repeat(800) })
    expect(store.latest("player")).toMatchObject({ status: "denied", reason: "x".repeat(800) })
    expect(store.members()).toEqual([])
})

test("approval synchronizes probation, removes the opposite role and exposes the deadline via status", async () => {
    const { send, controls, store, live, changes, logs, first } = await fixture()
    const held = live.get("player")!.roles.cache
    held.add("full")
    held.add("other")
    const receipt = await send(controls().approve)
    expect(receipt.content).toBe(t("whitelist.approved", { id: String(first.id) }))
    const approved = store.latest("player")!
    expect(approved).toMatchObject({ id: first.id, status: "approved", reviewerId: "alice", reason: null })
    const dueAt = approved.decidedAt! + settings.probationMs
    expect(store.membership("player")).toMatchObject({ tier: "probation", dueAt, pending: false })
    expect(changes).toEqual(["player+trial", "player-full"])
    expect(held).toEqual(new Set(["other", "trial"]))
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("<@player>")
    expect(logs[0]).toContain("<@alice>")
    const status = await send("/status", { user: "player" })
    expect(status.embeds![0].description).toContain(`<t:${Math.floor(dueAt / 1000)}:F>`)
    expect(status.components).toEqual([])
})

test("failed probation grant is retried by the scheduled task without revisiting the decision", async () => {
    const { send, controls, fail, whitelist, store, first, changes, logs, live } = await fixture()
    fail.add("grant")
    const { approve } = controls()
    expect((await send(approve)).content).toBe(t("whitelist.pending", { id: String(first.id) }))
    const decision = store.latest("player")
    const membership = store.membership("player")!
    expect(decision).toMatchObject({ status: "approved", reviewerId: "alice" })
    expect(membership).toMatchObject({ tier: "probation", pending: true })
    expect(live.get("player")!.roles.cache.has("trial")).toBe(false)
    expect((await send(approve, { user: "bob" })).content).toBe(t("whitelist.stale"))
    expect(changes).toEqual(["player+trial"])
    fail.clear()
    const retry = whitelist.tasks.find(task => task.name === "whitelist.promote")!
    await retry.run()
    await retry.run()
    expect(changes).toEqual(["player+trial", "player+trial"])
    expect(live.get("player")!.roles.cache.has("trial")).toBe(true)
    expect(store.members()).toEqual([{ ...membership, pending: false }])
    expect(store.latest("player")).toEqual(decision)
    expect(logs).toHaveLength(1)
})

for (const failure of ["edit", "log"]) {
    test(`review ${failure} failure warns staff; refresh and replay do not duplicate a case`, async () => {
        const { send, controls, fail, store, first, second, panels, logs, changes } = await fixture()
        const snapshot = controls()
        fail.add(failure)
        const receipt = await send(snapshot.approve)
        expect(receipt.content).toContain(t("whitelist.approved", { id: String(first.id) }))
        expect(receipt.content).toContain(t("whitelist.syncFailed"))
        const decision = store.latest("player")
        expect(decision).toMatchObject({ id: first.id, status: "approved" })
        expect(controls().answer).toBe(failure === "edit" ? "Original" : "Next")
        const before = panels.length
        fail.clear()
        expect((await send(snapshot.refresh)).content).toBe(t("whitelist.refresh"))
        expect(panels).toHaveLength(before + 1)
        expect(controls().answer).toBe("Next")
        expect((await send(snapshot.approve)).content).toBe(t("whitelist.stale"))
        expect(store.latest("player")).toEqual(decision)
        expect(store.count()).toBe(1)
        expect(store.oldest()).toEqual(second)
        expect(store.members()).toHaveLength(1)
        expect(logs).toHaveLength(1)
        expect(changes).toEqual(["player+trial"])
    })
}

test("/whitelist review checks fresh roles and links to the refreshed staff panel", async () => {
    const { send, live, panels, controls, store, first } = await fixture()
    live.get("alice")!.roles.cache.clear()
    expect((await send("/review")).content).toBe(t("whitelist.forbidden"))
    expect(panels).toHaveLength(1)
    store.submit("player", { name: "Updated" }, first.id, first.revision, 0)
    const reply = await send("/review", { user: "bob", channel: "public" })
    expect(reply.deferred).toBe(true)
    expect(reply.content).toContain(`https://discord.com/channels/${guildId}/private/private-panel`)
    expect(controls().answer).toBe("Updated")
    expect(panels).toHaveLength(2)
})
