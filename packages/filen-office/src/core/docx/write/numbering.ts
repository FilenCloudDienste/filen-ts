import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, type XmlDocument } from "../../xml/index"
import type { DocxMediaStore } from "../edit/context"
import type { NewList } from "../edit/formats"
import { LIST_LEVELS, choiceKind, listLevel, type ListDefinition } from "../edit/listLibrary"
import type { Numbering, NumberingInstance } from "../numbering/index"
import { sniffImage } from "../objects/images"
import { partReader } from "../model/reader"
import { Ns } from "../model/namespaces"
import { Names } from "./markup"
import { pendingMediaRelationship } from "../pendingMedia"
import { W_NAMESPACE } from "./story"

const VML_NAMESPACE = "urn:schemas-microsoft-com:vml"
const OFFICE_NAMESPACE = "urn:schemas-microsoft-com:office:office"
const RELATIONSHIPS_NAMESPACE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
// A picture bullet's height as Word writes one (its layout scales it to the text).
const BULLET_POINTS = 9

// The w:numPicBullet ids of new lists' picture bullets, one per picture, numbered after the document's.
class BulletPictures {
	readonly ids = new Map<number, number>()
	private next: number

	constructor(next: number) {
		this.next = next
	}

	id(handle: number): number {
		let id = this.ids.get(handle)

		if (id === undefined) {
			id = this.next++
			this.ids.set(handle, id)
		}

		return id
	}
}

// Where a new picture bullet's picture comes from: the editor's media (for its proportions) and the
// relationship id numbering.xml names it by.
export interface NumberingPictures {
	readonly media: DocxMediaStore | undefined
	relationship(handle: number): string
}

// Pictures as the layout of edits names them, before a save.
export function pendingPictures(media: DocxMediaStore | undefined): NumberingPictures {
	return { media, relationship: pendingMediaRelationship }
}

const PENDING_PICTURES = pendingPictures(undefined)

// A picture bullet's w:numPicBullet: a VML picture, as Word writes one (o:bullet).
function pictureBulletXml(names: Names, id: number, handle: number, pictures: NumberingPictures): string {
	const bytes = pictures.media?.bytes(handle)
	const image = bytes === undefined ? undefined : sniffImage(bytes)
	const aspect =
		image === undefined || typeof image === "string" || image.width <= 0 || image.height <= 0
			? 1
			: Math.min(Math.max(image.width / image.dpiX / (image.height / image.dpiY), 0.05), 20)
	const width = Math.round(BULLET_POINTS * aspect * 100) / 100

	return (
		`<${names.el("numPicBullet")} ${names.attr("numPicBulletId")}="${String(id)}"><${names.el("pict")}>` +
		`<v:shape xmlns:v="${VML_NAMESPACE}" xmlns:o="${OFFICE_NAMESPACE}" style="width:${String(width)}pt;height:${String(BULLET_POINTS)}pt" o:bullet="t">` +
		`<v:imagedata xmlns:r="${RELATIONSHIPS_NAMESPACE}" r:id="${escapeAttribute(pictures.relationship(handle))}" o:title=""/></v:shape>` +
		`</${names.el("pict")}></${names.el("numPicBullet")}>`
	)
}

// Level `level` of a definition as a w:lvl writes it.
function levelXml(names: Names, list: ListDefinition, level: number, pictures?: BulletPictures): string {
	const lvl = listLevel(list, level)
	const picture = lvl.picture === undefined || pictures === undefined ? "" : names.val("lvlPicBulletId", String(pictures.id(lvl.picture)))
	const indent = `<${names.el("pPr")}>${names.empty("ind", [
		["left", String(lvl.left)],
		["hanging", String(lvl.hanging)]
	])}</${names.el("pPr")}>`
	const font =
		lvl.font === undefined
			? ""
			: `<${names.el("rPr")}>${names.empty("rFonts", [
					["ascii", lvl.font],
					["hAnsi", lvl.font],
					["hint", "default"]
				])}</${names.el("rPr")}>`

	return (
		`<${names.el("lvl")} ${names.attr("ilvl")}="${level}">${names.val("start", String(lvl.start))}${names.val("numFmt", lvl.format)}` +
		`${names.val("lvlText", lvl.text)}${picture}${names.val("lvlJc", lvl.jc)}${indent}${font}</${names.el("lvl")}>`
	)
}

