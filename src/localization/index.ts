import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import Logger from "../utils/logger"
import en from "./en.json"
import { categories, isGroup, placeholders, reference, validTemplate, type Dictionary, type Forms, type Message } from "./catalog"
import type { ParametersByKey } from "./parameters"

export type TranslationKey = keyof ParametersByKey
export type Translate = <K extends TranslationKey>(key: K, ...args: ParametersByKey[NoInfer<K>]) => string

export function isLanguageTag(tag: unknown): tag is string {
    if (typeof tag !== "string" || tag.length > 35 || !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(tag)) return false
    try {
        return Intl.getCanonicalLocales(tag).length === 1
    } catch { return false }
}

function validate(input: unknown, lang: string, warn: (message: string) => void) {
    const result = new Map<string, Message>()
    const invalid: string[] = []
    let unknown = 0
    function visit(group: Dictionary, template: Dictionary, prefix: string) {
        for (const [name, value] of Object.entries(group)) {
            if (!Object.hasOwn(template, name)) { unknown++; continue }
            const key = `${prefix}${name}`
            const original = reference.get(key)
            if (!original) {
                if (isGroup(value)) visit(value, template[name] as Dictionary, `${key}.`)
                else invalid.push(key)
            } else if (typeof original === "string") {
                if (validTemplate(value, placeholders(original))) result.set(key, value)
                else invalid.push(key)
            } else if (isGroup(value)) {
                const forms: Forms = {}
                for (const [category, text] of Object.entries(value)) {
                    if (categories.has(category) && validTemplate(text, placeholders(original.other))) forms[category] = text
                    else if (categories.has(category)) invalid.push(`${key}.${category}`)
                    else unknown++
                }
                if (Object.keys(forms).length) result.set(key, forms)
            } else invalid.push(key)
        }
    }
    if (isGroup(input)) visit(input, en, "")
    else invalid.push("root")
    if (unknown) warn(`${lang}: ${unknown} unknown translation keys ignored`)
    if (invalid.length) warn(`${lang}: invalid translations or placeholders: ${invalid.join(", ")}`)
    if (result.size < reference.size) warn(`${lang}: ${reference.size - result.size} missing or invalid messages; using English fallback`)
    return result
}

function translator(lang: string, messages: Map<string, Message>, fallback = reference): Translate {
    const rules = new Intl.PluralRules(lang)
    const numbers = new Intl.NumberFormat(lang)
    const englishRules = new Intl.PluralRules("en")
    return (key, ...args) => {
        const params: Record<string, string | number> = args[0] ?? {}
        const count = Number(params.count)
        const local = messages.get(key)
        const base = fallback.get(key) ?? reference.get(key)!
        let text: string
        if (typeof base === "string") text = typeof local === "string" ? local : base
        else {
            const category = rules.select(count)
            const forms = typeof local === "object" ? local : undefined
            const translated = forms?.[category] ?? (category !== "one" ? forms?.other : undefined)
            const original = reference.get(key) as Forms
            const fallbackCategory = englishRules.select(count)
            text = translated ?? base[fallbackCategory] ?? original[fallbackCategory] ?? original.other
        }
        // Replace once: a member-provided reason may itself contain braces or dollar signs.
        return text.replace(/\{(\w+)\}/g, (_, name: string) => {
            const value = params[name]
            return typeof value === "number" ? numbers.format(value) : value
        })
    }
}

export const english = translator("en", reference)

export function createTranslator(lang: string, overrides: unknown): Translate {
    if (!isLanguageTag(lang)) throw new Error("Invalid language tag")
    return translator(lang, validate(overrides, lang, () => {}))
}

function fillMissing(target: Dictionary, source: Dictionary): boolean {
    let changed = false
    for (const [key, value] of Object.entries(source)) {
        if (!Object.hasOwn(target, key)) {
            target[key] = value
            changed = true
        } else if (isGroup(value) && isGroup(target[key]) && fillMissing(target[key], value)) changed = true
    }
    return changed
}

function readLanguage(directory: string, tag: string): Dictionary | undefined {
    const path = join(directory, `${tag}.json`)
    try {
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (!stat && tag === "en") return {}
        if (!stat?.isFile() || stat.size > 2_000_000) throw new Error("Missing or invalid file")
        const input: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""))
        if (!isGroup(input)) throw new Error("Invalid dictionary")
        return input
    } catch (error) {
        Logger.warn(`Cannot load ${path}; using English fallback`, "Localization", error)
        return undefined
    }
}

export function loadLanguage(lang: string, directory = "./config/lang"): Translate {
    if (!isLanguageTag(lang)) throw new Error("Invalid language tag")
    const defaults = readLanguage(directory, "en")
    if (defaults && fillMissing(defaults, en)) {
        // Replace atomically so a failed update cannot truncate an existing custom file.
        const temporary = join(directory, `.en-${crypto.randomUUID()}.tmp`)
        try {
            mkdirSync(directory, { recursive: true, mode: 0o700 })
            writeFileSync(temporary, JSON.stringify(defaults, null, 4) + "\n", { flag: "wx", mode: 0o600 })
            renameSync(temporary, join(directory, "en.json"))
        } catch (error) {
            Logger.warn("Could not update English reference; continuing with in-memory messages", "Localization", error)
            try { rmSync(temporary, { force: true }) } catch { /* read-only configuration */ }
        }
    }
    const warn = (text: string) => Logger.warn(text, "Localization")
    const base = defaults ? validate(defaults, "en", warn) : reference
    const local = lang === "en" ? undefined : readLanguage(directory, lang)
    return local ? translator(lang, validate(local, lang, warn), base) : translator("en", base)
}
