import { relationshipKind } from "../../../docx/index"
import { parseRelationships, partKey } from "../../../opc/index"
import { foreignDesigns, galleryDesigns, type ForeignDesign, type GalleryDesign } from "../../../presentation/edit/apply/design"
import { backgroundRaw } from "../../../presentation/background"
import { customTheme, customThemes } from "../../../presentation/edit/themeScheme"
import type { DeckChanges } from "../../../presentation/edit/apply"
import type { RawPart } from "../../../presentation/edit/ops"
import { refused, type Background, type Deck, type Refused, type SlideNode, type SlideRef } from "../../../presentation/model"
import { isRefused } from "../../../presentation/refusal"
import { colorXml, fillXml } from "../../../presentation/render/markup"
import { filenTheme } from "../../../templates/themes/catalog"
import type { FilenTheme } from "../../../templates/themes/model"
import { LAYOUT_TYPES, layoutXml, masterXml, themeXml, type FilenLayoutType } from "../../../templates/themes/pptx"
import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../../xml/index"
import { G, P_MAIN, partReader } from "../../read/xml"
import {
	PART_CONTENT_TYPES,
	RELATIONSHIPS,
	XML_DECLARATION,
	releasedMediaRelationship,
	zipName,
	type PackageWriter,
	type PendingRelationship
} from "../parts"
import type { EmitPiece, PptxEmitFamily } from "../types"
import { imageId } from "./picture"
import { listStyleXml } from "./text"
import { URIS, type EmitContext } from "./shape"

// The design family's PresentationML: a slide's p:bg (ECMA-376 Part 1 §19.3.1.1; a fill in p:bgPr, a theme style in
// p:bgRef), written where the splice asks for the background, and the save's design step (spliceDesign): the slide
// size (p:sldSz, §19.2.1.39), the gallery masters a theme op added (their theme, master and layout parts, made at the
// deck's size), the masters it dropped (with the parts only they used), the master list (p:sldMasterIdLst) and each
// slide's relationship to its layout. A slide part itself is never rewritten by a theme change.

const SLIDE_MASTER_RELATIONSHIP = `${RELATIONSHIPS}slideMaster`
const SLIDE_LAYOUT_RELATIONSHIP = `${RELATIONSHIPS}slideLayout`
const THEME_RELATIONSHIP = `${RELATIONSHIPS}theme`
// p:sldMasterId@id and p:sldLayoutId@id share one space from 2^31 (§19.2.1.34, §19.3.1.41).
const FIRST_ID = 2_147_483_648
const LAST_ID = 4_294_967_295

// Whether the relationship id `raw` names its picture's image by is the written slide's own for it (a copy written from
// the model has others). An image the source already lacked stays as it was.
function namesImage(context: EmitContext, background: Background, raw: Uint8Array): boolean {
	const part = background.kind === "fill" && background.fill.kind === "picture" ? background.fill.part : undefined
	const id = part === undefined ? undefined : /\s[\w.-]+:(?:embed|link)="([^"]+)"/u.exec(decodeUtf8(raw, 0, raw.length))?.[1]

	if (part === undefined || id === undefined) return true

	const target = context.parts.target(id) ?? releasedMediaRelationship(context.deck, context.parts.owner, id)?.name

	return target !== undefined && partKey(target) === partKey(part)
}

// p:bg of a background as the model holds it ("" for none: the slide inherits its layout's); the source's bytes for
// one an undo restored.
export function backgroundMarkup(context: EmitContext, background: Background | undefined): string | Uint8Array | Refused {
	if (background === undefined) return ""

	const raw = backgroundRaw(background)

	if (raw !== undefined && namesImage(context, background, raw)) return raw

	if (background.kind === "ref")
		return `<p:bg><p:bgRef idx="${String(background.idx)}">${background.color === undefined ? "" : colorXml(background.color)}</p:bgRef></p:bg>`

	let failure: Refused | undefined
	const fill = fillXml(background.fill, picture => {
		const id = imageId(context, picture)

		if (typeof id === "string") return id

		failure = id

		return undefined
	})

	return failure ?? `<p:bg><p:bgPr${background.shadeToTitle === true ? ' shadeToTitle="1"' : ""}>${fill}<a:effectLst/></p:bgPr></p:bg>`
}

