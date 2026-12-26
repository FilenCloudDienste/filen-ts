import { equalBytes, sameBytes } from "../../docx/write/bytes"
import type { ByteSource } from "../../opc/index"
import { below, resolvePath, sameMarkup, structuralPath, visitSources } from "../../pptx/sourcePath"
import { NodeKind } from "../../xml/index"
import { refused, type Deck, type Refused, type ShapeNode, type SlideNode, type SlideRef, type SourceRef } from "../../presentation/model"
import { isHeldChart } from "../../presentation/edit/apply/chart"
import { rebaseSizeState, sizeTakenBack } from "../../presentation/edit/apply/design"
import { fieldless, sameDigest } from "../../presentation/edit/changes"
import { cellsOf, forEachShape } from "../../presentation/shapes"
import { openOdp, type OdpOpenOptions, type OdpParts } from "../read/document"
import { readOdpTiming } from "../../anim/odf"
import type { TimeNode, TimingTree } from "../../anim/model"
import { moveTimeNodes, timeNodes } from "../../anim/prune"
import type { Fragment } from "../read/context"
import type { PageSpan } from "../read/scan"
import {
	laterSnapshots,
	latestSnapshotRevision,
	releaseSnapshotOrders,
	snapshotBaselines,
	snapshotMasters,
	snapshotSizeState,
	snapshotSlideOrder
} from "./save"
import {
	odpWriteSource,
	outlineOf,
	ownOutlineOf,
	timeOutlineOf,
	type SavedPage,
	type ShapeOutline,
	type TextOutline,
	type TimeOutline
} from "./source"

