import { childInParent } from "../presentation/groupSpace"
import type { Xfrm } from "../presentation/model"
import type { XmlDocument } from "../xml/index"

// A group member's a:xfrm (ECMA-376 Part 1 §20.1.7.6) taken out of its group: read from its element, composed with the
// group's transform into the group's parent space (scaled, mirrored and turned with it), and written again with the
// element's own prefixes. Shared by the hosts whose groups are kept as markup.

function element(document: XmlDocument, parent: number, local: string): number {
	for (let child = document.firstChildElement(parent); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) return child

	return -1
}

function integer(document: XmlDocument, node: number, name: string): number | undefined {
	const text = document.attribute(node, name)

	if (text === undefined) return undefined

	const value = Number(text.trim())

	return Number.isSafeInteger(value) ? value : Number.NaN
}

function flag(document: XmlDocument, node: number, name: string): boolean {
	return /^(1|true)$/.test(document.attribute(node, name)?.trim() ?? "")
}

// An xfrm element (a:xfrm, or a graphic frame's own) as EMU and 60,000ths of a degree; undefined without its off and ext
// or with a value that is not a whole number.
export function readMemberXfrm(document: XmlDocument, xfrm: number): Xfrm | undefined {
	if (xfrm < 0) return undefined

	const off = element(document, xfrm, "off")
	const ext = element(document, xfrm, "ext")
	const chOff = element(document, xfrm, "chOff")
	const chExt = element(document, xfrm, "chExt")

	if (off < 0 || ext < 0) return undefined

	const values = {
		x: integer(document, off, "x") ?? 0,
		y: integer(document, off, "y") ?? 0,
		cx: integer(document, ext, "cx") ?? 0,
		cy: integer(document, ext, "cy") ?? 0,
		rot: integer(document, xfrm, "rot") ?? 0,
		...(chOff < 0 ? {} : { chX: integer(document, chOff, "x") ?? 0, chY: integer(document, chOff, "y") ?? 0 }),
		...(chExt < 0 ? {} : { chCx: integer(document, chExt, "cx") ?? 0, chCy: integer(document, chExt, "cy") ?? 0 })
	}

	if (Object.values(values).some(value => Number.isNaN(value)) || values.cx < 0 || values.cy < 0) return undefined

	return { ...values, flipH: flag(document, xfrm, "flipH"), flipV: flag(document, xfrm, "flipV") }
}

// A member's own box in its group's parent space. A member group keeps the child space its own members were placed in
// (its box, where it names none).
export function memberInParent(group: Xfrm, member: Xfrm, memberIsGroup: boolean): Xfrm {
	const own =
		memberIsGroup && member.chX === undefined && member.chY === undefined && member.chCx === undefined && member.chCy === undefined
			? { ...member, chX: member.x, chY: member.y, chCx: member.cx, chCy: member.cy }
			: member

	return childInParent(group, own)
}

function prefixed(document: XmlDocument, node: number, local: string): string {
	const prefix = document.prefix(node)

	return prefix === "" ? local : `${prefix}:${local}`
}

// The xfrm element `xfrm` written again for `box`, its own name and its children's prefixes kept (a group's child space
// with it).
export function memberXfrmMarkup(document: XmlDocument, xfrm: number, box: Xfrm, group: boolean): string {
	const off = element(document, xfrm, "off")
	const name = document.name(xfrm)
	const child = (local: string): string => prefixed(document, off < 0 ? xfrm : off, local)
	const int = (value: number): string => String(Math.round(value))
	const space =
		group && box.chCx !== undefined && box.chCy !== undefined
			? `<${child("chOff")} x="${int(box.chX ?? box.x)}" y="${int(box.chY ?? box.y)}"/><${child("chExt")} cx="${int(box.chCx)}" cy="${int(box.chCy)}"/>`
			: ""

	return (
		`<${name}${box.rot === 0 ? "" : ` rot="${int(box.rot)}"`}${box.flipH ? ' flipH="1"' : ""}${box.flipV ? ' flipV="1"' : ""}>` +
		`<${child("off")} x="${int(box.x)}" y="${int(box.y)}"/><${child("ext")} cx="${int(Math.max(0, box.cx))}" cy="${int(Math.max(0, box.cy))}"/>${space}</${name}>`
	)
}
