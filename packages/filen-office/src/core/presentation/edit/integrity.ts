import type { Action, CustomShow, Deck, Run, Section, ShapeNode, ShapeRef, SlideRef, TextBody } from "../model"

// The deck's reference graph for slide add, duplicate, delete and reorder, format-neutral: what a slide owns (its
// notes slide, comments, charts with their workbooks and styles, diagram parts, embedded objects: copied with a
// duplicate, removed with a delete) and shares (layouts, masters, themes, pictures and media, fonts), which other
// slides jump to it, and its section and custom-show membership. The model ops (apply/slide.ts) carry out the
// model's half; the writers' parts.ts carry out the package's half from the same plans.

// One internal reference of a part: the target part and the relationship's kind (the last segment of its type URI:
// "notesSlide", "comments", "chart", "image", "slide"…).
export interface PartReference {
	readonly kind: string
	readonly part: string
}

export interface ReferenceFacts {
	// The internal references of a part (pptx: its relationships), or undefined when the part has none or is unknown.
	references(part: string): readonly PartReference[] | undefined
	// Every part with references (slides, layouts, masters, notes, the presentation…), for orphan checks.
	parts(): Iterable<string>
}

// Kinds a slide owns: a duplicate gets its own copies, a delete removes them (unless another part still refers to
// them). Everything else is shared.
export const OWNED_KINDS: ReadonlySet<string> = new Set([
	"notesSlide",
	"comments",
	"chart",
	"chartEx",
	"chartUserShapes",
	"chartStyle",
	"chartColorStyle",
	"themeOverride",
	"package",
	"oleObject",
	"diagramData",
	"diagramLayout",
	"diagramQuickStyle",
	"diagramColors",
	"diagramDrawing",
	"tags",
	"vmlDrawing",
	"customXml",
	"ink",
	"control"
])

// Back references an owned part keeps to its owner or to shared parts (a notes slide to its slide and notes master).
const NOT_FOLLOWED: ReadonlySet<string> = new Set(["slide", "slideLayout", "slideMaster", "notesMaster", "handoutMaster", "theme"])

export interface SlideReferences {
	readonly slide: SlideRef
	readonly part: string
	// Owned parts, depth first from the slide (a chart before its workbook and styles).
	readonly owned: readonly string[]
	// Shared parts the slide refers to directly.
	readonly shared: readonly string[]
	// Other slides whose parts refer to this one (slide-jump actions).
	readonly jumpsFrom: readonly SlideRef[]
	readonly sections: readonly string[]
	readonly customShows: readonly number[]
}

function slideParts(deck: Deck, partOf: (ref: SlideRef) => string | undefined): Map<string, SlideRef> {
	const out = new Map<string, SlideRef>()

	for (const ref of deck.slides) {
		const part = partOf(ref)

		if (part !== undefined) out.set(part, ref)
	}

	return out
}

// The part of a listed slide (parsed or not).
export type PartOf = (ref: SlideRef) => string | undefined

// What a slide's part `part` owns (depth first: a chart before its workbook and styles) and shares directly.
function partClosure(part: string, facts: ReferenceFacts): { owned: string[]; shared: string[] } {
	const owned: string[] = []
	const shared: string[] = []
	const seen = new Set<string>([part])
	const follow = (from: string, depth: number): void => {
		for (const reference of facts.references(from) ?? []) {
			if (seen.has(reference.part) || NOT_FOLLOWED.has(reference.kind)) continue

			seen.add(reference.part)

			if (OWNED_KINDS.has(reference.kind)) {
				owned.push(reference.part)
				if (depth < 8) follow(reference.part, depth + 1)
			} else {
				// Shared from the slide or from a part it owns (a picture a diagram's data relates): a delete that leaves no
				// other reference to it removes it too, so its undo holds it.
				shared.push(reference.part)
			}
		}
	}

	follow(part, 0)

	for (const reference of facts.references(part) ?? []) {
		if (NOT_FOLLOWED.has(reference.kind) && reference.kind !== "slide" && !shared.includes(reference.part)) shared.push(reference.part)
	}

	return { owned, shared }
}

