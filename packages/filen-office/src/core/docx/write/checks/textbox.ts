import type { SliceClock } from "../../../opc/index"
import { NodeKind, decodeUtf8, encodeUtf8, parseXml, XmlError, type XmlDocument } from "../../../xml/index"
import type { StoryPart } from "../../model/index"
import { partReader, type PartReader } from "../../model/reader"
import { Ns } from "../../model/namespaces"
import { canonicalElement } from "../canonical"
import { DocxVerifyError } from "../failure"
import type { CheckInput, CheckedPart, DocxCheck } from "./index"

// Text boxes and mc:AlternateContent. A save never leaves an mc:AlternateContent without the mc:Fallback its
// source had ([MS-ODRAWXML] 2.2.7: Word's drawing extensions have one mc:Choice and one mc:Fallback; a reader
// that does not understand the choice would lose the content), and a text box the save rewrote reads the same
// in every branch it was written into.

function isMc(reader: PartReader, node: number, local: string): boolean {
	const document = reader.document

	return document.kinds[node] === NodeKind.Element && document.localName(node) === local && reader.group(node) === Ns.MC
}

function fallbackless(reader: PartReader, node: number): boolean {
	const document = reader.document

	if (!isMc(reader, node, "AlternateContent")) return false

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (isMc(reader, child, "Fallback")) return false

	return true
}

// Name ids whose local part is AlternateContent (names are interned: a few), so elements are compared by id.
function alternateContentNames(document: XmlDocument): Uint8Array {
	const names = new Uint8Array(document.names.length)

	document.names.forEach((name, id) => {
		if (name === "AlternateContent" || name.endsWith(":AlternateContent")) names[id] = 1
	})

	return names
}

// Pushes the byte offsets of the mc:AlternateContent elements without a fallback among nodes [from, to). A
// plain loop, so that it stays optimised whether or not its caller slices.
function pushFallbackless(reader: PartReader, names: Uint8Array, from: number, to: number, into: number[]): void {
	const document = reader.document
	const ids = document.nameIds

	for (let node = from; node < to; node++) if (names[ids[node] ?? -1] === 1 && fallbackless(reader, node)) into.push(document.start(node))
}

// Byte offsets of the source's mc:AlternateContent elements without a fallback, ascending (read once).
const sourceFallbackless = new WeakMap<XmlDocument, Int32Array>()

// Nodes looked at between looks at the clock.
const NODE_STEP = 8192

// Read in slices of `clock` the first time (a whole source part is long).
async function fallbacklessOffsets(reader: PartReader, clock: SliceClock | undefined): Promise<Int32Array> {
	const document = reader.document
	let found = sourceFallbackless.get(document)

	if (found === undefined) {
		const offsets: number[] = []
		const names = alternateContentNames(document)

		for (let from = 0; from < document.count; from += NODE_STEP) {
			pushFallbackless(reader, names, from, Math.min(document.count, from + NODE_STEP), offsets)

			if (clock?.due === true) await clock.pause()
		}

		found = Int32Array.from(offsets)
		sourceFallbackless.set(document, found)
	}

	return found
}

// How many of `offsets` lie in [from, to).
function countIn(offsets: Int32Array, from: number, to: number): number {
	const lower = (value: number): number => {
		let low = 0
		let high = offsets.length

		while (low < high) {
			const middle = (low + high) >> 1

			if ((offsets[middle] ?? 0) < value) low = middle + 1
			else high = middle
		}

		return low
	}

	return lower(to) - lower(from)
}

function countWritten(reader: PartReader): number {
	const offsets: number[] = []

	pushFallbackless(reader, alternateContentNames(reader.document), 0, reader.document.count, offsets)

	return offsets.length
}

async function checkFallbacks(input: CheckInput, checked: CheckedPart, part: StoryPart, written: PartReader): Promise<void> {
	const source = await fallbacklessOffsets(part.reader, input.clock)
	let allowed: number

	if (checked.skeleton) {
		// The rewritten stories: their new markup is the skeleton; their copies are source bytes.
		allowed = 0

		for (const story of input.changes.stories) {
			if (story.part !== part) continue

			const container = part.node(story.session.story.story.item)
			const from = story.range?.from ?? part.document.start(container)
			const to = story.range?.to ?? part.document.end(container)
			const trusted = story.output.trusted

			allowed += countIn(source, from, to)

			for (let k = 0; k < trusted.length; k += 4) allowed -= countIn(source, trusted[k + 2] ?? 0, trusted[k + 3] ?? 0)
		}
	} else {
		// A part the save creates as a copy of another holds that one's markup.
		allowed = source.length
	}

	if (countWritten(written) > allowed)
		throw new DocxVerifyError("content", `${checked.name}: an mc:AlternateContent lost its mc:Fallback`)
}

