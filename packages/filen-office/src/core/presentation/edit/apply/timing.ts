import { appendAll } from "../../../arrays"
import type { AnimTarget, Behavior, Build, TimeCondition, TimeNode, TimingTree } from "../../../anim/model"
import { isMediaBehavior } from "../../../anim/attributes"
import { changedSource, heldMarkup, holdsEffects, withoutTargets } from "../../../anim/prune"
import { textElements, type ElementCount } from "../../../anim/runs"
import {
	IdAllocator,
	readSequences,
	timedEffect,
	usedIds,
	withStart,
	writeSequences,
	type EffectSequence,
	type SequenceEffect,
	type EffectStart,
	type EffectTrigger,
	type SlideSequences
} from "../../../anim/presets/effects/index"
import { sameTrigger } from "../../../anim/presets/effects/sequence"
import {
	refused,
	type Deck,
	type Paragraph,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type SourceRef,
	type TextBody
} from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Inverse, Touch } from "../apply"
import { cloneModel, digestOf, sameDigest } from "../changes"
import { shapeById } from "../../shapes"
import { heldBytes, isRawPart, type EffectTiming, type OpOf, type TimingOp } from "../ops"

// Applies the timing ops to the model. setTiming sets a slide's timing whole. The effect ops author one effect of a
// slide's sequences (core/anim/presets/effects/sequence.ts): add one where it plays, remove it, move it within its
// sequence, change its timing (start, delay, duration, repeat, rewind, trigger) or one of its behaviours. Effects are
// addressed by their effect par's ctn id; an inverse that puts an effect back holds its source element's bytes, so
// an undo after a save's rebase writes it as it was.
//
// A tree whose nodes carry held markup (`ctn.raw`, what a shape delete's inverse holds for each subtree it took out) is
// a restore, not a replacement: those subtrees go back into the slide's timing as it is now, each at its place among
// its siblings, and every other node stays the live one (its source, so the writer keeps its span). A tree whose root
// carries held markup is put back whole (heldWhole). Either way each node put back keeps its source while that still
// reads, else one with held bytes is written from them and the rest from the model. Bytes are held only for a node that
// is still what they read as: one an edit changed since (SourceRef.changed) is written from the model over the element
// that now stands for it.
//
// Every op's inverse puts the slide's timing back whole, so an undo writes the file's own bytes, before a save and after
// one. A text edit that adds, deletes or moves paragraphs of a body its timing animates by paragraph remaps those
// effects by paragraph identity (remapParagraphs, part of the text op).

function sourceReads(src: SourceRef | undefined, context: ApplyContext): boolean {
	return src !== undefined && context.sourceBytes(src) instanceof Uint8Array
}

function isRestore(node: TimeNode): boolean {
	return node.ctn.raw !== undefined || node.ctn.children.some(isRestore)
}

// Whether a source ref still reads in the markup the slide does (`own`: one an undo held and a save has let go of since reads
// too, but nothing is written from it), asked once per document and epoch (refs of one epoch read alike).
function liveness(context: ApplyContext, own: SourceRef | undefined): (src: SourceRef | undefined) => boolean {
	const memo = new Map<string, boolean>()

	return src => {
		if (src === undefined || (isRawPart(src.part) && src.part !== own?.part)) return false

		const key = `${src.format}\u0000${src.part}\u0000${src.format === "odp" ? String(src.fragment) : ""}\u0000${String(src.epoch)}`
		let reads = memo.get(key)

		if (reads === undefined) {
			reads = sourceReads(src, context)
			memo.set(key, reads)
		}

		return reads
	}
}

// A held subtree (a copy of its own) as it goes back: each node on its source while that reads; else one with held bytes
// written from them, what is under it with them; else on what `adopt` gives it, or from the model. `covered`: written
// with a node above it.
function putBack(
	node: TimeNode,
	reads: (src: SourceRef | undefined) => boolean,
	adopt?: (node: TimeNode) => void,
	covered = false
): TimeNode {
	const ctn = node.ctn
	let under = covered

	if (reads(ctn.src)) delete ctn.raw
	else {
		delete ctn.src

		// (Under held bytes too a node keeps its own: an earlier step's undo may put another beside it, which those lack.)
		if (ctn.raw?.length === 0) delete ctn.raw
		if (!covered && ctn.raw === undefined) adopt?.(node)

		under = covered || ctn.raw !== undefined
	}

	for (const child of ctn.children) putBack(child, reads, adopt, under)
	for (const child of ctn.subTnLst ?? []) putBack(child, reads, adopt, under)

	return node
}

// The put-back subtrees of `held` (a copy of its own) merged into `live` (the same tree without them); a structure that
// differs refuses.
function merge(held: TimeNode, live: TimeNode, reads: (src: SourceRef | undefined) => boolean): TimeNode | Refused {
	if (held.kind !== live.kind) return refused("stale", `timing node ${String(held.ctn.id)} changed since`)

	const children: TimeNode[] = []
	let at = 0

	for (const child of held.ctn.children) {
		if (child.ctn.raw !== undefined) {
			children.push(putBack(child, reads))

			continue
		}

		const now = live.ctn.children[at++]

		if (now === undefined) return refused("stale", `timing node ${String(child.ctn.id)} is gone`)

		const merged = merge(child, now, reads)

		if ("reason" in merged) return merged

		children.push(merged)
	}

	if (at !== live.ctn.children.length) return refused("stale", `timing node ${String(live.ctn.id)} gained children`)

	const same = (a: readonly TimeCondition[] | undefined, b: readonly TimeCondition[] | undefined): boolean => digestOf(a) === digestOf(b)

	if (
		children.length === live.ctn.children.length &&
		children.every((child, k) => child === live.ctn.children[k]) &&
		same(held.ctn.stCondLst, live.ctn.stCondLst) &&
		same(held.ctn.endCondLst, live.ctn.endCondLst) &&
		same(held.ctn.prevCondLst ?? live.ctn.prevCondLst, live.ctn.prevCondLst) &&
		same(held.ctn.nextCondLst ?? live.ctn.nextCondLst, live.ctn.nextCondLst)
	)
		return live

	// The live node with the condition lists the delete took references out of, as its source again while the one from
	// before the delete reads. Markup held for the whole of it lacks what goes back into it.
	const { raw: _raw, ...ctn } = live.ctn

	return {
		...live,
		ctn: {
			...ctn,
			...(held.ctn.src !== undefined && reads(held.ctn.src) ? { src: held.ctn.src } : changedSource(live.ctn)),
			stCondLst: held.ctn.stCondLst,
			endCondLst: held.ctn.endCondLst,
			...(held.ctn.prevCondLst === undefined ? {} : { prevCondLst: held.ctn.prevCondLst }),
			...(held.ctn.nextCondLst === undefined ? {} : { nextCondLst: held.ctn.nextCondLst }),
			children
		}
	} as TimeNode
}

// The nodes of a tree by id: those no other node shares it with (0: an element without one).
function nodesById(tree: TimingTree | undefined): Map<number, TimeNode> {
	const out = new Map<number, TimeNode>()
	const shared = new Set<number>([0])

	for (const node of nodesOf(tree)) {
		if (out.has(node.ctn.id)) shared.add(node.ctn.id)

		out.set(node.ctn.id, node)
	}

	for (const id of shared) out.delete(id)

	return out
}