export function slideReferences(deck: Deck, ref: SlideRef, facts: ReferenceFacts, partOf: PartOf): SlideReferences | undefined {
	const part = partOf(ref)

	if (part === undefined) return undefined

	const { owned, shared } = partClosure(part, facts)
	const jumpsFrom: SlideRef[] = []
	const byPart = slideParts(deck, partOf)

	for (const [other, otherRef] of byPart) {
		if (otherRef === ref) continue
		if ((facts.references(other) ?? []).some(reference => reference.kind === "slide" && reference.part === part))
			jumpsFrom.push(otherRef)
	}

	return {
		slide: ref,
		part,
		owned,
		shared,
		jumpsFrom,
		sections: deck.sections.filter(section => section.slides.includes(ref)).map(section => section.id),
		customShows: deck.customShows.filter(show => show.slides.includes(ref)).map(show => show.id)
	}
}

// Where an action that jumps to a slide sits: a shape's click or hover action, or a run's hyperlink in its text.
export type JumpSite =
	| { readonly kind: "shape"; readonly shape: ShapeRef; readonly trigger: "click" | "hover" }
	| {
			readonly kind: "run"
			readonly shape: ShapeRef
			// A table cell's text (row, col of the shape's table), or the shape's own text.
			readonly cell?: { readonly row: number; readonly col: number }
			readonly paragraph: number
			readonly run: number
			readonly trigger: "hlinkClick" | "hlinkMouseOver"
	  }

export interface JumpRewrite {
	readonly site: JumpSite
	readonly from: Action
	readonly to: Action
}

// After a delete, a jump to a removed slide goes to the next slide (and is reported).
export const JUMP_REPLACEMENT: Action = { kind: "internal", jump: "next" }

// `slide`: the slide, notes page, layout or master the shapes are on. `writable`: only the shapes a save writes (none a
// lock keeps).
function jumpsIn(
	shapes: readonly ShapeNode[],
	slide: SlideRef,
	targets: Pick<ReadonlySet<SlideRef>, "has">,
	out: JumpRewrite[],
	writable = false
): void {
	for (const shape of shapes) {
		if (writable && shape.lock !== undefined) continue

		for (const trigger of ["click", "hover"] as const) {
			const action = shape.actions?.[trigger]

			if (action?.kind === "slide" && targets.has(action.slide)) {
				out.push({ site: { kind: "shape", shape: { slide, id: shape.id }, trigger }, from: action, to: JUMP_REPLACEMENT })
			}
		}

		const inBody = (body: TextBody | undefined, cell?: { readonly row: number; readonly col: number }): void => {
			body?.paragraphs.forEach((paragraph, p) => {
				paragraph.runs.forEach((run: Run, r) => {
					if (run.kind === "opaque") return

					for (const trigger of ["hlinkClick", "hlinkMouseOver"] as const) {
						const action = run.rPr[trigger]

						if (action?.kind === "slide" && targets.has(action.slide)) {
							const site: JumpSite = {
								kind: "run",
								shape: { slide, id: shape.id },
								...(cell === undefined ? {} : { cell }),
								paragraph: p,
								run: r,
								trigger
							}

							out.push({ site, from: action, to: JUMP_REPLACEMENT })
						}
					}
				})
			})
		}

		inBody(shape.text)

		if (shape.frame?.kind === "table") {
			shape.frame.table.rows.forEach((row, rowIndex) => {
				row.cells.forEach((cell, col) => inBody(cell.text, { row: rowIndex, col }))
			})
		}

		if (shape.children !== undefined) jumpsIn(shape.children, slide, targets, out, writable)
	}
}

// The jumps to `targets` in the deck's parsed slides (other than the targets), their notes and, but for an ODP deck's, its
// layouts and masters. A locked shape of all but the slides keeps its jump: it is no reason to refuse the delete.
export function jumpsTo(deck: Deck, targets: Pick<ReadonlySet<SlideRef>, "has">): JumpRewrite[] {
	const out = jumpsOf(
		deck,
		deck.slides.filter(ref => !targets.has(ref)),
		targets
	)

	if (deck.format !== "odp")
		for (const ref of [...deck.masters, ...deck.layouts]) {
			const node = deck.nodes.get(ref)

			if (node !== undefined) jumpsIn(node.shapes, ref, targets, out, true)
		}

	return out
}

