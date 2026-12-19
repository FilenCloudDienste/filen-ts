import { le16, les16 } from "./bytes"
import type { DocFont } from "./fonts"
import { type DocLevel, type DocListDef, type DocListInstance, type DocLists, ListNumberer, NFC_BULLET, NFC_DECIMAL } from "./lists"
import type { DocParagraph, DocSection, DocStory, DocStoryKind } from "./model"
import type { DocPara } from "./props"
import { decode8 } from "./word6"

// Word 6/95 autonumbering as lists. A paragraph's sprmPNLvlAnm says how it is numbered: 1–9 an outline level, 10 a
// numbered and 11 a bulleted paragraph, 12 a paused one; its ANLD gives the format. As in LibreOffice's Word 6
// import: consecutive numbered or bulleted paragraphs share one list (a paragraph without numbering ends it, a paused
// one does not); outline levels count on through their story, one level format per level, from the first ANLD of that
// level. A list level whose ANLD font is a symbol font is a bullet.

const NLVL_NUMBERED = 10
const NLVL_BULLETED = 11
const NLVL_PAUSED = 12
// Word 6 nfc 0–5 are MSONFC 0–5 ([MS-OSHARED] §2.2.1.3); others read as decimal.
const MAX_NFC = 5
const SYMBOL_CHARSET = 2
const NO_STYLES: readonly number[] = Array.from({ length: 9 }, () => 0x0fff)
const LSID_BASE = 0x57360000

// ANLD80 (§2.9.7) offsets.
const ANLD_BEFORE = 1
const ANLD_AFTER = 2
const ANLD_BITS1 = 3
const ANLD_BITS2 = 4
const ANLD_KUL_ICO = 5
const ANLD_FTC = 6
const ANLD_HPS = 8
const ANLD_START = 10
const ANLD_TEXT = 20

function chpxOf(anld: Uint8Array): Uint8Array {
	const bits1 = anld[ANLD_BITS1] ?? 0
	const bits2 = anld[ANLD_BITS2] ?? 0
	const out: number[] = []
	const toggle = (set: boolean, sprm: number, on: boolean): void => {
		if (set) out.push(sprm & 0xff, sprm >> 8, on ? 1 : 0)
	}
	const ftc = le16(anld, ANLD_FTC)
	const hps = le16(anld, ANLD_HPS)
	const kulIco = anld[ANLD_KUL_ICO] ?? 0

	toggle((bits1 & 0x10) !== 0, 0x0835, (bits2 & 0x08) !== 0)
	toggle((bits1 & 0x20) !== 0, 0x0836, (bits2 & 0x10) !== 0)
	toggle((bits1 & 0x40) !== 0, 0x083a, (bits2 & 0x20) !== 0)
	toggle((bits1 & 0x80) !== 0, 0x083b, (bits2 & 0x40) !== 0)
	toggle((bits2 & 0x01) !== 0, 0x0837, (bits2 & 0x80) !== 0)

	if ((bits2 & 0x02) !== 0) out.push(0x3e, 0x2a, kulIco & 7)
	if (kulIco >> 3 !== 0) out.push(0x42, 0x2a, kulIco >> 3)

	// 0xFFFF: no font of its own.
	if (ftc !== 0xffff) for (const sprm of [0x4a4f, 0x4a50, 0x4a51]) out.push(sprm & 0xff, sprm >> 8, ftc & 0xff, ftc >> 8)

	if (hps !== 0) out.push(0x43, 0x4a, hps & 0xff, hps >> 8)

	return Uint8Array.from(out)
}

type Kind = "numbered" | "bulleted" | "outline"