function contentOf(node: TimeNode): string {
	return digestOf({ ...node, ctn: { ...node.ctn, raw: undefined } })
}

// Whether a tree was read from (or is to be written back as) an mc:AlternateContent.
function inAlternate(tree: TimingTree): boolean {
	return tree.alternate !== undefined || tree.alternateRaw !== undefined
}

// Held build entries put back: each on its source while that reads, else written from its held bytes, else on the element
// the slide has for it now (it may hold what the model does not).
function buildsPutBack(held: readonly Build[], live: TimingTree | undefined, reads: (src: SourceRef | undefined) => boolean): Build[] {
	const now = [...(live?.builds ?? [])]

	return held.map(build => {
		const { raw, src, ...own } = cloneModel(build)

		if (reads(src)) return { ...own, src } as Build
		if (raw !== undefined && raw.length > 0) return { ...own, raw } as Build

		const at = now.findIndex(other => sameDigest({ ...other, raw: undefined }, own))
		const [same] = at < 0 ? [] : now.splice(at, 1)

		return {
			...own,
			...(same?.src === undefined ? {} : { src: same.src }),
			...(same?.raw === undefined ? {} : { raw: same.raw })
		} as Build
	})
}

// A tree held whole put back: a node with neither a source that reads nor held bytes goes on what the slide has for it
// now (a later step's edit of it, saved since: its element, which the writer then only corrects, or the same bytes
// held).
function putWhole(held: TimingTree, live: TimingTree | undefined, reads: (src: SourceRef | undefined) => boolean): TimingTree {
	const copy = cloneModel(held)
	const now = nodesById(live)
	const adopt = (node: TimeNode): void => {
		const same = now.get(node.ctn.id)

		if (same === undefined || same.kind !== node.kind) return
		if (same.kind === "behavior" && node.kind === "behavior" && same.behavior.type !== node.behavior.type) return

		if (same.ctn.src !== undefined && reads(same.ctn.src)) node.ctn.src = { ...same.ctn.src, changed: true }
		else if (same.ctn.raw !== undefined && contentOf(same) === contentOf(node)) node.ctn.raw = same.ctn.raw
	}

	putBack(copy.root, reads, adopt)

	// The AlternateContent it sat in; once a save replaced that, the one the slide has now.
	const alternate = reads(copy.alternate) ? copy.alternate : inAlternate(copy) ? live?.alternate : undefined

	return {
		root: copy.root,
		builds: buildsPutBack(copy.builds, live, reads),
		...(reads(copy.src) ? { src: copy.src } : {}),
		...(alternate === undefined ? {} : { alternate }),
		...(copy.alternateRaw === undefined ? {} : { alternateRaw: copy.alternateRaw })
	}
}

function restored(held: TimingTree, { timing: live, src }: SlideNode, context: ApplyContext): TimingTree | Refused {
	const reads = liveness(context, src)

	if (held.root.ctn.raw !== undefined) return putWhole(held, live, reads)
	if (live === undefined) return refused("stale", "the slide's timing changed since")

	const root = merge(cloneModel(held.root), live.root, reads)

	if ("reason" in root) return root

	const alternateRaw = held.alternateRaw ?? (held.alternate === undefined ? undefined : live.alternateRaw)

	return {
		root,
		builds: buildsPutBack(held.builds, live, reads),
		...(live.src === undefined ? {} : { src: live.src }),
		...(inAlternate(held) && live.alternate !== undefined ? { alternate: live.alternate } : {}),
		...(alternateRaw === undefined ? {} : { alternateRaw })
	}
}

function setTiming(deck: Deck, op: OpOf<"timing"> & { kind: "setTiming" }, context: ApplyContext): ApplyResult<typeof op> {
	const node = deck.nodes.get(op.slide)

	if (node === undefined) return refused("notFound", `slide ${String(op.slide)}`)

	let next: TimingTree | undefined

	if (op.timing !== undefined && isRestore(op.timing.root)) {
		const tree = restored(op.timing, node, context)

		if ("reason" in tree) return tree

		next = tree
	} else if (op.timing !== undefined) {
		// A whole tree read before a save names spans the new file does not have.
		const src = op.timing.src ?? op.timing.root.ctn.src

		if (src !== undefined && !sourceReads(src, context)) return refused("stale", `timing read from ${src.part}`)

		// The history keeps the op's tree: the slide gets its own copy.
		next = cloneModel(op.timing)
	}

	const prior = node.timing

	if (next === undefined) delete node.timing
	else node.timing = next

	node.revision++

	return { kind: "applied", inverse: wholeInverse(node, prior, context), op }
}

// The slide's timing replaced by `next`, which shares the nodes it leaves as they are; answers the inverse.
export function replaceTiming(slide: SlideNode, next: TimingTree | undefined, context: ApplyContext): Inverse {
	const prior = slide.timing

	setTree(slide, next)

	return wholeInverse(slide, prior, context)
}

// --- Inverses that put the timing back whole ---

// Every node of a tree, after-effect nodes included.
function nodesOf(tree: TimingTree | undefined): Set<TimeNode> {
	return tree === undefined ? new Set() : nodesUnder(tree.root)
}

function nodesUnder(root: TimeNode): Set<TimeNode> {
	const out = new Set<TimeNode>()
	const stack = [root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		out.add(node)
		appendAll(stack, node.ctn.children)
		appendAll(stack, node.ctn.subTnLst ?? [])
	}

	return out
}

// The source markup an inverse held of a tree: that of its nodes and builds, and the wrapper it sat in.
export function heldTimingMarkup(tree: TimingTree): Uint8Array[] {
	return [...[...nodesOf(tree)].map(node => node.ctn.raw), ...tree.builds.map(build => build.raw), tree.alternateRaw].flatMap(raw =>
		raw === undefined || raw.length === 0 ? [] : [raw]
	)
}

// What a tree's effects name the sounds they play by, kept in the model: the relationship ids (p:sndTgt@r:embed), and in
// ODP the hrefs (anim:audio).
export function timingSoundIds(tree: TimingTree): string[] {
	return soundTargets(tree).flatMap(({ embed }) => embed ?? [])
}

export function timingSoundHrefs(tree: TimingTree): string[] {
	return soundTargets(tree).flatMap(({ name }) => name ?? [])
}

function soundTargets(tree: TimingTree): Extract<AnimTarget, { readonly kind: "sound" }>[] {
	return [...nodesOf(tree)].flatMap(node => {
		const target = node.kind === "behavior" && "target" in node.behavior ? node.behavior.target : undefined

		return target?.kind === "sound" ? [target] : []
	})
}

type Role = "root" | "seq" | "click" | "group"

const CHILD_ROLE: Readonly<Record<Role, Role | undefined>> = { root: "seq", seq: "click", click: "group", group: undefined }

