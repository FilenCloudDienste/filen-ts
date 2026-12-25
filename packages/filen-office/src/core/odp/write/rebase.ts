import { equalBytes, sameBytes } from "../../docx/write/bytes"
import type { ByteSource } from "../../opc/index"
import { resolvePath, structuralPath, visitSources, type PathStep } from "../../pptx/sourcePath"
import { NodeKind, type XmlDocument } from "../../xml/index"
import { refused, type Deck, type Refused, type ShapeNode, type SlideNode, type SourceRef } from "../../presentation/model"
import { isHeldChart } from "../../presentation/edit/apply/chart"
import { sameDigest } from "../../presentation/edit/changes"
import { forEachShape } from "../../presentation/shapes"
import { openOdp, type OdpOpenOptions, type OdpParts } from "../read/document"
import { readOdpTiming } from "../../anim/odf"
import type { TimeCondition, TimeNode, TimingTree } from "../../anim/model"
import { moveTimeNodes, timeNodes } from "../../anim/prune"
import type { Fragment } from "../read/context"
import type { PageSpan } from "../read/scan"
import { latestSnapshotRevision, releaseSnapshotOrders, snapshotBaselines, snapshotSlideOrder } from "./save"
import { imageOf, refKey, savedPage, textSources, writtenShapes, type SavedPage, type SavedShape, type SavedTime } from "./savedPage"
import { odpWriteSource } from "./source"
import { fieldless } from "./splice"

// A deck moved onto its saved file: the saved package read again taking over the session's deck (its refs,
// nodes and history), then every source ref of a parsed page rebound into the page the save wrote for it. The saved
// file's pages are the deck's slides in order, so slide i's page is page i: a ref into the page its slide was read
// from (or copied from, for a duplicate; or held by an undo) moves onto what the save made of it there: the page holds
// the shapes and time nodes the save read (savedPage.ts), in their order. What it does not hold (an undo or a paste put
// it on the slide while the file uploaded) keeps its source as held markup, as an undo after a save reads it. A page
// the save copied keeps its nodes, and styles.xml too: their refs move to the new epoch as they are.

const RESOURCE_FILLS: ReadonlySet<string> = new Set(["gradient", "pattern", "picture"])