// The level an ANLD80 describes at list level `ilvl`; with fPrev it shows every level up to its own.
function levelOf(anld: Uint8Array | undefined, ilvl: number, kind: Kind, fonts: readonly DocFont[], codepage: number): DocLevel {
	const base = {
		jc: 0,
		legal: false,
		noRestart: false,
		restartLimit: 0,
		tentative: false,
		follow: 0,
		indentSaved: undefined,
		papx: new Uint8Array(0)
	}

	if (anld === undefined) {
		return kind === "bulleted"
			? { ...base, start: 1, nfc: NFC_BULLET, text: "\u2022", placeholders: [], chpx: new Uint8Array(0) }
			: { ...base, start: 1, nfc: NFC_DECIMAL, text: `${String.fromCharCode(ilvl)}.`, placeholders: [0], chpx: new Uint8Array(0) }
	}

	const before = Math.min(32, anld[ANLD_BEFORE] ?? 0)
	const after = Math.min(32 - before, anld[ANLD_AFTER] ?? 0)
	const bytes = Uint8Array.from({ length: before + after }, (_, k) => anld[ANLD_TEXT + 2 * k] ?? 0)
	const symbol = fonts[le16(anld, ANLD_FTC)]?.charset === SYMBOL_CHARSET
	const text = symbol
		? Array.from(bytes, byte => String.fromCharCode(byte >= 0x20 ? 0xf000 + byte : byte)).join("")
		: decode8(bytes, 0, bytes.length, codepage)
	const bits1 = anld[ANLD_BITS1] ?? 0
	const shared = { ...base, jc: bits1 & 3, start: Math.max(0, les16(anld, ANLD_START)), chpx: chpxOf(anld) }

	if (kind !== "outline" && (symbol || kind === "bulleted"))
		return { ...shared, nfc: NFC_BULLET, text: text.charAt(0) || "\u2022", placeholders: [] }

	const nfc = anld[0] ?? 0

	// An outline level showing the levels above its own (fPrev) shows them dot-separated, without its texts.
	if (kind === "outline" && (bits1 & 0x04) !== 0) {
		const placeholders = Array.from({ length: ilvl + 1 }, (_, level) => 2 * level)

		return {
			...shared,
			nfc: nfc <= MAX_NFC ? nfc : NFC_DECIMAL,
			text: placeholders.map(at => String.fromCharCode(at / 2)).join("."),
			placeholders
		}
	}

	return {
		...shared,
		nfc: nfc <= MAX_NFC ? nfc : NFC_DECIMAL,
		text: text.slice(0, before) + String.fromCharCode(ilvl) + text.slice(before),
		placeholders: [before]
	}
}

// ANLV80 (16 bytes) and the characters of OLST80 level `ilvl` (§2.9.165) as an ANLD80: each level's texts follow the
// texts of the levels before it in rgxch.
function olstLevel(olst: Uint8Array, ilvl: number): Uint8Array {
	const anld = new Uint8Array(84)
	let offset = 0

	for (let level = 0; level < ilvl; level++) offset += (olst[16 * level + ANLD_BEFORE] ?? 0) + (olst[16 * level + ANLD_AFTER] ?? 0)

	anld.set(olst.subarray(16 * ilvl, 16 * ilvl + 16))

	for (let k = 0; k < 32 && offset + k < 32; k++) {
		anld[ANLD_TEXT + 2 * k] = olst[OLST_TEXT + 2 * (offset + k)] ?? 0
		anld[ANLD_TEXT + 2 * k + 1] = olst[OLST_TEXT + 2 * (offset + k) + 1] ?? 0
	}

	return anld
}

const OLST_TEXT = 148

function storyAt(stories: readonly DocStory[], cp: number): DocStoryKind {
	for (const story of stories) if (cp >= story.start && cp < story.end) return story.kind

	return "main"
}

export interface Word6Numbering {
	readonly lists: DocLists
	readonly paragraphs: DocParagraph[]
}

