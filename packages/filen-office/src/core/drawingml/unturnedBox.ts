// Whether a rotation (degrees) is one of 45°–135° or 225°–315°: an anchor then stores the shape's rectangle turned by
// 90° about its centre (MS-ODRAW §2.3.18.5; Excel's two-cell anchors the same).
export function quarterTurned(rotation: number): boolean {
	const turned = ((rotation % 360) + 360) % 360

	return (turned >= 45 && turned < 135) || (turned >= 225 && turned < 315)
}

// The box a shape has before its turn, from the rectangle its anchor stores (quarterTurned: its width and height swap
// back); and the rectangle from the box, the same way.
export function unturnedBox(
	x: number,
	y: number,
	w: number,
	h: number,
	rotation: number
): { readonly x: number; readonly y: number; readonly w: number; readonly h: number } {
	if (!quarterTurned(rotation)) return { x, y, w, h }

	return { x: x + w / 2 - h / 2, y: y + h / 2 - w / 2, w: h, h: w }
}

// The factors a group's scale gives a member's width and height. Office scales the box of a member turned onto its side
// in the group's child space (quarterTurned by its own rotation, in degrees) along the group's axes: its width by the
// scale down and its height by the scale across.
export function memberFactors(rotation: number, sx: number, sy: number): readonly [number, number] {
	return sx !== sy && quarterTurned(rotation) ? [sy, sx] : [sx, sy]
}

// A group member's box, its corner counted from the group's child offset, in the group's own extent (memberFactors): its
// centre where the group's scale puts it.
export function scaledMember(
	x: number,
	y: number,
	cx: number,
	cy: number,
	rotation: number,
	sx: number,
	sy: number
): { readonly x: number; readonly y: number; readonly cx: number; readonly cy: number } {
	const [fx, fy] = memberFactors(rotation, sx, sy)
	const w = cx * fx
	const h = cy * fy

	return {
		x: fx === sx ? x * sx : (x + cx / 2) * sx - w / 2,
		y: fy === sy ? y * sy : (y + cy / 2) * sy - h / 2,
		cx: w,
		cy: h
	}
}
