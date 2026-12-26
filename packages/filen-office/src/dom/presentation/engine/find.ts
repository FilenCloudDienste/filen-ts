import { parseDataModel, SmartArtError } from "../../../core/smartart/data"
import { partKey, sliceClock, type SliceClock } from "../../../core/opc/index"
import { matcherOf, matchesIn, paragraphMatches, type Matcher } from "../../../core/presentation/edit/find"
import {
	PresentationError,
	type Deck,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type TextBody
} from "../../../core/presentation/model"
import { shapeText } from "../../../core/presentation/edit/clip"
import { notesText } from "../../../core/presentation/notes"
import { outlineBodyShape, outlineTitleShape } from "../../../core/presentation/edit/commands/outlineText"
import {
	FIND_IN_NOTES,
	FIND_IN_SMARTART,
	FIND_IN_TABLE,
	FIND_LOCKED,
	PRESENTATION_FIND_INTS,
	PRESENTATION_FIND_LIMIT,
	type FindOptions,
	type OutlinePlaceholder,
	type OutlineSlideText,
	type SlideTexts
} from "../protocol"
import type { CallContext, EngineSession, FindCapability } from "../engine"
import { holdSlide } from "./residency"
import { pptxParts } from "./open/pptx"
import { SlideReads } from "./slideReads"
import { restoredPart } from "./smartart"
import { viewParts, type ViewParts } from "./view"

// Find across the deck, slide by slide in deck order. Per match, PRESENTATION_FIND_INTS ints: the slide's index in the
// deck, the shape's id, the paragraph, the match's start and end in that paragraph's find text (core edit/find.ts),
// and FIND_IN_* flags (FIND_LOCKED: the shape is locked, or of a kind whose text cannot be edited, so the match is
// never replaced). Within a slide: its shapes back to front, groups entered in place; then its notes body (flag
// FIND_IN_NOTES, the shape id is the notes body's, the slide index is the slide's: a text.replace target names the
// slide's ref with `notes: true`). In a table (FIND_IN_TABLE) the paragraph counts the table's paragraphs across its
// cells in row-major order (edit/find.ts tableParagraph turns it into a cell). In SmartArt (FIND_IN_SMARTART) the
// shape is the diagram's frame and the paragraph is the index of the text-bearing point (node and assistant points in
// data order); its find text is the point's paragraphs joined by "\n". Slides are parsed as they are reached, those that
// cannot be read passed over (slideReads.ts), and the search yields to the scheduler between slides once its slice is
// used.

const ALL_SCOPES: ReadonlySet<NonNullable<FindOptions["scope"]>[number]> = new Set(["slides", "notes", "tables", "smartart"])

class Results {
	private ints = new Int32Array(PRESENTATION_FIND_INTS * 64)
	count = 0
	private readonly limit: number

	constructor(limit: number) {
		this.limit = limit
	}

	get full(): boolean {
		return this.count > this.limit
	}

	push(slide: number, shape: number, paragraph: number, start: number, end: number, flags: number): boolean {
		const at = this.count * PRESENTATION_FIND_INTS

		if (at + PRESENTATION_FIND_INTS > this.ints.length) {
			const grown = new Int32Array(this.ints.length * 2)

			grown.set(this.ints)
			this.ints = grown
		}

		this.ints[at] = slide
		this.ints[at + 1] = shape
		this.ints[at + 2] = paragraph
		this.ints[at + 3] = start
		this.ints[at + 4] = end
		this.ints[at + 5] = flags
		this.count++

		return !this.full
	}

	finish(): Int32Array {
		return this.ints.slice(0, this.count * PRESENTATION_FIND_INTS)
	}
}

interface Search {
	readonly session: EngineSession
	readonly matcher: Matcher
	readonly results: Results
	readonly scopes: ReadonlySet<string>
	readonly parts: ViewParts | undefined
	readonly clock: SliceClock
	// SmartArt data part → its text-bearing points' texts (one search reads each data part once).
	readonly diagrams: Map<string, readonly string[]>
}

function searchBody(search: Search, body: TextBody, slide: number, shape: number, flags: number, base = 0): boolean {
	const paragraphs = body.paragraphs

	for (let p = 0; p < paragraphs.length; p++) {
		const paragraph = paragraphs[p]

		if (paragraph === undefined) continue

		paragraphMatches(paragraph, search.matcher, (start, end) => search.results.push(slide, shape, base + p, start, end, flags))

		if (search.results.full) return false
	}

	return true
}

const TEXT_POINTS: ReadonlySet<string> = new Set(["node", "asst"])