// A deck moved onto its saved file: the saved package read again taking over the session's deck (its refs,
// nodes and history), then every source ref of a parsed page rebound into the page the save wrote for it. The saved
// file's pages are the deck's slides in order, so slide i's page is page i: a ref into the page its slide was read
// from (or copied from, for a duplicate; or held by an undo) is found again there by its path (element names and
// positions among same-named siblings), a copied page's refs keep their nodes. styles.xml is copied: its refs move to
// the new epoch as they are.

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
	const masters = saved === undefined ? undefined : snapshotMasters(deck, saved)
	// The snapshots of later saves name what the session does: their refs move as its do.
	const later = saved === undefined ? [] : laterSnapshots(deck, saved)
	const moveLater = (ref: SlideRef, move: (page: SavedPage) => SavedPage): void => {
		for (const pages of later) {
			const page = pages.get(ref)

			if (page !== undefined) pages.set(ref, move(page))
		}
	}
	const options: OdpOpenOptions = {
		epoch: parts.epoch + 1,
		budgets: parts.budgets,
		adopt: deck,
		adoptOrder: order,
		...(masters === undefined ? {} : { adoptMasters: masters }),
		refsAbove: parts.refsIssued()
	}
	const opened = await openOdp(source, options)

	if (opened.kind === "refused") return opened
	// The reader takes the deck over (OdpOpenOptions.adopt): a reading with a deck of its own cannot be rebased onto.
	if (opened.deck !== deck) return refused("failed", "the saved file's reading did not take over the session's deck")

	const before = odpWriteSource(parts)
	const after = odpWriteSource(opened.parts)

	const savedContent = opened.parts.content.bytes
	// Both readings parse a page under the root's start tag: a page copied byte for byte parses the same under the same.
	const sameRoot = sameBytes(parts.content.rootOpen, opened.parts.content.rootOpen)

	// The equations of the pages the save wrote, first: a page's reading below is synchronous, and nothing is awaited from
	// here to the end (an edit in between would name what has moved already).
	if (opened.parts.holdsFormulas) {
		for (const [index, ref] of order.entries()) {
			const src = deck.nodes.get(ref)?.src
			const span = opened.parts.content.pages[index]

			if (src?.format !== "odp" || span === undefined) continue

			const old = src.part === "content.xml" && src.epoch === parts.epoch ? before.spanAt(src.fragment) : undefined

			if (old === undefined || !sameParse(old, span)) await opened.parts.readFormulas(after.fragment(span))
		}
	}

	// Styles a save retired stay known to the session: held markup may still name them.
	for (const [name, markup] of before.retired) after.retired.set(name, markup)
	for (const [name, place] of before.retiredAfter) after.retiredAfter.set(name, place)
	for (const [key, box] of before.placeholderBoxes) after.placeholderBoxes.set(key, box)
	for (const [key, value] of before.mirrorValues) after.mirrorValues.set(key, value)
	after.adoptHeld(before)
	after.adoptOutlines(before)

	// The nodes the landed save wrote each page from, at the revisions it read: an edit made since (while the file
	// uploaded) moved them past these, so the next save writes it.
	const baselines = saved === undefined ? undefined : snapshotBaselines(deck, saved)

	for (const ref of order) {
		const baseline = baselines?.get(ref)

		if (baseline === undefined) continue

		const { node, revision, notes, notesRevision } = baseline

		after.baselines.set(ref, { node, revision, notes, notesRevision })
	}

	// The charts and equations of pages parsed before the save, whose objects the saved file holds unchanged.
	opened.parts.carryObjects(parts)
	const epoch = opened.parts.epoch
	const key = (src: { readonly part: string; readonly fragment: number }): string => `${src.part}\u0000${String(src.fragment)}`
	const memo = new Map<string, Map<number, number | undefined>>()
	// Fragments of the file before as they read: their shapes by element.
	const readings = new Map<Fragment, Map<number, ShapeNode>>()

	const size = saved === undefined ? undefined : snapshotSizeState(deck, saved)
	const resized = size !== undefined && sizeTakenBack(deck, size)

	// A slide made since the snapshot (a duplicate, an undo putting a deleted one back), or read from other markup since
	// (an undo of a size change puts its pages back), is no page of the saved file: the page it was read from is held as it
	// was, its refs moved into it node for node (the same document), so the next save reads it as an undo's held page. So is
	// every page once the size change the save wrote was taken back (its markup states the size left), and one whose own
	// background an undo put back: the save wrote another in its place, and the model does not say all of it (a tile's offset).
	const written = new Set(
		order.filter(ref => {
			const was = snapshotOf(ref)
			const node = deck.nodes.get(ref)

			return was === undefined || (!resized && sameRef(was.src, node?.src) && (node === undefined || !ownBackgroundBack(node, was)))
		})
	)

	for (const ref of deck.slides) {
		const node = deck.nodes.get(ref)
		const src = node?.src

		if (written.has(ref) || node === undefined || src?.format !== "odp") continue

		const from = before.fragmentOf(src)

		if (from === undefined || from.part !== "content.xml") continue

		const to = after.hold(from.document, "content", before.scaleOf(from))
		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)

		rebind(node, from, to)

		if (notes !== undefined) rebind(notes, from, to)

		moveLater(ref, page => withRefs(page, each => remap(each, from, to)))
	}

	for (const [index, ref] of order.entries()) {
		const node = deck.nodes.get(ref)
		const src = node?.src
		const span = opened.parts.content.pages[index]

		if (!written.has(ref) || node === undefined || src?.format !== "odp" || span === undefined) continue

		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)
		const old = src.part === "content.xml" && src.epoch === parts.epoch ? before.spanAt(src.fragment) : undefined

		// A page the save copied byte for byte parses to the same nodes: its refs move to the new offset as they are,
		// without a parse of either page.
		if (old !== undefined && sameParse(old, span)) {
			const moved = (each: SourceRef): SourceRef =>
				each.format === "odp" && each.part === "content.xml" && each.fragment === old.start && each.epoch === parts.epoch
					? { ...each, fragment: span.start, epoch }
					: each

			visitSources(node, moved)

			if (notes !== undefined) visitSources(notes, moved)

			moveLater(ref, page => withRefs(page, moved))

			continue
		}

		const from = before.fragmentOf(src)

		if (from === undefined) continue

		const to = after.fragment(span)

		// A page the save wrote: its shapes are those its snapshot had, in order (gate 2 read it back shape for shape), so
		// each shape's refs move onto the element at its place then, wherever the shape was read from (the page, or markup an
		// undo held) and wherever it is now, its inner refs by their paths under it. A path from the page's root would name
		// another shape once one was put back before it.
		if (wasWritten(from, src.fragment, span)) {
			const written = after.readHeld(to)
			const snapshot = snapshotOf(ref)

			if (snapshot !== undefined) noteOutlines(snapshot.shapes, written.slide.shapes)

			const moved = adopt(node.shapes, snapshot?.shapes ?? outlineOf(node.shapes), written.slide.shapes, from, to)

			moveLater(ref, page => ({ ...page, shapes: moved(page.shapes) }))

			// A background written through a drawing resource (gradient, pattern, picture) as the file now has it, so
			// the next save finds the page as it reads and leaves it. One set or undone since the snapshot is that save's.
			if (
				node.background?.kind === "fill" &&
				RESOURCE_FILLS.has(node.background.fill.kind) &&
				(snapshot === undefined || snapshot.background === node.background)
			) {
				const read = opened.parts.pageFields(to, to.document.firstChildElement(to.document.documentElement())).background

				if (read !== undefined) {
					const { background } = node

					moveLater(ref, page => (page.background === background ? { ...page, background: read } : page))
					node.background = read
				}
			}

			if (notes !== undefined && written.notes !== undefined) {
				const movedNotes = adopt(
					notes.shapes,
					snapshot === undefined || snapshot.notes?.ref !== notes.ref ? outlineOf(notes.shapes) : snapshot.notesShapes,
					written.notes.shapes,
					from,
					to
				)

				moveLater(ref, page => (page.notes?.ref === notes.ref ? { ...page, notesShapes: movedNotes(page.notesShapes) } : page))
			}

			// Its timing likewise.
			if (node.timing !== undefined) {
				const movedTiming = moveTiming(
					node.timing,
					snapshot?.timing ?? timeOutlineOf(timeNodes(node.timing.root)),
					written.slide.shapes,
					to
				)

				moveLater(ref, page => ({ ...page, timing: movedTiming(page.timing) }))
			}
		}

		// The rest (a copied page's refs, the page's own, its timing) by their paths from the page's root.
		rebind(node, from, to)

		if (notes !== undefined) rebind(notes, from, to)

		moveLater(ref, page => withRefs(page, each => remap(each, from, to)))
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

	rebaseSizeState(deck, size, epoch)
	if (saved !== undefined) releaseSnapshotOrders(deck, saved)

	// Last: a page the previous reading is still parsing, or is asked for from now on, is read from the saved file.
	parts.supersededBy(opened.parts)

	return opened.parts

	// What the save wrote a page from; none when the deck has moved onto another file since that snapshot (its refs are
	// that file's): the page is then taken for the one it is now.
	function snapshotOf(ref: SlideRef): SavedPage | undefined {
		const page = baselines?.get(ref)

		return page?.src.part === "content.xml" && page.src.epoch !== parts.epoch ? undefined : page
	}

	// (A page put back after its delete names a style that save retired.)
	function ownBackgroundBack({ src, background }: SlideNode, was: SavedPage): boolean {
		if (src?.format !== "odp" || background?.kind !== "fill" || background === was.background) return false

		const page = before.fragmentOf(src)

		return (
			page !== undefined &&
			sameDigest(
				parts.pageFields(page, page.document.firstChildElement(page.document.documentElement()), before.heldContext()).background,
				background
			)
		)
	}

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

	// Whether the save wrote the page anew (a page from held markup always), not copied its bytes.
	function wasWritten(from: Fragment, offset: number, span: { readonly start: number; readonly end: number }): boolean {
		if (from.part !== "content.xml") return true

		const old = before.spanAt(offset)

		if (old === undefined || old.end - old.start !== span.end - span.start) return true

		const a = parts.content.bytes
		const b = savedContent

		for (let k = 0; k < span.end - span.start; k++) if (a[old.start + k] !== b[span.start + k]) return true

		return false
	}

	// Each time node moved onto the one the written page holds for it: the one at the place it had in the snapshot, whatever
	// the session did to the timing since. A node the page does not hold is written from the model, an effect from the bytes
	// it had. None moves when the page does not hold the snapshot's nodes in order. Answers the same move for a later
	// snapshot's nodes.
	function moveTiming(
		timing: TimingTree,
		snapshot: readonly TimeOutline[],
		shapes: readonly ShapeNode[],
		page: Fragment
	): (nodes: readonly TimeOutline[]) => readonly TimeOutline[] {
		const read = readOdpTiming(page, page.document.firstChildElement(page.document.documentElement()), shapes, parts.budgets.timing)
		const written = timeNodes(read?.root)
		const mine = timeNodes(timing.root)
		const asSaved = (nodes: readonly TimeNode[]): boolean =>
			nodes.length === snapshot.length &&
			timeOutlineOf(nodes).every((node, k) => {
				const was = snapshot[k]

				return node.kind === was?.kind && node.children === was.children && node.afterEffects === was.afterEffects
			})

		if (!asSaved(written)) return nodes => nodes

		// By number and element: a node the save wrote new has none of its own till now.
		const nameOf = (id: number, src: SourceRef | undefined): string => `${String(id)} ${src === undefined ? "" : refKey(src)}`
		const names = mine.map(({ ctn }) => nameOf(ctn.id, ctn.src))
		// (Edited since the snapshot, its element is not what it holds.)
		const onto = (node: TimeNode, k: number): SourceRef | undefined => {
			const src = written[k]?.ctn.src
			const was = snapshot[k]?.node

			return src === undefined || was === node || sameDigest(was, node) ? src : { ...src, changed: true }
		}
		const movedLater = (nodes: readonly TimeOutline[]): readonly TimeOutline[] => {
			const places = new Map([
				...snapshot.map(({ id, src }, k) => [nameOf(id, src), written[k]?.ctn.src] as const),
				...mine.map(({ ctn }, k) => [names[k] ?? "", ctn.src] as const)
			])

			return nodes.map(node => {
				const name = nameOf(node.id, node.src)

				return places.has(name) ? { ...node, src: places.get(name) } : node
			})
		}

		if (read?.src === undefined) delete timing.src
		else timing.src = read.src

		if (asSaved(mine) && mine.every(({ ctn }, k) => ctn.id === snapshot[k]?.id && sameRef(ctn.src, snapshot[k]?.src))) {
			// (Its numbers stay: the history's steps name effects by them.)
			for (const [k, node] of mine.entries()) {
				const { ctn } = node
				const src = onto(node, k)

				if (src === undefined) delete ctn.src
				else ctn.src = src

				delete ctn.raw
			}

			return movedLater
		}

		const places = new Map(snapshot.flatMap(({ src }, k) => (src === undefined ? [] : [[refKey(src), k] as const])))

		moveTimeNodes(
			timing,
			node => {
				const { src } = node.ctn
				const place = src === undefined ? undefined : places.get(refKey(src))

				return place === undefined ? undefined : onto(node, place)
			},
			src => {
				const bytes = src.changed === true ? undefined : before.sourceBytes(src)

				return bytes instanceof Uint8Array ? bytes : undefined
			}
		)

		return movedLater
	}

	// Each session shape moved onto the shape the written page holds for it: the one at the place it had in the snapshot
	// the save wrote. One the snapshot did not have so (put back or copied since, or its text or image put back) is not what
	// the file holds there: it reads from the old page, held as it was. None moves when the page does not hold the
	// snapshot's shapes in order. Answers the same move for a later snapshot's shapes.
	function adopt(
		session: readonly ShapeNode[],
		snapshot: readonly ShapeOutline[],
		written: readonly ShapeNode[],
		from: Fragment,
		page: Fragment
	): (outlines: readonly ShapeOutline[]) => readonly ShapeOutline[] {
		let old: Fragment | undefined
		const onOldPage = (src: SourceRef): boolean =>
			src.format === "odp" && src.part === from.part && src.fragment === from.offset && src.epoch === from.epoch
		// A ref into the page as it was before the save, held for what the saved page does not have.
		const keep = (src: SourceRef): SourceRef =>
			onOldPage(src) ? (old ??= after.hold(from.document, "content", before.scaleOf(from))).src(src.node) : src
		const places = new Map<number, Place>()
		const own = (shapes: readonly ShapeNode[] | undefined): ShapeNode[] => (shapes ?? []).filter(shape => shape.synthetic !== true)
		const place = (shapes: readonly ShapeOutline[], read: readonly ShapeNode[]): boolean => {
			if (shapes.length !== read.length) return false

			shapes.forEach((was, k) => {
				const shape = read[k] as ShapeNode

				places.set(was.id, { was, shape, members: place(was.children, own(shape.children)) })
			})

			return true
		}

		if (!place(snapshot, own(written))) return outlines => outlines

		// The place a shape had in the snapshot. (A new shape may take the number of one deleted: it has another source or, a
		// new group, other members.)
		const placeOf = (outline: ShapeOutline, members: readonly Member[] | undefined): Place | undefined => {
			const at = places.get(outline.id)

			return at === undefined ||
				!sameRef(at.was.src, outline.src) ||
				(outline.src === undefined ? !sharesMember(members, at.was.children) : putBack(outline, outline.src, at.was))
				? undefined
				: at
		}

		const visit = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				if (shape.synthetic === true) continue

				const src = shape.src
				const outline = ownOutlineOf(shape)
				const at = placeOf(outline, shape.children)

				if (at === undefined) {
					const whole = src !== undefined && onOldPage(src)
					const { children, ...own } = shape

					// (Its cells and paragraphs may be the page's though it reads from markup of its own.)
					visitSources(whole ? shape : own, keep)

					if (!whole) visit(children ?? [])

					continue
				}

				const other = at.shape
				const held = src === undefined ? undefined : before.fragmentOf(src)

				if (src === undefined) {
					// A group the save wrote new.
					if (shape.kind === "grpSp" && other.kind === "grpSp" && other.src?.format === "odp") shape.src = other.src
				} else if (other.src?.format === "odp" && held !== undefined) {
					if (shape.frame !== undefined) shape.frame = frameNow(shape.frame, at)

					// Each paragraph names the element it is in the saved file by its place then (gate 2 read the shape back
					// paragraph for paragraph): an old path would lead to another paragraph once the save wrote the body without
					// one. One a body typed since has anew names none.
					shape.text?.paragraphs.forEach((paragraph, k) => {
						const element = paragraphNow(outline, k, at.was, other.text)

						if (element !== undefined) (paragraph as { src?: SourceRef }).src = element
					})

					const cells = cellsNow(outline, at)

					cellsOf(shape).forEach((cell, k) => {
						const now = cells?.[k]

						if (now === undefined) return

						cell.text.paragraphs.forEach((paragraph, at) => {
							const element = now.paragraphs[at]

							if (element !== undefined) (paragraph as { src?: SourceRef }).src = element
						})

						if (now.src !== undefined) (cell as { src?: SourceRef }).src = now.src

						visitSources(cell, keep)
					})

					moveShape(shape, held, src.node, page, other.src.node, { members: !at.members, frame: cells === undefined })
				}

				visit(shape.children ?? [])
			}
		}
		const visitLater = (outlines: readonly ShapeOutline[]): readonly ShapeOutline[] =>
			outlines.map(outline => {
				const { src, children, ...rest } = outline
				const at = placeOf(outline, children)

				if (at === undefined) {
					return {
						...shapeRefs({ ...outline, children: [] }, keep),
						children: src !== undefined && onOldPage(src) ? children.map(child => shapeRefs(child, keep)) : visitLater(children)
					}
				}

				const other = at.shape
				const held = src === undefined ? undefined : before.fragmentOf(src)

				if (src === undefined)
					return {
						...rest,
						src: other.kind === "grpSp" && children.length > 0 ? other.src : undefined,
						children: visitLater(children)
					}
				if (src.format !== "odp" || other.src?.format !== "odp" || held === undefined)
					return { ...outline, children: visitLater(children) }

				const move = mover(held, src.node, page, other.src.node)
				const cells = cellsNow(outline, at)

				return {
					...rest,
					src: move(src),
					frame: outline.frame === undefined ? undefined : frameNow(outline.frame, at),
					paragraphs: outline.paragraphs.map((each, k) => paragraphNow(outline, k, at.was, other.text) ?? movedRef(each, move)),
					cells: (cells ?? outline.cells).map(cell => cellRefs(cell, src => move(cells === undefined ? src : keep(src)))),
					children: visitLater(at.members ? children : children.map(child => shapeRefs(child, move)))
				}
			})

		visit(session)

		return visitLater

		// A file's chart the save gave an object of its own (a duplicated page's copy): the frame names it from now on. (One
		// whose edit was undone since names what it had.)
		function frameNow(frame: NonNullable<ShapeNode["frame"]>, { was, shape }: Place): NonNullable<ShapeNode["frame"]> {
			return frame.kind === "chart" &&
				was.frame?.kind === "chart" &&
				shape.frame?.kind === "chart" &&
				frame.part === was.frame.part &&
				!isHeldChart(frame.part)
				? shape.frame
				: frame
		}

		// A table's cells with the elements the saved page has for them, by their place in it: one the save did not write (a
		// column put back since) as it is, reading from where it did. Undefined for no table, or one the saved file does not
		// hold cell for cell.
		function cellsNow({ cells }: ShapeOutline, { was, shape }: Place): ShapeOutline["cells"] | undefined {
			const now = cellsOf(shape)

			if (now.length === 0 || now.length !== was.cells.length) return undefined

			// By its text, or (typed in since) the element it was read from, once it is not where it was.
			let index: Map<unknown, number> | undefined
			const indexOf = (cell: ShapeOutline["cells"][number], k: number): number => {
				if (was.cells[k]?.text === cell.text) return k

				if (index === undefined) {
					index = new Map()

					for (const [at, each] of was.cells.entries()) {
						index.set(each.text, at)
						if (each.src !== undefined) index.set(refKey(each.src), at)
					}
				}

				return index.get(cell.text) ?? (cell.src === undefined ? undefined : index.get(refKey(cell.src))) ?? -1
			}

			return cells.map((cell, k) => {
				const place = indexOf(cell, k)
				const [outline, written] = [was.cells[place], now[place]]

				return outline === undefined || written === undefined
					? cell
					: {
							...cell,
							src: cell.src === undefined ? undefined : (written.src ?? cell.src),
							paragraphs: cell.paragraphs.map((each, at) => paragraphNow(cell, at, outline, written.text) ?? each)
						}
			})
		}
	}

	// What the outlines whose markup a save kept read as in its file.
	function noteOutlines(snapshot: readonly ShapeOutline[], written: readonly ShapeNode[]): void {
		const read = written.filter(shape => shape.synthetic !== true)

		if (snapshot.length !== read.length) return

		for (const [k, was] of snapshot.entries()) {
			after.noteOutline(was.outline, read[k]?.props?.geometry, before)
			noteOutlines(was.children, read[k]?.children ?? [])
		}
	}

	// Whether a shape has an image, a click action or text the save did not write but its source holds: an undo's. It is
	// written from that again, with all the model does not say of it (bookmarks, a script). So is a table with such a cell:
	// the save may have written it anew.
	function putBack(shape: ShapeOutline, src: SourceRef, was: ShapeOutline): boolean {
		if (shape.image !== was.image) return true
		if (cellPutBack(shape, was)) return true
		if (shape.click !== undefined && !sameDigest(shape.click, was.click) && sameDigest(shape.click, heldShape(src)?.actions?.click))
			return true
		if (shape.text === was.text) return false

		for (const from of shape.paragraphs) if (from !== undefined && !was.paragraphs.some(each => sameRef(each, from))) return true

		const text = fieldless(shape.text)

		if (sameDigest(text, fieldless(was.text))) return false

		const held = heldShape(src)

		return held !== undefined && sameDigest(text, fieldless(held.text))
	}

	// The shape a ref of the file before names, as its markup reads.
	function heldShape(src: SourceRef): ShapeNode | undefined {
		const from = before.fragmentOf(src)

		if (from === undefined) return undefined

		let reading = readings.get(from)

		if (reading === undefined) {
			const { slide, notes } = before.readHeld(from)
			const byNode = new Map<number, ShapeNode>()

			for (const shapes of [slide.shapes, notes?.shapes ?? []])
				forEachShape(shapes, each => {
					if (each.src?.format === "odp") byNode.set(each.src.node, each)
				})

			reading = byNode
			readings.set(from, byNode)
		}

		return reading.get(src.node)
	}

	// Whether one of a table's cells has a paragraph of its source that no cell had when the save wrote it.
	function cellPutBack({ cells }: ShapeOutline, was: ShapeOutline): boolean {
		if (cells.every(({ text }, k) => text === was.cells[k]?.text)) return false

		const texts = new Set(was.cells.map(({ text }) => text))
		const paragraphs = new Set(was.cells.flatMap(cell => cell.paragraphs.flatMap(src => (src === undefined ? [] : [refKey(src)]))))

		return cells.some(
			({ text, paragraphs: own }) => !texts.has(text) && own.some(src => src !== undefined && !paragraphs.has(refKey(src)))
		)
	}

	// The element paragraph `k` of a body has in the saved file, by the place the body the save wrote (`was`, as `read` has
	// it) had it at; undefined without one.
	function paragraphNow(body: TextOutline, k: number, was: TextOutline, read: ShapeNode["text"]): SourceRef | undefined {
		if (read === undefined || read.paragraphs.length !== was.paragraphs.length) return undefined

		const src = body.paragraphs[k]
		const place = body.text === was.text ? k : was.paragraphs.findIndex(each => each !== undefined && sameRef(each, src))

		return read.paragraphs[place]?.src
	}

	// The refs of a shape (with `members`, of everything under it too; with `frame`, of its frame) into `held` moved under
	// element `onto` of `page`, by their path below the shape's own element.
	function moveShape(
		shape: ShapeNode,
		held: Fragment,
		element: number,
		page: Fragment,
		onto: number,
		also: { readonly members: boolean; readonly frame: boolean }
	): void {
		const move = mover(held, element, page, onto)
		const { src, children, frame, ...own } = shape

		if (src !== undefined) shape.src = move(src)

		visitSources([own, also.members ? children : undefined, also.frame ? frame : undefined], move)
	}

	// A ref of `held` at or below `element` moved under element `onto` of `page`, by its path below `element`.
	function mover(held: Fragment, element: number, page: Fragment, onto: number): (src: SourceRef) => SourceRef {
		let base: number | undefined

		return src => {
			// A ref already in the saved page (a paragraph of a body the save wrote anew) stays.
			if (src.format !== "odp" || src.part !== held.part || src.fragment !== held.offset || src.epoch !== held.epoch) return src
			if (src.node === element) return { ...src, part: page.part, fragment: page.offset, node: onto, epoch: page.epoch }

			base ??= structuralPath(held.document, element)?.length ?? 0

			const path = structuralPath(held.document, src.node)
			const found = path === undefined ? undefined : below(page.document, onto, path.slice(base))

			return found === undefined ? src : { ...src, part: page.part, fragment: page.offset, node: found, epoch: page.epoch }
		}
	}

	// The refs under one node (its shapes, paragraphs, cells) into `from` moved into `to`.
	function rebind(node: SlideNode, from: Fragment, to: Fragment): void {
		visitSources(node, src => remap(src, from, to))
	}

	function remap(src: SourceRef, from: Fragment, to: Fragment): SourceRef {
		if (src.format !== "odp" || src.part !== from.part || src.fragment !== from.offset || src.epoch !== from.epoch) return src

		// A duplicate's page and its original's are two targets of one source fragment.
		const pair = `${key(src)}\u0000${String(to.offset)}`
		let nodes = memo.get(pair)

		if (nodes === undefined) {
			nodes = new Map()
			memo.set(pair, nodes)
		}

		if (!nodes.has(src.node)) {
			const path = structuralPath(from.document, src.node)
			// A shape the save took out of its draw:a (its click action rewritten) or put into one is the same shape.
			const found =
				resolvePath(to.document, path) ??
				resolvePath(
					to.document,
					path?.filter(step => !/(^|:)a$/u.test(step.name))
				)

			nodes.set(src.node, found)
		}

		const node = nodes.get(src.node)

		// Not found again: the ref stays on its old epoch (refused as stale where it is read).
		return node === undefined ? src : { ...src, part: to.part, fragment: to.offset, node, epoch: to.epoch }
	}
}