export async function rebaseOdpDeck(
	deck: Deck,
	parts: OdpParts,
	source: ByteSource,
	// The save whose file `source` is: its snapshot's slide order is the file's pages (unsaid: the latest snapshot's;
	// none kept: the deck's slides).
	revision?: number
): Promise<OdpParts | Refused> {
	// Refs the previous reading handed out stay retired: the history may restore a slide under one. The saved file's
	// pages are the slides its snapshot wrote (`order`): one deleted, added or moved since is the next save's.
	const saved = revision ?? latestSnapshotRevision(deck)
	const order = (saved === undefined ? undefined : snapshotSlideOrder(deck, saved)) ?? deck.slides
	const options: OdpOpenOptions = {
		epoch: parts.epoch + 1,
		budgets: parts.budgets,
		adopt: deck,
		adoptOrder: order,
		refsAbove: parts.refsIssued()
	}
	const opened = await openOdp(source, options)

	if (opened.kind === "refused") return opened
	// The reader takes the deck over (OdpOpenOptions.adopt): a reading with a deck of its own cannot be rebased onto.
	if (opened.deck !== deck) return refused("failed", "the saved file's reading did not take over the session's deck")

	const before = odpWriteSource(parts)
	const after = odpWriteSource(opened.parts)

	// Styles a save retired stay known to the session: held markup may still name them.
	for (const [name, markup] of before.retired) after.retired.set(name, markup)
	for (const [name, place] of before.retiredAfter) after.retiredAfter.set(name, place)
	for (const [key, box] of before.placeholderBoxes) after.placeholderBoxes.set(key, box)
	for (const [key, value] of before.mirrorValues) after.mirrorValues.set(key, value)
	after.adoptHeld(before)

	// The nodes the landed save wrote each page from, at the revisions it read: an edit made since (while the file
	// uploaded) moved them past these, so the next save writes it.
	const baselines = saved === undefined ? undefined : snapshotBaselines(deck, saved)

	for (const ref of order) {
		const baseline = baselines?.get(ref)

		if (baseline === undefined) continue

		const { saved: _saved, ...nodes } = baseline

		after.baselines.set(ref, nodes)
	}

	// The charts and equations of pages parsed before the save, whose objects the saved file holds unchanged.
	opened.parts.carryObjects(parts)
	const reading = opened.parts
	const epoch = reading.epoch
	const savedContent = opened.parts.content.bytes
	// Both readings parse a page under the root's start tag: a page copied byte for byte parses the same under the same.
	const sameRoot = sameBytes(parts.content.rootOpen, opened.parts.content.rootOpen)
	// Pages of the file before that shapes or slides the saved one does not hold read from now on, held whole.
	const held = new Map<number, Fragment>()
	// Pages of the file before as they read: their shapes by source.
	const readings = new Map<Fragment, Map<string, ShapeNode>>()

	// The equations of the pages the save wrote, read before any node moves: a page's reading below is synchronous.
	if (opened.parts.holdsFormulas) {
		for (const [index, ref] of order.entries()) {
			const src = deck.nodes.get(ref)?.src
			const span = opened.parts.content.pages[index]

			if (src?.format !== "odp" || span === undefined) continue

			const old = src.part === "content.xml" && src.epoch === parts.epoch ? before.spanAt(src.fragment) : undefined

			if (old === undefined || !sameParse(old, span)) await opened.parts.readFormulas(after.fragment(span))
		}
	}

	const pageOf = new Map(order.map((ref, index) => [ref, opened.parts.content.pages[index]]))

	for (const ref of deck.slides) {
		const node = deck.nodes.get(ref)
		const src = node?.src

		if (node === undefined || src?.format !== "odp") continue

		const span = pageOf.get(ref)
		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)
		const nodes = notes === undefined ? [node] : [node, notes]
		const old = src.part === "content.xml" && src.epoch === parts.epoch ? before.spanAt(src.fragment) : undefined
		const baseline = baselines?.get(ref)
		// What the save read; without its snapshot, the page as it is.
		const saved = baselines === undefined ? savedPage(node, notes) : baseline?.saved

		// A page the save copied as it was parses to the same nodes: its refs move to its new offset, without a parse of
		// either page.
		if (span !== undefined && old !== undefined && (saved === undefined || sameParse(old, span)))
			for (const each of nodes)
				visitSources(each, ref =>
					ref.format === "odp" && ref.part === "content.xml" && ref.fragment === old.start && ref.epoch === parts.epoch
						? { ...ref, fragment: span.start, epoch }
						: ref
				)
		else if (span !== undefined && saved !== undefined && refKey(saved.src) === refKey(src))
			moveOnto(node, notes, saved, after.fragment(span))
		// A slide made or put back since the snapshot is no page of the saved file: the next save reads it as an undo's
		// held page.
		else for (const each of nodes) visitSources(each, holdRef)

		for (const each of nodes) holdRest(each.shapes)
	}

	// Every other ref (styles.xml: masters, notes masters) moves to the new epoch: unchanged when styles.xml is, else (a
	// save added drawing resources or master pages before it) onto the same element of the same master page, found by
	// its name.
	const moveStyles = stylesMover(parts.stylesFragment, opened.parts.stylesFragment)

	visitSources(deck, src => {
		if (src.format !== "odp" || src.part !== "styles.xml") return src

		const node = moveStyles(src.node)

		return node === undefined ? src : { ...src, node, epoch }
	})

	if (saved !== undefined) releaseSnapshotOrders(deck, saved)

	// Last, with nothing awaited since the nodes were moved: a page the old reading still reads is the new one's to read.
	parts.supersededBy(opened.parts)

	return opened.parts

	// Whether a page of the source and one of the saved file parse alone (pageFragment) to the same document: the same
	// bytes, under the same root start tag, with the same declarations injected at the same place.
	function sameParse(old: PageSpan, span: PageSpan): boolean {
		const length = span.end - span.start

		if (old.end - old.start !== length || old.insertAt - old.start !== span.insertAt - span.start) return false
		if (!sameRoot) return false

		const injected =
			old.inject === undefined || span.inject === undefined ? old.inject === span.inject : sameBytes(old.inject, span.inject)

		return injected && equalBytes(parts.content.bytes, old.start, savedContent, span.start, length)
	}

	// A slide and its notes moved onto the page the save wrote from them.
	function moveOnto(node: SlideNode, notes: SlideNode | undefined, saved: SavedPage, page: Fragment): void {
		const written = after.readHeld(page)

		// A background written through a drawing resource (gradient, pattern, picture) as the file now has it, so
		// the next save finds the page as it reads and leaves it.
		if (node.background !== undefined && node.background === saved.background && node.background.kind === "fill") {
			const read = RESOURCE_FILLS.has(node.background.fill.kind)
				? reading.pageFields(page, page.document.firstChildElement(page.document.documentElement())).background
				: undefined

			if (read !== undefined) node.background = read
		}

		if (written.slide.src !== undefined) node.src = written.slide.src
		moveShapes(node.shapes, shapePairs(saved.shapes, written.slide.shapes), page)

		if (notes !== undefined) {
			moveShapes(notes.shapes, shapePairs(saved.notes?.shapes ?? [], written.notes?.shapes ?? []), page)

			if (notes.src !== undefined) notes.src = written.notes?.src ?? holdRef(notes.src)
		}

		if (node.timing !== undefined) moveTiming(node.timing, saved.timing, page, written.slide.shapes)
	}

	// Each shape a save read, by its id and source, with the shape the written page holds for it.
	function shapePairs(saved: readonly SavedShape[], written: readonly ShapeNode[], out: ShapePairs = new Map()): ShapePairs {
		const theirs = writtenShapes(written)

		if (theirs.length !== saved.length || saved.some((shape, k) => shape.kind !== theirs[k]?.kind)) return out

		saved.forEach((shape, k) => {
			const other = theirs[k] as ShapeNode

			// Of the shapes without a source only a group takes the one the save wrote: its members are moved into it.
			if (shape.src !== undefined || shape.kind === "grpSp") out.set(shapeKey(shape), [shape, other])

			shapePairs(shape.children, other.children ?? [], out)
		})

		return out
	}

	// The shapes `pairs` holds moved onto the written ones, wherever on the slide each is now.
	function moveShapes(shapes: readonly ShapeNode[], pairs: ShapePairs, page: Fragment): void {
		for (const shape of shapes) {
			const pair = pairs.get(shapeKey(shape))

			if (pair !== undefined && shape.synthetic !== true) moveShape(shape, pair[0], pair[1], page)

			moveShapes(shape.children ?? [], pairs, page)
		}
	}

	function moveShape(shape: ShapeNode, saved: SavedShape, written: ShapeNode, page: Fragment): void {
		const src = shape.src
		const from = src === undefined ? undefined : before.fragmentOf(src)

		if (written.src?.format !== "odp" || shape.kind !== saved.kind) return

		if (src?.format !== "odp" || from === undefined) {
			if (src === undefined) shape.src = written.src

			return
		}

		// Its paragraphs and cells as the save read them, in the order the file holds them: the same as they are now, or
		// each found by its source (typed text has none, a paragraph split since names one twice).
		const texts = textSources(shape)
		const writtenTexts = textSources(written)
		const inOrder = writtenTexts.length === saved.texts.length
		const keys = saved.texts.map(refKey)
		const same = texts.length === keys.length && texts.every((text, k) => refKey(text.src) === keys[k])
		const places = texts.map((text, k) => (same ? k : text.src === undefined ? -1 : keys.indexOf(refKey(text.src))))

		// Text or an image the save did not write is put back with the markup it was in, whole.
		if (
			imageOf(shape) !== saved.image ||
			texts.some((text, k) => text.src !== undefined && places[k] === -1) ||
			putBack(shape, saved, from)
		)
			return

		// A chart of the file the save gave an object of its own (a duplicated page's copy): the frame names it.
		if (
			shape.frame?.kind === "chart" &&
			saved.frame?.kind === "chart" &&
			written.frame?.kind === "chart" &&
			shape.frame.part === saved.frame.part &&
			!isHeldChart(shape.frame.part)
		)
			shape.frame = written.frame

		const moved = new Map([[src.node, written.src.node]])

		if (inOrder)
			texts.forEach((text, k) => {
				const to = writtenTexts[places[k] ?? -1]?.src

				if (to?.format !== "odp") return
				if (text.src !== undefined && inFragment(text.src, from)) moved.set(text.src.node, to.node)

				text.src = to
			})

		// The rest by their paths below what holds them.
		const { children: _children, src: _src, ...own } = shape

		visitSources(own, ref => {
			if (!inFragment(ref, from)) return ref

			let holder = ref.node
			let depth = 0

			for (; holder > 0 && !moved.has(holder); depth++) holder = from.document.parent(holder)

			const path = structuralPath(from.document, ref.node)
			const onto = moved.get(holder)
			const found =
				path === undefined || onto === undefined ? undefined : resolveBelow(page.document, onto, path.slice(path.length - depth))

			return found === undefined ? ref : page.src(found)
		})
		shape.src = written.src
	}

	// Whether a shape's text (or table) is another than the save read, and as its source says it: an undo's.
	function putBack(shape: ShapeNode, saved: SavedShape, from: Fragment): boolean {
		const as = (other: { readonly [key in "text" | "frame"]?: ShapeNode[key] | undefined }): boolean =>
			(shape.text === other.text || sameDigest(fieldless(shape.text), fieldless(other.text))) &&
			(shape.frame?.kind !== "table" || shape.frame === other.frame || sameDigest(shape.frame, other.frame))

		if (as(saved)) return false

		let reading = readings.get(from)

		if (reading === undefined) {
			const { slide, notes } = before.readHeld(from)

			reading = new Map()
			readings.set(from, reading)
			for (const shapes of [slide.shapes, notes?.shapes ?? []])
				forEachShape(shapes, each => {
					reading?.set(refKey(each.src), each)
				})
		}

		const was = reading.get(refKey(shape.src))

		return was !== undefined && as(was)
	}

	// The timing's nodes moved onto the ones the written page holds. A node it does not hold is written from the model,
	// an effect from the bytes it had.
	function moveTiming(timing: TimingTree, saved: readonly SavedTime[], page: Fragment, shapes: readonly ShapeNode[]): void {
		const root = page.document.firstChildElement(page.document.documentElement())
		const read = readOdpTiming(page, root, shapes, parts.budgets.timing)
		const mine = timeNodes(timing.root)
		const theirs = timeNodes(read?.root)
		const same = (nodes: readonly TimeNode[]): boolean =>
			nodes.length === saved.length &&
			nodes.every(({ kind, ctn }, k) => {
				const was = saved[k]

				return kind === was?.kind && ctn.children.length === was.children && (ctn.subTnLst?.length ?? 0) === was.afterEffects
			})
		const paired = same(theirs)

		if (read?.src === undefined) delete timing.src
		else timing.src = read.src

		if (paired && same(mine) && mine.every(({ ctn }, k) => ctn.id === saved[k]?.id && refKey(ctn.src) === refKey(saved[k]?.src))) {
			bindTiming(mine, theirs)

			return
		}

		const places = new Map(saved.map(({ src }, k) => [refKey(src), theirs[k]?.ctn.src]))

		moveTimeNodes(
			timing,
			({ ctn: { src } }) => (src === undefined ? undefined : paired ? places.get(refKey(src)) : byPath(src, page)),
			src => {
				const bytes = before.sourceBytes(src)

				return bytes instanceof Uint8Array ? bytes : undefined
			}
		)
	}

	function byPath(src: SourceRef, page: Fragment): SourceRef | undefined {
		const from = before.fragmentOf(src)
		const node = from === undefined ? undefined : resolvePath(page.document, structuralPath(from.document, src.node))

		return node === undefined ? undefined : page.src(node)
	}

	// Shapes still naming a page of the file before: ones the saved page does not hold, or (pasted, or on a slide the
	// save copied) from another page.
	function holdRest(shapes: readonly ShapeNode[]): void {
		for (const shape of shapes) {
			const { children: _children, src, ...own } = shape

			if (src?.format === "odp" && src.part === "content.xml" && src.epoch === parts.epoch) {
				visitSources(own, holdRef)
				shape.src = holdRef(src)
			}

			holdRest(shape.children ?? [])
		}
	}

	// A ref into a page of the file before, moved into that page held as it was (the same document).
	function holdRef(src: SourceRef): SourceRef {
		if (src.format !== "odp" || src.part !== "content.xml" || src.epoch !== parts.epoch) return src

		let page = held.get(src.fragment)

		if (page === undefined) {
			const from = before.fragmentOf(src)

			if (from === undefined) return src

			page = after.hold(from.document)
			held.set(src.fragment, page)
		}

		return page.src(src.node)
	}
}

