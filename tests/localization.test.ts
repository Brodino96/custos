import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTranslator, english, loadLanguage } from "../src/localization"
import dictionary from "../src/localization/en.json"
import Logger from "../src/utils/logger"

// Compile-only checks: widening a key or parameter type must fail the build.
if (false) {
    // @ts-expect-error Unknown key
    english("moderation.warn.doesNotExist")
    // @ts-expect-error A group is not a message
    english("moderation.warn")
    // @ts-expect-error Missing parameter object
    english("moderation.warn.issued")
    // @ts-expect-error Unknown parameter
    english("moderation.warn.issued", { caseId: "W-2", extra: true })
    // @ts-expect-error Plurals need a numeric count
    english("moderation.history.active", { count: "1" })
    // @ts-expect-error Static messages take no arguments
    english("common.next", {})
}

let dir: string
let file: string
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "custos-lang-"))
    file = join(dir, "en.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test("English reference is generated, extended without replacing edits, and not rewritten on reload", () => {
    expect(loadLanguage("en", dir)("common.next")).toBe("Next")
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(dictionary)
    writeFileSync(file, JSON.stringify({ common: { next: "Continue" } }))
    const t = loadLanguage("en", dir)
    expect(t("common.next")).toBe("Continue")
    expect(t("common.previous")).toBe("Previous")
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved.common.next).toBe("Continue")
    expect(saved.moderation).toEqual(dictionary.moderation)
    const compact = JSON.stringify(saved)
    writeFileSync(file, compact)
    loadLanguage("en", dir)
    expect(readFileSync(file, "utf8")).toBe(compact)
})

test("partial translation overrides customized English and reports invalid and obsolete keys", () => {
    const logs = spyOn(Logger, "warn").mockImplementation(() => {})
    try {
        writeFileSync(file, JSON.stringify({ common: { cancel: "Stop" } }))
        const it = join(dir, "it.json")
        const contents = '\uFEFF{"common":{"next":"Avanti","obsolete":"old"},"moderation":{"warn":{"issued":"{id}"}}}'
        writeFileSync(it, contents)
        const t = loadLanguage("it", dir)
        expect(t("common.next")).toBe("Avanti")
        expect(t("common.cancel")).toBe("Stop")
        expect(t("moderation.warn.issued", { caseId: "W-8" })).toBe("Warning issued · W-8")
        expect(readFileSync(it, "utf8")).toBe(contents)
        const messages = logs.mock.calls.flat().join(" ")
        expect(messages).toContain("moderation.warn.issued")
        expect(messages).toContain("unknown")
        expect(messages).toContain("missing")
    } finally { logs.mockRestore() }
})

test("invalid or missing files fall back without altering data or echoing file contents", () => {
    const logs = spyOn(Logger, "warn").mockImplementation(() => {})
    try {
        expect(loadLanguage("it", dir)("common.next")).toBe("Next")
        for (const source of ["{private-content", "[]", "false", "null"]) {
            writeFileSync(file, source)
            expect(loadLanguage("en", dir)("common.cancel")).toBe("Cancel")
            expect(readFileSync(file, "utf8")).toBe(source)
        }
        expect(JSON.stringify(logs.mock.calls)).not.toContain("private-content")
        expect(() => loadLanguage("../en", dir)).toThrow("language tag")
        expect(() => loadLanguage("en\\foo", dir)).toThrow("language tag")
        expect(loadLanguage("en", file)("common.cancel")).toBe("Cancel")
    } finally { logs.mockRestore() }
})

test("placeholders may repeat or move; substituted user input remains literal", () => {
    const t = createTranslator("it", { moderation: { announcement: {
        body: "{reason} / {member} / {expiry} / {member}",
    } } })
    expect(t("moderation.announcement.body", { member: "<@7>", expiry: "-", reason: "{member} $&" }))
        .toBe("{member} $& / <@7> / - / <@7>")
    for (const issued of [null, {}, false, "", " ", "{ID}", "{caseId} {oops}", "{{caseId}}", "{caseId} }"]) {
        const tr = createTranslator("it", { moderation: { warn: { issued } } })
        expect(tr("moderation.warn.issued", { caseId: "W-1" })).toBe("Warning issued · W-1")
    }
})

test("plural categories use Intl rules, locale numbers and per-message fallback", () => {
    const active = { one: "{count} jeden", few: "{count} kilka", many: "{count} wiele", other: "{count} inne" }
    const t = createTranslator("pl", { moderation: { history: { active } } })
    expect(t("moderation.history.active", { count: 1 })).toBe("1 jeden")
    expect(t("moderation.history.active", { count: 2 })).toBe("2 kilka")
    expect(t("moderation.history.active", { count: 0 })).toBe("0 wiele")
    expect(t("moderation.history.active", { count: 1.5 })).toBe("1,5 inne")
    const partial = createTranslator("it", { moderation: { history: { active: { one: "{invalid}", other: "{count} attivi" } } } })
    expect(partial("moderation.history.active", { count: 1 })).toBe("1 active")
    expect(partial("moderation.history.active", { count: 2 })).toBe("2 attivi")
})
