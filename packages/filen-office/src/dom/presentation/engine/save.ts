import { OpcPackage, partKey, PRESENTATION_ZIP_LIMITS, type ByteSource, type Slicing } from "../../../core/opc/index"
import { PresentationError, type Deck, type ShapeNode, type SlideRef } from "../../../core/presentation/model"
import { heldNamesIn, isRawPart, RAW_PART_PREFIX, restoredParts, type DeckOp } from "../../../core/presentation/edit/ops"
import { isHeldChart } from "../../../core/presentation/edit/apply/chart"
import { sameBytes } from "../../../core/docx/write/bytes"
import { rebaseOdpDeck } from "../../../core/odp/write/rebase"
import {
	diagramDrawingRelId,
	diagramFrameWritten,
	holdRewrittenDiagrams,
	inSnapshot,
	latestSnapshot,
	namedInSnapshot,
	noteDiagramFrameBound,
	noteDiagramWritten,
	notePackageDrawingRel,
	type DeckSnapshot
} from "../../../core/presentation/edit/apply/smartart"
import { heldOdpMedia, heldOdpObject, odpSpliceWriter } from "../../../core/odp/write/save"
import type { OdpSaveSource } from "../../../core/odp/write/splice"
import { checkDiagramDrawings, gateSnapshot, pptxSpliceWriter, sourceDiagramDamage } from "../../../core/pptx/write/save"
import { releasedMediaBytes } from "../../../core/pptx/write/parts"
import type { PptxSpliceSource } from "../../../core/pptx/write/splice"
import { DIAGRAM_CONTENT_TYPES } from "../../../core/smartart/edit"
import { decodeUtf8, parseXml, type XmlDocument } from "../../../core/xml/index"
import { bindWrittenTiming } from "../../../core/anim/prune"
import { sameModel } from "../../../core/pptx/write/emit/shape"
import type { TimingBudgets } from "../../../core/anim/model"
import { readTiming } from "../../../core/pptx/read/timing"
import { partReader } from "../../../core/pptx/read/xml"
import type { PptxParts } from "../../../core/pptx/package"
import { visitSources } from "../../../core/pptx/sourcePath"
import { bindWrittenBodies, putsBack } from "./writtenBodies"
import { packageSealer, type PackageSealer } from "../../encryption/seal"
import type { EngineSession, OpenedPackage, SaveCapability } from "../engine"
import {
	commitSavedSession,
	movedNode,
	packageSource,
	rebindSources,
	saveHistoryOf,
	saveSession,
	type SaveDependencies,
	type HeldSeal,
	type MovedNodes,
	type SavedPackage
} from "../save"
import { sessionEdits } from "./edit"
import { bindOdpParts, isFlatOdpDeck, odpParts } from "./open/odp"
import { pptxDecrypted, pptxParts } from "./open/pptx"
import { holdChosen, holdOdpSeal, pptxSealer, setDeckPassword } from "./password"

// The save capability: save() streams the session's changes to the upload's port, commitSaved() moves the session
// onto the file the upload made (save.ts). Each format brings its writer and its rebase.

