import { memberFactors } from "../drawingml/unturnedBox"
import { groupBounds } from "./groupBounds"
import type { ShapeNode, Xfrm } from "./model"

// A group's child space (ECMA-376 Part 1 §20.1.7.5 a:chOff/a:chExt) and its parent's: a member's box is scaled from
// the child extent onto the group's extent, mirrored by the group's flips and turned with the group about its centre,
// as PowerPoint places it: a turned member keeps its own box, scaled along the group's axes (memberFactors), so one on
// its side has its width scaled as the group's height is. That goes by the member's own turn in each group: nested
// groups place from the outermost inwards, as the painter does. `chain` lists the enclosing groups' own boxes,
// outermost first: what the editor needs to show a member on the slide and to write the box a drag of it gives back
// into its group's terms.

export const FULL_TURN = 21_600_000

interface Scale {
	readonly sx: number
	readonly sy: number
}

const UNSCALED: Scale = { sx: 1, sy: 1 }

// `outer`: the scale of the group's own parent space, which its members keep on an axis it has no child extent on.
function scaleOf(group: Xfrm, outer: Scale = UNSCALED): Scale {
	return {
		sx: group.chCx === undefined || group.chCx === 0 ? outer.sx : group.cx / group.chCx,
		sy: group.chCy === undefined || group.chCy === 0 ? outer.sy : group.cy / group.chCy
	}
}

function normalizedTurn(rot: number): number {
	return ((rot % FULL_TURN) + FULL_TURN) % FULL_TURN
}

// A point of a group's child space in its parent's space: scaled, mirrored, then turned about the group's centre.
export function toParent(group: Xfrm, px: number, py: number, { sx, sy }: Scale = scaleOf(group)): { x: number; y: number } {
	let x = group.x + (px - (group.chX ?? group.x)) * sx
	let y = group.y + (py - (group.chY ?? group.y)) * sy
	const cx = group.x + group.cx / 2
	const cy = group.y + group.cy / 2

	if (group.flipH) x = 2 * cx - x
	if (group.flipV) y = 2 * cy - y

	if (group.rot !== 0) {
		const angle = ((group.rot / 60000) * Math.PI) / 180
		const dx = x - cx
		const dy = y - cy

		x = cx + dx * Math.cos(angle) - dy * Math.sin(angle)
		y = cy + dx * Math.sin(angle) + dy * Math.cos(angle)
	}

	return { x, y }
}

// toParent undone: a point of the group's parent space in its child space.
export function fromParent(group: Xfrm, px: number, py: number, { sx, sy }: Scale = scaleOf(group)): { x: number; y: number } {
	const cx = group.x + group.cx / 2
	const cy = group.y + group.cy / 2
	let x = px
	let y = py

	if (group.rot !== 0) {
		const angle = (-(group.rot / 60000) * Math.PI) / 180
		const dx = x - cx
		const dy = y - cy

		x = cx + dx * Math.cos(angle) - dy * Math.sin(angle)
		y = cy + dx * Math.sin(angle) + dy * Math.cos(angle)
	}

	if (group.flipH) x = 2 * cx - x
	if (group.flipV) y = 2 * cy - y

	return { x: (group.chX ?? group.x) + (x - group.x) / sx, y: (group.chY ?? group.y) + (y - group.y) / sy }
}

function withChildFields(out: Xfrm, child: Xfrm): Xfrm {
	if (child.chX !== undefined) out.chX = child.chX
	if (child.chY !== undefined) out.chY = child.chY
	if (child.chCx !== undefined) out.chCx = child.chCx
	if (child.chCy !== undefined) out.chCy = child.chCy

	return out
}

// A group's box without a child space (no a:chOff/a:chExt) maps its children one to one (ECMA-376 §20.1.7.5): a new
// box takes the child space the children were placed in, the old box (or the new one when it had none), so they
// move and scale with the group.
export function withChildSpace(xfrm: Xfrm, prior: Xfrm | undefined): Xfrm {
	if (xfrm.chX !== undefined || xfrm.chY !== undefined || xfrm.chCx !== undefined || xfrm.chCy !== undefined) return { ...xfrm }

	const space = prior ?? xfrm

	return {
		...xfrm,
		chX: space.chX ?? space.x,
		chY: space.chY ?? space.y,
		chCx: space.chCx ?? space.cx,
		chCy: space.chCy ?? space.cy
	}
}

