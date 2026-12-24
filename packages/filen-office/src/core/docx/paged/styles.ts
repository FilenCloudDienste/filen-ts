import { DOCX_PARAGRAPH_STYLES, PARAGRAPH_STYLE_NAMES, type DocxAlignment, type DocxParagraphStyle } from "../edit/commands/base"
import type { DocxStyleKind, DocxStyleLineSpacing } from "../edit/commands/styles"
import { alignmentOf } from "../edit/formats"
import { definitionKept, documentStyles, nameFree } from "../edit/handlers/styles"
import { formattingRestricted, styleLocked } from "../edit/protection"
import { docStyleChanges } from "../edit/styleChanges"
import type { DocxEditContext } from "../edit/context"
import { spacingTwips } from "../layout/units"
import { EMPTY_PARAGRAPH, EMPTY_RUN } from "../props/parse"
import { PropertyResolver, type ParagraphFormat } from "../styles/index"
import { canonicalStyleName, DocxStyles, parseStyles, type StyleDef } from "../styles/styles"
import { builtInDefinitions, hasStyleDefinition } from "../write/styles"
import { parseXml } from "../../xml/index"
import type { PagedEditor } from "./editor"

// The document's styles as a Styles gallery and pane list them (Word's "Recommended" order: by w:uiPriority, then
// name), with what each looks like and how a style picker applies it. Built from the styles the document resolves
// with (edits' definitions included) and cached per definition set.

export interface DocxStylePreview {
	readonly font: string
	// Half-points.
	readonly size: number
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	// "RRGGBB", null for automatic.
	readonly color: string | null
}

export interface DocxStyleEntry {
	// The style's id; null for a built-in style the document does not define yet (`builtIn` applies it, adding it).
	readonly id: string | null
	readonly builtIn: DocxParagraphStyle | null
	// w:name as written (a built-in style the document lacks: null, the app names it).
	readonly name: string | null
	readonly kind: DocxStyleKind
	// A paragraph style with a linked character style (Word's ¶a).
	readonly linked: boolean
	// Offered in the gallery (w:qFormat).
	readonly quick: boolean
	readonly isDefault: boolean
	// A style the file defines as a custom one, or an edit created: it may be renamed.
	readonly custom: boolean
	// Locked against use under the document's formatting restrictions.
	readonly locked: boolean
	// Its definition cannot change (an RTF file's own style): no Modify Style or Update to Match.
	readonly kept: boolean
	readonly preview: DocxStylePreview
}

export interface DocxStyleList {
	readonly entries: readonly DocxStyleEntry[]
}

// What a style's definition gives, as a New Style or Modify Style dialog shows it.
export interface DocxStyleValues {
	readonly id: string
	readonly name: string
	readonly kind: DocxStyleKind
	readonly custom: boolean
	readonly basedOn: string | null
	readonly next: string | null
	readonly font: string
	readonly size: number
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	readonly color: string | null
	readonly align: DocxAlignment | null
	readonly spaceBefore: number
	readonly spaceAfter: number
	readonly lineSpacing: DocxStyleLineSpacing
}

const LISTS = new WeakMap<DocxStyles, { readonly restricted: boolean; readonly list: DocxStyleList }>()
const HIDDEN_PRIORITY = 99

// Built-in paragraph styles a picker always offers, by canonical name.
const PICKER_NAMES: ReadonlySet<string> = new Set(DOCX_PARAGRAPH_STYLES.map(style => canonicalStyleName(PARAGRAPH_STYLE_NAMES[style])))

// Paragraph and character styles not hidden, and the built-in paragraph styles a picker offers whatever the file
// says (Word writes headings 3-9, Title, Subtitle and Quote w:semiHidden until used).
function shown(style: StyleDef): boolean {
	if (style.type !== "paragraph" && style.type !== "character") return false

	return (
		(!style.hidden && !style.semiHidden) ||
		(style.type === "paragraph" && style.canonicalName !== undefined && PICKER_NAMES.has(style.canonicalName))
	)
}

function paragraphFormat(resolver: PropertyResolver, style: StyleDef | undefined): ParagraphFormat {
	return style === undefined || style.type !== "paragraph"
		? resolver.paragraph(EMPTY_PARAGRAPH)
		: resolver.paragraph({ styleId: style.id })
}

function runOf(resolver: PropertyResolver, style: StyleDef | undefined): ReturnType<PropertyResolver["run"]> {
	const paragraph = paragraphFormat(resolver, style)

	return resolver.run(paragraph, style?.type === "character" ? { styleId: style.id } : EMPTY_RUN)
}