// A pptx session onto its saved file: the package re-opened over it with the limits it opened with, the documents of
// the parts the save rewrote read again and the model's refs rebound into them, every other parsed document kept
// (same bytes, same nodes), and the next epoch for everything parsed from now on.
export async function rebasePptx(
	session: EngineSession,
	source: ByteSource,
	saved: Pick<SavedPackage, "written" | "seen">
): Promise<OpenedPackage> {
	const parts = pptxParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "rebase without the deck's parts")

	const opc = await OpcPackage.open(source, { limits: { ...PRESENTATION_ZIP_LIMITS, maxEntries: parts.budgets.zipEntries } })
	const contentTypes = await opc.contentTypes()
	const epoch = parts.epoch + 1
	const seen = saved.seen ?? latestSnapshot(session.deck)
	const rewritten = new Map<string, { readonly from: XmlDocument; readonly to: XmlDocument }>()
	const documents = new Map<string, XmlDocument | undefined>()
	// Parts the save left out: a source naming one (a deleted slide's, held by the history) names nothing of the file
	// written, so it is never bound to it (an undo reads that slide from the bytes it holds).
	const gone = new Set<string>()

	for (const name of saved.written) {
		const part = `/${name}`
		const from = parts.document(part)

		if (from === undefined || !opc.has(name)) {
			documents.set(part, undefined)
			// Written with no document of it to map its sources from: they stay stale too.
			gone.add(partKey(part))

			continue
		}

		const to = await opc.xml(name)

		rewritten.set(partKey(part), { from, to })
		documents.set(part, to)
	}

	for (const entry of session.package.archive?.entries ?? []) {
		if (opc.has(entry.name)) continue

		documents.set(`/${entry.name}`, undefined)
		gone.add(partKey(entry.name))
	}

	// A master or layout put back while the save that leaves it out was on its way (a theme undone): the session holds its
	// markup under its own name until a save writes it, as one put back after that save, with its theme's.
	for (const ref of [...session.deck.masters, ...session.deck.layouts]) {
		const node = session.deck.nodes.get(ref)

		if (node?.src?.format !== "pptx" || node.src.epoch !== parts.epoch || partKey(node.src.part) !== partKey(node.part)) continue

		for (const part of [node.part, node.theme?.part]) {
			if (part === undefined || opc.has(part.slice(1)) || parts.document(part) === undefined) continue

			for (const name of documents.keys()) if (partKey(name) === partKey(part)) documents.delete(name)

			gone.delete(partKey(part))
		}
	}

	// The diagram parts written that the package did not have before, where a step holds what they were.
	const added = new Map<string, Uint8Array>()
	const held = heldDiagramParts((saveHistoryOf(session.deck)?.steps?.steps() ?? []).flatMap(step => step.inverse.ops))

	for (const name of saved.written)
		if (held.has(partKey(name)) && !rewritten.has(partKey(name)) && opc.has(name)) added.set(partKey(name), await opc.read(name))

	// Read before the swap, so the swap itself stays one synchronous step.
	const plan = await parts.prepareRebase(opc)
	// The edit session lets go of the held parts the bound frames named.
	const diagrams = await insertedDiagrams(
		session.deck,
		seen,
		opc,
		rewritten,
		new Set([...saved.written].map(name => partKey(`/${name}`))),
		epoch,
		names => sessionEdits(session).releaseHeld(names),
		() =>
			sessionEdits(session)
				.history.steps()
				.flatMap(step => [step.op, step.inverse.ops])
	)

	const resolved: MovedNodes = new Map()

	holdUnwritten(session.deck, seen, parts, epoch, rewritten, new Map(plan.added.map(part => [part.ref, part.document])), resolved)
	bindWrittenBodies(session.deck, seen, parts, epoch, rewritten, new Map(plan.added.map(part => [part.ref, part])), resolved)
	rebindSources(session.deck, epoch, rewritten, gone, resolved)
	rebindTimings(session.deck, epoch, rewritten, parts.budgets.timing)

	const shapes = diagramShapes(session)
	const onAdded = addedDiagrams(
		session,
		plan.added.map(({ ref }) => ref)
	)

	// Before the binds, whose frames name the parts as written.
	holdRewrittenDiagrams(
		session.deck,
		seen,
		shapes.keys(),
		(name, shape) => {
			const key = partKey(name)
			const written = rewritten.get(key)?.to.bytes ?? added.get(key)
			const document = diagramDocument(parts.document(name), shapes.get(shape)?.(key))

			if (document === undefined || (opc.has(name) && (written === undefined || sameBytes(document.bytes, written)))) return undefined

			return { document, rewritten: written !== undefined || (!opc.has(name) && onAdded.has(shape)) }
		},
		{ holdDiagram: document => sessionEdits(session).holdDiagram(document) }
	)

	for (const bind of diagrams) bind()

	parts.rebase(opc, contentTypes, epoch, documents, plan)

	return { ...session.package, bytes: source.size, source, archive: opc.zip, opc }
}