// A rewritten text box's markup parsed inside its part's root (which binds its prefixes): its canonical form
// and its text.
function parsedBox(part: StoryPart, bytes: Uint8Array): Box | undefined {
	const document = part.document
	const root = document.documentElement()
	const open = decodeUtf8(document.bytes, document.start(root), document.openEnd(root))
	const close = encodeUtf8(`</${document.name(root)}>`)
	const head = encodeUtf8(document.isSelfClosing(root) ? `${open.replace(/\s*\/>$/, "")}>` : open)
	const wrapped = new Uint8Array(head.length + bytes.length + close.length)

	wrapped.set(head, 0)
	wrapped.set(bytes, head.length)
	wrapped.set(close, head.length + bytes.length)

	try {
		const parsed = parseXml(wrapped)
		const box = parsed.firstChildElement(parsed.documentElement())

		return box < 0 ? undefined : { canonical: canonicalElement(parsed, box), text: parsed.textContent(box) }
	} catch (error) {
		if (error instanceof XmlError) return undefined

		throw error
	}
}

interface Box {
	readonly canonical: string
	readonly text: string
}

// The text boxes (w:txbxContent not inside another) of each branch of an mc:AlternateContent.
function branchBoxes(reader: PartReader, alternate: number): Box[][] {
	const document = reader.document
	const out: Box[][] = []

	for (let branch = document.firstChildElement(alternate); branch >= 0; branch = document.nextSiblingElement(branch)) {
		if (reader.group(branch) !== Ns.MC) continue

		const boxes: Box[] = []
		const end = document.end(branch)

		for (let node = branch + 1; node < document.count && document.start(node) < end; node++) {
			if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "txbxContent" || reader.group(node) !== Ns.W)
				continue

			boxes.push({ canonical: canonicalElement(document, node), text: document.textContent(node) })

			const close = document.end(node)

			while (node + 1 < document.count && document.start(node + 1) < close) node++
		}

		out.push(boxes)
	}

	return out
}

// A text box of an mc:AlternateContent: its version in each branch.
interface Versions {
	readonly versions: readonly Box[]
	// Whether every branch holds one, all with the same text.
	readonly alike: boolean
}

function* textboxVersions(reader: PartReader): Generator<Versions> {
	for (let node = 0; node < reader.document.count; node++) {
		if (!isMc(reader, node, "AlternateContent")) continue

		// A branch with no text box at all (a picture of the shape) holds no copy of the text.
		const branches = branchBoxes(reader, node).filter(boxes => boxes.length > 0)
		const width = Math.max(0, ...branches.map(boxes => boxes.length))

		for (let k = 0; k < width; k++) {
			const versions = branches.flatMap(boxes => boxes[k] ?? [])

			yield { versions, alike: versions.length === branches.length && versions.every(version => version.text === versions[0]?.text) }
		}
	}
}

// What a text box is known by: its versions' canonical forms together.
function together(versions: readonly Box[]): string {
	return versions.map(version => version.canonical).join("\0")
}

// Each text box the save rewrote stands in every branch it was written into, as written there, and reads the
// same text in each. Text boxes can read alike, in every branch or only in the fallback (whose copies have no
// paragraph ids), one the save did not rewrite among them (its branches may differ, when the source's did): one is
// known by its versions in all branches together.
function checkTextboxes(input: CheckInput, checked: CheckedPart, part: StoryPart, reader: PartReader): void {
	const written = (input.changes.textboxes ?? []).filter(textbox => textbox.part === part)

	if (written.length === 0) return

	// Canonical forms of the versions of any of them.
	const forms = new Set<string>()
	// A text box's versions together -> how many text boxes the part must hold with them, and holds.
	const expected = new Map<string, number>()
	const found = new Map<string, number>()

	for (const textbox of written) {
		const versions = textbox.splices.map(splice => {
			const box = parsedBox(part, splice.bytes)

			if (box === undefined) throw new DocxVerifyError("malformedPart", `${checked.name}: a rewritten text box does not parse`)

			forms.add(box.canonical)

			return box
		})

		if (textbox.used > 0 && versions.length > 1) expected.set(together(versions), (expected.get(together(versions)) ?? 0) + 1)
	}

	// The source's text boxes whose branches differ, read only once one of the output's does.
	let unlike: Set<string> | undefined

	for (const { versions, alike } of textboxVersions(reader)) {
		if (!versions.some(version => forms.has(version.canonical))) continue

		const key = together(versions)

		if (alike) {
			found.set(key, (found.get(key) ?? 0) + 1)

			continue
		}

		unlike ??= new Set([...textboxVersions(part.reader)].flatMap(box => (box.alike ? [] : [together(box.versions)])))

		if (!unlike.has(key))
			throw new DocxVerifyError("content", `${checked.name}: a rewritten text box reads differently in its mc:Fallback`)
	}

	for (const [key, count] of expected) {
		if ((found.get(key) ?? 0) < count)
			throw new DocxVerifyError("content", `${checked.name}: a rewritten text box is missing from a branch`)
	}
}

export const textboxChecks: readonly DocxCheck[] = [
	{
		async part(input, checked) {
			const part = checked.part

			if (part === undefined) return

			const reader = partReader(checked.document)

			await checkFallbacks(input, checked, part, reader)
			checkTextboxes(input, checked, part, reader)
		}
	}
]