// A new list's nine-level definition (hybridMultilevel, as Word writes its own): Word's default bulleted or
// numbered list, the first level AutoFormat took from a typed number, a library format or a user's definition
// (listLevel).
export function abstractNumbering(names: Names, id: number, list: ListDefinition, pictures?: BulletPictures): string {
	let levels = ""

	for (let level = 0; level < LIST_LEVELS; level++) levels += levelXml(names, list, level, pictures)

	return `<${names.el("abstractNum")} ${names.attr("abstractNumId")}="${id}">${names.val("multiLevelType", "hybridMultilevel")}${levels}</${names.el("abstractNum")}>`
}

// `overrides`: the w:lvlOverride elements (§17.9.8).
export function numberingInstance(names: Names, numId: number, abstractId: number, overrides = ""): string {
	return `<${names.el("num")} ${names.attr("numId")}="${numId}">${names.val("abstractNumId", String(abstractId))}${overrides}</${names.el("num")}>`
}

// The w:lvlOverride elements of a new list's w:num. On a w:num of the document (`base`, its element in
// `document`) it keeps that w:num's level definitions; its start overrides only when the list does not restart
// (it then numbers as the base does). A level format the list set replaces the level definition there.
function levelOverrides(
	names: Names,
	list: NewList,
	base: NumberingInstance | undefined,
	document: XmlDocument | undefined,
	reader: ReturnType<typeof partReader> | undefined,
	baseNode: number,
	pictures: BulletPictures
): string {
	const baseLevels = new Map<number, string>()

	if (base !== undefined && document !== undefined && reader !== undefined && baseNode >= 0) {
		for (let child = document.firstChildElement(baseNode); child >= 0; child = document.nextSiblingElement(child)) {
			if (reader.group(child) !== Ns.W || document.localName(child) !== "lvlOverride") continue

			const ilvl = rawId(reader.attr(child, Ns.W, "ilvl"))

			for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
				if (reader.group(inner) === Ns.W && document.localName(inner) === "lvl" && ilvl >= 0 && ilvl < LIST_LEVELS)
					baseLevels.set(ilvl, decodeUtf8(document.raw(inner)))
			}
		}
	}

	let out = ""

	for (let level = 0; level < LIST_LEVELS; level++) {
		const start =
			list.start !== undefined ? (list.start.level === level ? list.start.value : undefined) : base?.overrides.get(level)?.start
		const own = list.levels?.find(choice => choice.level === level)
		const definition =
			own !== undefined ? levelXml(names, { kind: choiceKind(own), library: own }, level, pictures) : baseLevels.get(level)

		if (start === undefined && definition === undefined) continue

		out +=
			`<${names.el("lvlOverride")} ${names.attr("ilvl")}="${level}">` +
			`${start === undefined ? "" : names.val("startOverride", String(start))}${definition ?? ""}</${names.el("lvlOverride")}>`
	}

	return out
}

export const NUMBERING_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"

export interface NumberingWrite {
	// The file's w:numId for each new list.
	readonly numIds: ReadonlyMap<number, number>
	// numbering.xml with the definitions added (null when nothing was added).
	bytes(): Uint8Array | null
}