// A shape put back while the save was on its way (an undo) is not what the file written holds: a deleted one has no
// element there, an edited one its edit. It reads from the document it was read from, held as markup of its own, as one
// an undo after the save puts back does. A part the save added (`added`) was written from the document its node was read
// from (a copied slide's original), whose charts and diagrams stay the original's: none it has is held there.
function holdUnwritten(
	deck: Deck,
	seen: DeckSnapshot | undefined,
	parts: PptxParts,
	epoch: number,
	rewritten: ReadonlyMap<string, { readonly from: XmlDocument; readonly to: XmlDocument }>,
	added: ReadonlyMap<SlideRef, XmlDocument | undefined>,
	resolved: MovedNodes
): void {
	const holds = (written: { readonly from: XmlDocument; readonly to: XmlDocument }, shape: ShapeNode, node: number): boolean => {
		const at = movedNode(resolved, written, node)

		return (
			at !== undefined &&
			((inSnapshot(seen, shape) && !putsBack(seen, shape)) || sameButJumps(written.from.raw(node), written.to.raw(at)))
		)
	}
	const absent = (written: { readonly from: XmlDocument; readonly to: XmlDocument }, node: number): boolean =>
		movedNode(resolved, written, node) === undefined
	const visit = (shapes: readonly ShapeNode[], documents: typeof rewritten): void => {
		for (const shape of shapes) {
			const src = shape.src
			const key = src?.format === "pptx" && src.epoch === epoch - 1 ? partKey(src.part) : undefined
			const written = key === undefined ? undefined : documents.get(key)

			if (
				src === undefined ||
				written === undefined ||
				holds(written, shape, src.node) ||
				(documents !== rewritten && namesParts(shape) && !absent(written, src.node))
			) {
				visit(shape.children ?? [], documents)

				continue
			}

			const part = `${RAW_PART_PREFIX}${String(epoch)}/${String(key)}`

			parts.adopt(part, written.from)
			visitSources(shape, each =>
				each.format === "pptx" && each.epoch === epoch - 1 && partKey(each.part) === key ? { ...each, part } : each
			)
		}
	}

	for (const node of deck.nodes.values()) {
		if (!added.has(node.ref)) {
			visit(node.shapes, rewritten)

			continue
		}

		const from = node.src === undefined ? undefined : parts.document(node.src.part)
		const to = added.get(node.ref)

		if (node.src !== undefined && from !== undefined && to !== undefined)
			visit(node.shapes, new Map([[partKey(node.src.part), { from, to }]]))
	}
}

const LINK = /<(?:[\w.-]+:)?hlink(?:Click|Hover|MouseOver)\b[^>]*>/gu

// Whether a save wrote an element as it was, but for its jumps to a slide that went with the save: those it wrote as
// "next slide" (core/pptx/write/splice.ts dangling), as the model has them since the slide's delete.
function sameButJumps(from: Uint8Array, to: Uint8Array): boolean {
	if (sameBytes(from, to)) return true

	const [before, after] = [decodeUtf8(from), decodeUtf8(to)]

	if (!after.includes("jump=nextslide") || before.replace(LINK, "<>") !== after.replace(LINK, "<>")) return false

	const links = before.match(LINK) ?? []

	return (after.match(LINK) ?? []).every((link, k) => link === links[k] || link.includes("jump=nextslide"))
}

// Whether a frame in `shape` shows a chart or diagram part of the package.
function namesParts(shape: ShapeNode): boolean {
	const frame = shape.frame

	return (
		(frame?.kind === "chart" && !isHeldChart(frame.part)) ||
		(frame?.kind === "smartart" && !heldFrame(frame)) ||
		(shape.children?.some(namesParts) ?? false)
	)
}

// A rewritten slide's timing bound node for node onto the timing the save wrote from it (rebindSources binds by path,
// which names another node once an effect moved).
function rebindTimings(
	deck: Deck,
	epoch: number,
	rewritten: ReadonlyMap<string, { readonly from: XmlDocument; readonly to: XmlDocument }>,
	budgets: TimingBudgets
): void {
	for (const node of deck.nodes.values()) {
		const src = node.src
		const timing = node.timing

		if (timing === undefined || src?.format !== "pptx") continue

		const written = rewritten.get(partKey(src.part))

		if (written === undefined) continue

		const read = readTiming({ reader: partReader(written.to), part: src.part, epoch, budgets }, written.to.documentElement())

		if (read !== undefined) bindWrittenTiming(timing, read, sameModel)
	}
}