export const emitPptxDesign: PptxEmitFamily = {
	// A slide's background edited in place in its spliced part (the splice asks the family and places nothing of it
	// itself); without a source part, the markup.
	emit(request, context) {
		if (request.shape !== undefined) return refused("unsupported", "pptx emit design: a shape's element")

		const markup = backgroundMarkup(context as EmitContext, request.slide.background)

		if (typeof markup !== "string" && !(markup instanceof Uint8Array)) return markup

		const empty = typeof markup === "string" && markup === ""
		const document = context.document

		if (document === undefined) return { kind: "markup", pieces: empty ? [] : [markup] }

		const r = partReader(document)
		const cSld = r.child(document.documentElement(), G.P, "cSld")

		if (cSld < 0) return refused("malformed", "A slide without p:cSld")

		const editor = context.parts.editor(context.parts.owner)
		const bg = r.child(cSld, G.P, "bg")

		if (bg >= 0) {
			if (empty) editor.remove(bg)
			else editor.replace(bg, markup)
		} else if (!empty) {
			editor.prepend(cSld, markup)
		}

		return { kind: "markup", pieces: [] }
	}
}

// --- the save's design step ---

interface BaseMaster {
	readonly id: number
	readonly rId: string
	readonly part: string
	readonly node: number
}

export interface DesignSpliceInput {
	readonly writer: PackageWriter
	readonly deck: Deck
	readonly changes: DeckChanges
	// The main part's zip name ("ppt/presentation.xml").
	readonly mainPart: string
	// A slide's part in the package this save writes (zip name).
	readonly slidePart: (ref: SlideRef) => string | undefined
	// The first master or layout id the save's earlier steps left free (the layouts the Slide Master view added).
	readonly firstId?: number
	// A layout the Slide Master view put on a master this step adds, written under its model name and related to the
	// master (zip name); its zip name.
	readonly addLayout?: (node: SlideNode, masterName: string) => Promise<string | Refused>
}

// The layouts the model puts on a master, in order.
function layoutsOf(deck: Deck, master: SlideRef): SlideNode[] {
	return deck.layouts.flatMap(ref => {
		const node = deck.nodes.get(ref)

		return node?.parent === master ? [node] : []
	})
}

export function layoutIdsOf(document: XmlDocument): number[] {
	const r = partReader(document)

	return r.children(r.child(document.documentElement(), G.P, "sldLayoutIdLst"), G.P, "sldLayoutId").flatMap(entry => {
		const id = r.int(entry, "id")

		return id === undefined ? [] : [id]
	})
}

