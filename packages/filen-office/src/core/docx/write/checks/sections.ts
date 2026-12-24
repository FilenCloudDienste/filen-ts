import { NodeKind, decodeUtf8, type XmlDocument } from "../../../xml/index"
import type { StoryPart } from "../../model/index"
import { Ns } from "../../model/namespaces"
import { partReader, type PartReader } from "../../model/reader"
import { DocxVerifyError } from "../failure"
import { ownedByCopy } from "../newStory"
import { joinBytes, type ContentTypes, type Relationship, type Relationships } from "../../../opc/index"
import type { CheckInput, CheckedPart, DocxCheck } from "./index"
import { stampInSource } from "./revisions"
import { sameBytes } from "../bytes"
import { PAGE_MAX_TWIPS as MAX_PAGE } from "../../styles/resolve"

// The section properties a save wrote (new or spliced w:sectPr; the source's, copied or written again as they
// were, are not looked at again): each header and footer reference resolves to a part of its content type that the package has, a
// section refers to at most one of each type, page size and margins leave room for text, columns fit in it,
// line numbering counts from no negative value, and a recorded change has an author and holds no references.
// References, pages, columns, line numbers and authors as wrong as the source has them are let through.
// A header or footer part the save creates as a copy of another (stories/clone.ts) relates what it holds as
// the original does: each relationship it keeps, by id, of the same type to the same target, or for a part a
// copy owns (a chart, an embedded object: write/newStory.ts ownedByCopy) to a part the save added holding the
// same bytes of the same content type, whose own relationships read so in turn.

const WML = "application/vnd.openxmlformats-officedocument.wordprocessingml"
const CONTENT_TYPES: Readonly<Record<string, string>> = { headerReference: `${WML}.header+xml`, footerReference: `${WML}.footer+xml` }

function fail(reason: Fault[0], message: string): never {
	throw new DocxVerifyError(reason, message)
}

function children(document: XmlDocument, reader: PartReader, node: number, local: string): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (reader.is(child, Ns.W, local)) out.push(child)

	return out
}

// Every one of the rules above (bar references) a section's properties break, as text with the numbers breaking
// it: what gate 2 refuses and what a command must not make, unless the source has the very same (keptFaults).
export function sectionFaults(reader: PartReader, node: number): string[] {
	const document = reader.document
	const faults: string[] = []
	// ST_DecimalNumber.
	const count = (holder: number, local: string, fallback: number): number => {
		const value = reader.attr(holder, Ns.W, local)

		if (value === undefined) return fallback

		return /^-?\d{1,10}$/.test(value) ? Number(value) : Number.NaN
	}
	// A length as the model reads it (decimal fractions and units too); one that does not read is NaN, a fault.
	const twips = (holder: number | undefined, local: string, fallback: number): number =>
		holder === undefined || !reader.has(holder, Ns.W, local) ? fallback : reader.measure(holder, Ns.W, local, 20, Number.NaN)
	const size = children(document, reader, node, "pgSz")[0]
	const width = twips(size, "w", 12240)
	const height = twips(size, "h", 15840)

	if (!(width > 0 && height > 0 && width <= MAX_PAGE && height <= MAX_PAGE)) faults.push(`A section's page is ${width} x ${height} twips`)

	const margins = children(document, reader, node, "pgMar")[0]
	const text = width - twips(margins, "left", 1440) - twips(margins, "right", 1440) - twips(margins, "gutter", 0)
	const tall = height - Math.abs(twips(margins, "top", 1440)) - Math.abs(twips(margins, "bottom", 1440))

	if (!(text > 0 && tall > 0)) faults.push(`A section's margins leave no room for text (${text} x ${tall} twips)`)

	for (const columns of children(document, reader, node, "cols")) {
		const num = count(columns, "num", 1)
		const space = twips(columns, "space", 720)
		const own = children(document, reader, columns, "col")
		const equal = reader.attr(columns, Ns.W, "equalWidth")

		if (!(num >= 1 && num <= 45)) faults.push(`A section has ${num} columns`)

		// Unequal columns (w:equalWidth off, ECMA-376 17.6.4) are as wide as their w:col say, spaced as they say.
		if (own.length > 0 && (equal === "0" || equal === "false" || equal === "off")) {
			let total = 0

			for (let k = 0; k < own.length; k++) {
				const column = own[k] as number
				const wide = twips(column, "w", 0)

				if (!(wide > 0)) faults.push(`A section has a column ${wide} twips wide`)

				total += wide + (k < own.length - 1 ? twips(column, "space", 0) : 0)
			}

			if (!(total <= text)) faults.push(`Columns ${total} twips wide do not fit a ${text} twips wide text`)
		} else if (!((num - 1) * space < text)) {
			faults.push(`${num} columns ${space} twips apart do not fit a ${text} twips wide text`)
		}
	}

	for (const lines of children(document, reader, node, "lnNumType")) {
		// ST_DecimalNumber; what a command writes Word bounds further (MS-OI29500 2.1.215), files have 0 (LibreOffice).
		const by = count(lines, "countBy", 0)
		const start = count(lines, "start", 0)

		if (!(by >= 0 && start >= 0)) faults.push(`A section numbers lines from a negative value (by ${by} from ${start})`)
	}

	return faults
}