function colorOf(color: string | undefined): string | null {
	return color === undefined || !/^[0-9A-Fa-f]{6}$/.test(color) ? null : color.toUpperCase()
}

function previewOf(resolver: PropertyResolver, style: StyleDef | undefined): DocxStylePreview {
	const run = runOf(resolver, style)

	return {
		font: run.fonts.ascii,
		size: run.size,
		bold: run.bold,
		italic: run.italic,
		underline: run.underline !== undefined && run.underline.style !== "none",
		strike: run.strike || run.doubleStrike,
		color: colorOf(run.color)
	}
}

function entryOf(context: DocxEditContext, styles: DocxStyles, style: StyleDef, restricted: boolean, created: boolean): DocxStyleEntry {
	const kind = style.type === "character" ? "character" : "paragraph"

	return {
		id: style.id,
		builtIn: null,
		name: style.name ?? style.id,
		kind,
		linked: kind === "paragraph" && styles.linked(style)?.type === "character",
		quick: style.quickFormat,
		isDefault: style.isDefault,
		custom: style.custom || created,
		locked: restricted && styleLocked(context, style.id, kind),
		kept: definitionKept(context, style.id),
		preview: previewOf(context.resolver, style)
	}
}

// What built-in paragraph styles `lacking` would look like once style.set defines them: their definitions resolved
// with the document's styles (one parse for them all, only when some are lacking).
function builtInPreviews(
	context: DocxEditContext,
	styles: DocxStyles,
	lacking: readonly DocxParagraphStyle[]
): ReadonlyMap<DocxParagraphStyle, DocxStylePreview> {
	const out = new Map<DocxParagraphStyle, DocxStylePreview>()
	const missing = new Map<string, string>()
	const ids = new Map<DocxParagraphStyle, string>()
	let n = 0

	for (const builtIn of lacking) {
		const name = PARAGRAPH_STYLE_NAMES[builtIn]

		if (!hasStyleDefinition(name)) continue

		let id = `FilenPreview${String(n++)}`

		while (styles.byId(id) !== undefined) id = `FilenPreview${String(n++)}`

		missing.set(id, name)
		ids.set(builtIn, id)
	}

	if (missing.size === 0) return out

	const added = parseStyles(parseXml(builtInDefinitions(styles, missing)), context.store).styles
	const offset = styles.styles.length
	const combined = new DocxStyles(
		styles.defaultRun,
		styles.defaultParagraph,
		[...styles.styles, ...added.map(style => ({ ...style, index: style.index + offset }))],
		styles.latent
	)
	const resolver = new PropertyResolver({ styles: combined, theme: context.resolver.theme, settings: context.resolver.settings })

	for (const [builtIn, id] of ids) {
		const style = combined.byId(id)

		if (style !== undefined) out.set(builtIn, previewOf(resolver, style))
	}

	return out
}

// The document's styles a gallery and Styles pane offer: every paragraph and character style it shows (not hidden),
// with the built-in paragraph styles style.set adds that it lacks.
export function docxStyleList(editor: PagedEditor): DocxStyleList {
	const context = editor.body.session.context
	const styles = documentStyles(context)
	const restricted = formattingRestricted(context)
	const cached = LISTS.get(styles)

	if (cached !== undefined && cached.restricted === restricted) return cached.list

	const changes = docStyleChanges(editor.body.session.state.doc)
	const ranked: { readonly entry: DocxStyleEntry; readonly priority: number }[] = []

	for (const style of styles.styles) {
		if (!shown(style) || styles.byId(style.id) !== style) continue

		ranked.push({
			entry: entryOf(context, styles, style, restricted, changes[style.id]?.created === true),
			priority: style.uiPriority ?? HIDDEN_PRIORITY
		})
	}

	// The built-in paragraph styles a picker always offers (applied through style.set, which defines them), each
	// previewed as the definition style.set adds.
	const lacking = DOCX_PARAGRAPH_STYLES.filter(builtIn =>
		builtIn === "normal"
			? styles.defaultOf("paragraph") === undefined
			: styles.byName(PARAGRAPH_STYLE_NAMES[builtIn], "paragraph") === undefined
	)
	const previews = builtInPreviews(context, styles, lacking)

	DOCX_PARAGRAPH_STYLES.forEach((builtIn, order) => {
		if (!lacking.includes(builtIn)) return

		const name = PARAGRAPH_STYLE_NAMES[builtIn]
		const latent = styles.latent.exceptions.get(canonicalStyleName(name))

		ranked.push({
			entry: {
				id: null,
				builtIn,
				name: null,
				kind: "paragraph",
				linked: false,
				quick: true,
				isDefault: false,
				custom: false,
				locked: restricted && (latent?.locked ?? styles.latent.defaultLocked),
				kept: false,
				preview: previews.get(builtIn) ?? previewOf(context.resolver, undefined)
			},
			priority: latent?.uiPriority ?? (builtIn.startsWith("heading") ? 9 : order)
		})
	})

	ranked.sort(
		(a, b) =>
			a.priority - b.priority ||
			(a.entry.name ?? PARAGRAPH_STYLE_NAMES[a.entry.builtIn ?? "normal"]).localeCompare(
				b.entry.name ?? PARAGRAPH_STYLE_NAMES[b.entry.builtIn ?? "normal"]
			)
	)

	const list: DocxStyleList = { entries: ranked.map(item => item.entry) }

	LISTS.set(styles, { restricted, list })

	return list
}