// Writes the design changes into the package, once per save, after the slides and before presentation.xml's slide
// list. Nothing when the deck's size and masters are as the base package has them.
export async function spliceDesign(input: DesignSpliceInput): Promise<Refused | undefined> {
	const { writer, deck, changes, mainPart } = input
	const sized = changes.presentation.has("size")
	const gallery = galleryDesigns(deck)
	const foreign = foreignDesigns(deck)
	const masters = deck.masters.flatMap(ref => {
		const node = deck.nodes.get(ref)

		return node === undefined ? [] : [node]
	})

	const document = await writer.loadDocument(mainPart)
	const r = partReader(document)
	const root = document.documentElement()
	const relationships = await writer.loadRelationships(mainPart)
	const list = r.child(root, G.P, "sldMasterIdLst")
	const base: BaseMaster[] = []

	for (const entry of r.children(list, G.P, "sldMasterId")) {
		const rId = r.rel(entry, "id")
		const target = rId === undefined ? undefined : relationships.byId(rId)

		if (rId === undefined || target === undefined || target.external) continue

		base.push({ id: r.int(entry, "id") ?? 0, rId, part: target.target, node: entry })
	}

	const baseKeys = new Set(base.map(master => partKey(master.part)))
	const deckKeys = new Set(masters.map(master => partKey(zipName(master.part))))
	const added = masters.filter(master => !baseKeys.has(partKey(zipName(master.part))))
	const removed = base.filter(master => !deckKeys.has(partKey(master.part)))

	if (changes.presentation.has("themes")) writeCustomThemes(input)

	if (changes.presentation.has("defaults")) {
		const refusal = writeDefaults(input, document)

		if (refusal !== undefined) return refusal
	}

	if (sized) {
		const refusal = writeSize(input, document)

		if (refusal !== undefined) return refusal
	}

	if (added.length === 0 && removed.length === 0) return undefined

	// Ids taken: every master's, every kept master's layouts', and those the layout step gave.
	let next = Math.max(FIRST_ID, input.firstId ?? FIRST_ID)

	for (const master of base) {
		next = Math.max(next, master.id + 1)

		if (!removed.includes(master)) for (const id of layoutIdsOf(await writer.loadDocument(master.part))) next = Math.max(next, id + 1)
	}

	const ids = new Map<SlideRef, number>()

	for (const master of added) {
		const design = gallery.get(master.ref)
		const pasted = design === undefined ? foreign.get(master.ref) : undefined
		// Its list as the model has it: the layouts the Slide Master view added to it and took off it since included.
		const count = layoutsOf(deck, master.ref).length

		if (design === undefined && pasted === undefined)
			return refused("failed", `The new master ${master.part} is not one the session made`)
		if (next + count > LAST_ID) return refused("tooLarge", "No free master id")

		const refusal =
			design === undefined ? await addForeign(input, pasted as ForeignDesign, next) : await addGallery(input, design, next)

		if (refusal !== undefined) return refusal

		ids.set(master.ref, next)
		next += count + 1
	}

	// Each slide onto its layout: only the relationship, the slide's markup stays.
	for (const ref of deck.slides) {
		const node = deck.nodes.get(ref)
		const part = input.slidePart(ref)
		const layout = node?.parent === undefined ? undefined : deck.nodes.get(node.parent)

		if (node === undefined || part === undefined || layout === undefined) continue

		const edit = await writer.loadRelationships(part)
		const current = edit.all().find(relationship => relationshipKind(relationship.type) === "slideLayout")
		const target = zipName(layout.part)

		if (current === undefined) edit.add(SLIDE_LAYOUT_RELATIONSHIP, target, false)
		else if (partKey(current.target) !== partKey(target)) edit.retarget(current.id, target)
	}

	// Dropped masters go with their layouts, their theme and what only they used; presentation.xml's relationships to
	// them go too (the list below no longer names them).
	if (removed.length > 0) {
		const dangling = async (source: string, relationship: PendingRelationship): Promise<void> => {
			if (partKey(source) === partKey(mainPart)) (await writer.loadRelationships(source)).remove(relationship.id)
		}

		await writer.removeWithOrphans(
			removed.map(master => master.part),
			dangling
		)
	}

	// The master list: kept entries as they are (their attributes and extensions), new ones written.
	const p = r.namespaces.prefixFor(root, P_MAIN) ?? "p"
	const rel = r.namespaces.prefixFor(root, URIS["r"] ?? "") ?? "r"
	const q = (local: string): string => (p === "" ? local : `${p}:${local}`)
	const entries = masters.map(master => {
		const kept = base.find(entry => partKey(entry.part) === partKey(zipName(master.part)))

		if (kept !== undefined) return decodeUtf8(document.bytes.subarray(document.start(kept.node), document.end(kept.node)))

		const rId = writer.relate(mainPart, zipName(master.part), SLIDE_MASTER_RELATIONSHIP)

		return `<${q("sldMasterId")} id="${String(ids.get(master.ref) ?? 0)}" ${rel}:id="${escapeAttribute(rId)}"/>`
	})
	const markup = `<${q("sldMasterIdLst")}>${entries.join("")}</${q("sldMasterIdLst")}>`
	const editor = writer.editor(mainPart)

	if (list >= 0) editor.replace(list, markup)
	else editor.prepend(root, markup)

	return undefined
}

// p:defaultTextStyle (§19.2.1.8) from the model (a scaled size change scales it), the source's extensions kept; placed
// before p:modifyVerifier and p:extLst when the part has none.
function writeDefaults(input: DesignSpliceInput, document: XmlDocument): Refused | undefined {
	const r = partReader(document)
	const root = document.documentElement()
	const node = r.child(root, G.P, "defaultTextStyle")
	const list = input.deck.defaultTextStyle

	// None (an undo back to a part without one): none written.
	if (list.def === undefined && list.levels.every(level => level === undefined)) {
		if (node >= 0) input.writer.editor(input.mainPart).remove(node)

		return undefined
	}

	const p = r.namespaces.prefixFor(root, P_MAIN) ?? "p"
	const context: EmitContext = { deck: input.deck, document, parts: input.writer.api(input.mainPart) }
	const pieces = listStyleXml(context, list, node, p === "" ? "defaultTextStyle" : `${p}:defaultTextStyle`)

	if (!Array.isArray(pieces)) return pieces as Refused

	const markup = (pieces as readonly EmitPiece[])
		.map(piece =>
			typeof piece === "string"
				? piece
				: piece instanceof Uint8Array
					? decodeUtf8(piece)
					: decodeUtf8(document.bytes.subarray(document.start(piece.hole), document.end(piece.hole)))
		)
		.join("")
	const editor = input.writer.editor(input.mainPart)

	if (node >= 0) {
		editor.replace(node, markup)

		return undefined
	}

	const after = [r.child(root, G.P, "modifyVerifier"), r.child(root, G.P, "extLst")].find(child => child >= 0)

	if (after === undefined) editor.append(root, markup)
	else editor.insertBefore(after, markup)

	return undefined
}