// The faults an edit of source section properties `node` may keep: theirs, and those of the properties a change
// recorded in them holds (rejecting it brings them back).
export function keptFaults(reader: PartReader, node: number): string[] {
	const faults = sectionFaults(reader, node)

	for (const change of children(reader.document, reader, node, "sectPrChange"))
		for (const before of children(reader.document, reader, change, "sectPr")) faults.push(...sectionFaults(reader, before))

	return faults
}

interface Resolving {
	readonly types: ContentTypes
	readonly relationships: Relationships
	exists(part: string): boolean
}

type Fault = readonly [reason: "content" | "danglingReference" | "duplicateId", message: string]

// What is wrong with the header and footer references of section properties `node` (`nested`: those a change recorded).
function referenceFaults(from: Resolving, reader: PartReader, node: number, nested: boolean): Fault[] {
	const faults: Fault[] = []
	const seen = new Set<string>()

	for (const local of ["headerReference", "footerReference"] as const)
		for (const reference of children(reader.document, reader, node, local)) {
			if (nested) faults.push(["content", "A recorded section change holds a header or footer reference"])

			const type = reader.attr(reference, Ns.W, "type") ?? "default"
			const key = `${local}:${type}`

			if (seen.has(key)) faults.push(["duplicateId", `A section has two ${type} ${local}s`])

			seen.add(key)

			const id = reader.attr(reference, Ns.R, "id")
			const target = id === undefined ? undefined : from.relationships.byId(id)
			const name = target?.partName

			if (target === undefined || target.external || name === undefined || !from.exists(name))
				faults.push(["danglingReference", `A section's ${local} ${id ?? ""} resolves to no part`])
			else if (from.types.typeOf(name) !== CONTENT_TYPES[local])
				faults.push([
					"danglingReference",
					`A section's ${local} ${id ?? ""} is ${name}, no ${local === "headerReference" ? "header" : "footer"}`
				])
		}

	return faults
}

// `kept`: the faults of the source's sections, read only when one is found.
async function checkSection(
	input: CheckInput,
	part: string,
	reader: PartReader,
	node: number,
	nested: boolean,
	kept: () => Promise<ReadonlySet<string>>
): Promise<void> {
	const document = reader.document
	const from = { types: input.types, relationships: await input.relationshipsOf(part), exists: (name: string) => input.exists(name) }

	for (const [reason, fault] of referenceFaults(from, reader, node, nested)) if (!(await kept()).has(fault)) fail(reason, fault)
	for (const fault of sectionFaults(reader, node)) if (!(await kept()).has(fault)) fail("content", fault)

	for (const change of children(document, reader, node, "sectPrChange")) {
		if ((reader.attr(change, Ns.W, "author") ?? "") === "" && !stampInSource(input, reader, change))
			fail("content", "A recorded section change has no author")

		for (const before of children(document, reader, change, "sectPr")) await checkSection(input, part, reader, before, true, kept)
	}
}