// Lists for the autonumbered paragraphs of a Word 6/95 document, and the paragraphs with their list (ilfo, ilvl) and
// label; undefined when no paragraph is autonumbered. An outline takes its levels from the OLST of the section its
// first paragraph is in, else level by level from the paragraphs' ANLDs (as LibreOffice reads them).
export function word6Numbering(
	paragraphs: readonly DocParagraph[],
	stories: readonly DocStory[],
	sections: readonly Pick<DocSection, "start" | "end" | "props">[],
	fonts: readonly DocFont[],
	codepage: number
): Word6Numbering | undefined {
	const lists: DocListDef[] = []
	const instances: DocListInstance[] = []
	const assigned = new Map<number, readonly [ilfo: number, ilvl: number]>()
	const outlines = new Map<DocStoryKind, { readonly ilfo: number; readonly levels: DocLevel[]; readonly given: boolean[] }>()
	let run: { readonly ilfo: number; readonly story: DocStoryKind; readonly bullet: boolean } | undefined

	const add = (levels: DocLevel[], simple: boolean): number => {
		const lsid = LSID_BASE + lists.length

		lists.push({ lsid, tplc: 0, simple, hybrid: false, autoNumber: false, styles: NO_STYLES, levels })
		instances.push({ lsid, overrides: [] })

		return instances.length
	}

	paragraphs.forEach((paragraph, index) => {
		const { nLvlAnm, anld, ilfo } = paragraph.props
		const story = storyAt(stories, paragraph.start)

		if (run !== undefined && run.story !== story) run = undefined

		if (ilfo > 0 || paragraph.ending === "row") return

		if (nLvlAnm === NLVL_NUMBERED || nLvlAnm === NLVL_BULLETED) {
			const bullet = nLvlAnm === NLVL_BULLETED

			if (run?.bullet !== bullet)
				run = { ilfo: add([levelOf(anld, 0, bullet ? "bulleted" : "numbered", fonts, codepage)], true), story, bullet }

			assigned.set(index, [run.ilfo, 0])
		} else if (nLvlAnm >= 1 && nLvlAnm <= 9) {
			let outline = outlines.get(story)
			const ilvl = nLvlAnm - 1

			// Numbering stops at an outline paragraph; the outline goes on.
			run = undefined

			if (outline === undefined) {
				const olst =
					story === "main"
						? sections.find(section => paragraph.start >= section.start && paragraph.start < section.end)?.props.olst
						: undefined
				const levels = Array.from({ length: 9 }, (_, level) =>
					levelOf(olst === undefined ? undefined : olstLevel(olst, level), level, "outline", fonts, codepage)
				)

				outline = { ilfo: add(levels, false), levels, given: levels.map(() => olst !== undefined) }
				outlines.set(story, outline)
			}

			if (outline.given[ilvl] !== true && anld !== undefined) {
				outline.levels[ilvl] = levelOf(anld, ilvl, "outline", fonts, codepage)
				outline.given[ilvl] = true
			}

			assigned.set(index, [outline.ilfo, ilvl])
		} else if (nLvlAnm !== NLVL_PAUSED) {
			run = undefined
		}
	})

	if (assigned.size === 0) return undefined

	const docLists: DocLists = { lists, instances }
	const numberers = new Map<DocStoryKind, ListNumberer>()
	const variants = new Map<DocPara, Map<string, DocPara>>()

	const out = paragraphs.map((paragraph, index) => {
		const target = assigned.get(index)

		if (target === undefined) return paragraph

		const [ilfo, ilvl] = target
		const story = storyAt(stories, paragraph.start)
		let numberer = numberers.get(story)

		if (numberer === undefined) {
			numberer = new ListNumberer(docLists)
			numberers.set(story, numberer)
		}

		let byList = variants.get(paragraph.props)

		if (byList === undefined) {
			byList = new Map()
			variants.set(paragraph.props, byList)
		}

		const key = `${ilfo}:${ilvl}`
		let props = byList.get(key)

		if (props === undefined) {
			props = { ...paragraph.props, ilfo, ilvl }
			byList.set(key, props)
		}

		return { ...paragraph, props, list: numberer.next(ilfo, ilvl) }
	})

	return { lists: docLists, paragraphs: out }
}