// The theme parts whose colour or font schemes the user set, as the session holds them, where a node of the deck
// still names them and the package has them (a gallery theme this save adds is written with them by addGallery).
function writeCustomThemes(input: DesignSpliceInput): void {
	const { writer, deck } = input
	const named = new Set<string>()

	for (const node of deck.nodes.values()) if (node.theme !== undefined) named.add(partKey(node.theme.part))

	for (const [key, entry] of customThemes(deck)) {
		const name = zipName(entry.part)

		if (named.has(key) && writer.exists(name) && !writer.isAdded(name)) writer.replace(name, entry.bytes)
	}
}

function writeSize(input: DesignSpliceInput, document: XmlDocument): Refused | undefined {
	const r = partReader(document)
	const size = r.child(document.documentElement(), G.P, "sldSz")
	const { cx, cy, type } = input.deck.size

	if (size < 0) return refused("malformed", "presentation.xml has no p:sldSz")

	const editor = input.writer.editor(input.mainPart)

	editor.setAttribute(size, "cx", String(cx))
	editor.setAttribute(size, "cy", String(cy))

	if (type === undefined) editor.removeAttribute(size, "type")
	else editor.setAttribute(size, "type", type)

	return undefined
}

// A gallery design's theme part: with the schemes the user set on it, else as the gallery makes it.
function galleryThemeBytes(deck: Deck, design: GalleryDesign, theme: FilenTheme): Uint8Array {
	return customTheme(deck, design.names.theme)?.bytes ?? encodeUtf8(XML_DECLARATION + themeXml(theme, design.variant))
}

// A gallery master's parts added: its theme, the master and the layouts the model puts on it (the gallery's own as the
// gallery makes them, one the Slide Master view added written from the model), each with its relationships; the
// master's layout list in the model's order, ids from `masterId` on.
async function addGallery(input: DesignSpliceInput, design: GalleryDesign, masterId: number): Promise<Refused | undefined> {
	const { writer, deck } = input
	const theme = filenTheme(design.themeId)

	if (theme === undefined) return refused("unsupported", `theme ${design.themeId}`)

	const names = { theme: zipName(design.names.theme), master: zipName(design.names.master) }
	const layouts = layoutsOf(deck, design.master)
	const own = ownLayouts(design, layouts)

	for (const name of [names.theme, names.master, ...[...own.values()].map(each => each.name)])
		if (!writer.claim(name)) return refused("failed", `The design part ${name} is taken`)

	writer.add(names.theme, PART_CONTENT_TYPES.theme, galleryThemeBytes(deck, design, theme))

	const layoutRefs = layouts.map((_, index) => ({ id: masterId + 1 + index, rId: `rId${String(index + 1)}` }))

	writer.add(
		names.master,
		PART_CONTENT_TYPES.slideMaster,
		encodeUtf8(XML_DECLARATION + masterXml(theme, design.variant, deck.size, layoutRefs))
	)

	const masterRelationships = await writer.loadRelationships(names.master)

	masterRelationships.add(THEME_RELATIONSHIP, names.theme, false, `rId${String(layouts.length + 1)}`)

	const addOwn = async (name: string, type: FilenLayoutType): Promise<void> => {
		writer.add(name, PART_CONTENT_TYPES.slideLayout, encodeUtf8(XML_DECLARATION + layoutXml(type, deck.size, design.layoutNames)))
		;(await writer.loadRelationships(name)).add(SLIDE_MASTER_RELATIONSHIP, names.master, false, "rId1")
	}

	// The gallery's own first: a layout added as a copy of one copies it as written here.
	for (const { name, type } of own.values()) await addOwn(name, type)

	const addSource = async (name: string): Promise<boolean> => {
		const type = LAYOUT_TYPES[design.names.layouts.findIndex(each => partKey(zipName(each)) === partKey(name))]

		if (type === undefined) return false

		await addOwn(name, type)

		return true
	}

	for (const [index, node] of layouts.entries()) {
		const name = own.get(node.ref)?.name ?? (await addedLayout(input, node, names.master, addSource))

		if (isRefused(name)) return name

		masterRelationships.add(SLIDE_LAYOUT_RELATIONSHIP, name, false, layoutRefs[index]?.rId)
	}

	return undefined
}