// `prior` (the slide's timing before a step) as the step's inverse holds it, put back whole (setTiming): a node the step
// left in the live tree is that node (a save's rebase rebinds it with the live tree); a sequence container (the root,
// a sequence, a click or group par) the step replaced is a copy of it, written from the model once its source is gone;
// every other node it replaced or took out (an effect, a media node) carries its source element's bytes, written as
// they were once a save took that element out; of one an edit had changed, the parts still as read carry theirs (an
// ODF one the step took out its own too, for what the model does not hold: core/anim/odf.ts). The
// root carries the (empty) mark of a tree put back whole.
function heldWhole(
	prior: TimingTree,
	live: TimingTree | undefined,
	context: ApplyContext
): { readonly timing: TimingTree; readonly bytes: number } {
	const kept = nodesOf(live)
	const stay = nodesById(live)
	let bytes = 0
	const hold = (node: TimeNode): TimeNode => {
		if (kept.has(node)) return node

		if (node.ctn.src?.changed === true) {
			const subs = node.ctn.subTnLst?.map(hold)
			const { src } = node.ctn
			const source = src.format === "odp" && !stay.has(node.ctn.id) ? heldBytes(context, src) : undefined
			const raw = source instanceof Uint8Array ? source : undefined

			bytes += raw?.length ?? 0

			return {
				...node,
				ctn: {
					...node.ctn,
					children: node.ctn.children.map(hold),
					...(subs === undefined ? {} : { subTnLst: subs }),
					...(raw === undefined ? {} : { raw })
				}
			} as TimeNode
		}

		const source = node.ctn.src === undefined ? undefined : heldBytes(context, node.ctn.src)
		const raw = source instanceof Uint8Array ? source : node.ctn.raw

		if (raw === undefined || raw.length === 0) return node

		bytes += raw.length

		return { ...node, ctn: { ...node.ctn, raw } } as TimeNode
	}
	const copy = (node: TimeNode, role: Role): TimeNode => {
		if (role !== "root" && kept.has(node)) return node

		const next = CHILD_ROLE[role]
		const children = node.ctn.children.map(child =>
			next !== undefined && (next === "seq" ? child.kind === "seq" : child.kind === "par") ? copy(child, next) : hold(child)
		)

		return { ...node, ctn: { ...node.ctn, children, ...(role === "root" ? { raw: new Uint8Array(0) } : {}) } } as TimeNode
	}
	const liveBuilds = new Set(live?.builds ?? [])
	const builds = prior.builds.map(build => {
		if (liveBuilds.has(build) || build.src === undefined) return build

		const source = heldBytes(context, build.src)

		if (!(source instanceof Uint8Array)) return build

		bytes += source.length

		return { ...build, raw: source }
	})

	// The mc:AlternateContent the prior timing sat in (MS-PPTX §2.2.2), as its bytes: an undo writes it back whole while
	// the tree is what it reads as (its Fallback, which the model does not hold, included).
	// Bytes already held come first: the element the file has then is of a later state.
	const alternate = prior.alternateRaw !== undefined || prior.alternate === undefined ? undefined : heldBytes(context, prior.alternate)
	const alternateRaw = alternate instanceof Uint8Array ? alternate : prior.alternateRaw

	if (alternateRaw !== undefined) bytes += alternateRaw.length

	return {
		timing: { ...prior, root: copy(prior.root, "root"), builds, ...(alternateRaw === undefined ? {} : { alternateRaw }) },
		bytes
	}
}

function wholeInverse(slide: SlideNode, prior: TimingTree | undefined, context: ApplyContext): Inverse {
	if (prior === undefined) return { ops: [{ family: "timing", kind: "setTiming", slide: slide.ref, timing: undefined }], bytes: 0 }

	const held = heldWhole(prior, slide.timing, context)

	return { ops: [{ family: "timing", kind: "setTiming", slide: slide.ref, timing: held.timing }], bytes: held.bytes }
}

// --- Effect ops ---

type Placed = { readonly sequence: EffectSequence; readonly index: number }

function find(sequences: SlideSequences, id: number): Placed | undefined {
	for (const sequence of [sequences.main, ...sequences.interactive]) {
		const index = sequence.effects.findIndex(effect => effect.node.ctn.id === id)

		if (index >= 0) return { sequence, index }
	}

	return undefined
}

function sequenceFor(sequences: SlideSequences, trigger: EffectTrigger | undefined): EffectSequence {
	if (trigger === undefined) return sequences.main

	const found = sequences.interactive.find(sequence => sameTrigger(sequence.trigger, trigger))

	if (found !== undefined) return found

	const made: EffectSequence = { trigger, effects: [], clicks: [] }

	sequences.interactive.push(made)

	return made
}

function startOf(effect: TimeNode): EffectStart {
	return effect.ctn.nodeType === "withEffect" ? "with" : effect.ctn.nodeType === "afterEffect" ? "after" : "click"
}

function targetOf(node: TimeNode): AnimTarget | undefined {
	if (node.kind === "behavior") return isMediaBehavior(node.behavior) ? node.behavior.target : node.behavior.common.target

	for (const child of node.ctn.children) {
		const target = targetOf(child)

		if (target !== undefined) return target
	}

	return undefined
}

function shapeOf(effect: TimeNode): number | undefined {
	const target = targetOf(effect)

	return target === undefined || target.kind === "slide" || target.kind === "sound" ? undefined : target.shape
}

// The first shape an effect's behaviours target that `shapes` does not hold (its id as text), or undefined.
function missingTarget(effect: TimeNode, shapes: readonly ShapeNode[]): string | undefined {
	const stack = [effect]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "behavior") {
			const target = isMediaBehavior(node.behavior) ? node.behavior.target : node.behavior.common.target

			if (target.kind !== "slide" && target.kind !== "sound") {
				const id = target.shape

				if (!Number.isSafeInteger(id) || shapeById(shapes, id) === undefined) return `shape ${String(id)}`
			}
		}

		for (const child of node.ctn.children) stack.push(child)
	}

	return undefined
}

function buildKey(shape: number, grpId: number): string {
	return `${String(shape)}:${String(grpId)}`
}

function effectKeys(sequences: SlideSequences): Set<string> {
	const out = new Set<string>()

	for (const sequence of [sequences.main, ...sequences.interactive]) {
		for (const { node } of sequence.effects) {
			const shape = shapeOf(node)

			if (shape !== undefined) out.add(buildKey(shape, node.ctn.grpId ?? 0))
		}
	}

	return out
}

// Whether a shape's text has any run (an empty run builds too): the rule for adding an effect's build, not bodyHasText.
function hasRuns(shape: ShapeNode | undefined): boolean {
	return shape?.text?.paragraphs.some(paragraph => paragraph.runs.length > 0) === true
}

// The build list after an op: builds of a shape and group no effect plays any more go (PowerPoint keeps none), and
// an effect added on a shape's text gets the build PowerPoint writes for it (by paragraph, or the text as one object).
function buildsAfter(slide: SlideNode, before: ReadonlySet<string>, sequences: SlideSequences, added: TimeNode | undefined): Build[] {
	const after = effectKeys(sequences)
	const builds = sequences.builds.filter(build => {
		const key = buildKey(build.shape, build.grpId)

		return !before.has(key) || after.has(key)
	})
	const target = added === undefined ? undefined : targetOf(added)

	if (added !== undefined && target !== undefined && (target.kind === "text" || target.kind === "shape")) {
		const grpId = added.ctn.grpId ?? 0
		const key = buildKey(target.shape, grpId)
		const shape = shapeById(slide.shapes, target.shape)

		if (!builds.some(build => buildKey(build.shape, build.grpId) === key) && shape?.kind === "sp" && hasRuns(shape)) {
			builds.push(
				target.kind === "text"
					? { kind: "bldP", shape: target.shape, grpId, build: "p" }
					: { kind: "bldP", shape: target.shape, grpId, animBg: true }
			)
		}
	}

	return builds
}

