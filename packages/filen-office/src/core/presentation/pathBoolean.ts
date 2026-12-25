// Boolean operations on filled regions in integer coordinates (Merge Shapes). Every region's edges are cut where they
// cross or touch one another, each piece of edge is kept where the coverage wanted differs on its two sides, and the
// kept pieces are chained into rings with their face on the left: outer rings have a positive signed area, holes a
// negative one. Cut points are rounded to integers, and an edge passing within half a unit of another's end is taken
// through that end.

// One closed ring: x y pairs, integers, its closing edge implied.
export type Ring = readonly number[]

// A filled region: its fill groups (each the rings of one path, filled even-odd), the region being their union.
export type Region = readonly (readonly Ring[])[]

// Regions are told apart by one bit each of a coverage mask.
export const MAX_REGIONS = 31

// Coordinates stay within ±2^25, so every cross product of edge vectors (≤ 2^52 each) is exact in a double and a
// point packs into one double key.
export const MAX_COORDINATE = 2 ** 25

const KEY_OFFSET = MAX_COORDINATE
const KEY_STRIDE = 2 ** 26
// How far beside an edge's midpoint its two sides are sampled: nearer than an edge sharing one of its ends can pass (at
// least half a unit over that edge's length, for outlines up to 2^20 units), and still told apart from the midpoint in
// a double at MAX_COORDINATE.
const SIDE = 1 / 2 ** 22

function pointKey(x: number, y: number): number {
	return (x + KEY_OFFSET) * KEY_STRIDE + (y + KEY_OFFSET)
}

function fits(value: number): boolean {
	return Number.isInteger(value) && Math.abs(value) <= MAX_COORDINATE
}

// Units of work (edge pairs tested, cut points, edges tested for coverage) one call may spend: bounds the time a merge
// takes whatever its outlines, as their cut pieces (not their edges) set the cost.
export const MAX_WORK = 20_000_000

// Most y bands the coverage index splits the outlines into.
const MAX_BANDS = 4096

interface Budget {
	left: number
}