// The jumps of `slides` and their notes to a slide the deck does not list.
export function deadJumps(deck: Deck, slides: readonly SlideRef[]): JumpRewrite[] {
	const listed = new Set(deck.slides)

	return jumpsOf(deck, slides, { has: slide => !listed.has(slide) })
}

function jumpsOf(deck: Deck, slides: readonly SlideRef[], targets: Pick<ReadonlySet<SlideRef>, "has">): JumpRewrite[] {
	const out: JumpRewrite[] = []

	for (const ref of slides) {
		const node = deck.nodes.get(ref)

		if (node === undefined) continue

		jumpsIn(node.shapes, ref, targets, out)

		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)

		if (notes !== undefined) jumpsIn(notes.shapes, notes.ref, targets, out, true)
	}

	return out
}

export interface DeletePlan {
	readonly slides: readonly SlideRef[]
	// Slides whose content must be parsed before the delete applies (they jump to a deleted slide).
	readonly parse: readonly SlideRef[]
	// Parts removed with the slides: each slide's own part, its owned parts, and shared parts nothing else refers to.
	readonly remove: readonly string[]
	readonly sections: readonly Section[] | undefined
	readonly customShows: readonly CustomShow[] | undefined
	readonly jumps: readonly JumpRewrite[]
	// docProps/app.xml: the slide count after the delete.
	readonly slideCount: number
}

function withoutSlides<T extends { slides: SlideRef[] }>(list: readonly T[], gone: ReadonlySet<SlideRef>): T[] | undefined {
	if (!list.some(item => item.slides.some(ref => gone.has(ref)))) return undefined

	return list.map(item => ({ ...item, slides: item.slides.filter(ref => !gone.has(ref)) }))
}

// The part a listed slide's or layout's relationships are read from: its own, or for a copy no save wrote yet the part its
// first save copies (its source markup's).
function relatedPart(deck: Deck, ref: SlideRef, facts: ReferenceFacts, partOf: PartOf): string | undefined {
	const part = partOf(ref)

	if (part !== undefined && facts.references(part) !== undefined) return part

	const source = deck.nodes.get(ref)?.src?.part

	return source !== undefined && facts.references(source) !== undefined ? source : part
}

// The parts the package refers to once the slides or the layout `going` have left it, with what only they own. The slides
// and layouts the deck no longer lists go too: their delete is not saved yet, but the next save writes it.
function referencedAfter(deck: Deck, going: ReadonlySet<SlideRef>, facts: ReferenceFacts, partOf: PartOf): Set<string> {
	const staying = new Set<string | undefined>()

	for (const ref of [...deck.slides, ...deck.layouts]) if (!going.has(ref)) staying.add(relatedPart(deck, ref, facts, partOf))

	const roots = new Set<string>()

	for (const part of facts.parts())
		for (const { kind, part: target } of facts.references(part) ?? [])
			if ((kind === "slide" || kind === "slideLayout") && !staying.has(target)) roots.add(target)

	const gone = new Set(roots)

	for (const part of roots) for (const child of partClosure(part, facts).owned) gone.add(child)

	const out = new Set<string>()
	const refer = (from: string): void => {
		for (const { part } of facts.references(from) ?? []) {
			if (out.has(part)) continue

			out.add(part)

			// An owned part one that stays refers to stays with it.
			if (gone.has(part) && !roots.has(part)) refer(part)
		}
	}

	for (const part of facts.parts()) if (!gone.has(part)) refer(part)

	return out
}

