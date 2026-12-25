import { fittedGroupXfrm, groupsAround, holdingGroups, ownThrough, shownThrough } from "../../groupSpace"
import { connectorEnds, followBox, reroutedConnector, sameBox } from "../../connectors"
import { inheritLevels } from "../../inherit"
import type { ConnectionEnd, Deck, Geometry, ShapeConnection, ShapeNode, SlideNode, Xfrm } from "../../model"
import { isRefused } from "../../refusal"
import type { ApplyContext, ApplyResult } from "../apply"
import { lineEnds } from "../commands/shape"
import type { DeckOp, ShapeOp } from "../ops"

// Glued connectors (a:stCxn, a:endCxn) follow the shapes they are glued to, as PowerPoint re-routes them: an op that
// moves, resizes, turns or flips a shape moves the glued ends of every connector on it in the same step, and one that
// deletes a shape leaves the ends that were on it unglued. The inverse puts the connectors back exactly.

// A shape of the slide with the own boxes of the groups it is in, outermost first; `held`: it is locked with
// one in mc:AlternateContent, which is written as its source, its members' boxes with it.
interface Placed {
	readonly shape: ShapeNode
	readonly chain: readonly Xfrm[]
	readonly held: boolean
}

// The slide's connectors with a glued end, groups' members included.
function gluedConnectors(shapes: readonly ShapeNode[], out: ShapeNode[] = []): ShapeNode[] {
	for (const shape of shapes) {
		if (shape.kind === "cxnSp" && shape.connection !== undefined) out.push(shape)
		if (shape.children !== undefined) gluedConnectors(shape.children, out)
	}

	return out
}

// The shapes of `ids` with their groups' boxes (the first of an id in document order).
function placedShapes(shapes: readonly ShapeNode[], ids: ReadonlySet<number>): Map<number, Placed> {
	const out = new Map<number, Placed>()
	const walk = (list: readonly ShapeNode[], chain: readonly Xfrm[], held: boolean): void => {
		for (const shape of list) {
			if (out.size === ids.size) return
			if (ids.has(shape.id) && !out.has(shape.id))
				out.set(shape.id, { shape, chain, held: held && shape.lock === "alternateContent" })
			if (shape.children !== undefined)
				walk(shape.children, shape.xfrm === undefined ? chain : [...chain, shape.xfrm], held || shape.lock === "alternateContent")
		}
	}

	walk(shapes, [], false)

	return out
}

// Each placed shape's box as it shows on the slide: its own, else the one a placeholder inherits, through its groups.
function shownBoxes(deck: Deck, node: SlideNode, placed: ReadonlyMap<number, Placed>): Map<number, Xfrm> {
	const out = new Map<number, Xfrm>()

	for (const [id, { shape, chain }] of placed) {
		const own = shape.xfrm ?? inheritLevels(deck, node, shape).levels.find(level => level.shape.xfrm !== undefined)?.shape.xfrm

		if (own !== undefined) out.set(id, chain.length === 0 ? own : shownThrough(chain, own))
	}

	return out
}

// The ids of the slide's connectors with a glued end and of the groups holding them: what a move or delete on the slide
// may change besides what it names (the engine's touches before it applies).
export function gluedIds(shapes: readonly ShapeNode[]): number[] {
	const connectors = gluedConnectors(shapes)

	if (connectors.length === 0) return []

	const ids = connectors.map(connector => connector.id)

	for (const group of holdingGroups(shapes, new Set(ids))) ids.push(group.id)

	return ids
}

function watchedIds(connectors: readonly ShapeNode[]): Set<number> {
	const ids = new Set<number>()

	for (const connector of connectors) {
		ids.add(connector.id)
		if (connector.connection?.start !== undefined) ids.add(connector.connection.start.id)
		if (connector.connection?.end !== undefined) ids.add(connector.connection.end.id)
	}

	return ids
}

// A connector in mc:AlternateContent, whose markup but its box is written as it was: its ends stay glued as the file has
// them.
function keepsGlue(connector: ShapeNode): boolean {
	return connector.lock === "alternateContent"
}

// How far (EMU) an end may shift while its connector's box is rewritten (rounding) and still be where it was.
const END_SLACK = 4