// The regions' faces as rings, by the label `label` gives each coverage mask (bit r: inside region r); a mask labelled
// 0 is left out. Undefined for more than MAX_REGIONS regions, a coordinate out of range, past `maxEdges` edges, past
// `maxWork` units of work or when the cut pieces do not close every face.
export function regionFaces(
	regions: readonly Region[],
	label: (mask: number) => number,
	maxEdges: number,
	maxWork: number = MAX_WORK
): Map<number, Ring[]> | undefined {
	if (regions.length > MAX_REGIONS) return undefined

	const e: number[] = []
	// Per fill group: its region and its edges [start, end).
	const groupRegion: number[] = []
	const groupStart: number[] = []
	const groupEnd: number[] = []

	for (const [r, region] of regions.entries()) {
		for (const rings of region) {
			const start = e.length / 4

			for (const ring of rings) {
				const n = ring.length >> 1

				if (n < 3) continue

				for (let i = 0; i < n; i++) {
					const j = i + 1 === n ? 0 : i + 1
					const ax = ring[i * 2] ?? 0
					const ay = ring[i * 2 + 1] ?? 0
					const bx = ring[j * 2] ?? 0
					const by = ring[j * 2 + 1] ?? 0

					if (!fits(ax) || !fits(ay)) return undefined
					if (ax === bx && ay === by) continue

					e.push(ax, ay, bx, by)
				}
			}

			const end = e.length / 4

			if (end > maxEdges) return undefined
			if (end > start) {
				groupRegion.push(r)
				groupStart.push(start)
				groupEnd.push(end)
			}
		}
	}

	const budget: Budget = { left: maxWork }
	// Coverage is told by the edges as cut (their cut points rounded), so each piece's sides are judged against the
	// outlines it is part of.
	const cut = arrangement(e, budget)

	if (cut === undefined) return undefined

	const { edges: cutEdges, ends } = cut
	const count = cutEdges.length / 4
	const groupOf = new Int32Array(count)

	for (let g = 0; g < groupStart.length; g++) {
		const start = (groupStart[g] ?? 0) === 0 ? 0 : (ends[(groupStart[g] ?? 0) - 1] ?? 0)
		const end = ends[(groupEnd[g] ?? 0) - 1] ?? 0

		groupOf.fill(g, start, end)
	}

	const index = bandIndex(cutEdges, budget)

	if (index === undefined) return undefined

	const parity = new Uint8Array(groupStart.length)
	const touched: number[] = []
	// Even-odd per fill group along a ray to +x; a region covers the point when any of its groups does.
	const coverage = (px: number, py: number): number => {
		const band = Math.floor((py - index.minY) / index.height)

		if (band < 0 || band >= index.bands) return 0

		const from = index.offsets[band] ?? 0
		const to = index.offsets[band + 1] ?? 0

		budget.left -= to - from

		for (let p = from; p < to; p++) {
			const k: number = (index.members[p] ?? 0) * 4
			const x1 = cutEdges[k] ?? 0
			const y1 = cutEdges[k + 1] ?? 0
			const x2 = cutEdges[k + 2] ?? 0
			const y2 = cutEdges[k + 3] ?? 0

			if (y1 > py !== y2 > py && px < x1 + ((py - y1) * (x2 - x1)) / (y2 - y1)) {
				const g = groupOf[k >> 2] ?? 0

				if (parity[g] === 0) touched.push(g)

				parity[g] = (parity[g] ?? 0) ^ 1
			}
		}

		let mask = 0

		for (const g of touched) {
			if (parity[g] === 1) mask |= 1 << (groupRegion[g] ?? 0)

			parity[g] = 0
		}

		touched.length = 0

		return mask
	}
	const faces = new Map<number, number[]>()
	// Coincident pieces of overlapping edges are judged once: the far ends seen from each lower end.
	const seen = new Map<number, number[]>()

	for (let k = 0; k < cutEdges.length; k += 4) {
		const ax = cutEdges[k] ?? 0
		const ay = cutEdges[k + 1] ?? 0
		const bx = cutEdges[k + 2] ?? 0
		const by = cutEdges[k + 3] ?? 0
		const a = pointKey(ax, ay)
		const b = pointKey(bx, by)
		const low = Math.min(a, b)
		const high = Math.max(a, b)
		const far = seen.get(low)

		if (far === undefined) seen.set(low, [high])
		else if (far.includes(high)) continue
		else far.push(high)

		const length = Math.hypot(bx - ax, by - ay)
		const nx = (-(by - ay) / length) * SIDE
		const ny = ((bx - ax) / length) * SIDE
		const mx = (ax + bx) / 2
		const my = (ay + by) / 2
		const left = label(coverage(mx + nx, my + ny))
		const right = label(coverage(mx - nx, my - ny))

		if (budget.left < 0) return undefined
		if (left === right) continue

		if (left !== 0) push(faces, left, ax, ay, bx, by)
		if (right !== 0) push(faces, right, bx, by, ax, ay)
	}

	const out = new Map<number, Ring[]>()

	for (const [face, edges] of faces) {
		const rings = chain(edges)

		if (rings === undefined) return undefined
		if (rings.length > 0) out.set(face, rings)
	}

	return out
}

// The edges that can cross each horizontal band of the outlines (horizontal edges never cross a ray along x), as
// offsets into one member list; undefined past the budget.
interface BandIndex {
	readonly minY: number
	readonly height: number
	readonly bands: number
	readonly offsets: Uint32Array
	readonly members: Uint32Array
}

function bandIndex(edges: readonly number[], budget: Budget): BandIndex | undefined {
	const count = edges.length / 4
	let minY = Infinity
	let maxY = -Infinity
	let sloped = 0

	for (let k = 0; k < count; k++) {
		const y1 = edges[k * 4 + 1] ?? 0
		const y2 = edges[k * 4 + 3] ?? 0

		if (y1 === y2) continue

		sloped++
		minY = Math.min(minY, y1, y2)
		maxY = Math.max(maxY, y1, y2)
	}

	if (sloped === 0) return { minY: 0, height: 1, bands: 0, offsets: new Uint32Array(1), members: new Uint32Array(0) }

	const bands = Math.min(MAX_BANDS, sloped)
	const height = (maxY - minY) / bands
	const offsets = new Uint32Array(bands + 1)
	const bandOf = (y: number): number => Math.min(bands - 1, Math.floor((y - minY) / height))
	const from = (k: number): number => bandOf(Math.min(edges[k * 4 + 1] ?? 0, edges[k * 4 + 3] ?? 0))
	const to = (k: number): number => bandOf(Math.max(edges[k * 4 + 1] ?? 0, edges[k * 4 + 3] ?? 0))
	let total = 0

	for (let k = 0; k < count; k++) {
		if (edges[k * 4 + 1] === edges[k * 4 + 3]) continue

		total += to(k) - from(k) + 1
	}

	budget.left -= total

	if (budget.left < 0) return undefined

	for (let k = 0; k < count; k++) {
		if (edges[k * 4 + 1] === edges[k * 4 + 3]) continue

		for (let band = from(k), last = to(k); band <= last; band++) offsets[band + 1] = (offsets[band + 1] ?? 0) + 1
	}

	for (let band = 0; band < bands; band++) offsets[band + 1] = (offsets[band + 1] ?? 0) + (offsets[band] ?? 0)

	const members = new Uint32Array(total)
	const fill = offsets.slice(0, bands)

	for (let k = 0; k < count; k++) {
		if (edges[k * 4 + 1] === edges[k * 4 + 3]) continue

		for (let band = from(k), last = to(k); band <= last; band++) {
			const at = fill[band] ?? 0

			members[at] = k
			fill[band] = at + 1
		}
	}

	return { minY, height, bands, offsets, members }
}