// `next` with the markup held by its changed nodes let go: a node an edit made anew (a copy with other children, targets
// or start) is written from the model, never from bytes of what it was, and its source marked as changed. An ODF
// effect and what is under it keep them: their writer uses them only for what the model does not hold (core/anim/odf.ts).
// What only holds effects does not: another effect may be where one of its markup was. Nodes the edit kept are `prior`'s
// own.
function withoutStaleHeld(prior: TimingTree | undefined, next: TimingTree, format: Deck["format"] | undefined): TimingTree {
	const kept = nodesOf(prior)
	const visit = (node: TimeNode, depth: number): TimeNode => {
		if (kept.has(node)) return node

		const ctn = node.ctn
		const children = ctn.children.map(child => visit(child, depth + 1))
		const subs = ctn.subTnLst?.map(child => visit(child, depth + 1))
		const source = changedSource(ctn)
		const held = format === "odp" && !holdsEffects(node, depth) ? heldMarkup(ctn) : undefined
		const same =
			ctn.raw === held &&
			source.src === undefined &&
			children.every((child, k) => child === ctn.children[k]) &&
			(subs === undefined || subs.every((child, k) => child === ctn.subTnLst?.[k]))

		if (same) return node

		const { raw: _held, ...rest } = ctn

		return {
			...node,
			ctn: {
				...rest,
				...(held === undefined ? {} : { raw: held }),
				...source,
				children,
				...(subs === undefined ? {} : { subTnLst: subs })
			}
		} as TimeNode
	}
	const root = visit(next.root, 0)

	return root === next.root ? next : { ...next, root }
}

function setTree(slide: SlideNode, tree: TimingTree | undefined, format?: Deck["format"]): void {
	if (tree === undefined) delete slide.timing
	else slide.timing = withoutStaleHeld(slide.timing, tree, format)

	slide.revision++
}

interface Authoring {
	readonly format: Deck["format"]
	readonly slide: SlideNode
	readonly sequences: SlideSequences
	readonly ids: IdAllocator
	readonly keys: ReadonlySet<string>
}

function authoring(deck: Deck, op: { readonly slide: OpOf<"timing">["slide"] }): Authoring | Refused {
	const slide = deck.nodes.get(op.slide)

	if (slide === undefined) return refused("notFound", `slide ${String(op.slide)}`)

	const sequences = readSequences(slide.timing)

	if ("kind" in sequences) return refused("unsupported", sequences.detail)

	return {
		format: deck.format,
		slide,
		sequences,
		ids: new IdAllocator(slide.timing === undefined ? new Set() : usedIds(slide.timing.root)),
		keys: effectKeys(sequences)
	}
}

// The letters and words of a slide's text as it is now.
function elementsOn(slide: SlideNode): ElementCount {
	return textElements(id => shapeById(slide.shapes, id)?.text)
}

function commit(state: Authoring, added?: TimeNode): void {
	const sequences: SlideSequences = { ...state.sequences, builds: buildsAfter(state.slide, state.keys, state.sequences, added) }

	setTree(
		state.slide,
		writeSequences(sequences, state.ids, state.format === "odp" ? "delay" : "node", elementsOn(state.slide)),
		state.format
	)
}

// An effect going into the tree: its ids made unique on the slide (the op as applied names them), and a held effect
// back on its source while that still reads, else written from its bytes.
function placed(effect: TimeNode, state: Authoring, context: ApplyContext): TimeNode {
	const copy = cloneModel(effect)
	const ids = state.ids
	const renumber = (node: TimeNode): void => {
		if (node.ctn.id <= 0 || ids.has(node.ctn.id)) node.ctn.id = ids.take()
		else ids.add(node.ctn.id)

		for (const child of node.ctn.children) renumber(child)
		for (const child of node.ctn.subTnLst ?? []) renumber(child)
	}

	renumber(copy)

	if (copy.ctn.raw !== undefined) {
		const live = sourceReads(copy.ctn.src, context)
		const strip = (node: TimeNode, root: boolean): void => {
			if (live) delete node.ctn.raw
			else {
				delete node.ctn.src

				if (!root) delete node.ctn.raw
			}

			for (const child of node.ctn.children) strip(child, false)
			for (const child of node.ctn.subTnLst ?? []) strip(child, false)
		}

		strip(copy, true)
	}

	if (copy.ctn.grpId === undefined) {
		const shape = shapeOf(copy)
		let next = 0

		for (const sequence of [state.sequences.main, ...state.sequences.interactive]) {
			for (const { node } of sequence.effects)
				if (shape !== undefined && shapeOf(node) === shape) next = Math.max(next, (node.ctn.grpId ?? 0) + 1)
		}

		copy.ctn.grpId = next
	}

	return copy
}

// A bookmark trigger names a bookmark its medium on this slide has (MS-PPTX §2.3.3.13: the name MUST exist in the
// medium's list); ODF has no bookmarks.
function triggerOfOp(trigger: EffectTiming["trigger"], state: Authoring): EffectTrigger | undefined | Refused {
	if (trigger === undefined || trigger.kind === "none") return undefined
	if (trigger.kind === "shapeClick") return { kind: "shapeClick", shape: trigger.shape }
	if (state.format === "odp") return refused("unsupported", "an OpenDocument presentation has no media bookmarks")

	const shape = shapeById(state.slide.shapes, trigger.shape)
	const media = shape?.media ?? (shape?.frame?.kind === "media" ? shape.frame.media : undefined)

	if (media?.timing?.bookmarks?.some(bookmark => bookmark.name === trigger.bookmark) !== true)
		return refused("notFound", `bookmark ${trigger.bookmark} of shape ${String(trigger.shape)}`)

	return { kind: "bookmark", shape: trigger.shape, bookmark: trigger.bookmark }
}

function clamp(at: number | undefined, length: number): number {
	return at === undefined || !Number.isFinite(at) ? length : Math.max(0, Math.min(length, Math.trunc(at)))
}

function addEffect(deck: Deck, op: OpOf<"timing"> & { kind: "addEffect" }, context: ApplyContext): ApplyResult<typeof op> {
	const state = authoring(deck, op)

	if ("reason" in state) return state

	const trigger = triggerOfOp(op.trigger, state)

	if (trigger !== undefined && "reason" in trigger) return trigger

	// Every shape the effect names is one of the slide's (an id nothing carries would be written as a target that names
	// nothing).
	const missing = missingTarget(op.effect, state.slide.shapes)

	if (missing !== undefined) return refused("notFound", `the effect's target ${missing} is not on the slide`)

	// A master's field the slide shows (ODP) is not the slide's to animate: the file could not name it.
	const animated = shapeOf(op.effect)
	const owner = animated === undefined ? undefined : shapeById(state.slide.shapes, animated)

	if (owner?.lock === "master") return refused("locked", owner.lock)

	const effect = placed(op.effect, state, context)
	const sequence = sequenceFor(state.sequences, trigger)
	const prior = state.slide.timing

	sequence.effects.splice(clamp(op.at, sequence.effects.length), 0, { node: effect, start: startOf(effect) })
	commit(state, effect)

	return { kind: "applied", inverse: wholeInverse(state.slide, prior, context), op: { ...op, effect: cloneModel(effect) } }
}