// Linear in the deck and the deleted slides' reference graphs: one pass over the deck finds the slides left that jump
// to any deleted one.
export function planDelete(deck: Deck, refs: readonly SlideRef[], facts: ReferenceFacts, partOf: PartOf): DeletePlan {
	const listed = new Set(deck.slides)
	const gone = new Set(refs.filter(ref => listed.has(ref)))
	// Each deleted slide's part.
	const goneParts = new Set<string>()
	const parse = new Set<SlideRef>()
	const candidates = new Set<string>()

	for (const ref of gone) {
		const part = partOf(ref)

		if (part === undefined) continue

		goneParts.add(part)

		// A copy no save wrote yet names what the part it is a copy of does.
		const { owned, shared } = partClosure(relatedPart(deck, ref, facts, partOf) ?? part, facts)

		for (const child of [...owned, ...shared]) candidates.add(child)
	}

	if (goneParts.size > 0) {
		for (const ref of deck.slides) {
			if (gone.has(ref)) continue

			const part = partOf(ref)

			if (part === undefined) continue
			if ((facts.references(part) ?? []).some(reference => reference.kind === "slide" && goneParts.has(reference.part)))
				parse.add(ref)
		}
	}

	// An owned or shared part another remaining part still refers to stays.
	const referenced = referencedAfter(deck, gone, facts, partOf)
	const remove = [...goneParts]

	for (const part of candidates) if (!referenced.has(part) && !goneParts.has(part)) remove.push(part)

	const jumps = jumpsTo(deck, gone)

	return {
		slides: [...gone],
		parse: [...parse].filter(ref => !deck.nodes.has(ref)),
		remove,
		sections: withoutSlides(deck.sections, gone),
		customShows: withoutSlides(deck.customShows, gone),
		jumps,
		slideCount: deck.slides.length - gone.size
	}
}

// The parts a save removing a layout takes along: its owned closure and the shared parts it or an owned part
// relates (a picture a diagram's data relates), less any part something outside the gone set still refers to.
// One pass over the facts.
export function partRemoval(deck: Deck, layout: SlideRef, facts: ReferenceFacts, partOf: PartOf): Set<string> {
	const part = partOf(layout)

	if (part === undefined) return new Set()

	const { owned, shared } = partClosure(relatedPart(deck, layout, facts, partOf) ?? part, facts)
	const referenced = referencedAfter(deck, new Set([layout]), facts, partOf)

	return new Set([...owned, ...shared].filter(child => child !== part && !referenced.has(child)))
}

export interface DuplicatePlan {
	readonly source: SlideRef
	// Owned parts the copy gets its own copies of (renamed by the writer), depth first.
	readonly copy: readonly string[]
	// Parts the copy shares with the source.
	readonly share: readonly string[]
	// The copy takes a new p14:creationId (and a new p:sldId).
	readonly newIdentity: true
}

export function planDuplicate(deck: Deck, ref: SlideRef, facts: ReferenceFacts, partOf: PartOf): DuplicatePlan | undefined {
	const references = slideReferences(deck, ref, facts, partOf)

	if (references === undefined) return undefined

	return { source: ref, copy: references.owned, share: references.shared, newIdentity: true }
}

// Sections after slides moved to `order` (the new deck order): each section keeps its slides in deck order, and a
// slide that left its section's run joins the section of the slide before it (the first section at the top).
export function sectionsAfterMove(
	sections: readonly Section[],
	order: readonly SlideRef[],
	moved: ReadonlySet<SlideRef>
): Section[] | undefined {
	if (sections.length === 0) return undefined

	const sectionOf = new Map<SlideRef, number>()

	sections.forEach((section, index) => {
		for (const ref of section.slides) sectionOf.set(ref, index)
	})

	const out = sections.map(section => ({ ...section, slides: [] as SlideRef[] }))
	let current = 0

	for (const ref of order) {
		const own = sectionOf.get(ref)

		// A slide not moved keeps its section, and the run continues from it; a moved one follows the slide before it.
		if (own !== undefined && !moved.has(ref) && own >= current) current = own

		out[current]?.slides.push(ref)
	}

	const same = out.every((section, index) => {
		const before = sections[index]?.slides ?? []

		return section.slides.length === before.length && section.slides.every((ref, at) => before[at] === ref)
	})

	return same ? undefined : out
}

// Sections after a slide is inserted at `at` of `order` (the new deck order): it joins the section of the slide
// before it, or the first section.
export function sectionsAfterInsert(sections: readonly Section[], order: readonly SlideRef[], inserted: SlideRef): Section[] | undefined {
	return sectionsAfterMove(sections, order, new Set([inserted]))
}