// The texts of a diagram's node and assistant points in data order; empty when the data part cannot be read. Kept in
// `diagrams`, so one walk reads each data part once.
async function diagramTexts(search: Pick<Search, "session" | "parts" | "clock" | "diagrams">, part: string): Promise<readonly string[]> {
	const held = search.diagrams.get(part)

	if (held !== undefined) return held

	let texts: string[] = []
	const parts = search.parts

	if (parts !== undefined) {
		try {
			const key = partKey(part)
			const document =
				parts.document(part) ?? (parts.opc.has(key) ? await parts.opc.xml(key, search.clock) : restoredPart(search.session, part))
			const model = document === undefined ? undefined : parseDataModel(document)

			if (model !== undefined) {
				texts = []

				for (const point of model.points.values()) {
					if (TEXT_POINTS.has(point.type)) texts.push(point.paragraphs.join("\n"))
				}
			}
		} catch (error) {
			// A data part that does not read has no text to find (the render shows its cache or a refusal).
			if (!(error instanceof SmartArtError) && !(error instanceof PresentationError)) throw error

			texts = []
		}
	}

	search.diagrams.set(part, texts)

	return texts
}

async function searchShapes(search: Search, shapes: readonly ShapeNode[], slide: number): Promise<boolean> {
	for (const shape of shapes) {
		if (shape.children !== undefined && !(await searchShapes(search, shape.children, slide))) return false

		const frame = shape.frame
		// A locked shape's matches are found and flagged: no edit may replace them.
		const locked = shape.lock === undefined ? 0 : FIND_LOCKED
		// The text ops edit the body of an sp only (an ODP connector, line or measure has a label too).
		const bodyFlags = shape.kind === "sp" ? locked : FIND_LOCKED

		if (shape.text !== undefined && search.scopes.has("slides") && !searchBody(search, shape.text, slide, shape.id, bodyFlags))
			return false

		if (frame?.kind === "table" && search.scopes.has("tables")) {
			let base = 0

			for (const row of frame.table.rows) {
				for (const cell of row.cells) {
					if (!searchBody(search, cell.text, slide, shape.id, FIND_IN_TABLE | locked, base)) return false

					base += cell.text.paragraphs.length
				}
			}
		} else if (frame?.kind === "smartart" && search.scopes.has("smartart")) {
			const texts = await diagramTexts(search, frame.data)

			for (let index = 0; index < texts.length; index++) {
				matchesIn(texts[index] ?? "", search.matcher, (start, end) =>
					search.results.push(slide, shape.id, index, start, end, FIND_IN_SMARTART | locked)
				)

				if (search.results.full) return false
			}
		}
	}

	return true
}

export async function findInDeck(context: CallContext, query: string, options: FindOptions = {}): Promise<Int32Array> {
	const matcher = matcherOf({ query, ...options })
	const limit = Math.max(0, Math.trunc(options.limit ?? PRESENTATION_FIND_LIMIT))
	const results = new Results(limit)

	if (matcher === undefined) return results.finish()

	const deck = context.session.deck
	const search: Search = {
		session: context.session,
		matcher,
		results,
		scopes: options.scope === undefined ? ALL_SCOPES : new Set(options.scope),
		parts: viewParts(deck),
		clock: sliceClock(context.slicing),
		diagrams: new Map()
	}
	const reads = new SlideReads(context.session, search.parts)

	// The slide list is read again after each pause: an edit in between may have added or removed slides.
	for (let index = 0; index < deck.slides.length; index++) {
		if (context.signal.aborted) throw new PresentationError("aborted", "find")
		if (search.clock.due) await search.clock.pause()

		const ref = deck.slides[index]

		if (ref === undefined) continue

		// Kept parsed until its notes are read: the calls beside this one use other slides meanwhile.
		const release = holdSlide(context.session, ref)

		try {
			if (!(await searchSlide(search, deck, await reads.node(ref, search.clock), index))) break
		} finally {
			release()
		}
	}

	reads.settle()

	return results.finish()
}

// One slide's shapes, then its notes; false once the search stops.
async function searchSlide(search: Search, deck: Deck, node: SlideNode | undefined, index: number): Promise<boolean> {
	if (node === undefined) return true
	if (!(await searchShapes(search, node.shapes, index))) return false
	if (!search.scopes.has("notes") || node.notes === undefined) return true

	for (const shape of deck.nodes.get(node.notes)?.shapes ?? []) {
		if (shape.ph?.type !== "body" || shape.text === undefined) continue

		if (!searchBody(search, shape.text, index, shape.id, FIND_IN_NOTES | (shape.lock === undefined ? 0 : FIND_LOCKED))) return false
	}

	return true
}