// A shape of the snapshot a save wrote, and the one its file holds there. `members`: whether it holds its members one for
// one.
interface Place {
	readonly was: ShapeOutline
	readonly shape: ShapeNode
	readonly members: boolean
}

interface Member {
	readonly id: number
	readonly src?: SourceRef | undefined
	readonly children?: readonly Member[]
}

// Whether a new group (`was` its members in a snapshot, none for any other shape) has one of them still.
function sharesMember(members: readonly Member[] | undefined, was: readonly Member[]): boolean {
	return (
		was.length === 0 ||
		(members ?? []).some(member =>
			was.some(
				each =>
					each.id === member.id &&
					sameRef(each.src, member.src) &&
					(member.src !== undefined || sharesMember(member.children, each.children ?? []))
			)
		)
	)
}

type MoveRef = (src: SourceRef) => SourceRef | undefined

function movedRef(src: SourceRef | undefined, move: MoveRef): SourceRef | undefined {
	return src === undefined ? undefined : move(src)
}

function cellRefs(cell: ShapeOutline["cells"][number], move: MoveRef): ShapeOutline["cells"][number] {
	return { ...cell, src: movedRef(cell.src, move), paragraphs: cell.paragraphs.map(src => movedRef(src, move)) }
}

// A shape as a snapshot had it, its refs and those of its members moved.
function shapeRefs(shape: ShapeOutline, move: MoveRef): ShapeOutline {
	return {
		...shape,
		src: movedRef(shape.src, move),
		paragraphs: shape.paragraphs.map(src => movedRef(src, move)),
		cells: shape.cells.map(cell => cellRefs(cell, move)),
		children: shape.children.map(child => shapeRefs(child, move))
	}
}

// A page as a snapshot had it, its refs moved.
function withRefs(page: SavedPage, move: (src: SourceRef) => SourceRef): SavedPage {
	return {
		...page,
		src: move(page.src),
		shapes: page.shapes.map(shape => shapeRefs(shape, move)),
		notesShapes: page.notesShapes.map(shape => shapeRefs(shape, move)),
		timing: page.timing.map(node => ({ ...node, src: movedRef(node.src, move) }))
	}
}

function refKey(src: SourceRef): string {
	return `${src.part}|${src.format === "odp" ? String(src.fragment) : ""}|${String(src.node)}|${String(src.epoch)}`
}

function sameRef(a: SourceRef | undefined, b: SourceRef | undefined): boolean {
	return a === undefined || b === undefined ? a === b : sameMarkup(a, b) && a.node === b.node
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

			return page === undefined ? undefined : below(after.document, page, path.slice(depth + 1))
		}

		return resolvePath(after.document, path)
	}
}
