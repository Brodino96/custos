import en from "./en.json"

export type Dictionary = Record<string, unknown>
export type Forms = Record<string, string>
export type Message = string | Forms
export const categories = new Set(["zero", "one", "two", "few", "many", "other"])

export function isGroup(value: unknown): value is Dictionary {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function placeholders(text: string): string[] {
    const names = [...text.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)].map(match => match[1])
    return [...new Set(names)].sort()
}

export function validTemplate(text: unknown, names: string[]): text is string {
    return typeof text === "string" && !!text.trim() &&
        !/[{}]/.test(text.replace(/\{[a-zA-Z][a-zA-Z0-9_]*\}/g, "")) &&
        placeholders(text).join(",") === names.join(",")
}

// English is the only authority for paths, parameter names and plural groups.
function catalog(group: Dictionary, prefix = "", messages = new Map<string, Message>()) {
    for (const [name, value] of Object.entries(group)) {
        const key = prefix + name
        if (typeof value === "string" && validTemplate(value, placeholders(value))) {
            messages.set(key, value)
        } else if (isGroup(value) && typeof value.other === "string") {
            const names = placeholders(value.other)
            if (!names.includes("count") || !value.one || !Object.entries(value).every(([category, text]) =>
                categories.has(category) && validTemplate(text, names))) throw new Error(`Invalid English plural: ${key}`)
            messages.set(key, value as Forms)
        } else if (isGroup(value)) {
            catalog(value, `${key}.`, messages)
        } else throw new Error(`Invalid English translation: ${key}`)
    }
    return messages
}

export const reference = catalog(en)
