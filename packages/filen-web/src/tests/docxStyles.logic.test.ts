import { describe, expect, it } from "vitest"
import type { DocxEditorSnapshot } from "@filen/office/core/docx/edit"
import type { DocxStyleEntry, DocxStyleValues } from "@filen/office/core/docx/paged"
import {
	applyStyleCommand,
	filterStyleEntries,
	galleryEntries,
	matchSelectionCommand,
	newStyleForm,
	newStyleName,
	paragraphStyleLabel,
	styleDialogCommand,
	styleEntryLabel,
	styleFormOf
} from "@/features/preview/components/docxStyles.logic"

const PREVIEW = { font: "Calibri", size: 22, bold: false, italic: false, underline: false, strike: false, color: null }

function entry(patch: Partial<DocxStyleEntry>): DocxStyleEntry {
	return {
		id: "Normal",
		builtIn: null,
		name: "Normal",
		kind: "paragraph",
		linked: false,
		quick: true,
		isDefault: false,
		custom: false,
		locked: false,
		kept: false,
		preview: PREVIEW,
		...patch
	}
}

const VALUES: DocxStyleValues = {
	id: "BodyCopy",
	name: "Body Copy",
	kind: "paragraph",
	custom: true,
	basedOn: "Normal",
	next: null,
	font: "Calibri",
	size: 22,
	bold: false,
	italic: true,
	underline: false,
	strike: false,
	color: null,
	align: "center",
	spaceBefore: 0,
	spaceAfter: 160,
	lineSpacing: { rule: "auto", value: 259 }
}

const PARAGRAPH: DocxEditorSnapshot["paragraph"] = {
	style: "custom",
	styleName: "Lead",
	styleId: "Lead",
	characterStyleId: null,
	align: "start",
	list: "none",
	level: null
}

function snapshot(): DocxEditorSnapshot {
	return {
		paragraph: PARAGRAPH,
		formats: { bold: "on", italic: "off", underline: "off", strike: "off" },
		values: {
			font: "Arial",
			size: 28,
			color: "auto",
			colorRgb: "auto",
			highlight: null,
			vertAlign: null,
			doubleStrike: null,
			smallCaps: null,
			allCaps: null,
			charSpacing: null,
			lineSpacing: { rule: "auto", value: 360 },
			spacing: { before: 120, after: 0 },
			indent: null
		}
	} as unknown as DocxEditorSnapshot
}

describe("docx styles: lists", () => {
	it("applies document styles by id and built-in ones it lacks through style.set", () => {
		expect(applyStyleCommand(entry({ id: "BodyCopy" }))).toEqual({ type: "style.apply", styleId: "BodyCopy" })
		expect(applyStyleCommand(entry({ id: null, builtIn: "heading2", name: null }))).toEqual({ type: "style.set", style: "heading2" })
		expect(styleEntryLabel(entry({ id: null, builtIn: "heading2", name: null }), label => label.key)).toBe("previewDocxStyleHeading")
	})

	it("offers quick, unlocked styles in the gallery, and the selection's own style", () => {
		const entries = [
			entry({ id: "Normal" }),
			entry({ id: "Locked", name: "Locked", locked: true }),
			entry({ id: "Lead", name: "Lead", quick: false }),
			entry({ id: "Other", name: "Other", quick: false })
		]

		expect(galleryEntries(entries, PARAGRAPH).map(item => item.id)).toEqual(["Normal", "Lead"])
		expect(filterStyleEntries(entries, " lea ", item => item.name ?? "").map(item => item.id)).toEqual(["Lead"])
	})

	it("names the selection's style when no entry is it: a custom one by its name, a built-in one by the app's", () => {
		const named = (label: { key: string; level?: number }): string => `${label.key}:${String(label.level ?? "")}`

		expect(paragraphStyleLabel(PARAGRAPH, named)).toBe("Lead")
		expect(paragraphStyleLabel({ ...PARAGRAPH, style: "heading4", styleName: null, styleId: "Heading4" }, named)).toBe(
			"previewDocxStyleHeading:4"
		)
		expect(paragraphStyleLabel({ ...PARAGRAPH, style: "mixed", styleName: null }, named)).toBe("")
		expect(paragraphStyleLabel(undefined, named)).toBe("")
	})
})

