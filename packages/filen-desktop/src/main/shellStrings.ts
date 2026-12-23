import { type } from "arktype"
import {
	DESKTOP_SHELL_BORROWED_STRINGS,
	DESKTOP_SHELL_STRINGS,
	DESKTOP_SHELL_STRING_MAX_LENGTH,
	formatShellString,
	type DesktopShellStringKey
} from "@filen/shared/desktopShellStrings"
import { type AtomicFile, errorCode } from "./atomicFile.ts"

// The shell's own text in the UI language the page last reported. English (the shared catalog) until then, and for
// any key the page did not send. Kept in userData, so menu and tray come up translated before the page loads.

const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/

const payloadSchema = type({
	language: "0 < string <= 35",
	strings: { "[string]": "unknown" }
})

type Values = Readonly<Record<string, string | number>>

// A plural key without its suffix: every plural carries `_other` in English.
type PluralBase = DesktopShellStringKey extends infer K ? (K extends `${infer B}_other` ? B : never) : never

const PLURAL_BASES = new Set(
	Object.keys(DESKTOP_SHELL_STRINGS)
		.filter(key => PLURAL_SUFFIX.test(key))
		.map(key => key.replace(PLURAL_SUFFIX, ""))
)

function isKnownKey(key: string): boolean {
	return (
		key in DESKTOP_SHELL_STRINGS ||
		key in DESKTOP_SHELL_BORROWED_STRINGS ||
		(PLURAL_SUFFIX.test(key) && PLURAL_BASES.has(key.replace(PLURAL_SUFFIX, "")))
	)
}

let language = "en"
let strings = new Map<string, string>()
// Writes of the stored copy run one after another: they share the atomic file's sibling.
let writing: Promise<void> = Promise.resolve()

function english(key: string): string | undefined {
	return (
		(DESKTOP_SHELL_STRINGS as Readonly<Record<string, string>>)[key] ??
		(DESKTOP_SHELL_BORROWED_STRINGS as Readonly<Record<string, { english: string } | undefined>>)[key]?.english
	)
}

/** The text of `key` in the current language, `{{name}}` placeholders filled from `values`. */
export function shellText(key: DesktopShellStringKey, values: Values = {}): string {
	return formatShellString(strings.get(key) ?? english(key) ?? key, values)
}

/** The form of a plural key (`base` without its suffix) the current language selects for `count`. */
export function shellPlural(base: PluralBase, count: number, values: Values = {}): string {
	const category = new Intl.PluralRules(language).select(count)
	const template =
		strings.get(`${base}_${category}`) ?? strings.get(`${base}_other`) ?? english(`${base}_${category}`) ?? english(`${base}_other`)

	return formatShellString(template ?? base, { count, ...values })
}

// Some translations quote the directory of unsaved edits by its English name, but it is created under the translated one.
function nameUnsavedDirectory(texts: Map<string, string>): void {
	const directory = texts.get("shellOpenInAppUnsavedDirectory")

	if (directory === undefined) {
		return
	}

	for (const [key, text] of texts) {
		if (key.startsWith("shellOpenInAppSignOutDetail_")) {
			texts.set(
				key,
				text.replace(DESKTOP_SHELL_STRINGS.shellOpenInAppUnsavedDirectory, () => directory)
			)
		}
	}
}

// Only known keys with non-empty text. An over-long or non-string entry is dropped on its own, so its key falls back to
// English; null when the payload is malformed or dropping leaves no text.
function parsePayload(payload: unknown, warn: (message: string) => void): { language: string; strings: Map<string, string> } | null {
	const parsed = payloadSchema(payload)

	if (parsed instanceof type.errors) {
		return null
	}

	let supported: string

	try {
		supported = Intl.getCanonicalLocales(parsed.language)[0] ?? "en"
	} catch {
		return null
	}

	const accepted = new Map<string, string>()
	const dropped: string[] = []

	for (const [key, text] of Object.entries(parsed.strings)) {
		if (!isKnownKey(key)) {
			continue
		}

		if (typeof text !== "string" || text.length > DESKTOP_SHELL_STRING_MAX_LENGTH) {
			dropped.push(key)
		} else if (text.length > 0) {
			accepted.set(key, text)
		}
	}

	if (dropped.length > 0) {
		warn(`shell strings dropped: ${dropped.join(", ")}`)

		if (accepted.size === 0) {
			return null
		}
	}

	nameUnsavedDirectory(accepted)

	return { language: supported, strings: accepted }
}

function sameStrings(next: ReadonlyMap<string, string>): boolean {
	return next.size === strings.size && [...next].every(([key, text]) => strings.get(key) === text)
}

/**
 * Adopts the page's text. Returns whether anything changed (the caller relabels menu and tray), and stores it.
 * A malformed payload is ignored.
 */
export function applyShellStrings(payload: unknown, file: AtomicFile, warn: (message: string) => void): boolean {
	const next = parsePayload(payload, warn)

	if (next === null || (next.language === language && sameStrings(next.strings))) {
		return false
	}

	language = next.language
	strings = next.strings

	const data = Buffer.from(JSON.stringify({ language, strings: Object.fromEntries(strings) }))

	writing = writing
		.then(() => file.write(data))
		.catch((error: unknown) => {
			warn(`shell strings not stored: ${errorCode(error)}`)
		})

	return true
}

/** Reads what the page last sent; English when there is nothing (or nothing readable). */
export async function loadShellStrings(file: AtomicFile, warn: (message: string) => void): Promise<void> {
	try {
		const raw = await file.read()
		const stored = raw === null ? null : parsePayload(JSON.parse(raw.toString("utf8")), warn)

		if (stored !== null) {
			language = stored.language
			strings = stored.strings
		}
	} catch (error) {
		warn(`shell strings not read: ${errorCode(error)}`)
	}
}