function removeEffect(deck: Deck, op: OpOf<"timing"> & { kind: "removeEffect" }, context: ApplyContext): ApplyResult<typeof op> {
	const state = authoring(deck, op)

	if ("reason" in state) return state

	const where = find(state.sequences, op.node)

	if (where === undefined) return refused("notFound", `effect ${String(op.node)}`)

	const prior = state.slide.timing

	where.sequence.effects.splice(where.index, 1)
	commit(state)

	return { kind: "applied", inverse: wholeInverse(state.slide, prior, context), op }
}

function moveEffect(deck: Deck, op: OpOf<"timing"> & { kind: "moveEffect" }, context: ApplyContext): ApplyResult<typeof op> {
	const state = authoring(deck, op)

	if ("reason" in state) return state

	const where = find(state.sequences, op.node)

	if (where === undefined) return refused("notFound", `effect ${String(op.node)}`)

	const effects = where.sequence.effects
	const [moving] = effects.splice(where.index, 1)
	const to = clamp(op.to, effects.length)

	if (moving === undefined) return refused("notFound", `effect ${String(op.node)}`)

	const prior = state.slide.timing

	effects.splice(to, 0, moving)
	commit(state)

	return { kind: "applied", inverse: wholeInverse(state.slide, prior, context), op: { ...op, to } }
}

function setEffectTiming(deck: Deck, op: OpOf<"timing"> & { kind: "setEffectTiming" }, context: ApplyContext): ApplyResult<typeof op> {
	const state = authoring(deck, op)

	if ("reason" in state) return state

	const where = find(state.sequences, op.node)
	const current = where?.sequence.effects[where.index]

	if (where === undefined || current === undefined) return refused("notFound", `effect ${String(op.node)}`)

	const trigger = triggerOfOp(op.timing.trigger, state)

	if (trigger !== undefined && "reason" in trigger) return trigger

	const prior = state.slide.timing
	const effect = timedEffect(current.node, op.timing)
	const entry = { node: effect, start: op.timing.start ?? current.start }
	const moves = op.timing.trigger !== undefined && !sameTrigger(trigger, where.sequence.trigger)

	if (moves) {
		where.sequence.effects.splice(where.index, 1)
		sequenceFor(state.sequences, trigger).effects.push(entry)
	} else where.sequence.effects[where.index] = entry

	commit(state)

	return { kind: "applied", inverse: wholeInverse(state.slide, prior, context), op }
}

// `tree` with the behaviour node `id` given `behavior`; undefined when the tree has no such node.
function replaceBehavior(node: TimeNode, id: number, behavior: Behavior): TimeNode | undefined {
	if (node.kind === "behavior" && node.ctn.id === id) return { ...node, behavior }

	for (const key of ["children", "subTnLst"] as const) {
		const list = node.ctn[key]

		if (list === undefined) continue

		for (const [index, child] of list.entries()) {
			const replaced = replaceBehavior(child, id, behavior)

			if (replaced !== undefined) {
				const copy = [...list]

				copy[index] = replaced

				return { ...node, ctn: { ...node.ctn, [key]: copy } } as TimeNode
			}
		}
	}

	return undefined
}

function behaviorOf(node: TimeNode, id: number): Behavior | undefined {
	const stack = [node]

	for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
		if (at.kind === "behavior" && at.ctn.id === id) return at.behavior

		appendAll(stack, at.ctn.children)
		appendAll(stack, at.ctn.subTnLst ?? [])
	}

	return undefined
}

function setBehavior(deck: Deck, op: OpOf<"timing"> & { kind: "setBehavior" }, context: ApplyContext): ApplyResult<typeof op> {
	const slide = deck.nodes.get(op.slide)
	const tree = slide?.timing

	if (slide === undefined) return refused("notFound", `slide ${String(op.slide)}`)

	const prior = tree === undefined ? undefined : behaviorOf(tree.root, op.node)

	if (tree === undefined || prior === undefined) return refused("notFound", `behaviour ${String(op.node)}`)

	const root = replaceBehavior(tree.root, op.node, cloneModel(op.behavior))

	if (root === undefined) return refused("notFound", `behaviour ${String(op.node)}`)

	setTree(slide, { ...tree, root }, deck.format)

	return { kind: "applied", inverse: wholeInverse(slide, tree, context), op }
}

export const applyTiming: ApplyFamily<TimingOp> = {
	apply: (deck, op, context) => {
		switch (op.kind) {
			case "setTiming":
				return setTiming(deck, op, context)
			case "addEffect":
				return addEffect(deck, op, context)
			case "removeEffect":
				return removeEffect(deck, op, context)
			case "moveEffect":
				return moveEffect(deck, op, context)
			case "setEffectTiming":
				return setEffectTiming(deck, op, context)
			case "setBehavior":
				return setBehavior(deck, op, context)
		}
	},
	touches: (op): readonly Touch[] => [{ kind: "slide", slide: op.slide, dirt: { kind: "slidePart", part: "timing" } }]
}

// --- Paragraph targets across a text edit ---

// A by-paragraph effect names its paragraph by index (p:pRg, an ODF paragraph by its text:p): a text edit that adds or
// deletes paragraphs, or moves them, moves the effects with their paragraphs, as PowerPoint does. Paragraphs are
// matched by identity: the source element both sides name (a paragraph the edit kept, edited or not, wherever it is),
// then, between those still in order, by content from either end, then a paragraph with content of its own wherever
// that is, and what is left pairs up in order (an edited paragraph, a split's first half). A build that played in
// paragraph order still does, each paragraph's effects moved together; an effect on a range covers what its kept
// paragraphs now span. The effects of a deleted paragraph go (containers left empty and builds no effect plays any more
// with them); a paragraph inserted inside a by-paragraph run (the paragraphs before and after it animated by the same
// build, or the run's last paragraph before it at the end) gets a copy of the run's effect, placed with the run.

function sourceKey(src: SourceRef | undefined): string | undefined {
	if (src === undefined) return undefined

	return `${src.part}\u0000${src.format === "odp" ? String(src.fragment) : ""}\u0000${String(src.node)}\u0000${String(src.epoch)}`
}

function paragraphDigest(paragraph: Paragraph): string {
	return digestOf({ pPr: paragraph.pPr, runs: paragraph.runs, endRPr: paragraph.endRPr })
}