// Diagrams an op inserted (their parts held by the edit session, the frame with no source) that the save wrote: each
// becomes the diagram the saved slide holds, its frame naming the parts written and its source the written
// p:graphicFrame (found by its cNvPr id), so a later save edits those parts in place or leaves them, as for a diagram
// the file had, instead of adding them again. Answers the binds, run in the rebase's synchronous step.
async function insertedDiagrams(
	deck: Deck,
	seen: DeckSnapshot | undefined,
	opc: OpcPackage,
	rewritten: ReadonlyMap<string, { readonly from: XmlDocument; readonly to: XmlDocument }>,
	writtenParts: ReadonlySet<string>,
	epoch: number,
	release: (names: readonly string[]) => void,
	history: () => readonly unknown[]
): Promise<(() => void)[]> {
	const binds: (() => void)[] = []
	const held: string[] = []

	for (const node of deck.nodes.values()) {
		const written = rewritten.get(partKey(node.part))
		const slideWritten = writtenParts.has(partKey(node.part))
		const inserted: { readonly shape: ShapeNode; readonly before: ShapeNode["frame"] }[] = []
		// Diagrams edited since the save that wrote them began: the drawing their data named goes with it for the undo.
		const edited: ShapeNode[] = []
		const visit = (shapes: readonly ShapeNode[], depth: number): void => {
			for (const shape of shapes) {
				// An inserted diagram, or one whose held parts this save wrote (the frame as the writer saw it: an edit
				// since makes another, and a diagram inserted since may stand under the id of one the file has).
				const frame = shape.frame

				// Any other diagram of a slide the save rewrote (a copy's diagram written into parts of its own): the parts
				// its written frame names, as the snapshot saw it.
				if (
					frame?.kind === "smartart" &&
					(shape.src !== undefined && heldFrame(frame)
						? diagramFrameWritten(frame) && inSnapshot(seen, frame)
						: (inSnapshot(seen, frame) || (shape.src !== undefined && namedInSnapshot(seen, node.ref, shape.id, frame))) &&
							(shape.src === undefined || slideWritten))
				)
					inserted.push({ shape, before: frame })
				else if (frame?.kind === "smartart" && slideWritten && !inSnapshot(seen, frame)) edited.push(shape)
				if (shape.children !== undefined && depth < 64) visit(shape.children, depth + 1)
			}
		}

		visit(node.shapes, 0)

		if (inserted.length === 0 && edited.length === 0) continue

		// A slide the save did not rewrite (its diagram's parts written in place) as the package has it.
		const slideName = node.part.replace(/^\/+/u, "")

		if (written === undefined && !opc.has(slideName)) continue

		const document = written?.to ?? (await opc.xml(slideName))
		// By its zip name, as every reader of the package asks (the parse is cached per part).
		const relationships = await opc.relationships(node.part.replace(/^\/+/u, ""))
		const frames = graphicFramesById(document)

		const target = (id: string | undefined): string | undefined => {
			const name = id === undefined ? undefined : relationships.byId(id)?.partName

			return name === undefined ? undefined : `/${name.replace(/^\/+/u, "")}`
		}

		for (const shape of edited) {
			const element = frames.get(String(shape.id))
			const data = element === undefined ? undefined : target(diagramRelIds(document, element)?.dm)
			const relId = data === undefined || !opc.has(data.slice(1)) ? undefined : diagramDrawingRelId(await opc.xml(data.slice(1)))
			const drawing = target(relId)

			if (data !== undefined && relId !== undefined && drawing !== undefined && opc.has(drawing.slice(1)))
				binds.push(() => notePackageDrawingRel(deck, data, relId, drawing))
		}

		for (const { shape, before } of inserted) {
			const element = frames.get(String(shape.id))
			const ids = element === undefined ? undefined : diagramRelIds(document, element)
			const data = target(ids?.dm)

			if (element === undefined || ids === undefined || data === undefined) continue

			// The drawing the written data names (dsp:dataModelExt@relId, a relationship of the slide), as a read of the
			// saved file links it: an undo of a later edit holds it with the data.
			const zipData = data.slice(1)
			const saved = opc.has(zipData) ? await opc.xml(zipData) : undefined
			const relId = saved === undefined ? undefined : diagramDrawingRelId(saved)
			const drawing = target(relId)
			const frame = {
				kind: "smartart" as const,
				data,
				layout: target(ids.lo) ?? "",
				style: target(ids.qs) ?? "",
				colors: target(ids.cs) ?? "",
				...(drawing === undefined || !opc.has(drawing.slice(1)) ? {} : { drawing })
			}
			const part = node.part

			const isNew = shape.src === undefined

			binds.push(() => {
				// Edited or undone since it was looked up: not what the file holds.
				if (shape.frame !== before) return

				shape.frame = frame

				if (relId !== undefined && frame.drawing !== undefined) notePackageDrawingRel(deck, data, relId, frame.drawing)

				if (before?.kind === "smartart") {
					held.push(...heldNames(before))
					noteDiagramFrameBound(deck, node.ref, shape.id, before, frame)
				}

				if (!isNew) return

				shape.src = { format: "pptx", part, node: element, epoch }
				if (before !== undefined && saved !== undefined) noteDiagramWritten(deck, node.ref, shape.id, before, frame, saved.bytes)
			})
		}
	}

	// The held parts the bound frames named, let go of where no frame names them now and no step the history holds
	// does (a deleted slide's copy of the frame an undo brings back).
	if (binds.length > 0)
		binds.push(() => {
			const named = new Set<string>()

			for (const node of deck.nodes.values()) for (const name of framePartsOf(node.shapes, 0)) named.add(name)

			const loose = held.filter(name => !named.has(name))

			if (loose.length > 0) for (const name of heldNamesIn(history())) named.add(name)

			release(loose.filter(name => !named.has(name)))
		})

	return binds
}