function push(faces: Map<number, number[]>, face: number, ax: number, ay: number, bx: number, by: number): void {
	let edges = faces.get(face)

	if (edges === undefined) {
		edges = []
		faces.set(face, edges)
	}

	edges.push(ax, ay, bx, by)
}

// Rounding a cut point can make a piece cross an edge it did not: cut again until no piece crosses or touches another
// inside it. A pass or two settles most outlines, many nearly coincident ones take a few more; past the cap the pieces
// are used as they are, and `chain` tells whether they still bound the faces.
const MAX_PASSES = 20

interface Split {
	readonly edges: number[]
	readonly ends: Uint32Array
}

// The edges cut at every point where another one crosses or touches them, in order; `ends[k]`: the end of original
// edge k's pieces. Undefined past the budget.
function arrangement(e: readonly number[], budget: Budget): Split | undefined {
	const count = e.length / 4
	let ends = Uint32Array.from({ length: count }, (_, k) => k + 1)
	let edges: number[] = [...e]

	for (let pass = 0; pass < MAX_PASSES; pass++) {
		const split = splitEdges(edges, budget)

		if (split === null) return undefined
		if (split === undefined) break

		ends = ends.map(end => (end === 0 ? 0 : (split.ends[end - 1] ?? 0)))
		edges = split.edges
	}

	return { edges, ends }
}

// One pass of cuts; undefined when no edge is cut, null past the budget.
function splitEdges(e: readonly number[], budget: Budget): Split | null | undefined {
	const count = e.length / 4
	const cuts: (number[] | undefined)[] = new Array<number[] | undefined>(count)
	let any = false
	const cut = (k: number, x: number, y: number): void => {
		if ((x === e[k * 4] && y === e[k * 4 + 1]) || (x === e[k * 4 + 2] && y === e[k * 4 + 3])) return

		let list = cuts[k]

		if (list === undefined) {
			list = []
			cuts[k] = list
		}

		list.push(x, y)
		any = true
		budget.left--
	}
	const minX = (k: number): number => Math.min(e[k * 4] ?? 0, e[k * 4 + 2] ?? 0)
	const order = Array.from({ length: count }, (_, k) => k).sort((p, q) => minX(p) - minX(q))
	const active: number[] = []

	for (const i of order) {
		const left = minX(i)
		const iy1 = Math.min(e[i * 4 + 1] ?? 0, e[i * 4 + 3] ?? 0)
		const iy2 = Math.max(e[i * 4 + 1] ?? 0, e[i * 4 + 3] ?? 0)
		let kept = 0

		for (const j of active) {
			if (Math.max(e[j * 4] ?? 0, e[j * 4 + 2] ?? 0) < left) continue

			active[kept++] = j

			if (--budget.left < 0) return null
			if (Math.max(e[j * 4 + 1] ?? 0, e[j * 4 + 3] ?? 0) < iy1 || Math.min(e[j * 4 + 1] ?? 0, e[j * 4 + 3] ?? 0) > iy2) continue

			intersect(e, i, j, cut)
		}

		active.length = kept
		active.push(i)
	}

	if (!any) return undefined
	if (budget.left < 0) return null

	const out: number[] = []
	const ends = new Uint32Array(count)
	const emit = (ax: number, ay: number, bx: number, by: number): void => {
		if (ax !== bx || ay !== by) out.push(ax, ay, bx, by)
	}

	for (let k = 0; k < count; k++) {
		const ax = e[k * 4] ?? 0
		const ay = e[k * 4 + 1] ?? 0
		const bx = e[k * 4 + 2] ?? 0
		const by = e[k * 4 + 3] ?? 0
		const list = cuts[k]

		if (list === undefined) {
			emit(ax, ay, bx, by)
			ends[k] = out.length / 4
			continue
		}

		const alongX = Math.abs(bx - ax) >= Math.abs(by - ay)
		const at = (x: number, y: number): number => (alongX ? (x - ax) / (bx - ax) : (y - ay) / (by - ay))
		const points: { readonly t: number; readonly x: number; readonly y: number }[] = []

		for (let p = 0; p < list.length; p += 2) {
			const x = list[p] ?? 0
			const y = list[p + 1] ?? 0
			const t = at(x, y)

			// Rounding can put a cut level with an end without being that end.
			if (t >= 0 && t <= 1) points.push({ t, x, y })
		}

		points.sort((p, q) => p.t - q.t)

		let x = ax
		let y = ay

		for (const point of points) {
			emit(x, y, point.x, point.y)
			x = point.x
			y = point.y
		}

		emit(x, y, bx, by)
		ends[k] = out.length / 4
	}

	return { edges: out, ends }
}