// Runs a move of shapes (setXfrm, setXfrms, align, distribute, a box an autofit grows), then moves the glued ends of the connectors whose
// shapes it moved. A connector the op moved itself keeps the box it was given, and an end of it the move took off a
// shape that stayed comes unglued (as PowerPoint lets go when a connector is dragged away); one the file or a lock
// keeps from moving stays. A pptx group holding a re-routed connector takes its members' bounds again.
export function withGluedEnds<O extends DeckOp>(
	deck: Deck,
	node: SlideNode,
	context: ApplyContext,
	movable: (shape: ShapeNode, context: ApplyContext) => boolean,
	run: () => ApplyResult<O>
): ApplyResult<O> {
	const connectors = gluedConnectors(node.shapes)

	if (connectors.length === 0) return run()

	const ids = watchedIds(connectors)
	const before = shownBoxes(deck, node, placedShapes(node.shapes, ids))
	// An ODF connector's route is its own (svg:d), re-routed with its ends; a DrawingML one is stretched.
	const reshape = deck.format === "odp"
	// Each connector's ends before the op, which may give it a route of its own with its box.
	const endsBefore = new Map<number, Ends>()

	for (const connector of connectors) {
		const was = before.get(connector.id)

		if (was !== undefined) endsBefore.set(connector.id, reshape ? connectorEnds(connector, was) : lineEnds(was))
	}

	const result = run()

	if (isRefused(result)) return result

	const placed = placedShapes(node.shapes, ids)
	const after = shownBoxes(deck, node, placed)
	const priors: { id: number; xfrm: Xfrm; geometry?: Geometry }[] = []
	const unglued: DeckOp[] = []

	for (const connector of connectors) {
		const at = placed.get(connector.id)
		const was = before.get(connector.id)
		const now = after.get(connector.id)
		const own = connector.xfrm

		if (at?.shape !== connector || own === undefined || was === undefined || now === undefined) continue

		if (!sameBox(was, now)) {
			const loosened = keepsGlue(connector)
				? connector.connection
				: loosenedConnection(
						connector.connection,
						endsBefore.get(connector.id) ?? lineEnds(was),
						reshape ? connectorEnds(connector, now) : lineEnds(now),
						before,
						after
					)

			if (loosened !== connector.connection) {
				unglued.push({
					family: "shape",
					kind: "setConnection",
					target: { slide: node.ref, id: connector.id },
					connection: connector.connection
				})

				if (loosened === undefined) delete connector.connection
				else connector.connection = loosened
			}

			continue
		}

		if (connector.locks?.noMove === true || connector.locks?.noResize === true || at.held || !movable(connector, context)) continue

		const ends = reshape ? connectorEnds(connector, now) : lineEnds(now)
		let { start, end } = ends
		let moved = false
		// The way each end that followed its shape leaves it: out from the shape's centre through its glue point (the
		// middle of a side, ODF's).
		const leaving: { start?: { x: number; y: number }; end?: { x: number; y: number } } = {}
		const follow = (
			which: "start" | "end",
			glued: ConnectionEnd | undefined,
			point: { x: number; y: number }
		): { x: number; y: number } => {
			const from = glued === undefined ? undefined : before.get(glued.id)
			const to = glued === undefined ? undefined : after.get(glued.id)

			if (from === undefined || to === undefined || sameBox(from, to)) return point

			moved = true

			const next = followBox(point, from, to)

			leaving[which] = { x: next.x - (to.x + to.cx / 2), y: next.y - (to.y + to.cy / 2) }

			return next
		}

		start = follow("start", connector.connection?.start, start)
		end = follow("end", connector.connection?.end, end)

		if (!moved) continue

		const next = reroutedConnector(connector, now, ends, start, end, reshape, leaving)
		const geometry = connector.props?.geometry

		priors.push({ id: connector.id, xfrm: { ...own }, ...(next.geometry === undefined || geometry === undefined ? {} : { geometry }) })
		connector.xfrm = at.chain.length === 0 ? next.xfrm : ownThrough(at.chain, next.xfrm)

		if (next.geometry !== undefined) connector.props = { ...connector.props, geometry: next.geometry }
	}

	if (priors.length === 0 && unglued.length === 0) return result

	if (priors.length > 0 && deck.format === "pptx") {
		for (const group of holdingGroups(node.shapes, new Set(priors.map(prior => prior.id)))) {
			const prior = group.xfrm

			if (prior === undefined || group.locks?.noMove === true || !movable(group, context)) continue

			priors.push({ id: group.id, xfrm: { ...prior } })

			const next = fittedGroupXfrm(group, groupsAround(node.shapes, group))

			if (next !== undefined) group.xfrm = next
		}
	}

	node.revision++

	const restore: DeckOp[] =
		priors.length === 0 ? [] : [{ family: "shape", kind: "setXfrms", slide: node.ref, xfrms: priors, exact: true }]

	return { ...result, inverse: { ops: [...result.inverse.ops, ...restore, ...unglued], bytes: result.inverse.bytes } }
}

interface Ends {
	readonly start: { readonly x: number; readonly y: number }
	readonly end: { readonly x: number; readonly y: number }
}

