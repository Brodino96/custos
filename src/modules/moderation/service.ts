import type { GuildMember, Interaction, PartialGuildMember } from "discord.js"
import type { Bot } from "../../core/bot"
import { BotModule } from "../../core/module"
import type { ScheduledTask } from "../../core/scheduler"
import type { CasesRepository } from "../../database/repositories/cases"
import { english, type TranslationKey } from "../../localization"
import Logger, { DiagnosticError } from "../../utils/logger"
import { ModerationInteractions } from "./interactions"

/** Only these deliberately user-facing errors may be copied to an interaction. */
export class ModerationError extends Error {}

export abstract class ModerationService extends BotModule {
    private readonly ui: ModerationInteractions
    readonly commands
    private readonly absent = new Set<string>()

    constructor(bot: Bot, private readonly kind: "warn" | "exile", protected readonly cases: CasesRepository) {
        super(bot)
        this.ui = new ModerationInteractions(kind, this, this.config.moderation.announcementChannelId, bot.t ?? english)
        this.commands = [this.ui.command]
    }

    abstract authorized(actor: GuildMember): boolean
    abstract ownsRole(userId: string, roleId: string): boolean
    abstract restrictsRole(userId: string, roleId: string): boolean
    protected abstract needsSync(member: GuildMember): boolean
    protected abstract apply(member: GuildMember): Promise<void>
    protected snapshot(_member: GuildMember): string[] { return [] }
    roles(_caseId: number): string[] { return [] }

    handleInteraction(interaction: Interaction) { return this.ui.handle(interaction) }

    private error(key: Extract<TranslationKey, `errors.${string}`>) {
        const message = (this.bot.t ?? english)(key)
        return new ModerationError(message.trim() && message.length <= 2000 ? message : english(key))
    }

    private async actor(id: string) {
        const actor = await this.bot.guild.members.fetch({ user: id, force: true })
        if (!this.authorized(actor)) throw this.error("errors.permissionDenied")
        return actor
    }

    private async target(actorId: string, userId: string) {
        const actor = await this.actor(actorId)
        const member = await this.bot.guild.members.fetch({ user: userId, force: true })
        if (!this.bot.permissions.canModerate(actor, member)) throw this.error("errors.cannotModerate")
        return member
    }

    async history(actorId: string, userId: string) {
        await this.actor(actorId)
        return this.bot.withMember(userId, async () => {
            this.cases.expireUser(userId)
            if (this.cases.isPending(userId) && !this.absent.has(userId)) await this.sync(userId)
            return this.cases.list(userId)
        })
    }

    add(actorId: string, userId: string, reason: string, durationMs: number | null) {
        return this.bot.withMember(userId, async () => {
            const member = await this.target(actorId, userId)
            const now = Date.now()
            if (!reason.trim() || reason.length > 1000) throw this.error("errors.invalidReason")
            if (durationMs !== null && (!Number.isSafeInteger(durationMs) || durationMs <= 0 || now + durationMs >= Date.UTC(10000, 0))) {
                throw this.error("errors.invalidDuration")
            }
            this.cases.expireUser(userId, now)
            const row = this.cases.add(userId, actorId, reason.trim(), durationMs === null ? null : now + durationMs, this.snapshot(member), now)
            if (!row) throw this.error("errors.activeExile")
            Logger.debug(`Added ${this.kind} case ${row.id} for user ${userId} by ${actorId}`, "Moderation")
            return { row, pending: await this.sync(userId, member) }
        })
    }

    remove(actorId: string, userId: string, id: number) {
        return this.bot.withMember(userId, async () => {
            const member = await this.target(actorId, userId)
            const now = Date.now()
            this.cases.expireUser(userId, now)
            const row = this.cases.end(userId, id, actorId, now)
            if (!row) throw this.error("errors.inactiveCase")
            Logger.debug(`Removed ${this.kind} case ${row.id} for user ${userId} by ${actorId}`, "Moderation")
            return { row, pending: await this.sync(userId, member) }
        })
    }

    // The case and its retry marker commit together before the first Discord write.
    // Called inside withMember; never hold a SQLite transaction across an await.
    private async sync(userId: string, current?: GuildMember): Promise<boolean> {
        this.cases.markPending(userId)
        try {
            const member = current ?? await this.bot.guild.members.fetch({ user: userId, force: true })
            this.absent.delete(userId)
            await this.apply(member)
            this.cases.synced(userId)
            return false
        } catch (error) {
            if (typeof error === "object" && error && "code" in error && error.code === 10007) this.absent.add(userId)
            else Logger.error(`${this.kind} role sync failed for user ${userId}; retry pending`, "Moderation", error)
            return true
        }
    }

    protected async change(member: GuildMember, id: string, grant: boolean) {
        if (member.roles.cache.has(id) === grant) return
        if (!this.bot.permissions.canManageRoles(member) || !member.guild.roles.cache.get(id)?.editable) {
            throw new DiagnosticError(`Cannot edit role ${id}`)
        }
        if (grant) await member.roles.add(id, `Custos: ${this.kind}`)
        else await member.roles.remove(id, `Custos: ${this.kind}`)
        Logger.debug(`${this.kind}: ${grant ? "granted" : "removed"} role ${id} for user ${member.id}`, "Moderation")
    }

    memberJoined(member: GuildMember) { return this.memberAvailable(member, true) }
    memberUpdated(_before: GuildMember | PartialGuildMember, member: GuildMember) { return this.memberAvailable(member) }

    async memberAvailable(member: GuildMember, joining = false) {
        this.absent.delete(member.id)
        if (!this.needsSync(member) && !this.cases.isPending(member.id) && !(joining && this.cases.hasActive(member.id))) return
        await this.bot.withMember(member.id, async () => {
            this.cases.expireUser(member.id)
            // A queued gateway event can describe state from before a later case change.
            await this.sync(member.id)
        })
    }

    private async reconcile(ids: Iterable<string>, now: number, source: "sweep" | "expiry" | "retry" = "sweep") {
        for (const id of ids) {
            await this.bot.withMember(id, async () => {
                this.cases.expireUser(id, now)
                if (source === "expiry") Logger.debug(`Processed ${this.kind} case expiry for user ${id}`, "Moderation")
                if (this.absent.has(id)) return
                const pending = await this.sync(id)
                if (pending && source === "retry") Logger.debug(`${this.kind} role retry still pending for user ${id}`, "Moderation")
            })
        }
    }

    async checkRoles(now = Date.now()) {
        this.absent.clear()
        await this.reconcile(new Set([...this.cases.activeUsers(), ...this.cases.pendingUsers()]), now)
    }

    reconnect() { return this.checkRoles() }

    get tasks(): ScheduledTask[] {
        return [
            { name: `${this.kind}.reconcile`, intervalMs: Math.round(this.config.checkInterval * 3_600_000),
                runOnStart: true, run: () => this.checkRoles() },
            { name: `${this.kind}.expire`, intervalMs: 1000, quiet: true, run: () => {
                const now = Date.now()
                return this.reconcile(this.cases.dueUsers(now), now, "expiry")
            } },
            { name: `${this.kind}.retry`, intervalMs: 30_000, quiet: true,
                run: () => this.reconcile(this.cases.pendingUsers(), Date.now(), "retry") },
        ]
    }
}