function formatValuesOf(
	resolver: PropertyResolver,
	style: StyleDef | undefined
): Omit<DocxStyleValues, "id" | "name" | "kind" | "custom" | "basedOn" | "next"> {
	const run = runOf(resolver, style)
	const props = paragraphFormat(resolver, style).props
	const align = alignmentOf(props.alignment)

	return {
		font: run.fonts.ascii,
		size: run.size,
		bold: run.bold,
		italic: run.italic,
		underline: run.underline !== undefined && run.underline.style !== "none",
		strike: run.strike,
		color: colorOf(run.color),
		align: style?.type !== "character" && align !== "other" ? align : null,
		spaceBefore: Math.round(spacingTwips(props.spacing.before, props.spacing.beforeLines)),
		spaceAfter: Math.round(spacingTwips(props.spacing.after, props.spacing.afterLines)),
		lineSpacing: { rule: props.spacing.lineRule, value: props.spacing.line }
	}
}

// What style `id` defines with everything it is based on, for a dialog to start from; undefined for no paragraph or
// character style.
export function docxStyleValues(editor: PagedEditor, id: string): DocxStyleValues | undefined {
	const context = editor.body.session.context
	const styles = documentStyles(context)
	const style = styles.byId(id)

	if (style === undefined || (style.type !== "paragraph" && style.type !== "character")) return undefined

	const kind = style.type
	const created = docStyleChanges(editor.body.session.state.doc)[style.id]?.created === true
	const parent = styles.parent(style)
	const next = kind === "paragraph" && style.next !== undefined ? styles.byId(style.next) : undefined

	return {
		id: style.id,
		name: style.name ?? style.id,
		kind,
		custom: style.custom || created,
		// A character style based on the default one shows as based on no style (the default character style is
		// hidden; both resolve alike).
		basedOn: parent === undefined || (kind === "character" && parent === styles.defaultOf("character")) ? null : parent.id,
		next: next?.type === "paragraph" ? next.id : null,
		...formatValuesOf(context.resolver, style)
	}
}

// The formatting text in no style has, as docxStyleValues gives a style's: what a character style based on none
// changes, and what a dialog starts from in a document without a default paragraph style.
export function docxUnstyledValues(editor: PagedEditor): DocxStyleValues {
	return {
		id: "",
		name: "",
		kind: "paragraph",
		custom: false,
		basedOn: null,
		next: null,
		...formatValuesOf(editor.body.session.context.resolver, undefined)
	}
}

// The default style of `kind` (what a new style of that kind is based on unless it says otherwise), or null.
export function docxDefaultStyleId(editor: PagedEditor, kind: DocxStyleKind): string | null {
	return documentStyles(editor.body.session.context).defaultOf(kind)?.id ?? null
}

// Whether `name` may name a new style, or style `self` renamed: no other style has it, nor a built-in style Word
// knows.
export function docxStyleNameFree(editor: PagedEditor, name: string, self?: string): boolean {
	const trimmed = name.trim()

	return trimmed !== "" && nameFree(editor.body.session.context, trimmed, self)
}

// The styles based on style `id`, directly or through others (none of which it may be based on).
export function docxStyleDescendants(editor: PagedEditor, id: string): ReadonlySet<string> {
	const styles = documentStyles(editor.body.session.context)
	const out = new Set<string>()

	for (const style of styles.styles) {
		if (style.id === id || styles.byId(style.id) !== style) continue

		for (const ancestor of styles.chain(style)) {
			if (ancestor.id === id) {
				out.add(style.id)

				break
			}
		}
	}

	return out
}