// The gallery's own layouts among `layouts` (the model's on its master), by ref: their zip names and types.
function ownLayouts(
	design: GalleryDesign,
	layouts: readonly SlideNode[]
): Map<SlideRef, { readonly name: string; readonly type: FilenLayoutType }> {
	const own = new Map<SlideRef, { readonly name: string; readonly type: FilenLayoutType }>()

	for (const [index, ref] of design.layouts.entries()) {
		const name = design.names.layouts[index]
		const type = LAYOUT_TYPES[index]

		if (name !== undefined && type !== undefined && layouts.some(node => node.ref === ref)) own.set(ref, { name: zipName(name), type })
	}

	return own
}

// A layout the Slide Master view put on a master this step adds, written by the splice. A copy of a layout since deleted
// from that master is made from the part `addSource` adds for it (false: none of the master's), in the package only
// while it is copied.
async function addedLayout(
	input: DesignSpliceInput,
	node: SlideNode,
	masterName: string,
	addSource: (name: string) => Promise<boolean>
): Promise<string | Refused> {
	const { writer, addLayout } = input

	if (addLayout === undefined) return refused("failed", `The new layout ${node.part} has no writer`)

	const source = node.src?.format === "pptx" ? zipName(node.src.part) : undefined
	const lent = source !== undefined && !writer.opc.has(source) && !writer.isAdded(source) && (await addSource(source))
	const name = await addLayout(node, masterName)

	if (lent) writer.remove(source)

	return name
}

