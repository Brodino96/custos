import Logger from "../utils/logger"

export interface ScheduledTask {
    name: string
    intervalMs: number
    runOnStart?: boolean
    quiet?: boolean
    run: () => void | Promise<void>
}

export class Scheduler {
    private readonly tasks = new Map<string, ScheduledTask>()
    private readonly timers = new Set<ReturnType<typeof setInterval>>()
    private readonly active = new Map<string, Promise<void>>()
    private running = false

    add(task: ScheduledTask): void {
        if (this.running) throw new Error("Register tasks before starting the scheduler")
        const name = task.name.trim()
        if (!name) throw new Error("Scheduled task name cannot be empty")
        if (this.tasks.has(name)) throw new Error(`Duplicate scheduled task: ${name}`)
        // Out-of-range delays can silently become 1 ms intervals.
        if (!Number.isInteger(task.intervalMs) || task.intervalMs < 1 || task.intervalMs > 2_147_483_647) {
            throw new RangeError(`Invalid intervalMs for ${name}: ${task.intervalMs}`)
        }
        this.tasks.set(name, {
            name, intervalMs: task.intervalMs, runOnStart: task.runOnStart, quiet: task.quiet, run: task.run.bind(task)
        })
        if (!task.quiet) Logger.debug(`Registered ${name} every ${task.intervalMs} ms`, "Scheduler")
    }

    start(): void {
        if (this.running || this.active.size) return
        this.running = true
        for (const task of this.tasks.values()) {
            const tick = () => {
                if (this.running && !this.active.has(task.name)) void this.execute(task)
            }
            const timer = setInterval(tick, task.intervalMs)
            timer.unref()
            this.timers.add(timer)
            if (task.runOnStart) tick()
            if (!this.running) break
        }
    }

    private async execute(task: ScheduledTask): Promise<void> {
        // Track work before invoking user code, even if it calls stop synchronously.
        const done = Promise.withResolvers<void>()
        this.active.set(task.name, done.promise)
        const start = performance.now()
        try {
            await task.run()
        } catch (error) {
            Logger.error(`${task.name} failed`, "Scheduler", error)
        } finally {
            this.active.delete(task.name)
            done.resolve()
            if (!task.quiet) Logger.debug(`${task.name} finished in ${Math.round(performance.now() - start)} ms`, "Scheduler")
        }
    }

    async stop(): Promise<void> {
        this.running = false
        for (const timer of this.timers) clearInterval(timer)
        this.timers.clear()
        await Promise.all(this.active.values())
    }
}