// A moved connector's connection without the ends the move took off a shape that stayed where it was (the same object
// when none).
function loosenedConnection(
	connection: ShapeConnection | undefined,
	was: Ends,
	now: Ends,
	before: ReadonlyMap<number, Xfrm>,
	after: ReadonlyMap<number, Xfrm>
): ShapeConnection | undefined {
	const kept = (glued: ConnectionEnd | undefined, from: Ends["start"], to: Ends["start"]): ConnectionEnd | undefined => {
		if (glued === undefined || Math.hypot(to.x - from.x, to.y - from.y) <= END_SLACK) return glued

		const target = before.get(glued.id)
		const moved = after.get(glued.id)

		return target !== undefined && moved !== undefined && sameBox(target, moved) ? undefined : glued
	}
	const start = kept(connection?.start, was.start, now.start)
	const end = kept(connection?.end, was.end, now.end)

	return start === connection?.start && end === connection?.end ? connection : connectionOf(start, end)
}

function present(shapes: readonly ShapeNode[], ids: Set<number> = new Set()): Set<number> {
	for (const shape of shapes) {
		ids.add(shape.id)
		if (shape.children !== undefined) present(shape.children, ids)
	}

	return ids
}

function connectionOf(start: ConnectionEnd | undefined, end: ConnectionEnd | undefined): ShapeConnection | undefined {
	if (start === undefined && end === undefined) return undefined

	return { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) }
}

// Runs a delete, then unglues the ends of the connectors left that were on a deleted shape (a later shape given its id
// must not pick them up). The inverse glues them again after the shapes are back.
export function withoutDanglingEnds<O extends ShapeOp>(node: SlideNode, run: () => ApplyResult<O>): ApplyResult<O> {
	const connectors = gluedConnectors(node.shapes)

	if (connectors.length === 0) return run()

	const result = run()

	if (isRefused(result)) return result

	const ids = present(node.shapes)
	const back: DeckOp[] = []

	for (const connector of connectors) {
		const connection = connector.connection

		if (connection === undefined || !ids.has(connector.id) || keepsGlue(connector)) continue

		const start = connection.start !== undefined && ids.has(connection.start.id) ? connection.start : undefined
		const end = connection.end !== undefined && ids.has(connection.end.id) ? connection.end : undefined

		if (start === connection.start && end === connection.end) continue

		back.push({ family: "shape", kind: "setConnection", target: { slide: node.ref, id: connector.id }, connection })

		const next = connectionOf(start, end)

		if (next === undefined) delete connector.connection
		else connector.connection = next
	}

	if (back.length === 0) return result

	node.revision++

	return { ...result, inverse: { ops: [...result.inverse.ops, ...back], bytes: result.inverse.bytes } }
}

// Copies of shapes (duplicate, paste) keep the glue only between shapes copied together: each end on a copied shape
// moves to its copy (`ids`: an original's id to its copy's), the rest are unglued.
export function regluedCopies(copies: readonly ShapeNode[], ids: ReadonlyMap<number, number>): void {
	for (const connector of gluedConnectors(copies)) {
		const connection = connector.connection

		if (connection === undefined) continue

		const moved = (glued: ConnectionEnd | undefined): ConnectionEnd | undefined => {
			const id = glued === undefined ? undefined : ids.get(glued.id)

			return glued === undefined || id === undefined ? undefined : { id, idx: glued.idx }
		}
		const next = connectionOf(moved(connection.start), moved(connection.end))

		if (next === undefined) delete connector.connection
		else connector.connection = next
	}
}

// A glued end as the slide can hold it: on another shape of the slide whose written id is its own (a shape given a new
// id on read writes back its old one, which an end could not name), at a site index. An end the connector has now
// stays as it is (the file's own, even one naming no shape).
function validEnd(
	shapes: readonly ShapeNode[],
	connector: number,
	glued: ConnectionEnd | undefined,
	now: ConnectionEnd | undefined
): ConnectionEnd | undefined {
	if (glued === undefined || !Number.isSafeInteger(glued.id) || !Number.isSafeInteger(glued.idx) || glued.idx < 0) return undefined
	if (now !== undefined && now.id === glued.id && now.idx === glued.idx) return now
	if (glued.id === connector) return undefined

	const target = placedShapes(shapes, new Set([glued.id])).get(glued.id)?.shape

	return target === undefined || target.sourceId !== undefined ? undefined : { id: glued.id, idx: glued.idx }
}

// The ends of `connection` the connector (its id and its connection now) can be given.
export function validConnection(
	shapes: readonly ShapeNode[],
	connector: ShapeNode,
	connection: ShapeConnection | undefined
): ShapeConnection | undefined {
	const now = connector.connection

	return connectionOf(
		validEnd(shapes, connector.id, connection?.start, now?.start),
		validEnd(shapes, connector.id, connection?.end, now?.end)
	)
}