// The session's time nodes given the written ones' sources (the same nodes in the same order); a node written from held
// markup reads from the file from now on. The reader numbers time nodes in document order: the session's take the
// numbers the file now reads with (and the node conditions naming them follow), so an unchanged node compares equal to
// the file's.
function bindTiming(mine: readonly TimeNode[], theirs: readonly TimeNode[]): void {
	const ids = new Map(mine.map((node, k) => [node.ctn.id, theirs[k]?.ctn.id]))
	const renamed = (list: TimeCondition[] | undefined): TimeCondition[] | undefined =>
		list?.map(condition => (condition.tn === undefined ? condition : { ...condition, tn: ids.get(condition.tn) ?? condition.tn }))

	mine.forEach(({ ctn }, k) => {
		const written = (theirs[k] as TimeNode).ctn

		if (written.src === undefined) delete ctn.src
		else ctn.src = written.src

		delete ctn.raw
		ctn.id = written.id
		ctn.stCondLst = renamed(ctn.stCondLst) ?? []
		ctn.endCondLst = renamed(ctn.endCondLst) ?? []

		const previous = renamed(ctn.prevCondLst)
		const next = renamed(ctn.nextCondLst)

		if (previous !== undefined) ctn.prevCondLst = previous
		if (next !== undefined) ctn.nextCondLst = next
	})
}

