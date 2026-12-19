import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test"
import { Scheduler } from "../src/core/scheduler"
import Logger from "../src/utils/logger"

let scheduler: Scheduler

// Allow task continuations to settle between simulated interval boundaries.
async function advance(ms: number) {
    await Promise.resolve()
    jest.advanceTimersByTime(ms)
    await Promise.resolve()
}

beforeEach(() => {
    jest.useFakeTimers()
    scheduler = new Scheduler()
})
afterEach(async () => {
    await scheduler.stop()
    jest.useRealTimers()
})

test("rejects invalid intervals, empty names and duplicate registrations", () => {
    const task = { name: "check", intervalMs: 1, run: () => undefined }
    for (const intervalMs of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
        expect(() => scheduler.add({ ...task, intervalMs })).toThrow(RangeError)
    }
    expect(() => scheduler.add({ ...task, name: "  " })).toThrow()
    scheduler.add(task)
    expect(() => scheduler.add({ ...task, name: " check " })).toThrow(/duplicate/i)
})

test("start is idempotent, startup is opt-in and stop cancels future ticks", async () => {
    const calls: string[] = []
    scheduler.add({ name: "a", intervalMs: 10, runOnStart: true, run: () => { calls.push("a") } })
    scheduler.add({ name: "b", intervalMs: 15, run: () => { calls.push("b") } })
    scheduler.start()
    scheduler.start()
    expect(calls).toEqual(["a"])
    await advance(10)
    await advance(10)
    expect(calls).toEqual(["a", "a", "b", "a"])
    await scheduler.stop()
    await advance(100)
    expect(calls).toHaveLength(4)
    scheduler.start()
    expect(calls).toHaveLength(5)
})

test("class tasks retain their receiver and can initiate shutdown during startup", async () => {
    class StartupTask {
        name = "startup"
        intervalMs = 10
        runOnStart = true
        stopped?: Promise<void>
        run() {
            this.stopped = scheduler.stop()
        }
    }
    const task = new StartupTask()
    scheduler.add(task)
    scheduler.start()
    expect(task.stopped).toBeDefined()
    await task.stopped
    expect(jest.getTimerCount()).toBe(0)
})

test("busy ticks are skipped per task and concurrent stops drain pending runs", async () => {
    const gate = Promise.withResolvers<void>()
    let slow = 0, fast = 0, stopped = false
    scheduler.add({ name: "slow", intervalMs: 5, runOnStart: true, run: () => { slow++; return gate.promise } })
    scheduler.add({ name: "fast", intervalMs: 5, run: () => { fast++ } })
    scheduler.start()
    try {
        for (let i = 0; i < 3; i++) await advance(5)
        expect([slow, fast]).toEqual([1, 3])
        const stops = [scheduler.stop(), scheduler.stop()].map(stop => stop.then(() => { stopped = true }))
        await advance(20)
        expect(stopped).toBe(false)
        gate.resolve()
        await Promise.all(stops)
        expect(stopped).toBe(true)
        expect([slow, fast]).toEqual([1, 3])
    } finally {
        gate.resolve()
    }
})

test("throws and rejections are logged, timed and retried on later ticks", async () => {
    const errors = spyOn(Logger, "error").mockImplementation(() => undefined)
    const debug = spyOn(Logger, "debug").mockImplementation(() => undefined)
    try {
        let count = 0
        const sync = new Error("sync")
        const asyncFailure = new Error("async")
        scheduler.add({ name: "retry", intervalMs: 10, run: () => {
            if (++count === 1) throw sync
            if (count === 2) return Promise.reject(asyncFailure)
        } })
        scheduler.start()
        for (let i = 0; i < 3; i++) await advance(10)
        expect(count).toBe(3)
        expect(errors.mock.calls).toEqual([
            ["retry failed", "Scheduler", sync], ["retry failed", "Scheduler", asyncFailure],
        ])
        expect(debug).toHaveBeenCalledTimes(4)
        expect(debug).toHaveBeenCalledWith("Registered retry every 10 ms", "Scheduler")
        expect(debug).toHaveBeenCalledWith(expect.stringMatching(/retry.*\d+ ms/), "Scheduler")
    } finally {
        errors.mockRestore()
        debug.mockRestore()
    }
})

test("quiet tasks suppress registration and timing but still report failures", async () => {
    const debug = spyOn(Logger, "debug").mockImplementation(() => {})
    const errors = spyOn(Logger, "error").mockImplementation(() => {})
    try {
        const failure = new Error("private detail")
        scheduler.add({ name: "quiet", quiet: true, intervalMs: 10, run: () => { throw failure } })
        scheduler.start()
        await advance(10)
        expect(debug).not.toHaveBeenCalled()
        expect(errors).toHaveBeenCalledWith("quiet failed", "Scheduler", failure)
    } finally {
        debug.mockRestore()
        errors.mockRestore()
    }
})