const unrounded = (value: number): number => value

// A member's box in its group's parent space, in whole EMU or as `round` leaves it. A mirrored group mirrors its members:
// each flips too, and its turn runs the other way. A member group keeps its own child space.
export function childInParent(
	group: Xfrm,
	child: Xfrm,
	scale: Scale = scaleOf(group),
	round: (value: number) => number = Math.round
): Xfrm {
	const centre = toParent(group, child.x + child.cx / 2, child.y + child.cy / 2, scale)
	const [fx, fy] = memberFactors(child.rot / 60_000, scale.sx, scale.sy)
	const cx = round(child.cx * fx)
	const cy = round(child.cy * fy)
	const mirrored = group.flipH !== group.flipV

	return withChildFields(
		{
			x: round(centre.x - cx / 2),
			y: round(centre.y - cy / 2),
			cx,
			cy,
			rot: normalizedTurn((mirrored ? -child.rot : child.rot) + group.rot),
			flipH: group.flipH !== child.flipH,
			flipV: group.flipV !== child.flipV
		},
		child
	)
}

// childInParent undone: the member's own box for a box in its group's parent space.
export function childFromParent(group: Xfrm, shown: Xfrm, scale: Scale = scaleOf(group)): Xfrm {
	const centre = fromParent(group, shown.x + shown.cx / 2, shown.y + shown.cy / 2, scale)
	const turn = shown.rot - group.rot
	const rot = normalizedTurn(group.flipH !== group.flipV ? -turn : turn)
	const [fx, fy] = memberFactors(rot / 60_000, scale.sx, scale.sy)
	const cx = Math.round(shown.cx / fx)
	const cy = Math.round(shown.cy / fy)

	return withChildFields(
		{
			x: Math.round(centre.x - cx / 2),
			y: Math.round(centre.y - cy / 2),
			cx,
			cy,
			rot,
			flipH: group.flipH !== shown.flipH,
			flipV: group.flipV !== shown.flipV
		},
		shown
	)
}

// A group as it shows on the slide, and the scale its members show at.
interface ShownGroup {
	readonly group: Xfrm
	readonly scale: Scale
}

// `own` placed in the group around it (undefined on the slide itself).
function groupIn(outer: ShownGroup | undefined, own: Xfrm): ShownGroup {
	const group =
		outer === undefined
			? own
			: childInParent(
					outer.group,
					{ ...own, chX: own.chX ?? own.x, chY: own.chY ?? own.y, chCx: own.chCx ?? own.cx, chCy: own.chCy ?? own.cy },
					outer.scale,
					unrounded
				)

	return { group, scale: scaleOf(group, outer?.scale) }
}

// The innermost group of `chain` as it shows: each group placed in the one around it, the outermost first. Undefined
// without groups.
function shownGroup(chain: readonly Xfrm[]): ShownGroup | undefined {
	let shown: ShownGroup | undefined

	for (const own of chain) shown = groupIn(shown, own)

	return shown
}

// A member's box as it shows on the slide: its own box through every enclosing group.
export function shownThrough(chain: readonly Xfrm[], own: Xfrm): Xfrm {
	const shown = shownGroup(chain)

	return shown === undefined ? own : childInParent(shown.group, own, shown.scale)
}

// A point of the innermost group's child space on the slide.
export function pointThrough(chain: readonly Xfrm[], x: number, y: number): { x: number; y: number } {
	const shown = shownGroup(chain)

	return shown === undefined ? { x, y } : toParent(shown.group, x, y, shown.scale)
}

// The slide's EMU per EMU of a member's own width and height, the member turned by `rot` in the innermost group, and
// whether the groups' flips mirror it.
export function memberScale(chain: readonly Xfrm[], rot: number): { readonly fx: number; readonly fy: number; readonly mirrored: boolean } {
	const shown = shownGroup(chain)

	if (shown === undefined) return { fx: 1, fy: 1, mirrored: false }

	const [fx, fy] = memberFactors(rot / 60_000, shown.scale.sx, shown.scale.sy)

	return { fx, fy, mirrored: shown.group.flipH !== shown.group.flipV }
}