// SmartArt points' texts of `shapes` (groups entered), a line each, after the shapes' own (shapeText).
async function diagramLines(
	walk: Pick<Search, "session" | "parts" | "clock" | "diagrams">,
	shapes: readonly ShapeNode[],
	out: string[]
): Promise<void> {
	for (const shape of shapes) {
		if (shape.children !== undefined) await diagramLines(walk, shape.children, out)
		if (shape.frame?.kind === "smartart") out.push(...(await diagramTexts(walk, shape.frame.data)))
	}
}

// The text of slides `from` to `to` (deck indices), cut at `maxChars`: read as find reads them (a slide parsed as it is
// reached, never an edit state), yielding between slides once the slice is used. One that cannot be read is marked.
export async function textOfSlides(context: CallContext, from: number, to: number, maxChars: number): Promise<SlideTexts> {
	const deck = context.session.deck
	const walk = {
		session: context.session,
		parts: viewParts(deck),
		clock: sliceClock(context.slicing),
		diagrams: new Map<string, readonly string[]>()
	}
	const reads = new SlideReads(context.session, walk.parts)
	const slides: SlideTexts["slides"][number][] = []
	let room = Math.max(0, Math.trunc(maxChars))

	for (let index = Math.max(0, from); index <= to && index < deck.slides.length; index++) {
		if (context.signal.aborted) throw new PresentationError("aborted", "text")
		if (walk.clock.due) await walk.clock.pause()

		const ref = deck.slides[index]

		if (ref === undefined) continue

		// Kept parsed until its notes are read: the calls beside this one use other slides meanwhile.
		const release = holdSlide(context.session, ref)
		let lines: string[] | undefined
		let fullNotes = ""

		try {
			const node = await reads.node(ref, walk.clock)

			if (node !== undefined) {
				lines = []

				for (const shape of node.shapes) shapeText(shape, lines)

				await diagramLines(walk, node.shapes, lines)
				fullNotes = notesText(deck, node)
			}
		} finally {
			release()
		}

		if (lines === undefined) {
			slides.push({ index, text: "", notes: "", unreadable: true })
			continue
		}

		const fullText = lines.join("\n")
		const text = cut(fullText, room)

		room -= text.length

		const notes = cut(fullNotes, room)

		room -= notes.length
		slides.push({ index, text, notes })

		if (text.length < fullText.length || notes.length < fullNotes.length) return { slides, truncated: true }
	}

	reads.settle()

	return { slides, truncated: false }
}

function outlinePlaceholder(shape: ShapeNode | undefined): OutlinePlaceholder | undefined {
	return shape === undefined ? undefined : { id: shape.id, body: shape.text, locked: shape.lock !== undefined }
}

// Every slide's title and body placeholder (core edit/commands/outlineText.ts), read as find reads slides. A slide still
// parsed at the revision `known` gives for it answers `unchanged`, unread, as does one `known` names that the session
// let go of: only a slide no edit touched is let go of (residency.ts), and it parses again as it was read. One that
// cannot be read is marked.
export async function outlineOfSlides(context: CallContext, known?: ReadonlyMap<SlideRef, number>): Promise<OutlineSlideText[]> {
	const deck = context.session.deck
	const reads = new SlideReads(context.session, viewParts(deck))
	const releases = pptxParts(deck) !== undefined
	const clock = sliceClock(context.slicing)
	const out: OutlineSlideText[] = []

	for (const [index, ref] of deck.slides.entries()) {
		if (context.signal.aborted) throw new PresentationError("aborted", "outlineText")
		if (clock.due) await clock.pause()

		const parsed = deck.nodes.get(ref)
		const held = known?.get(ref)

		if (held !== undefined && (parsed === undefined ? releases : parsed.revision === held)) {
			reads.answered = true
			out.push({ index, ref, revision: held, unchanged: true })
			continue
		}

		const node = await reads.node(ref, clock)

		if (node === undefined) {
			out.push({ index, ref, revision: 0, unreadable: true })
			continue
		}

		const title = outlinePlaceholder(outlineTitleShape(node.shapes))
		const body = outlinePlaceholder(outlineBodyShape(node.shapes))

		out.push({
			index,
			ref,
			revision: node.revision,
			...(title === undefined ? {} : { title }),
			...(body === undefined ? {} : { body })
		})
	}

	reads.settle()

	return out
}

// `text` cut to `room` units, never between the halves of a surrogate pair.
function cut(text: string, room: number): string {
	if (text.length <= room) return text

	const code = text.charCodeAt(room - 1)

	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? room - 1 : room)
}

export const findCapability: FindCapability = {
	find: (context, query, options) => findInDeck(context, query, options),
	text: (context, from, to, maxChars) => textOfSlides(context, from, to, maxChars),
	outlineText: (context, known) => outlineOfSlides(context, known)
}