// New lists as w:num (and w:abstractNum where no existing definition is reused): picture bullets go after the
// last existing one (first in the part), abstract definitions after the last existing one, instances after the
// last instance, as CT_Numbering orders them. Without a numbering part, a new one holds them.
export function planNumbering(
	document: XmlDocument | undefined,
	numbering: Numbering | undefined,
	lists: ReadonlyMap<number, NewList>,
	pictureSource: NumberingPictures = PENDING_PICTURES
): NumberingWrite {
	const numIds = new Map<number, number>()

	if (lists.size === 0) return { numIds, bytes: () => null }

	let maxNum = 0
	let maxAbstract = -1
	let maxPicture = -1

	for (const id of numbering?.instances.keys() ?? []) maxNum = Math.max(maxNum, id)
	for (const id of numbering?.abstracts.keys() ?? []) maxAbstract = Math.max(maxAbstract, id)
	for (const id of numbering?.pictureBullets.keys() ?? []) maxPicture = Math.max(maxPicture, id)

	const reader = document === undefined ? undefined : partReader(document)
	const root = document?.documentElement() ?? -1

	// The model skips definitions it cannot read; their ids are taken all the same.
	const numNodes = new Map<number, number>()

	if (document !== undefined && reader !== undefined) {
		for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
			if (reader.group(child) !== Ns.W) continue

			const local = document.localName(child)

			if (local === "num") {
				const id = rawId(reader.attr(child, Ns.W, "numId"))

				maxNum = Math.max(maxNum, id)

				if (!numNodes.has(id)) numNodes.set(id, child)
			} else if (local === "abstractNum") {
				maxAbstract = Math.max(maxAbstract, rawId(reader.attr(child, Ns.W, "abstractNumId")))
			} else if (local === "numPicBullet") {
				maxPicture = Math.max(maxPicture, rawId(reader.attr(child, Ns.W, "numPicBulletId")))
			}
		}
	}

	const pictures = new BulletPictures(maxPicture + 1)

	const names = new Names(reader === undefined ? "w" : (reader.namespaces.prefixFor(root, W_NAMESPACE) ?? ""), "")
	let abstracts = ""
	let instances = ""

	// The definition each new list numbers on. Lists are made in order (ids -1, -2...): a base before the lists on it.
	const abstractOf = new Map<number, number>()

	for (const [id, list] of [...lists].sort(([a], [b]) => b - a)) {
		const numId = ++maxNum
		const basedOn = list.basedOn
		const base = basedOn !== null && basedOn > 0 ? numbering?.instances.get(basedOn) : undefined
		let abstractId = base?.abstractId ?? (basedOn !== null && basedOn < 0 ? abstractOf.get(basedOn) : undefined)

		numIds.set(id, numId)

		if (abstractId === undefined) {
			// A base no longer there: the list's own definition (it carries its base's), shared by the lists on it.
			abstractId = ++maxAbstract
			abstracts += abstractNumbering(names, abstractId, list, pictures)

			if (basedOn !== null && basedOn < 0) abstractOf.set(basedOn, abstractId)
		}

		abstractOf.set(id, abstractId)
		instances += numberingInstance(
			names,
			numId,
			abstractId,
			levelOverrides(names, list, base, document, reader, basedOn === null ? -1 : (numNodes.get(basedOn) ?? -1), pictures)
		)
	}

	return {
		numIds,
		bytes(): Uint8Array {
			let bullets = ""

			for (const [handle, id] of pictures.ids) bullets += pictureBulletXml(names, id, handle, pictureSource)

			if (document === undefined || reader === undefined) {
				return encodeUtf8(
					`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:numbering xmlns:w="${W_NAMESPACE}">${bullets}${abstracts}${instances}</w:numbering>`
				)
			}

			const editor = new XmlEditor(document)
			let lastPicture = -1
			let lastAbstract = -1
			let lastNum = -1
			let firstAfter = -1

			for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
				if (reader.group(child) !== Ns.W) continue

				const local = document.localName(child)

				if (local === "numPicBullet") lastPicture = child
				else if (local === "abstractNum") lastAbstract = child
				else if (local === "num") lastNum = child
				else if (local === "numIdMacAtCleanup" && firstAfter < 0) firstAfter = child
			}

			// Picture bullets first (inserts before one node keep their order: these go ahead of the rest).
			if (bullets !== "") {
				const first = document.firstChildElement(root)

				if (lastPicture >= 0) editor.insertAfter(lastPicture, bullets)
				else if (first >= 0) editor.insertBefore(first, bullets)
				else editor.append(root, bullets)
			}

			if (abstracts !== "") {
				if (lastAbstract >= 0) editor.insertAfter(lastAbstract, abstracts)
				else if (lastNum >= 0) editor.insertBefore(firstNum(document, reader, root), abstracts)
				else if (firstAfter >= 0) editor.insertBefore(firstAfter, abstracts)
				else editor.append(root, abstracts)
			}

			if (lastNum >= 0) editor.insertAfter(lastNum, instances)
			else if (firstAfter >= 0) editor.insertBefore(firstAfter, instances)
			else editor.append(root, instances)

			return editor.serialize()
		}
	}
}

function firstNum(document: XmlDocument, reader: ReturnType<typeof partReader>, root: number): number {
	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) === Ns.W && document.localName(child) === "num") return child
	}

	return -1
}

function rawId(value: string | undefined): number {
	const id = Number.parseInt(value ?? "", 10)

	return Number.isFinite(id) ? id : -1
}
