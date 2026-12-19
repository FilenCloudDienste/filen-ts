import {
	DOCX_LIST_LEVELS,
	MAX_LIST_INDENT,
	MAX_LIST_TEXT,
	MAX_LIST_VALUE,
	docxBulletText,
	docxListTextAllowed,
	type DocxEditorCommand,
	type DocxListAlignment,
	type DocxListLevelDefinition,
	type DocxListNumberFormat
} from "@filen/office/core/docx/edit"
import { fromTwips, toTwips, type DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"
import type { PreparedPicture } from "@/features/preview/lib/docxImages.logic"

// Define New Bullet, Define New Number Format and Define New Multilevel List: the form each dialog edits and the
// list.define command it makes.

export type DocxListDefineKind = "bullet" | "numbered" | "multilevel"

// The kind a request's detail names (a numbered list's by default).
export function listDefineKind(detail: string | undefined): DocxListDefineKind {
	return detail === "bullet" || detail === "multilevel" ? detail : "numbered"
}

// Characters the bullet dialog offers (Word's Symbol picker's common bullets), any other one typed.
export const DOCX_BULLET_SYMBOLS = [
	"•",
	"◦",
	"▪",
	"▫",
	"■",
	"□",
	"●",
	"○",
	"◆",
	"◇",
	"❖",
	"★",
	"☆",
	"➢",
	"➤",
	"►",
	"▸",
	"✓",
	"✔",
	"✗",
	"–",
	"—",
	"→",
	"⇒"
] as const

// A picture bullet picked: its media handle in the editor, and an object URL showing it in the dialog.
export interface DocxBulletPicture {
	readonly handle: number
	readonly url: string
}

export interface DocxListLevelForm {
	readonly format: "bullet" | DocxListNumberFormat
	// The bullet's character; with a picture, the one shown where the picture cannot be.
	readonly bullet: string
	readonly picture: DocxBulletPicture | undefined
	// The text before and after the number.
	readonly before: string
	readonly after: string
	// Multilevel lists: the numbers of the levels above go before this level's ("1.1.1").
	readonly withAbove: boolean
	readonly start: string
	readonly jc: DocxListAlignment
	// Lengths as typed, in the dialog's unit (multilevel lists).
	readonly left: string
	readonly hanging: string
}

export interface DocxListDefineForm {
	readonly kind: DocxListDefineKind
	// The level the multilevel dialog shows (0-8).
	readonly level: number
	readonly levels: readonly DocxListLevelForm[]
}

// Word's default numbered list: decimal, lowerLetter, lowerRoman repeated, half-inch steps.
const DEFAULT_FORMATS: readonly DocxListNumberFormat[] = ["decimal", "lowerLetter", "lowerRoman"]

export function listDefineForm(kind: DocxListDefineKind, unit: DocxLengthUnit): DocxListDefineForm {
	const count = kind === "multilevel" ? DOCX_LIST_LEVELS : 1
	const levels: DocxListLevelForm[] = []

	for (let level = 0; level < count; level++) {
		levels.push({
			format: kind === "bullet" ? "bullet" : (DEFAULT_FORMATS[level % 3] ?? "decimal"),
			bullet: "•",
			picture: undefined,
			before: "",
			after: ".",
			withAbove: false,
			start: "1",
			jc: "left",
			left: String(fromTwips(720 * (level + 1), unit)),
			hanging: String(fromTwips(360, unit))
		})
	}

	return { kind, level: 0, levels }
}

export function updateListLevel(form: DocxListDefineForm, change: Partial<DocxListLevelForm>): DocxListDefineForm {
	return { ...form, levels: form.levels.map((level, index) => (index === form.level ? { ...level, ...change } : level)) }
}

// The files a picture bullet (or a picture watermark) may be picked from.
export const BULLET_PICTURE_ACCEPT = "image/png,image/jpeg,image/gif,image/bmp,image/webp,image/svg+xml,.svg,.webp"

// The pictures a picture bullet takes: those the dialog's preview shows as they are, and an SVG as the PNG drawn
// from it (Word's picture bullets hold no SVG).
const BULLET_PICTURE_FORMATS: ReadonlySet<string> = new Set(["png", "jpeg", "gif", "bmp"])

export function bulletPictureBytes(picture: PreparedPicture): { readonly bytes: Uint8Array; readonly contentType: string } | undefined {
	if (picture.info.format === "svg") {
		return picture.fallback === undefined ? undefined : { bytes: picture.fallback, contentType: "image/png" }
	}

	return BULLET_PICTURE_FORMATS.has(picture.info.format) ? { bytes: picture.bytes, contentType: picture.info.contentType } : undefined
}

// A bullet is one character, as the editor takes it.
export function validBullet(text: string): boolean {
	return docxBulletText(text)
}

function startOf(text: string): number | undefined {
	const trimmed = text.trim()
	const value = Number(trimmed)

	return /^\d{1,5}$/u.test(trimmed) && value <= MAX_LIST_VALUE ? value : undefined
}

function twipsOf(text: string, unit: DocxLengthUnit): number | undefined {
	const twips = toTwips(text, unit)

	return Number.isNaN(twips) || twips < 0 || twips > MAX_LIST_INDENT ? undefined : twips
}

// Level `level` of the form as defined, or undefined while a field holds what no level can.
function levelDefinition(form: DocxListDefineForm, level: number, unit: DocxLengthUnit): DocxListLevelDefinition | undefined {
	const entry = form.levels[level]

	if (entry === undefined) return undefined

	const multilevel = form.kind === "multilevel"
	const indents = (): { left: number; hanging: number } | undefined => {
		const left = twipsOf(entry.left, unit)
		const hanging = twipsOf(entry.hanging, unit)

		return left === undefined || hanging === undefined ? undefined : { left, hanging }
	}

	if (entry.format === "bullet") {
		if (!validBullet(entry.bullet)) return undefined

		const bullet = {
			format: "bullet",
			text: entry.bullet,
			start: 1,
			jc: entry.jc,
			...(entry.picture === undefined ? {} : { picture: entry.picture.handle })
		} as const

		if (!multilevel) return bullet

		const lengths = indents()

		return lengths === undefined ? undefined : { ...bullet, ...lengths }
	}

	const start = startOf(entry.start)

	if (start === undefined || !docxListTextAllowed(entry.before) || !docxListTextAllowed(entry.after)) return undefined

	let number = ""

	if (entry.format !== "none") {
		const own = multilevel ? level + 1 : 1
		const from = multilevel && entry.withAbove ? 1 : own

		for (let k = from; k <= own; k++) number += k === own ? `%${String(k)}` : `%${String(k)}.`
	}

	const text = entry.before + number + entry.after

	if (text.length > MAX_LIST_TEXT) return undefined

	const definition = { format: entry.format, text, start, jc: entry.jc }

	if (!multilevel) return definition

	const lengths = indents()

	return lengths === undefined ? undefined : { ...definition, ...lengths }
}

// The form's levels as defined (each level, undefined where it holds what no level can).
export function listDefinitions(form: DocxListDefineForm, unit: DocxLengthUnit): (DocxListLevelDefinition | undefined)[] {
	return form.levels.map((_entry, level) => levelDefinition(form, level, unit))
}

// The command the form makes, null while a level holds what none can.
export function listDefineCommand(form: DocxListDefineForm, unit: DocxLengthUnit): DocxEditorCommand | null {
	const levels: DocxListLevelDefinition[] = []

	for (const definition of listDefinitions(form, unit)) {
		if (definition === undefined) return null

		levels.push(definition)
	}

	return { type: "list.define", levels }
}