// A master of another deck a paste held (its parts under this deck's names, the master first): every part added with
// its relationships but a layout the model took off it (and what only such layouts reach, unless a copy of one is on the
// master), a layout the Slide Master view put on it written from the model, the master's layout list in the model's order
// with ids from `masterId` on.
async function addForeign(input: DesignSpliceInput, design: ForeignDesign, masterId: number): Promise<Refused | undefined> {
	const { writer, deck } = input
	const [master] = design.parts

	if (master === undefined) return refused("malformed", "A pasted master without its part")

	const masterName = zipName(master.name)
	const layouts = layoutsOf(deck, design.master)
	const modelKeys = new Set(layouts.map(node => partKey(zipName(node.part))))
	const relationshipsOf = new Map(
		design.parts.map(part => [
			partKey(zipName(part.name)),
			part.rels === undefined ? [] : parseRelationships(part.rels, zipName(part.name)).all
		])
	)
	const masterLayouts = (relationshipsOf.get(partKey(masterName)) ?? []).filter(
		relationship => !relationship.external && relationshipKind(relationship.type) === "slideLayout"
	)
	const dropped = new Set(
		masterLayouts.flatMap(relationship =>
			relationship.partName === undefined || modelKeys.has(partKey(relationship.partName)) ? [] : [partKey(relationship.partName)]
		)
	)
	const reach = (from: readonly string[], skip: ReadonlySet<string>): Set<string> => {
		const seen = new Set<string>()
		const queue = [...from]

		for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
			if (seen.has(key) || skip.has(key)) continue

			seen.add(key)

			for (const relationship of relationshipsOf.get(key) ?? [])
				if (!relationship.external && relationship.partName !== undefined) queue.push(partKey(relationship.partName))
		}

		return seen
	}
	// Left out: the dropped layouts and the parts only they reach.
	const left = new Set<string>()

	if (dropped.size > 0) {
		const copied = layouts.flatMap(node => {
			const source = node.src?.format === "pptx" ? partKey(zipName(node.src.part)) : ""

			return dropped.has(source) ? (relationshipsOf.get(source) ?? []) : []
		})
		const reached = reach(
			[
				partKey(masterName),
				...copied.flatMap(({ external, partName }) => (external || partName === undefined ? [] : [partKey(partName)]))
			],
			dropped
		)

		for (const key of reach([...dropped], new Set())) if (!reached.has(key)) left.add(key)
	}

	const parts = design.parts.filter(part => part === master || !left.has(partKey(zipName(part.name))))
	// A part the package still has under its name (one a save after an undo kept for a redo, as the history names it)
	// is written over; any other name is claimed.
	const kept = new Set<string>()

	for (const part of parts) {
		const name = zipName(part.name)

		if (writer.exists(name) && !writer.isAdded(name)) kept.add(partKey(name))
		else if (!writer.claim(name)) return refused("failed", `The design part ${name} is taken`)
	}

	const addPart = async (part: RawPart): Promise<void> => {
		const name = zipName(part.name)
		const bytes = customTheme(deck, part.name)?.bytes ?? part.bytes
		const relationships = await writer.loadRelationships(name)

		if (kept.has(partKey(name))) {
			writer.replace(name, bytes)

			for (const relationship of relationships.all()) relationships.remove(relationship.id)
		} else {
			writer.add(name, part.contentType, bytes)
		}

		for (const relationship of relationshipsOf.get(partKey(name)) ?? []) {
			const target = relationship.external ? relationship.target : relationship.partName

			if (target === undefined || (!relationship.external && left.has(partKey(target)))) continue

			// Under the ids the part's markup names (a kept part's own ones, taken out above, among them).
			if (kept.has(partKey(name))) relationships.restore(relationship.type, target, relationship.id, relationship.external)
			else relationships.add(relationship.type, target, relationship.external, relationship.id)
		}
	}
	const addSource = async (name: string): Promise<boolean> => {
		const part = dropped.has(partKey(name)) ? design.parts.find(each => partKey(zipName(each.name)) === partKey(name)) : undefined

		if (part === undefined) return false

		await addPart(part)

		return true
	}

	for (const part of parts) await addPart(part)

	// The master's layout list: an entry of a layout the model keeps as written (its id from `masterId` on), one for a
	// layout the Slide Master view added to it.
	const document = parseXml(customTheme(deck, master.name)?.bytes ?? master.bytes)
	const r = partReader(document)
	const root = document.documentElement()
	const list = r.child(root, G.P, "sldLayoutIdLst")
	const masterRelationships = await writer.loadRelationships(masterName)
	const byKey = new Map<string, number>()

	for (const entry of r.children(list, G.P, "sldLayoutId")) {
		const rId = r.rel(entry, "id")
		const target = rId === undefined ? undefined : masterLayouts.find(relationship => relationship.id === rId)?.partName

		if (target !== undefined && !byKey.has(partKey(target))) byKey.set(partKey(target), entry)
	}

	const p = r.namespaces.prefixFor(root, P_MAIN) ?? "p"
	const rel = r.namespaces.prefixFor(root, URIS["r"] ?? "") ?? "r"
	const q = (local: string): string => (p === "" ? local : `${p}:${local}`)
	const entries: string[] = []
	let id = masterId

	for (const node of layouts) {
		const key = partKey(zipName(node.part))
		const entry = byKey.get(key)

		id++

		if (entry !== undefined) {
			byKey.delete(key)
			entries.push(
				decodeUtf8(document.bytes.subarray(document.start(entry), document.end(entry))).replace(
					/^(<[^>]*?\sid\s*=\s*["'])[^"']*(["'])/u,
					`$1${String(id)}$2`
				)
			)

			continue
		}

		const name = await addedLayout(input, node, masterName, addSource)

		if (isRefused(name)) return name

		const rId = masterRelationships.add(SLIDE_LAYOUT_RELATIONSHIP, name, false)

		entries.push(`<${q("sldLayoutId")} id="${String(id)}" ${rel}:id="${escapeAttribute(rId)}"/>`)
	}

	if (list < 0 && entries.length > 0) return refused("malformed", "A pasted master without p:sldLayoutIdLst")

	if (list >= 0) {
		const editor = new XmlEditor(document)

		editor.replace(list, `<${q("sldLayoutIdLst")}>${entries.join("")}</${q("sldLayoutIdLst")}>`)
		writer.replace(masterName, editor.serialize())
	}

	return undefined
}