// Per paragraph before, its index after (-1: deleted).
export function paragraphMap(before: readonly Paragraph[], after: readonly Paragraph[]): Int32Array {
	const map = new Int32Array(before.length).fill(-1)
	const known = new Set(before.map(({ src }) => sourceKey(src)))
	const byKey = new Map<string, number>()

	after.forEach((paragraph, j) => {
		const key = sourceKey(paragraph.src)

		if (key !== undefined && known.has(key) && !byKey.has(key)) byKey.set(key, j)
	})

	// The source both sides name: one only one side names tells nothing (a body put back after a save names the old file).
	const sharedKey = (paragraph: Paragraph): string | undefined => {
		const key = sourceKey(paragraph.src)

		return key !== undefined && byKey.has(key) ? key : undefined
	}

	const taken = new Uint8Array(after.length)
	const matched: [number, number][] = []
	const match = (i: number, j: number): void => {
		map[i] = j
		taken[j] = 1
	}

	before.forEach((paragraph, i) => {
		const key = sourceKey(paragraph.src)
		const j = key === undefined ? undefined : byKey.get(key)

		if (j === undefined || taken[j] === 1) return

		match(i, j)
		matched.push([i, j])
	})

	// What did not move bounds the gaps the rest is matched in.
	const anchors = increasing(matched)

	anchors.push([before.length, after.length])

	const digestBefore = new Map<number, string>()
	const digestAfter = new Map<number, string>()
	const same = (i: number, j: number): boolean => {
		const a = before[i]
		const b = after[j]

		if (a === undefined || b === undefined) return false
		if (sharedKey(a) !== sharedKey(b)) return false

		let left = digestBefore.get(i)
		let right = digestAfter.get(j)

		if (left === undefined) digestBefore.set(i, (left = paragraphDigest(a)))
		if (right === undefined) digestAfter.set(j, (right = paragraphDigest(b)))

		return left === right
	}
	const gaps: [number[], number[]][] = []
	let i0 = 0
	let j0 = 0

	for (const [i1, j1] of anchors) {
		const left: number[] = []
		const right: number[] = []

		for (let i = i0; i < i1; i++) if (map[i] === -1) left.push(i)
		for (let j = j0; j < j1; j++) if (taken[j] === 0) right.push(j)

		i0 = i1 + 1
		j0 = j1 + 1

		let a = 0
		let c = left.length
		let d = right.length

		for (; a < c && a < d && same(left[a] as number, right[a] as number); a++) match(left[a] as number, right[a] as number)
		for (; c > a && d > a && same(left[c - 1] as number, right[d - 1] as number); c--, d--)
			match(left[c - 1] as number, right[d - 1] as number)

		if (c > a || d > a) gaps.push([left.slice(a, c), right.slice(a, d)])
	}

	matchByContent(gaps, before, after, paragraph => sharedKey(paragraph) === undefined, match)

	for (const [left, right] of gaps) {
		const from = left.filter(i => map[i] === -1)
		const to = right.filter(j => taken[j] === 0)

		for (let k = 0; k < from.length && k < to.length; k++) match(from[k] as number, to[k] as number)
	}

	return map
}

// The longest run of `pairs` (ascending in their first number) that ascends in the second too.
function increasing(pairs: readonly [number, number][]): [number, number][] {
	// Per length, the last pair of the run of that length that ends lowest; per pair, the one before it in its run.
	const ends: number[] = []
	const previous = new Int32Array(pairs.length)

	pairs.forEach(([, j], k) => {
		let low = 0
		let high = ends.length

		while (low < high) {
			const middle = (low + high) >> 1

			if ((pairs[ends[middle] as number] as [number, number])[1] < j) low = middle + 1
			else high = middle
		}

		previous[k] = low === 0 ? -1 : (ends[low - 1] as number)
		ends[low] = k
	})

	const out: [number, number][] = []

	for (let k = ends[ends.length - 1] ?? -1; k >= 0; k = previous[k] as number) out.push(pairs[k] as [number, number])

	return out.reverse()
}

// Of what the gaps leave, the `free` paragraphs whose content one paragraph on either side has.
function matchByContent(
	gaps: readonly (readonly [readonly number[], readonly number[]])[],
	before: readonly Paragraph[],
	after: readonly Paragraph[],
	free: (paragraph: Paragraph) => boolean,
	match: (i: number, j: number) => void
): void {
	const single = (list: readonly Paragraph[], side: 0 | 1): Map<string, number | undefined> => {
		const out = new Map<string, number | undefined>()

		for (const gap of gaps) {
			for (const at of gap[side]) {
				const paragraph = list[at] as Paragraph

				if (!free(paragraph)) continue

				const digest = paragraphDigest(paragraph)

				out.set(digest, out.has(digest) ? undefined : at)
			}
		}

		return out
	}
	const left = single(before, 0)

	if (left.size === 0) return

	const right = single(after, 1)

	for (const [digest, i] of left) {
		const j = right.get(digest)

		if (i !== undefined && j !== undefined) match(i, j)
	}
}

type ParagraphTarget = Extract<AnimTarget, { readonly kind: "text" }>

function paragraphTargetOn(target: AnimTarget | undefined, shape: number): target is ParagraphTarget {
	return target !== undefined && target.kind === "text" && target.unit === "para" && target.shape === shape
}

// Whether the tree animates paragraphs of `shape` one range at a time.
function animatesParagraphs(tree: TimingTree | undefined, shape: number): boolean {
	const stack = tree === undefined ? [] : [tree.root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "behavior" && !isMediaBehavior(node.behavior) && paragraphTargetOn(node.behavior.common.target, shape))
			return true
		if (node.ctn.plays?.some(target => target !== null && paragraphTargetOn(target, shape)) === true) return true

		appendAll(stack, node.ctn.children)
		appendAll(stack, node.ctn.subTnLst ?? [])
	}

	return false
}

// A paragraph range moved by `map`: its kept paragraphs' new range, or undefined when none is kept.
function movedRange(target: ParagraphTarget, map: Int32Array): ParagraphTarget | undefined {
	let start = -1
	let end = -1

	for (let i = target.start; i <= target.end; i++) {
		const j = map[i] ?? -1

		if (j < 0) continue

		start = start < 0 ? j : Math.min(start, j)
		end = Math.max(end, j)
	}

	if (start < 0) return undefined

	return start === target.start && end === target.end ? target : { ...target, start, end }
}

function movedConditions(list: TimeCondition[], shape: number, map: Int32Array): TimeCondition[] {
	let changed = false
	const out = list.map(condition => {
		const target = condition.tgtEl

		if (!paragraphTargetOn(target, shape)) return condition

		const moved = movedRange(target, map)

		if (moved === undefined || moved === target) return condition

		changed = true

		return { ...condition, tgtEl: moved }
	})

	return changed ? out : list
}

// `node` with its paragraph targets on `shape` moved (none of them deleted: those went first); copy on write.
function moveTargets(node: TimeNode, shape: number, map: Int32Array): TimeNode {
	const ctn = node.ctn
	const children = ctn.children.map(child => moveTargets(child, shape, map))
	const subs = ctn.subTnLst?.map(child => moveTargets(child, shape, map))
	const stCondLst = movedConditions(ctn.stCondLst, shape, map)
	const endCondLst = movedConditions(ctn.endCondLst, shape, map)
	const plays = ctn.plays?.map(target =>
		target !== null && paragraphTargetOn(target, shape) ? (movedRange(target, map) ?? null) : target
	)
	let behavior: Behavior | undefined

	if (node.kind === "behavior" && !isMediaBehavior(node.behavior)) {
		const target = node.behavior.common.target
		const moved = paragraphTargetOn(target, shape) ? movedRange(target, map) : undefined

		if (moved !== undefined && moved !== target)
			behavior = { ...node.behavior, common: { ...node.behavior.common, target: moved } } as Behavior
	}

	const same =
		behavior === undefined &&
		(plays === undefined || plays.every((target, k) => target === ctn.plays?.[k])) &&
		stCondLst === ctn.stCondLst &&
		endCondLst === ctn.endCondLst &&
		children.every((child, k) => child === ctn.children[k]) &&
		(subs === undefined || subs.every((child, k) => child === ctn.subTnLst?.[k]))

	if (same) return node

	const moved = {
		...ctn,
		stCondLst,
		endCondLst,
		children,
		...(subs === undefined ? {} : { subTnLst: subs }),
		...(plays === undefined ? {} : { plays })
	}

	return (behavior === undefined ? { ...node, ctn: moved } : { kind: "behavior", behavior, ctn: moved }) as TimeNode
}