function intersect(e: readonly number[], i: number, j: number, cut: (k: number, x: number, y: number) => void): void {
	const ax = e[i * 4] ?? 0
	const ay = e[i * 4 + 1] ?? 0
	const bx = e[i * 4 + 2] ?? 0
	const by = e[i * 4 + 3] ?? 0
	const cx = e[j * 4] ?? 0
	const cy = e[j * 4 + 1] ?? 0
	const dx = e[j * 4 + 2] ?? 0
	const dy = e[j * 4 + 3] ?? 0
	const rx = bx - ax
	const ry = by - ay
	const sx = dx - cx
	const sy = dy - cy
	// Which side of each edge's line the other's ends are on.
	const d1 = rx * (cy - ay) - ry * (cx - ax)
	const d2 = rx * (dy - ay) - ry * (dx - ax)
	const d3 = sx * (ay - cy) - sy * (ax - cx)
	const d4 = sx * (by - cy) - sy * (bx - cx)
	const c = passes(d1, (cx - ax) * rx + (cy - ay) * ry, rx, ry)
	const d = passes(d2, (dx - ax) * rx + (dy - ay) * ry, rx, ry)
	const a = passes(d3, (ax - cx) * sx + (ay - cy) * sy, sx, sy)
	const b = passes(d4, (bx - cx) * sx + (by - cy) * sy, sx, sy)

	if (c) cut(i, cx, cy)
	if (d) cut(i, dx, dy)
	if (a) cut(j, ax, ay)
	if (b) cut(j, bx, by)

	// A rounded crossing beside such an end would leave pieces that cross again.
	if (a || b || c || d || d1 * d2 >= 0 || d3 * d4 >= 0) return

	const t = d3 / (d3 - d4)
	const x = Math.round(ax + t * rx)
	const y = Math.round(ay + t * ry)

	cut(i, x, y)
	cut(j, x, y)
}

// Whether the edge (vx, vy) passes a point strictly between its ends and within half a unit, given the cross and dot
// product of the edge and the vector from its start to the point.
function passes(cross: number, dot: number, vx: number, vy: number): boolean {
	const square = vx * vx + vy * vy

	return dot > 0 && dot < square && 4 * cross * cross <= square
}

// Directed edges with their face on the left chained into rings: at a vertex several leave, the one turning most to
// the left (the tightest around the face) is taken, so faces meeting at a point come out as separate rings. Collinear
// points are dropped, and rings of no area. Undefined when a ring does not close (pieces that still cross).
function chain(edges: readonly number[]): Ring[] | undefined {
	const n = edges.length / 4
	const leaving = new Map<number, number[]>()

	for (let k = 0; k < n; k++) {
		const key = pointKey(edges[k * 4] ?? 0, edges[k * 4 + 1] ?? 0)
		const list = leaving.get(key)

		if (list === undefined) leaving.set(key, [k])
		else list.push(k)
	}

	const used = new Uint8Array(n)
	const rings: Ring[] = []

	for (let s = 0; s < n; s++) {
		if (used[s] === 1) continue

		used[s] = 1

		const start = pointKey(edges[s * 4] ?? 0, edges[s * 4 + 1] ?? 0)
		const ring: number[] = [edges[s * 4] ?? 0, edges[s * 4 + 1] ?? 0]
		let current = s
		let closed = false

		for (let step = 0; step < n; step++) {
			const ex = edges[current * 4 + 2] ?? 0
			const ey = edges[current * 4 + 3] ?? 0
			const end = pointKey(ex, ey)

			if (end === start) {
				closed = true
				break
			}

			ring.push(ex, ey)

			const inX = ex - (edges[current * 4] ?? 0)
			const inY = ey - (edges[current * 4 + 1] ?? 0)
			let best = -1
			let bestTurn = -Infinity

			for (const k of leaving.get(end) ?? []) {
				if (used[k] === 1) continue

				const outX = (edges[k * 4 + 2] ?? 0) - ex
				const outY = (edges[k * 4 + 3] ?? 0) - ey
				const cross = inX * outY - inY * outX
				const dot = inX * outX + inY * outY
				const turn = cross === 0 && dot < 0 ? -Math.PI : Math.atan2(cross, dot)

				if (turn > bestTurn) {
					bestTurn = turn
					best = k
				}
			}

			if (best < 0) break

			used[best] = 1
			current = best
		}

		if (!closed) return undefined

		const simple = withoutCollinear(ring)

		if (simple.length >= 6 && signedArea(simple) !== 0) rings.push(simple)
	}

	return rings
}

