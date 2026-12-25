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