describe("docx styles: the style dialog", () => {
	it("sends only what changed when modifying, what differs from its base for a new style", () => {
		const initial = styleFormOf(VALUES)

		expect(styleDialogCommand("BodyCopy", initial, initial)).toBeUndefined()
		expect(styleDialogCommand("BodyCopy", initial, { ...initial, size: "12,5", bold: true, align: "" })).toEqual({
			type: "style.modify",
			styleId: "BodyCopy",
			definition: { size: 25, bold: true, align: null }
		})
		expect(styleDialogCommand("BodyCopy", initial, { ...initial, size: "big" })).toBeNull()

		// A new style holds only what differs from the style it is based on.
		const base = styleFormOf({ ...VALUES, id: "Normal", name: "Normal", italic: false, align: null })
		const created = styleDialogCommand(null, initial, { ...initial, name: " Pull Quote " }, base)

		expect(created).toMatchObject({ type: "style.create", kind: "paragraph", name: "Pull Quote" })
		expect(created?.type === "style.create" ? created.definition : undefined).toEqual({
			basedOn: "Normal",
			italic: true,
			align: "center"
		})

		// Based on no style: everything it shows. A character style based on none takes the command's default base.
		expect(styleDialogCommand(null, initial, { ...initial, name: "Loose", basedOn: "" }, null)).toMatchObject({
			definition: { basedOn: null, font: "Calibri", size: 22, bold: false, italic: true, align: "center" }
		})

		const character = styleDialogCommand(null, initial, { ...initial, name: "Mark", kind: "character", basedOn: "", bold: true }, base)

		expect(character?.type === "style.create" ? character.definition : undefined).toEqual({ bold: true, italic: true })
		expect(styleDialogCommand(null, initial, { ...initial, name: "  " })).toBeNull()
	})

	it("sends the automatic colour over a base that has one, and for a style based on nothing", () => {
		const blue = styleFormOf({ ...VALUES, color: "2F5496" })

		expect(styleDialogCommand("BodyCopy", blue, { ...blue, color: "" })).toEqual({
			type: "style.modify",
			styleId: "BodyCopy",
			definition: { color: "auto" }
		})

		const created = styleDialogCommand(null, blue, { ...blue, name: "Plain", basedOn: "Heading1", color: "" }, blue)

		expect(created?.type === "style.create" ? created.definition : undefined).toEqual({ basedOn: "Heading1", color: "auto" })

		const plain = styleFormOf(VALUES)
		const same = styleDialogCommand(null, plain, { ...plain, name: "Plain", bold: true }, plain)
		const loose = styleDialogCommand(null, plain, { ...plain, name: "Loose", basedOn: "" }, null)

		expect(same?.type === "style.create" ? same.definition : undefined).toEqual({ basedOn: "Normal", bold: true })
		// The document's defaults still reach a style based on nothing.
		expect(loose?.type === "style.create" ? loose.definition : undefined).toMatchObject({ basedOn: null, color: "auto" })
	})

	it("names a new style with the first number no style has", () => {
		const taken = new Set(["style1", "style2"])

		expect(
			newStyleName(
				number => `Style${String(number)}`,
				name => !taken.has(name.toLowerCase())
			)
		).toBe("Style3")
	})

	it("starts a new style from what the selection shows, based on its paragraph style", () => {
		const form = newStyleForm(styleFormOf(VALUES), snapshot(), "New Style")

		expect(form).toMatchObject({
			name: "New Style",
			basedOn: "Lead",
			font: "Arial",
			size: "14",
			bold: true,
			align: "start",
			before: "6",
			after: "0",
			at: "1.5"
		})
	})

	it("updates a style to match the selection without touching what it is based on", () => {
		expect(matchSelectionCommand(VALUES, snapshot())).toEqual({
			type: "style.modify",
			styleId: "BodyCopy",
			definition: {
				font: "Arial",
				size: 28,
				bold: true,
				italic: false,
				align: "start",
				spaceBefore: 120,
				spaceAfter: 0,
				lineSpacing: { rule: "auto", value: 360 }
			}
		})
	})

	it("updates a coloured style to automatic text as the automatic colour", () => {
		const command = matchSelectionCommand({ ...VALUES, color: "2F5496" }, snapshot())

		expect(command?.type === "style.modify" ? command.definition.color : undefined).toBe("auto")
	})
})