// A point on the line through its neighbours (or a spike back along it) adds nothing: dropped in one pass with a
// stack, then across the ring's seam.
function withoutCollinear(ring: readonly number[]): number[] {
	const out: number[] = []
	const straight = (k: number, x: number, y: number): boolean => {
		const ox = out[k] ?? 0
		const oy = out[k + 1] ?? 0
		const mx = out[k + 2] ?? 0
		const my = out[k + 3] ?? 0

		return (mx - ox) * (y - my) - (my - oy) * (x - mx) === 0
	}

	for (let i = 0; i < ring.length; i += 2) {
		const x = ring[i] ?? 0
		const y = ring[i + 1] ?? 0

		while (out.length >= 4 && straight(out.length - 4, x, y)) out.length -= 2

		out.push(x, y)
	}

	let head = 0

	for (let changed = true; changed && out.length - head >= 6;) {
		changed = false

		// The last point, between the one before it and the first.
		if (straight(out.length - 4, out[head] ?? 0, out[head + 1] ?? 0)) {
			out.length -= 2
			changed = true
		}

		// The first point, between the last and the second.
		const n = out.length

		if (
			n - head >= 6 &&
			((out[head] ?? 0) - (out[n - 2] ?? 0)) * ((out[head + 3] ?? 0) - (out[head + 1] ?? 0)) -
				((out[head + 1] ?? 0) - (out[n - 1] ?? 0)) * ((out[head + 2] ?? 0) - (out[head] ?? 0)) ===
				0
		) {
			head += 2
			changed = true
		}
	}

	return head === 0 ? out : out.slice(head)
}

// Twice the ring's signed area: positive for a ring turning left (an outer ring with its face on the left).
export function signedArea(ring: Ring): number {
	const n = ring.length >> 1
	let sum = 0

	for (let i = 0; i < n; i++) {
		const j = i + 1 === n ? 0 : i + 1

		sum += (ring[i * 2] ?? 0) * (ring[j * 2 + 1] ?? 0) - (ring[j * 2] ?? 0) * (ring[i * 2 + 1] ?? 0)
	}

	return sum
}

function insideRing(ring: Ring, px: number, py: number): boolean {
	const n = ring.length >> 1
	let inside = false

	for (let i = 0; i < n; i++) {
		const j = i + 1 === n ? 0 : i + 1
		const x1 = ring[i * 2] ?? 0
		const y1 = ring[i * 2 + 1] ?? 0
		const x2 = ring[j * 2] ?? 0
		const y2 = ring[j * 2 + 1] ?? 0

		if (y1 > py !== y2 > py && px < x1 + ((py - y1) * (x2 - x1)) / (y2 - y1)) inside = !inside
	}

	return inside
}

// One face's rings as its connected pieces: each outer ring with the holes it immediately holds (outer ring first).
export function ringComponents(rings: readonly Ring[]): Ring[][] {
	const outers: { readonly ring: Ring; readonly area: number; readonly members: Ring[] }[] = []
	const holes: Ring[] = []

	for (const ring of rings) {
		const area = signedArea(ring)

		if (area > 0) outers.push({ ring, area, members: [ring] })
		else holes.push(ring)
	}

	for (const hole of holes) {
		// Just beside the hole's first edge, on its face's side: inside the outer ring that holds it, outside any
		// island within the hole.
		const ax = hole[0] ?? 0
		const ay = hole[1] ?? 0
		const bx = hole[2] ?? 0
		const by = hole[3] ?? 0
		const length = Math.hypot(bx - ax, by - ay)
		const px = (ax + bx) / 2 + (-(by - ay) / length) * SIDE
		const py = (ay + by) / 2 + ((bx - ax) / length) * SIDE
		let holder: (typeof outers)[number] | undefined

		for (const outer of outers) {
			if ((holder === undefined || outer.area < holder.area) && insideRing(outer.ring, px, py)) holder = outer
		}

		holder?.members.push(hole)
	}

	return outers.map(outer => outer.members)
}
