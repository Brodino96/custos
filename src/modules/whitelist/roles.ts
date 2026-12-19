import type { GuildMember, PartialGuildMember } from "discord.js"
import type { Bot } from "../../core/bot"
import Logger, { DiagnosticError } from "../../utils/logger"
import type { WhitelistConfig } from "../../utils/whitelistConfig"

export class WhitelistRoles {
    // Skip confirmed departures on fast ticks; joins and full sweeps still recheck them.
    private readonly absent = new Set<string>()
    private readonly legacyLookups = new Set<string>()

    constructor(private readonly bot: Bot, private readonly settings: WhitelistConfig) {}

    async init(): Promise<void> {
        const { staffRoles, probationRoleId, fullRoleId } = this.settings
        const guild = this.bot.guild
        const roles = await guild.roles.fetch()
        if (probationRoleId === fullRoleId) throw new DiagnosticError("Whitelist tiers require different roles")
        for (const id of [...staffRoles, probationRoleId, fullRoleId]) {
            const role = roles.get(id)
            if (!role || id === guild.id) throw new DiagnosticError(`Invalid whitelist role ${id} in guild ${guild.id}`)
            if ((id === probationRoleId || id === fullRoleId) && (role.managed || !role.editable)) {
                throw new DiagnosticError(`Whitelist role ${id} is not editable`)
            }
        }

        // Interaction handlers aren't installed yet. Only use local evidence here;
        // the first scheduled tick verifies uncached timers and applies pending changes.
        for (const id of this.candidates()) {
            await this.bot.withMember(id, async () => {
                const cached = this.cachedMember(id)
                this.adopt(id, cached, Date.now())
                if (this.activeExile(id)) this.suspend(id)
                if (!cached && this.bot.db.whitelist.legacyDueAt(id, probationRoleId) !== null) this.legacyLookups.add(id)
            })
        }
    }

    ownsRole(_userId: string, roleId: string): boolean {
        return roleId === this.settings.probationRoleId || roleId === this.settings.fullRoleId
    }

    private candidates(): Set<string> {
        const ids = new Set(this.bot.db.whitelist.legacyCandidates(this.settings.probationRoleId))
        for (const member of this.bot.guild.members.cache.values()) {
            if (!member.partial && this.hasTier(member)) ids.add(member.id)
        }
        return ids
    }

    async reconcileAll(): Promise<void> {
        const ids = this.candidates()
        for (const row of this.bot.db.whitelist.members()) ids.add(row.userId)
        for (const id of ids) await this.bot.withMember(id, () => this.sync(id, { preferCache: true }))
    }

    async checkDue(): Promise<void> {
        for (const id of new Set([...this.legacyLookups, ...this.bot.db.whitelist.dueUsers()])) {
            if (!this.absent.has(id)) await this.reconcile(id)
        }
    }

    public async reconcile(userId: string): Promise<boolean> {
        return this.bot.withMember(userId, () => this.sync(userId, { preferCache: this.legacyLookups.has(userId) }))
    }

    private cachedMember(userId: string): GuildMember | undefined {
        const member = this.bot.guild.members.cache.get(userId)
        return member?.partial ? undefined : member
    }

    private hasTier(member: GuildMember): boolean {
        const roles = member.roles.cache
        return roles.has(this.settings.fullRoleId) || roles.has(this.settings.probationRoleId)
    }

    activeExile(userId: string) {
        const row = this.bot.db.exiles.getActive(userId)
        // Only Exile may close cases. When disabled it won't process its own expiry queue.
        if (!this.bot.config.moderation.exile.enabled && row?.expires_at != null && row.expires_at <= Date.now()) return null
        return row
    }

    private adopt(userId: string, member: GuildMember | undefined, now: number, joining = false): void {
        const { whitelist, persistentRoles, exiles } = this.bot.db
        const { fullRoleId, probationRoleId, probationMs } = this.settings
        const legacyDueAt = whitelist.legacyDueAt(userId, probationRoleId)
        if (whitelist.membership(userId)) {
            if (legacyDueAt !== null) whitelist.consumeLegacyDeadline(userId, probationRoleId)
            return
        }
        if (whitelist.latest(userId)?.status === "pending") return
        const exile = this.activeExile(userId)
        const full = member?.roles.cache.has(fullRoleId)
        const trial = member?.roles.cache.has(probationRoleId)
        // A timer supplies a deadline, never proof of assignment. Only the exact
        // source in a current case or outstanding restoration proves suspension.
        let dueAt: number | null
        if (full && !exile) dueAt = null
        else if (trial && !exile) dueAt = legacyDueAt ?? now + probationMs
        else if (joining && !trial && persistentRoles.list(userId).includes(fullRoleId)) dueAt = null
        else if (legacyDueAt !== null && !full && ((exile && exiles.roles(exile.id).includes(probationRoleId)) ||
            exiles.pendingRoles(userId).includes(probationRoleId))) dueAt = legacyDueAt
        else return
        if (whitelist.enroll(userId, dueAt) && legacyDueAt !== null) whitelist.consumeLegacyDeadline(userId, probationRoleId)
    }

