// The Slide Sorter's thumbnail width (css px) at a zoom: 100% beside the window, and at phone widths.
const SORTER_THUMB_WIDTH = 200
const SORTER_PHONE_THUMB_WIDTH = 132

export function sorterThumbWidth(scale: number, phone: boolean): number {
	return Math.max(40, Math.round((phone ? SORTER_PHONE_THUMB_WIDTH : SORTER_THUMB_WIDTH) * scale))
}
