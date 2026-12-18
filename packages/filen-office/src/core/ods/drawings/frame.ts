import { escapeAttribute, escapeText } from "../../xml/index"

// The markup of a sheet's frames, shared by the save and the conversion: a draw:frame (ODF 1.3 Part 3 §10.4.2) at
// its box holding a picture (draw:image, §10.4.4) or a chart object (draw:object, §10.4.6), its alternative text an
// svg:desc (§10.3.18).

// A DrawingML picture's image: its blip's r:embed (ECMA-376 Part 1 §20.1.8.13).
export const BLIP_EMBED = /<(?:\w+:)?blip\b[^>]*\s(?:\w+:)?embed="([^"]*)"/

const LINK = 'xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"'

export interface FrameBox {
	readonly x: number
	readonly y: number
	readonly cx: number
	readonly cy: number
}

// A frame at `box` (EMU, each length written by `length`), holding `inner`; `attributes` (markup) after its box.
export function frameMarkup(
	z: number,
	name: string,
	box: FrameBox,
	length: (emu: number) => string,
	inner: string,
	alt: string,
	attributes = ""
): string {
	return (
		`<draw:frame draw:z-index="${String(z)}"${name === "" ? "" : ` draw:name="${escapeAttribute(name)}"`}` +
		` svg:width="${length(Math.max(0, box.cx))}" svg:height="${length(Math.max(0, box.cy))}" svg:x="${length(Math.max(0, box.x))}" svg:y="${length(Math.max(0, box.y))}"${attributes}>` +
		`${inner}${alt === "" ? "" : `<svg:desc>${escapeText(alt)}</svg:desc>`}</draw:frame>`
	)
}

export function imageMarkup(path: string, mediaType: string): string {
	return `<draw:image xlink:href="${escapeAttribute(path)}" ${LINK} draw:mime-type="${escapeAttribute(mediaType)}"/>`
}

// A chart object of the package (its directory), the ranges it reads named for updates.
export function objectMarkup(ranges: string, path: string): string {
	return `<draw:object draw:notify-on-update-of-ranges="${escapeAttribute(ranges)}" xlink:href="./${escapeAttribute(path)}" ${LINK}/>`
}