type DiagramFrameRef = Extract<NonNullable<ShapeNode["frame"]>, { kind: "smartart" }>

function heldNames(frame: DiagramFrameRef): string[] {
	return [frame.data, frame.layout, frame.style, frame.colors, frame.drawing ?? ""].filter(isRawPart)
}

// A diagram part held by a step, by the name it had: its bytes then.
type HeldDiagramPart = (key: string) => Uint8Array | undefined

// The diagram parts undoing `ops` puts back, by key.
function heldDiagramParts(ops: readonly DeckOp[]): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>()

	for (const op of ops) {
		const parts = op.family === "smartart" && op.kind === "restore" ? op.parts : restoredParts(op)

		// (A drawing the package lacked is held as none.)
		for (const part of parts) if (DIAGRAM_TYPES.has(part.contentType) && part.bytes.length > 0) out.set(partKey(part.name), part.bytes)
	}

	return out
}

const DIAGRAM_TYPES: ReadonlySet<string> = new Set(Object.values(DIAGRAM_CONTENT_TYPES))

// The document a diagram's part was when a step was taken: the package's before the save (`before`), or what a later step
// holds under that name (`held`: the package may lack the part, or have the diagram as an undo since left it).
function diagramDocument(before: XmlDocument | undefined, held: Uint8Array | undefined): XmlDocument | undefined {
	if (held === undefined || (before !== undefined && sameBytes(before.bytes, held))) return before

	try {
		return parseXml(held)
	} catch {
		return before
	}
}

// The shapes with a diagram the deck shows, and those the history's shape steps hold (a deleted one an undo puts back; a
// deleted slide's are restored with the parts held for it), each of an undo's with the diagram parts the steps after it
// hold: what the names of its frame meant then.
function diagramShapes(session: EngineSession): Map<ShapeNode, HeldDiagramPart | undefined> {
	const out = new Map<ShapeNode, HeldDiagramPart | undefined>()
	const add = (shapes: readonly ShapeNode[], held?: HeldDiagramPart, depth = 0): void => {
		for (const shape of shapes) {
			if (shape.frame?.kind === "smartart") out.set(shape, held)
			if (shape.children !== undefined && depth < 256) add(shape.children, held, depth + 1)
		}
	}
	const visit = (op: DeckOp, held?: HeldDiagramPart): void => {
		if (op.family === "batch") for (const each of op.ops) visit(each, held)
		else if (op.family === "shape" && op.kind === "insert") add([op.shape], held)
	}
	const history = saveHistoryOf(session.deck)?.steps
	const steps = history?.steps() ?? []
	const undoable = history?.depth.undo ?? 0

	for (const node of session.deck.nodes.values()) add(node.shapes)
	for (const step of steps.slice(undoable)) for (const op of [step.op, ...step.inverse.ops]) visit(op)

	// Newest first. A step's own op leaves what the one after it found; undoing it, what it found itself.
	let later: ReadonlyMap<string, Uint8Array> = new Map()

	for (const step of steps.slice(0, undoable).reverse()) {
		const after = later
		const own = heldDiagramParts(step.inverse.ops)
		const before = own.size === 0 ? later : new Map([...later, ...own])

		visit(step.op, key => after.get(key))

		for (const op of step.inverse.ops) visit(op, key => before.get(key))

		later = before
	}

	return out
}