// The one paragraph range of `shape` an effect animates (its sound aside), or undefined (none, or something else too).
function effectRange(effect: TimeNode, shape: number): ParagraphTarget | undefined {
	let found: ParagraphTarget | undefined
	const stack = [effect]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "behavior") {
			const target = isMediaBehavior(node.behavior) ? node.behavior.target : node.behavior.common.target

			if (target.kind !== "sound") {
				if (!paragraphTargetOn(target, shape)) return undefined
				if (found !== undefined && (found.start !== target.start || found.end !== target.end)) return undefined

				found = target
			}
		}

		appendAll(stack, node.ctn.children)
		appendAll(stack, node.ctn.subTnLst ?? [])
	}

	return found
}

// The single paragraph an effect animates on `shape`, or undefined (none, or more than one).
function effectParagraph(effect: TimeNode, shape: number): number | undefined {
	const range = effectRange(effect, shape)

	return range !== undefined && range.start === range.end ? range.start : undefined
}

// A copy of a run's effect for paragraph `to`: no source, its paragraph targets moved there, its ids new on the slide
// and the conditions that named a node of it naming the copy's.
function copiedEffect(effect: TimeNode, shape: number, to: number, ids: IdAllocator): TimeNode {
	const copy = cloneModel(effect)
	const renumbered = new Map<number, number>()
	const visit = (node: TimeNode): TimeNode => {
		const ctn = node.ctn

		delete ctn.src
		delete ctn.raw

		const id = ids.take()

		// 0: an element without an id, which nothing names.
		if (ctn.id !== 0 && !renumbered.has(ctn.id)) renumbered.set(ctn.id, id)

		ctn.id = id
		ctn.children = ctn.children.map(visit)

		if (ctn.subTnLst !== undefined) ctn.subTnLst = ctn.subTnLst.map(visit)
		if (node.kind !== "behavior" || isMediaBehavior(node.behavior)) return node

		const target = node.behavior.common.target

		return paragraphTargetOn(target, shape)
			? ({
					...node,
					behavior: { ...node.behavior, common: { ...node.behavior.common, target: { ...target, start: to, end: to } } }
				} as TimeNode)
			: node
	}

	const out = visit(copy)
	const renamed = (condition: TimeCondition): TimeCondition => {
		const tn = condition.tn === undefined ? undefined : renumbered.get(condition.tn)

		return tn === undefined ? condition : { ...condition, tn }
	}

	for (const { ctn } of nodesUnder(out)) {
		ctn.stCondLst = ctn.stCondLst.map(renamed)
		ctn.endCondLst = ctn.endCondLst.map(renamed)

		if (ctn.prevCondLst !== undefined) ctn.prevCondLst = ctn.prevCondLst.map(renamed)
		if (ctn.nextCondLst !== undefined) ctn.nextCondLst = ctn.nextCondLst.map(renamed)
		if (ctn.endSync !== undefined) ctn.endSync = renamed(ctn.endSync)
	}

	return out
}

// An effect of a sequence (at `at`) on a range of a shape's paragraphs, by the range's first before the edit and after.
interface RangeEffect {
	readonly at: number
	readonly from: number
	readonly to: number
	readonly grpId: number
}

// One paragraph's effects of a run, first to last, with what plays between them.
interface ParagraphBlock {
	readonly from: number
	readonly to: number
	readonly first: number
	last: number
}

// Effects in paragraph order, a block a paragraph. `alone`: neither it nor what follows it starts with or after the
// other, so its blocks can trade places without two of one paragraph's effects coming to play together.
interface ParagraphRun {
	readonly blocks: ParagraphBlock[]
	alone: boolean
}

// `moved` (`before`, with the paragraph targets on `shape` where a text edit moved them) with what played in paragraph
// order playing in it again. A paragraph's effects stay in the order they had.
function inParagraphOrder(
	before: TimingTree,
	moved: TimingTree,
	shape: number,
	map: Int32Array,
	format: Deck["format"],
	elements: ElementCount
): TimingTree {
	if (map.filter(j => j >= 0).every((j, k, kept) => k === 0 || j > (kept[k - 1] ?? -1))) return moved

	const old = readSequences(before)
	const sequences = readSequences(moved)

	if ("kind" in old || "kind" in sequences) return moved

	const olds = [old.main, ...old.interactive]
	let changed = false

	for (const [s, sequence] of [sequences.main, ...sequences.interactive].entries()) {
		const effects = sequence.effects
		const ranges: RangeEffect[] = []

		for (const [at, { node }] of effects.entries()) {
			const was = olds[s]?.effects[at]
			const from = was === undefined ? undefined : effectRange(was.node, shape)?.start
			const to = effectRange(node, shape)?.start

			if (from !== undefined && to !== undefined) ranges.push({ at, from, to, grpId: node.ctn.grpId ?? 0 })
		}

		const next = reordered(effects, ranges)

		if (next.every(({ node }, k) => node === effects[k]?.node)) continue

		sequence.effects = next
		changed = true
	}

	return changed
		? (writeSequences(sequences, new IdAllocator(usedIds(moved.root)), format === "odp" ? "delay" : "node", elements) ?? moved)
		: moved
}

function reordered(effects: readonly SequenceEffect[], ranges: readonly RangeEffect[]): SequenceEffect[] {
	// Builds the user gave another order keep it.
	const kept = new Set<number>()
	const latest = new Map<number, number>()

	for (const { from, grpId } of ranges) {
		if (from < (latest.get(grpId) ?? 0)) kept.add(grpId)

		latest.set(grpId, from)
	}

	const runs: ParagraphRun[] = []
	let run: ParagraphRun | undefined

	for (const { at, from, to, grpId } of ranges) {
		const block = run?.blocks[run.blocks.length - 1]

		if (block !== undefined && !kept.has(grpId) && from >= block.from) {
			if (from === block.from) block.last = at
			else run?.blocks.push({ from, to, first: at, last: at })

			continue
		}

		const alone = at === ranges[0]?.at || effects[at]?.start === "click"

		if (run !== undefined && !alone) run.alone = false

		run = kept.has(grpId) ? undefined : { blocks: [{ from, to, first: at, last: at }], alone }

		if (run !== undefined) runs.push(run)
	}

	return (
		(runs.some(({ alone }) => !alone) && kept.size === 0 ? withPlacesTraded(effects, ranges) : undefined) ??
		withBlocksSorted(
			effects,
			runs.filter(({ alone }) => alone)
		)
	)
}