// The member's own box for a box shown on the slide (shownThrough undone).
export function ownThrough(chain: readonly Xfrm[], shown: Xfrm): Xfrm {
	const inner = shownGroup(chain)

	return inner === undefined ? shown : childFromParent(inner.group, shown, inner.scale)
}

// A move by (dx, dy) on the slide in the innermost group's child space.
export function ownDelta(chain: readonly Xfrm[], dx: number, dy: number): { dx: number; dy: number } {
	const inner = shownGroup(chain)

	if (inner === undefined) return { dx: Math.round(dx), dy: Math.round(dy) }

	const from = fromParent(inner.group, 0, 0, inner.scale)
	const to = fromParent(inner.group, dx, dy, inner.scale)

	return { dx: Math.round(to.x - from.x), dy: Math.round(to.y - from.y) }
}

// The box a member of `group` takes beside it, in the innermost group of `chain`, to show where it does in `group`. In a
// group scaled unevenly that is not the box `group` alone gives it: the scale there goes along the axes of `group`, turned
// as it may be, and along the ones around it after. One without extent on an axis has no way back; its members there take
// the box `group` gives them.
export function memberBeside(chain: readonly Xfrm[], group: Xfrm, member: Xfrm): Xfrm {
	const outer = shownGroup(chain)

	if (outer === undefined || outer.scale.sx === outer.scale.sy || outer.scale.sx === 0 || outer.scale.sy === 0)
		return childInParent(group, member)

	const inner = groupIn(outer, group)

	return childFromParent(outer.group, childInParent(inner.group, member, inner.scale, unrounded), outer.scale)
}

// The boxes of the groups around `shape`, outermost first.
export function groupsAround(shapes: readonly ShapeNode[], shape: ShapeNode): Xfrm[] {
	const walk = (members: readonly ShapeNode[], groups: readonly Xfrm[]): readonly Xfrm[] | undefined => {
		if (members.includes(shape)) return groups

		for (const member of members) {
			if (member.children === undefined || groups.length >= 256) continue

			const found = walk(member.children, member.xfrm === undefined ? groups : [...groups, member.xfrm])

			if (found !== undefined) return found
		}

		return undefined
	}

	return [...(walk(shapes, []) ?? [])]
}

// The groups holding a shape of `ids` however deep, innermost first (a deeper group before any that holds it).
export function holdingGroups(shapes: readonly ShapeNode[], ids: ReadonlySet<number>): ShapeNode[] {
	const found = new Map<ShapeNode, number>()
	const walk = (members: readonly ShapeNode[], groups: readonly ShapeNode[]): void => {
		for (const shape of members) {
			if (ids.has(shape.id)) groups.forEach((group, depth) => found.set(group, depth))
			if (shape.children !== undefined && groups.length < 256) walk(shape.children, [...groups, shape])
		}
	}

	walk(shapes, [])

	return [...found].sort((a, b) => b[1] - a[1]).map(([group]) => group)
}

// A group's box fitted to its members as PowerPoint keeps it: the child space becomes the members' bounds and the box
// is where the old mapping places them (the centre through the old turn and flips, the extent at the old scale), in the
// groups of `chain` around it, so nothing moves on the slide. Undefined when it has no box, no placed member, members of
// no extent on an axis (their scale could not be kept), or the box already fits.
export function fittedGroupXfrm(group: ShapeNode, chain: readonly Xfrm[] = []): Xfrm | undefined {
	const xfrm = group.xfrm

	if (xfrm === undefined || group.children === undefined || !group.children.some(child => child.xfrm !== undefined)) return undefined

	const bounds = groupBounds(group.children)

	if (bounds.cx <= 0 || bounds.cy <= 0) return undefined
	if (
		bounds.x === (xfrm.chX ?? xfrm.x) &&
		bounds.y === (xfrm.chY ?? xfrm.y) &&
		bounds.cx === (xfrm.chCx ?? xfrm.cx) &&
		bounds.cy === (xfrm.chCy ?? xfrm.cy)
	)
		return undefined

	const { x, y, cx, cy } = memberBeside(chain, xfrm, bounds)

	return {
		x,
		y,
		cx,
		cy,
		rot: xfrm.rot,
		flipH: xfrm.flipH,
		flipV: xfrm.flipV,
		chX: bounds.x,
		chY: bounds.y,
		chCx: bounds.cx,
		chCy: bounds.cy
	}
}