// The diagrams on the slides a save added that read from the file from its landing on, and those deleted from them that an
// undo puts back and no save let go of: one written with an edit undone since, or deleted since (its data in a part of
// another name), names a part no save wrote and nothing else holds.
function addedDiagrams({ deck }: EngineSession, added: readonly SlideRef[]): Set<ShapeNode> {
	const out = new Set<ShapeNode>()
	const visit = (shapes: readonly ShapeNode[], from: string, depth: number, deleted = false): void => {
		for (const shape of shapes) {
			const { frame } = shape

			if (
				frame?.kind === "smartart" &&
				shape.src?.part === from &&
				(!deleted || (!isRawPart(frame.data) && releasedMediaBytes(deck, frame.data) === undefined))
			)
				out.add(shape)
			if (shape.children !== undefined && depth < 256) visit(shape.children, from, depth + 1, deleted)
		}
	}

	for (const ref of added) {
		const node = deck.nodes.get(ref)

		if (node?.src !== undefined) visit(node.shapes, node.src.part, 0)
	}

	const restored = (op: DeckOp): void => {
		if (op.family === "batch") op.ops.forEach(restored)
		else if (op.family === "shape" && op.kind === "insert" && added.includes(op.slide)) {
			const from = deck.nodes.get(op.slide)?.src?.part

			if (from !== undefined) visit([op.shape], from, 0, true)
		}
	}

	if (added.length > 0) for (const step of saveHistoryOf(deck)?.steps?.steps() ?? []) step.inverse.ops.forEach(restored)

	return out
}

function heldFrame(frame: DiagramFrameRef): boolean {
	return heldNames(frame).length > 0
}

function framePartsOf(shapes: readonly ShapeNode[], depth: number): string[] {
	const out: string[] = []

	for (const shape of shapes) {
		if (shape.frame?.kind === "smartart") out.push(...heldNames(shape.frame))
		if (shape.children !== undefined && depth < 64) out.push(...framePartsOf(shape.children, depth + 1))
	}

	return out
}

// The p:graphicFrame elements of a slide by their cNvPr id.
function graphicFramesById(document: XmlDocument): Map<string, number> {
	const out = new Map<string, number>()
	const visit = (node: number, depth: number): void => {
		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) === "graphicFrame") {
				const nv = document.firstChildElement(child)
				const cNvPr = nv < 0 ? -1 : document.firstChildElement(nv)
				const id = cNvPr < 0 ? undefined : document.attribute(cNvPr, "id")

				if (id !== undefined && !out.has(id)) out.set(id, child)
			} else if (depth < 64) visit(child, depth + 1)
		}
	}

	visit(document.documentElement(), 0)

	return out
}

// A diagram frame's dgm:relIds relationship ids (a:graphic/a:graphicData/dgm:relIds r:dm, r:lo, r:qs, r:cs).
function diagramRelIds(document: XmlDocument, frame: number): Partial<Record<"dm" | "lo" | "qs" | "cs", string>> | undefined {
	const childNamed = (node: number, local: string): number => {
		for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			if (document.localName(child) === local) return child

		return -1
	}
	const relIds = childNamed(childNamed(childNamed(frame, "graphic"), "graphicData"), "relIds")

	if (relIds < 0) return undefined

	const out: Partial<Record<"dm" | "lo" | "qs" | "cs", string>> = {}

	for (const attribute of document.attributes(relIds)) {
		const local = attribute.name.slice(attribute.name.indexOf(":") + 1)

		if (local === "dm" || local === "lo" || local === "qs" || local === "cs") out[local] = attribute.value
	}

	return out
}