    private suspend(userId: string): boolean {
        const { whitelist } = this.bot.db
        const row = whitelist.membership(userId)
        if (!row) return false
        if (row.tier === "probation" && row.pausedAt === null) whitelist.pause(userId)
        if (!row.pending) whitelist.markPending(userId)
        return true
    }

    // All callers hold the non-reentrant member lock. Only a confirmed presence AND
    // the end of exile may close the single pause interval shared by both reasons.
    private async sync(userId: string, { joining, preferCache }: { joining?: GuildMember, preferCache?: boolean }): Promise<boolean> {
        const { whitelist } = this.bot.db
        const { probationRoleId, fullRoleId } = this.settings
        try {
            // Pending rows stay discoverable after exile ends, without polling Discord during it.
            if (!joining && this.activeExile(userId)) {
                if (whitelist.legacyDueAt(userId, probationRoleId) !== null) {
                    this.adopt(userId, this.cachedMember(userId), Date.now())
                }
                return this.suspend(userId)
            }
            const members = this.bot.guild.members
            const member = joining ?? (preferCache ? this.cachedMember(userId) : undefined)
                ?? await members.fetch({ user: userId, force: true })
            this.legacyLookups.delete(userId)
            if (!member) {
                this.absent.add(userId)
                return this.suspend(userId)
            }
            this.absent.delete(userId)
            const now = Date.now()
            this.adopt(userId, member, now, !!joining)
            if (this.activeExile(userId)) return this.suspend(userId)
            const row = whitelist.membership(userId)
            if (!row) return false
            if (row.pausedAt !== null) whitelist.resume(userId, now)
            const full = row.tier === "full" || whitelist.promote(userId, now)
            if (full && row.tier !== "full") Logger.debug(`Promoted user ${userId} to full membership (role ${fullRoleId})`, "Whitelist")
            const target = full ? fullRoleId : probationRoleId
            const other = full ? probationRoleId : fullRoleId
            const grant = !member.roles.cache.has(target)
            if (grant || member.roles.cache.has(other)) {
                whitelist.markPending(userId)
                if (grant) {
                    if (this.activeExile(userId) || this.bot.restrictsRole(userId, target)) return true
                    await member.roles.add(target)
                    Logger.debug(`Granted role ${target} to user ${userId}`, "Whitelist")
                }
                if (member.roles.cache.has(other)) {
                    await member.roles.remove(other)
                    Logger.debug(`Removed role ${other} for user ${userId}`, "Whitelist")
                }
            }
            whitelist.synced(userId)
            return false
        } catch (error) {
            const absent = error && typeof error === "object" && "code" in error && error.code === 10007
            if (!absent) Logger.error(`Role sync failed for user ${userId} (roles ${probationRoleId}, ${fullRoleId})`, "Whitelist", error)
            if (absent) {
                this.absent.add(userId)
                this.legacyLookups.delete(userId)
            } else if (whitelist.legacyDueAt(userId, probationRoleId) !== null) this.legacyLookups.add(userId)
            if (!whitelist.membership(userId)) return false
            if (absent || this.activeExile(userId)) return this.suspend(userId)
            whitelist.markPending(userId)
            Logger.debug(`Role sync queued for retry for user ${userId}`, "Whitelist")
            return true
        }
    }

    async memberJoined(member: GuildMember): Promise<void> {
        if (member.guild.id !== this.bot.guild.id) return
        await this.bot.withMember(member.id, () => this.sync(member.id, { joining: member }))
    }

    async memberUpdated(_before: GuildMember | PartialGuildMember, after: GuildMember): Promise<void> {
        if (after.guild.id !== this.bot.guild.id) return
        if (this.hasTier(after) || this.bot.db.whitelist.membership(after.id)) await this.reconcile(after.id)
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (member.guild.id !== this.bot.guild.id) return
        await this.bot.withMember(member.id, async () => {
            const now = Date.now()
            if (!member.partial) this.adopt(member.id, member, now)
            if (!this.bot.db.whitelist.membership(member.id)) return
            this.absent.add(member.id)
            this.bot.db.whitelist.pause(member.id, now)
        })
    }
}