// Each paragraph's effects in the places of the paragraph that was where it is now among them, each place keeping how it
// starts: what plays with what stays as it was. Undefined where the two are not animated alike.
function withPlacesTraded(effects: readonly SequenceEffect[], ranges: readonly RangeEffect[]): SequenceEffect[] | undefined {
	const paragraphs = new Map<number, RangeEffect[]>()

	for (const range of ranges) {
		const own = paragraphs.get(range.from)

		if (own === undefined) paragraphs.set(range.from, [range])
		else own.push(range)
	}

	const places = [...paragraphs.values()].sort((a, b) => (a[0]?.from ?? 0) - (b[0]?.from ?? 0))
	const comers = [...places].sort((a, b) => (a[0]?.to ?? 0) - (b[0]?.to ?? 0))
	const out = [...effects]

	for (const [k, place] of places.entries()) {
		const comer = comers[k]

		if (comer === place) continue
		if (comer?.length !== place.length) return undefined

		for (const [n, { at, grpId }] of place.entries()) {
			const slot = effects[at]
			const effect = effects[comer[n]?.at ?? -1]

			if (slot === undefined || effect === undefined || comer[n]?.grpId !== grpId) return undefined
			if (effect.node.ctn.presetClass !== slot.node.ctn.presetClass) return undefined

			out[at] = { node: effect.node, start: slot.start }
		}
	}

	return out
}

// Each run's blocks in the paragraphs' new order, each starting as it did, so what plays with it stays with it. Only the
// block now first and the one that was trade starts: the run begins as it began.
function withBlocksSorted(effects: readonly SequenceEffect[], runs: readonly ParagraphRun[]): SequenceEffect[] {
	const out: SequenceEffect[] = []
	let done = 0

	for (const { blocks } of runs) {
		const sorted = [...blocks].sort((a, b) => a.to - b.to)

		for (const [k, slot] of blocks.entries()) {
			const block = sorted[k] ?? slot
			const from = block === sorted[0] ? blocks[0] : block === blocks[0] ? sorted[0] : block
			const start = effects[from?.first ?? -1]?.start

			appendAll(out, effects.slice(done, slot.first))

			for (let at = block.first; at <= block.last; at++) {
				const effect = effects[at]

				if (effect !== undefined) out.push(at === block.first && start !== undefined ? { node: effect.node, start } : effect)
			}

			done = slot.last + 1
		}
	}

	appendAll(out, effects.slice(done))

	return out
}

interface RunEffect {
	readonly sequence: EffectSequence
	readonly entry: SequenceEffect
	readonly grpId: number
}

// The inserted paragraphs' copies of their runs' effects, put in `tree` (authorable trees only).
function withInserted(
	tree: TimingTree,
	shape: number,
	map: Int32Array,
	count: number,
	format: Deck["format"],
	elements: ElementCount
): TimingTree | undefined {
	const kept = new Int32Array(count).fill(-1)

	map.forEach((j, i) => {
		if (j >= 0) kept[j] = i
	})

	const inserted: number[] = []

	for (let j = 0; j < count; j++) if (kept[j] === -1) inserted.push(j)

	if (inserted.length === 0) return tree

	const sequences = readSequences(tree)

	if ("kind" in sequences) return tree

	// The run effects by paragraph (after), per build group.
	const byParagraph = new Map<number, RunEffect[]>()

	for (const sequence of [sequences.main, ...sequences.interactive]) {
		for (const entry of sequence.effects) {
			const paragraph = effectParagraph(entry.node, shape)

			if (paragraph === undefined) continue

			const list = byParagraph.get(paragraph)
			const run: RunEffect = { sequence, entry, grpId: entry.node.ctn.grpId ?? 0 }

			if (list === undefined) byParagraph.set(paragraph, [run])
			else list.push(run)
		}
	}

	if (byParagraph.size === 0) return tree

	const ids = new IdAllocator(usedIds(tree.root))
	let changed = false

	for (const j of inserted) {
		let previous = j - 1
		let next = j + 1

		// The paragraph before it: a kept one, or one inserted before it that took a copy already.
		while (previous >= 0 && kept[previous] === -1 && !byParagraph.has(previous)) previous--
		while (next < count && kept[next] === -1) next++

		const before = previous >= 0 ? (byParagraph.get(previous) ?? []) : []
		const after = next < count ? (byParagraph.get(next) ?? []) : undefined

		for (const run of before.length > 0 ? before : (after ?? [])) {
			const following = after?.find(other => other.grpId === run.grpId && other.sequence === run.sequence)

			// Inside the run: its paragraph after is animated by the same build, or the run reaches the body's end.
			if (before.length > 0 && after !== undefined && following === undefined) continue

			const start = following?.entry.start ?? run.entry.start
			const effect = withStart(copiedEffect(run.entry.node, shape, j, ids), start)
			const entry: SequenceEffect = { node: effect, start }
			const effects = run.sequence.effects
			let at: number

			// Before the effect of the paragraph after it, else after the one it copies.
			if (following !== undefined) at = effects.indexOf(following.entry)
			else {
				at = effects.indexOf(run.entry) + 1

				// A click of its own follows what plays with or after the effect it copies.
				if (start === "click") while (at < effects.length && effects[at]?.start !== "click") at++
			}

			effects.splice(Math.max(0, at), 0, entry)
			;(byParagraph.get(j) ?? byParagraph.set(j, []).get(j))?.push({ sequence: run.sequence, entry, grpId: run.grpId })
			changed = true
		}
	}

	return changed ? writeSequences(sequences, ids, format === "odp" ? "delay" : "node", elements) : tree
}

// The slide's timing after a text edit of `shape` from `before` to `after`: its paragraph targets on that shape moved
// with their paragraphs. Answers the inverse that puts the timing back as it was, or undefined when nothing moved.
export function remapParagraphs(
	format: Deck["format"],
	slide: SlideNode,
	shape: number,
	before: TextBody | undefined,
	after: TextBody | undefined,
	context: ApplyContext
): Inverse | undefined {
	const prior = slide.timing

	if (prior === undefined || !animatesParagraphs(prior, shape)) return undefined

	const from = before?.paragraphs ?? []
	const to = after?.paragraphs ?? []
	const map = paragraphMap(from, to)
	let identity = from.length === to.length

	for (let i = 0; identity && i < map.length; i++) identity = map[i] === i

	if (identity) return undefined

	// The effects of deleted paragraphs go; the rest move.
	const pruned = withoutTargets(prior, target => paragraphTargetOn(target, shape) && movedRange(target, map) === undefined)
	let next: TimingTree | undefined

	if (pruned === undefined) next = undefined
	else {
		const moved: TimingTree = { ...pruned, root: moveTargets(pruned.root, shape, map) }

		const elements = elementsOn(slide)

		next = withInserted(inParagraphOrder(pruned, moved, shape, map, format, elements), shape, map, to.length, format, elements)
	}

	if (next !== undefined) {
		const before = readSequences(prior)
		const keys = "kind" in before ? new Set<string>() : effectKeys(before)
		const after = readSequences(next)

		// Builds of this shape that no effect plays any more go with their effects.
		if (!("kind" in after)) {
			const left = effectKeys(after)
			const builds = next.builds.filter(
				build =>
					build.shape !== shape || !keys.has(buildKey(build.shape, build.grpId)) || left.has(buildKey(build.shape, build.grpId))
			)

			if (builds.length !== next.builds.length) next = { ...next, builds }
		}
	}

	if (next === prior) return undefined
	if (next === undefined) delete slide.timing
	else slide.timing = withoutStaleHeld(prior, next, format)

	slide.revision++

	return wholeInverse(slide, prior, context)
}