type ShapePairs = Map<string, readonly [saved: SavedShape, written: ShapeNode]>

function shapeKey(shape: { readonly id: number; readonly src?: SourceRef | undefined }): string {
	return `${String(shape.id)}\u0000${refKey(shape.src)}`
}

function inFragment(src: SourceRef, fragment: Fragment): src is SourceRef & { readonly format: "odp" } {
	return src.format === "odp" && src.part === fragment.part && src.fragment === fragment.offset && src.epoch === fragment.epoch
}

// The element below `start` that `steps` lead to (each an element name and its position among same-named siblings).
function resolveBelow(document: XmlDocument, start: number, steps: readonly PathStep[]): number | undefined {
	let node = start

	for (const step of steps) {
		let found = -1
		let ordinal = 0

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.name(child) !== step.name) continue

			if (ordinal++ === step.ordinal) {
				found = child

				break
			}
		}

		if (found < 0) return undefined

		node = found
	}

	return node
}

// Where a node of styles.xml is in the saved styles.xml: the same index when the bytes are the same; else, below a
// master page, the element at its path under the master page of the same style:name; else the element at its path.
function stylesMover(before: Fragment | undefined, after: Fragment | undefined): (node: number) => number | undefined {
	if (before === undefined || after === undefined) return node => node

	const a = before.document.bytes
	const b = after.document.bytes

	if (a.length === b.length && a.every((byte, k) => byte === b[k])) return node => node

	let pages: Map<string, number> | undefined
	const pagesAfter = (): Map<string, number> => {
		if (pages !== undefined) return pages

		pages = new Map()

		for (let node = 1; node < after.document.count; node++) {
			if (after.document.kind(node) !== NodeKind.Element || after.name(node) !== "style:master-page") continue

			const name = after.attributes(node).get("style:name")

			if (name !== undefined && !pages.has(name)) pages.set(name, node)
		}

		return pages
	}

	return node => {
		const path = structuralPath(before.document, node)

		if (path === undefined) return undefined

		let depth = path.length - 1

		for (let at = node; at > 0 && before.document.kind(at) === NodeKind.Element; at = before.document.parent(at), depth--) {
			if (before.name(at) !== "style:master-page") continue

			const page = pagesAfter().get(before.attributes(at).get("style:name") ?? "")

			return page === undefined ? undefined : resolveBelow(after.document, page, path.slice(depth + 1))
		}

		return resolvePath(after.document, path)
	}
}