// One sealer per encrypted deck, over the key its session unlocked (the session's close releases that key).
const sealers = new WeakMap<Deck, PackageSealer>()

// An encrypted pptx's sealing as its password stands now, for one save: Agile under its key (a password chosen in the
// session: that password's); the sealer reads the sealed file back before answering.
function holdPptxSeal(deck: Deck): HeldSeal {
	const held = holdChosen(deck)

	return {
		async seal(zip, slicing) {
			const chosen = await pptxSealer(held.chosen)

			if (chosen !== undefined) return chosen.seal(zip, { slicing })

			const decrypted = pptxDecrypted(deck)

			if (decrypted === undefined) throw new PresentationError("notImplemented", "seal without the deck's key")

			let sealer = sealers.get(deck)

			if (sealer === undefined) {
				sealer = packageSealer(decrypted.key).sealer
				sealers.set(deck, sealer)
			}

			return sealer.seal(zip, { slicing })
		},
		end: held.end
	}
}

// An encrypted pptx's package sealed once, under the password as it stands now.
export async function sealPptx(zip: Uint8Array, deck: Deck, slicing: Slicing): Promise<Uint8Array> {
	const held = holdPptxSeal(deck)

	try {
		return await held.seal(zip, slicing)
	} finally {
		held.end()
	}
}

// The session's package with the deck's part map (a slide's part and p:sldId, parsed or not).
// After a rebase, markup an undo re-read is held by the edit session under "raw:N" names: the writer reads it there.
export function pptxSaveSource(session: EngineSession): PptxSpliceSource {
	const index = pptxParts(session.deck)

	// Asked only for a "raw:" source, which only the edit session makes: never creates one.
	return {
		...packageSource(session),
		...(index === undefined ? {} : { index }),
		raw: {
			document: name => sessionEdits(session).rawDocument(name),
			part: name => sessionEdits(session).rawPart(name),
			parts: name => sessionEdits(session).rawParts(name)
		}
	}
}

// An ODP session onto its saved file: the saved package read again taking over the session's deck (OdpOpenOptions
// adopt), every parsed page's refs rebound into the page written for it (core/odp/write/rebase.ts).
export async function rebaseOdp(session: EngineSession, source: ByteSource, saved: SavedPackage): Promise<OpenedPackage> {
	const parts = odpParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "rebase without the deck's parts")

	// Against the slides that save's own snapshot wrote (a later save may have snapshotted since).
	const rebased = await rebaseOdpDeck(session.deck, parts, source, saved.revision)

	if ("kind" in rebased) throw new PresentationError(rebased.reason, rebased.detail ?? "rebase")

	// Pictures and media the save let go of that a step the history holds names read as the package's (an undo).
	rebased.holdMedia(
		name => heldOdpMedia(session.deck, name),
		path => heldOdpObject(session.deck, path)
	)
	bindOdpParts(session.deck, rebased)

	return { ...session.package, bytes: source.size, source, archive: rebased.odf.archive }
}

export function odpSaveSource(session: EngineSession): OdpSaveSource {
	const parts = odpParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "an ODP deck without its parts cannot be saved")

	return { parts }
}

export const SAVE_DEPENDENCIES: SaveDependencies = {
	savers: {
		pptx: {
			writer: pptxSpliceWriter,
			proof: { gate: gateSnapshot, every: checkDiagramDrawings, baseline: source => sourceDiagramDamage(source.package) },
			source: pptxSaveSource,
			seal: holdPptxSeal
		},
		odp: { writer: odpSpliceWriter, source: odpSaveSource, seal: holdOdpSeal, wraps: isFlatOdpDeck }
	},
	rebasers: { pptx: rebasePptx, odp: rebaseOdp }
}

export const saveCapability: SaveCapability = {
	save: (context, options) => saveSession(context, options, SAVE_DEPENDENCIES),
	commitSaved: (context, options) => commitSavedSession(context, options, SAVE_DEPENDENCIES),
	setPassword: (context, password) => setDeckPassword(context, password)
}