// Whether part `copy` the save added is a copy of the original's part `source` (see above).
async function copiedPart(input: CheckInput, source: string, copy: string, seen: Set<string>): Promise<boolean> {
	const added = input.changes.add.find(change => change.name === copy)

	if (
		added === undefined ||
		input.original.has(copy) ||
		input.types.typeOf(copy) !== (await input.original.opc.contentTypes()).typeOf(source)
	)
		return false
	if (!sameBytes(await joinBytes(added.bytes), await input.original.opc.read(source))) return false
	if (seen.has(copy)) return true

	seen.add(copy)

	return await sameRelationships(input, (await input.original.relationships(source)).all, copy, seen)
}

// Whether part `name` as written relates as `kept` does (see above).
async function sameRelationships(input: CheckInput, kept: readonly Relationship[], name: string, seen: Set<string>): Promise<boolean> {
	const written = await input.relationshipsOf(name)

	for (const relationship of kept) {
		const now = written.byId(relationship.id)

		if (now === undefined || now.type !== relationship.type || now.external !== relationship.external) return false
		if (relationship.external) {
			if (now.target !== relationship.target) return false

			continue
		}

		if (relationship.partName === undefined) {
			if (now.target !== relationship.target) return false

			continue
		}

		const target = now.partName

		if (target === undefined) return false

		// A part the package never held, missing as the original leaves it.
		if (target === relationship.partName && !input.original.has(target)) continue
		if (!input.exists(target)) return false
		if (target === relationship.partName) continue
		if (!ownedByCopy(relationship, input.original) || !(await copiedPart(input, relationship.partName, target, seen))) return false
	}

	return true
}

async function copiedRelationships(input: CheckInput, checked: CheckedPart): Promise<void> {
	const kept = checked.part?.relationships.all ?? []

	if (kept.length === 0 || input.original.has(checked.name)) return

	if (!(await sameRelationships(input, kept, checked.name, new Set())))
		fail("danglingReference", `${checked.name}: a relationship reads otherwise than in the part it was copied from`)
}

async function part(input: CheckInput, checked: CheckedPart): Promise<void> {
	await copiedRelationships(input, checked)

	if (checked.part === undefined || checked.part.name !== input.original.mainPart) return

	const document = checked.document
	const reader = partReader(document)
	const main = checked.part
	let source: Set<string> | undefined
	let faults: Set<string> | undefined
	const kept = async (): Promise<ReadonlySet<string>> => (faults ??= await sourceFaults(input, main))

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element || !reader.is(node, Ns.W, "sectPr")) continue
		// Those inside a recorded change are checked with theirs.
		if (reader.is(document.parent(node), Ns.W, "sectPrChange")) continue

		// A source section's properties written again as they were (a rewritten paragraph keeps its break).
		source ??= sourceSections(input, main)

		if (source.has(decodeUtf8(document.bytes, document.start(node), document.end(node)))) continue

		await checkSection(input, main.name, reader, node, false, kept)
	}
}

// The w:sectPr markup of the source's sections, as the main part has it.
function sourceSections(input: CheckInput, part: StoryPart): Set<string> {
	const out = new Set<string>()
	const document = part.document

	for (const section of input.context.model.sections)
		if (section.document === undefined && section.sectPr >= 0)
			out.add(decodeUtf8(document.bytes, document.start(section.sectPr), document.end(section.sectPr)))

	return out
}

// The faults the source's sections have.
async function sourceFaults(input: CheckInput, part: StoryPart): Promise<Set<string>> {
	const out = new Set<string>()
	const { original } = input
	const from = {
		types: await original.opc.contentTypes(),
		relationships: await original.relationships(part.name),
		exists: (name: string) => original.has(name)
	}

	for (const section of input.context.model.sections) {
		if (section.document !== undefined || section.sectPr < 0) continue

		for (const fault of keptFaults(part.reader, section.sectPr)) out.add(fault)

		for (const [, fault] of referenceFaults(from, part.reader, section.sectPr, false)) out.add(fault)

		for (const change of children(part.document, part.reader, section.sectPr, "sectPrChange"))
			for (const before of children(part.document, part.reader, change, "sectPr"))
				for (const [, fault] of referenceFaults(from, part.reader, before, true)) out.add(fault)
	}

	return out
}

export const sectionChecks: readonly DocxCheck[] = [{ part }]
