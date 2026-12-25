import type { Node } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import { ReplaceStep, type Step } from "prosemirror-transform"
import { describe, expect, it } from "vitest"
import { DocxEditorSession, docxSchema } from "@filen/office/core/docx/edit"
import { RESOLVE_BULK, resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { MARK_BULK } from "../core/docx/review/track"
import { openSpec } from "./docxEditFixtures"
import { p, type SyntheticDocx } from "./docxSynthetic"

// Resolving tracked changes and recording them each have two ways to apply a plan: a step per operation and,
// past a threshold, one rebuild of the blocks touched. A scenario gives the same blocks either way.

const marks = docxSchema.marks
const STAMP = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
const NOW = Date.UTC(2026, 9, 12, 13, 25, 41)
const SECT =
	'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>'
const run = (text: string, rPr = ""): string =>
	`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`
const pr = (content: string, pPr = ""): string => `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}${content}</w:p>`
const ins = (id: number, text: string): string => `<w:ins w:id="${String(id)}" ${STAMP}>${run(text)}</w:ins>`
const del = (id: number, text: string): string =>
	`<w:del w:id="${String(id)}" ${STAMP}><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`
const markIns = (id: number): string => `<w:rPr><w:ins w:id="${String(id)}" ${STAMP}/></w:rPr>`
const markDel = (id: number): string => `<w:rPr><w:del w:id="${String(id)}" ${STAMP}/></w:rPr>`
const tc = (text: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${tcPr}</w:tcPr>${p(text)}</w:tc>`
const row = (cells: string, trPr = ""): string => `<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells}</w:tr>`
const cell = (blocks: string): string => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${blocks}</w:tc>`
const rowIns = (id: number): string => `<w:ins w:id="${String(id)}" ${STAMP}/>`
const rowDel = (id: number): string => `<w:del w:id="${String(id)}" ${STAMP}/>`
const sdt = (blocks: string): string => `<w:sdt><w:sdtPr><w:id w:val="7"/></w:sdtPr><w:sdtContent>${blocks}</w:sdtContent></w:sdt>`
const table = (rows: string): string =>
	`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${rows}</w:tbl>`

async function sessionOf(spec: SyntheticDocx, tracking: boolean): Promise<DocxEditorSession> {
	const opened = await openSpec(spec)

	opened.context.identity.author = "Ann"
	opened.context.identity.now = () => NOW
	opened.context.review.tracking = tracking

	return new DocxEditorSession(opened.context)
}

function blocks(doc: Node, from: number, to: number): unknown[] {
	const out: unknown[] = []

	for (let k = from; k < to; k++) out.push(doc.child(k).toJSON())

	return out
}

function size(doc: Node, from: number, to: number): number {
	let total = 0

	for (let k = from; k < to; k++) total += doc.child(k).nodeSize

	return total
}

// A step that replaced at least `span` of the document at once: the bulk path's rebuild (the step path only
// replaces what one operation covers).
function rebuilt(steps: readonly Step[], span: number): boolean {
	return steps.some(step => step instanceof ReplaceStep && step.to - step.from >= span)
}

// ---- resolving ------------------------------------------------------------------------------------------------

interface Resolution {
	readonly name: string
	readonly body: string
	readonly comments?: string
	// Changes the planner cannot resolve, by direction (none when not given): what is not skipped must change
	// the scenario's blocks, so a scenario cannot pass vacuously.
	readonly skipped?: { readonly accept?: number; readonly reject?: number }
}

const BOOKMARK = '<w:bookmarkStart w:id="40" w:name="mark"/>'
const BOOKMARK_END = '<w:bookmarkEnd w:id="40"/>'

const COMMENT = '<w:commentRangeStart w:id="0"/>'
const COMMENT_END = '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>'
const COMMENTS = `<w:comment w:id="0" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p>${run("Note")}</w:p></w:comment>`
const STAYS = table(row(tc("a1") + tc("b1")))
const GOES = (trPr: string): string => table(row(tc("a1") + tc("b1"), trPr))

// Ranges with one end in a row (or a table) that goes, `trPr` its tracked change, after a paragraph that changes.
function crossing(name: string, trPr: string): readonly Resolution[] {
	const lead = pr(`${run("Lead ")}${del(20, "x")}${ins(21, "y")}`)
	const kept = row(tc("a1") + tc("b1"))
	const goes = (content: string): string => row(cell(pr(content)) + tc("b2"), trPr)
	const nested = table(row(tc("n1") + tc("n2"), rowDel(22)) + row(tc("n3") + tc("n4"), rowIns(23)))

	return [
		{
			name: `a comment ending in ${name} row`,
			body: lead + pr(run("Over ") + COMMENT + run("this")) + table(kept + goes(run("gone") + COMMENT_END)) + p("After"),
			comments: COMMENTS
		},
		{
			name: `a comment starting in ${name} row`,
			body: lead + table(kept + goes(run("gone ") + COMMENT + run("row"))) + pr(run("After") + COMMENT_END + run(" it")),
			comments: COMMENTS
		},
		{
			name: `a bookmark ending in ${name} row between others`,
			body: lead + pr(BOOKMARK + run("Over")) + table(kept + goes(run("gone") + BOOKMARK_END) + kept) + p("After")
		},
		{
			name: `a bookmark starting in ${name} row`,
			body: lead + table(kept + goes(BOOKMARK + run("gone"))) + pr(run("After") + BOOKMARK_END)
		},
		{
			name: `a comment ending in ${name} table`,
			body: lead + pr(run("Over ") + COMMENT + run("this")) + table(goes(run("gone") + COMMENT_END)) + p("After"),
			comments: COMMENTS
		},
		{
			name: `a comment starting in ${name} table`,
			body: lead + p("Between") + table(goes(run("gone ") + COMMENT + run("row"))) + pr(run("After") + COMMENT_END),
			comments: COMMENTS
		},
		{
			name: `a bookmark starting in ${name} table after a paragraph whose mark goes`,
			body:
				lead +
				pr(run("First"), trPr.startsWith("<w:del") ? markDel(24) : markIns(24)) +
				table(goes(BOOKMARK + run("gone"))) +
				pr(run("After") + BOOKMARK_END)
		},
		{
			name: `a bookmark starting in a nested table in ${name} row`,
			body:
				lead +
				table(kept + row(cell(table(row(tc("n1") + cell(pr(BOOKMARK + run("n2"))), trPr)) + p("")) + tc("b2"), trPr)) +
				pr(run("After") + BOOKMARK_END)
		},
		{
			name: `a nested table with tracked rows of its own in ${name} table`,
			body: lead + table(row(cell(nested + p("")) + tc("b1"), trPr)) + p("After")
		}
	]
}

const RESOLUTIONS: readonly Resolution[] = [
	{
		name: "an inserted paragraph mark before a paragraph ending a section",
		body: pr(run("One "), markIns(10)) + pr(run("two"), SECT) + p("Three")
	},
	{
		name: "a deleted paragraph mark before a paragraph ending a section",
		body: pr(run("One "), markDel(10)) + pr(run("two"), SECT) + p("Three")
	},
	{
		name: "deleted paragraph marks up to and over a section break",
		body: pr(run("One "), markDel(10)) + pr(run("two "), markDel(11) + SECT) + p("three")
	},
	{
		name: "an inserted paragraph mark before a paragraph ending a section in a content control",
		body: sdt(pr(run("One "), markIns(10)) + pr(run("two"), SECT)) + p("Three")
	},
	{
		// The last one stays, the others join it.
		name: "deleted paragraphs between two tables",
		body: STAYS + pr(del(11, "one"), markDel(10)) + pr("", markDel(12)) + pr(del(14, "three"), markDel(13)) + STAYS + p("After")
	},
	{
		name: "inserted paragraphs between two tables",
		body: STAYS + pr(ins(11, "one"), markIns(10)) + pr(ins(13, "two"), markIns(12)) + STAYS + p("After")
	},
	{
		name: "deleted paragraphs around a deleted table between two tables",
		body: STAYS + pr(del(11, "one"), markDel(10)) + GOES(rowDel(12)) + pr(del(14, "two"), markDel(13)) + STAYS + p("After")
	},
	{
		name: "a deleted paragraph before a deleted table between two tables",
		body: STAYS + pr(del(11, "one"), markDel(10)) + GOES(rowDel(12)) + STAYS + p("After")
	},
	{
		name: "deleted paragraphs between a table and one in a content control",
		body: STAYS + pr("", markDel(10)) + sdt(pr(del(12, "two"), markDel(11)) + pr("", markDel(13)) + STAYS) + p("After")
	},
	{
		// It keeps the end of its section, not the joined ones' properties.
		name: "a paragraph ending a section and emptied ones, joined up to a table",
		body: pr(run("text"), markDel(10) + SECT) + pr(del(12, "gone"), markDel(11)) + pr("", markDel(13)) + STAYS + p("After"),
		skipped: { accept: 1 }
	},
	{
		name: "a bookmark's end between deleted paragraphs before a table",
		body:
			pr(BOOKMARK + run("text")) +
			pr(del(11, "one"), markDel(10)) +
			BOOKMARK_END +
			pr(del(13, "two"), markDel(12)) +
			STAYS +
			p("After")
	},
	{
		// The comment ends behind the paragraph that stays.
		name: "a comment ending in a deleted table between a joined paragraph and an emptied one before a table",
		body:
			p("Before") +
			sdt(
				COMMENT +
					pr(run("over"), markDel(10)) +
					table(row(cell(pr(run("gone") + COMMENT_END)) + tc("b1"), rowDel(11))) +
					pr("", markDel(12)) +
					STAYS
			) +
			p("After"),
		comments: COMMENTS,
		skipped: { accept: 1 }
	},
	{ name: "a deleted last paragraph", body: p("Lead") + pr(del(11, "gone"), markDel(10)) },
	{ name: "inserted last paragraphs", body: p("Lead") + pr(ins(11, "new"), markIns(10)) + pr("", markIns(12)) },
	...crossing("a deleted", rowDel(30)),
	...crossing("an inserted", rowIns(30)),
	{ name: "an insertion", body: pr(`${run("Kept ")}${ins(10, "inserted")}${run(" end")}`) },
	{ name: "a deletion", body: pr(`${run("Kept ")}${del(10, "deleted")}${run(" end")}`) },
	{
		name: "a run format change",
		body: pr(`${run("Plain ")}${run("bold", `<w:b/><w:rPrChange w:id="10" ${STAMP}><w:rPr/></w:rPrChange>`)}`)
	},
	{
		name: "a paragraph format change",
		body: pr(run("Centred"), `<w:jc w:val="center"/><w:pPrChange w:id="10" ${STAMP}><w:pPr><w:jc w:val="right"/></w:pPr></w:pPrChange>`)
	},
	{ name: "an inserted paragraph mark (joined when rejected)", body: pr(run("First"), markIns(10)) + p("Second") },
	{ name: "a deleted paragraph mark (joined when accepted)", body: pr(run("First"), markDel(10)) + p("Second") },
	{
		// Not emptied, the paragraph cannot join a table: the planner skips the change before either path.
		name: "a deleted paragraph mark before a table (blocked when accepted)",
		body: pr(run("Before"), markDel(10)) + table(row(tc("a1") + tc("b1"))) + p("After"),
		skipped: { accept: 1 }
	},
	{
		// Emptied, the paragraph goes, its markers to the table.
		name: "a deleted paragraph mark before a table, the paragraph emptied (joined when accepted)",
		body: `${p("Lead")}${BOOKMARK}${pr(del(11, "gone"), markDel(10))}${table(row(tc("a1") + tc("b1")))}${pr(run("After") + BOOKMARK_END)}`
	},
	{
		name: "an inserted paragraph mark before a table, the paragraph emptied (joined when rejected)",
		body: `${p("Lead")}${BOOKMARK}${pr(ins(11, "new"), markIns(10))}${table(row(tc("a1") + tc("b1")))}${pr(run("After") + BOOKMARK_END)}`
	},
	{
		// The table goes whole: the paragraph joins the one after it.
		name: "a deleted paragraph mark before a deleted table (joined when accepted)",
		body: p("Lead") + pr(run("First"), markDel(10)) + table(row(tc("a1") + tc("b1"), `<w:del w:id="12" ${STAMP}/>`)) + p("After")
	},
	{ name: "a deleted section break mark", body: p("One") + pr(run("Two"), markDel(10) + SECT) + p("Three") },
	{
		name: "an inserted row",
		body: p("Before") + table(row(tc("a1") + tc("b1")) + row(tc("a2") + tc("b2"), `<w:ins w:id="10" ${STAMP}/>`)) + p("After")
	},
	{
		name: "a deleted row",
		body: p("Before") + table(row(tc("a1") + tc("b1")) + row(tc("a2") + tc("b2"), `<w:del w:id="10" ${STAMP}/>`)) + p("After")
	},
	{
		name: "an inserted cell",
		body: p("Before") + table(row(tc("a1") + tc("b1", `<w:cellIns w:id="10" ${STAMP}/>`)) + row(tc("a2") + tc("b2"))) + p("After")
	},
	{
		name: "a deleted cell",
		body: p("Before") + table(row(tc("a1") + tc("b1", `<w:cellDel w:id="10" ${STAMP}/>`)) + row(tc("a2") + tc("b2"))) + p("After")
	},
	{
		name: "a move",
		body:
			pr(
				`<w:moveFromRangeStart w:id="10" w:name="move1" ${STAMP}/><w:moveFrom w:id="11" ${STAMP}>${run("Moved. ")}</w:moveFrom>` +
					`<w:moveFromRangeEnd w:id="10"/>${run("Stays.")}`
			) +
			pr(
				`<w:moveToRangeStart w:id="12" w:name="move1" ${STAMP}/><w:moveTo w:id="13" ${STAMP}>${run("Moved. ")}</w:moveTo>` +
					`<w:moveToRangeEnd w:id="12"/>${run("Target.")}`
			)
	},
	{
		name: "a comment on deleted text",
		body: pr(
			`${run("Alpha ")}<w:del w:id="10" ${STAMP}><w:commentRangeStart w:id="0"/><w:r><w:delText>beta</w:delText></w:r><w:commentRangeEnd w:id="0"/>` +
				`<w:r><w:commentReference w:id="0"/></w:r></w:del>${run(" gamma")}`
		),
		comments: `<w:comment w:id="0" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p>${run("Note")}</w:p></w:comment>`
	}
]

// Independent deletions after the scenario's blocks (blocks keep the indices of the source elements they were
// read from), one per paragraph, enough for the plan to pass the threshold either way (each is a
// deletion to apply when accepted, a mark to remove when rejected).
const RESOLVE_PADDING = RESOLVE_BULK + 1
// Scenarios a paragraph after them would change.
const LAST_RESOLUTIONS: readonly Resolution[] = [
	{
		// The last one stays, as the body's paragraph after its last table.
		name: "deleted last paragraphs after a table",
		body: p("Lead") + STAYS + pr(del(11, "one"), markDel(10)) + pr(del(13, "two"), markDel(12))
	},
	{
		name: "an inserted last paragraph after a table",
		body: p("Lead") + STAYS + pr(ins(11, "new"), markIns(10))
	},
	{
		name: "a deleted last paragraph after a deleted table after a table",
		body: p("Lead") + STAYS + pr("", markDel(10)) + GOES(rowDel(11)) + pr(del(13, "gone"), markDel(12))
	}
]

const resolvePadding = Array.from({ length: RESOLVE_PADDING }, (_, k) => pr(`${run(`Pad ${String(k)} `)}${del(9000 + k, "x")}`)).join("")

async function resolved(
	scenario: Resolution,
	padded: "before" | boolean,
	accept: boolean
): Promise<{ opened: Node; doc: Node; skipped: number; bulk: boolean }> {
	const spec: SyntheticDocx = {
		body: (padded === "before" ? resolvePadding : "") + scenario.body + (padded === true ? resolvePadding : ""),
		...(scenario.comments === undefined ? {} : { comments: scenario.comments })
	}
	const session = await sessionOf(spec, false)
	const doc = session.state.doc
	const first = padded === "before" ? 0 : doc.childCount - RESOLVE_PADDING
	const span = padded === false ? Infinity : size(doc, first, first + RESOLVE_PADDING)
	const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

	// (Nothing may change: a change that cannot be resolved is skipped.)
	if (outcome.tr !== null) expect(session.dispatch(outcome.tr)).toBe(true)

	return { opened: doc, doc: session.state.doc, skipped: outcome.skipped, bulk: outcome.tr !== null && rebuilt(outcome.tr.steps, span) }
}

// Blocks without the indices of the source elements they were read from, which what stands before them moves.
function sourceless(doc: Node, from: number, to: number): unknown {
	return JSON.parse(
		JSON.stringify(blocks(doc, from, to), (key, value: unknown) =>
			(key === "src" || key === "base" || key === "sectPr") && typeof value === "number" && value >= 0 ? 0 : value
		)
	)
}

describe("docx review parity: resolving", () => {
	for (const scenario of RESOLUTIONS)
		for (const accept of [true, false])
			it(`${accept ? "accepts" : "rejects"} ${scenario.name} the same with one rebuild as step by step`, async () => {
				const alone = await resolved(scenario, false, accept)
				const padded = await resolved(scenario, true, accept)

				const count = padded.doc.childCount - RESOLVE_PADDING
				const skipped = (accept ? scenario.skipped?.accept : scenario.skipped?.reject) ?? 0

				expect(alone.skipped).toBe(skipped)

				if (skipped === 0)
					expect(blocks(alone.doc, 0, alone.doc.childCount)).not.toEqual(blocks(alone.opened, 0, alone.opened.childCount))

				expect(padded.bulk).toBe(true)
				expect(padded.skipped).toBe(alone.skipped)
				expect(count).toBe(alone.doc.childCount)
				expect(blocks(padded.doc, 0, count)).toEqual(blocks(alone.doc, 0, alone.doc.childCount))
			})

	for (const scenario of [...RESOLUTIONS, ...LAST_RESOLUTIONS])
		for (const accept of [true, false])
			it(`${accept ? "accepts" : "rejects"} ${scenario.name} after many changes the same with one rebuild`, async () => {
				const alone = await resolved(scenario, false, accept)
				const padded = await resolved(scenario, "before", accept)

				expect(padded.bulk).toBe(true)
				expect(padded.skipped).toBe(alone.skipped)
				expect(padded.doc.childCount).toBe(RESOLVE_PADDING + alone.doc.childCount)
				expect(sourceless(padded.doc, RESOLVE_PADDING, padded.doc.childCount)).toEqual(
					sourceless(alone.doc, 0, alone.doc.childCount)
				)
			})

	it("leaves a table alone that ends up where a nested table with tracked rows stood in one that goes", async () => {
		const tableAt = (doc: Node, text: string): number => {
			let found = -1

			doc.descendants((node, pos) => {
				if (node.type === docxSchema.nodes.table && node.textContent.startsWith(text)) found = pos

				return true
			})

			return found
		}

		for (const accept of [true, false]) {
			const change = accept ? rowDel : rowIns
			const nested = table(row(tc("n1") + tc("n2"), change(10)) + row(tc("n3") + tc("n4")))
			const other = table(row(tc("r1") + tc("r2")) + row(tc("r3") + tc("r4")))
			const bodyWith = (text: string): string =>
				resolvePadding + table(row(cell(nested + p("")) + tc("o2"), change(11))) + p(text) + other + p("End".repeat(500))
			const measured = await sessionOf({ body: bodyWith("") }, false)
			const stale = tableAt(measured.state.doc, "n1")

			measured.dispatch(resolveChanges(measured, storyReviewIndex(measured), { all: true }, accept).tr ?? measured.state.tr)

			const text = "t".repeat(stale - tableAt(measured.state.doc, "r1"))
			const session = await sessionOf({ body: bodyWith(text) }, false)

			expect(tableAt(session.state.doc, "n1")).toBe(stale)
			expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr ?? session.state.tr)).toBe(
				true
			)
			expect(tableAt(session.state.doc, "r1")).toBe(stale)
			expect(session.state.doc.nodeAt(stale)?.textContent).toBe("r1r2r3r4")
		}
	})
})

// ---- recording ------------------------------------------------------------------------------------------------

interface Recording {
	readonly name: string
	readonly body: string
	// Edits the scenario's blocks (positions in the document as opened).
	edit(tr: Transaction, find: (text: string) => number): void
}

const RECORDINGS: readonly Recording[] = [
	{ name: "typing", body: p("one two"), edit: (tr, find) => void tr.insertText(" new", find("two") + 3) },
	{ name: "a deletion in a paragraph", body: p("one two three"), edit: (tr, find) => void tr.delete(find("two"), find("two") + 4) },
	{
		name: "a deletion over a paragraph mark",
		body: p("one two") + p("three four"),
		edit: (tr, find) => void tr.delete(find("two"), find("three") + 5)
	},
	{
		name: "a deletion over a section break",
		body: p("one") + pr(run("two"), SECT) + p("three"),
		edit: (tr, find) => void tr.delete(find("one") + 1, find("three") + 2)
	},
	{
		name: "a deletion over a table",
		body: p("before") + table(row(tc("a1") + tc("b1")) + row(tc("a2") + tc("b2"))) + p("after"),
		edit: (tr, find) => void tr.delete(find("before") + 3, find("after") + 2)
	},
	{ name: "a paragraph split", body: p("one two"), edit: (tr, find) => void tr.split(find("two")) },
	{
		name: "formatting",
		body: p("one two three"),
		edit: (tr, find) => void tr.addMark(find("two"), find("two") + 3, marks.italic.create())
	},
	{
		name: "a paragraph property",
		body: p("one") + p("two"),
		edit: (tr, find) => void tr.setNodeAttribute(find("two") - 1, "align", "center")
	}
]

// A property change of each of the independent paragraphs after the scenario's (as above): recorded after the
// scenario's changes, so the ids the scenario's take do not depend on the padding.
const MARK_PADDING = MARK_BULK + 1
const markPadding = Array.from({ length: MARK_PADDING }, (_, k) => p(`Pad ${String(k)}`)).join("")

async function recorded(scenario: Recording, padded: boolean): Promise<{ doc: Node; bulk: boolean }> {
	const session = await sessionOf({ body: scenario.body + (padded ? markPadding : "") }, true)
	const doc = session.state.doc
	const first = doc.childCount - (padded ? MARK_PADDING : 0)
	const find = (text: string): number => {
		let found = -1

		doc.descendants((node, pos) => {
			if (found < 0 && node.isText && (node.text ?? "").includes(text)) found = pos + (node.text ?? "").indexOf(text)

			return found < 0
		})

		expect(found).toBeGreaterThan(0)

		return found
	}
	const tr = session.state.tr

	scenario.edit(tr, find)

	if (padded) {
		let pos = size(doc, 0, first)

		for (let k = first; k < doc.childCount; k++) {
			tr.setNodeAttribute(tr.mapping.map(pos), "align", "right")
			pos += doc.child(k).nodeSize
		}
	}

	const steps: Step[] = []
	const stop = session.onApplied(transactions => {
		for (const applied of transactions) steps.push(...applied.steps)
	})

	expect(session.dispatch(tr)).toBe(true)
	stop()

	return { doc: session.state.doc, bulk: rebuilt(steps, padded ? size(doc, first, doc.childCount) : Infinity) }
}

describe("docx review parity: recording", () => {
	for (const scenario of RECORDINGS)
		it(`marks ${scenario.name} the same with one rebuild as step by step`, async () => {
			const alone = await recorded(scenario, false)
			const padded = await recorded(scenario, true)
			const count = padded.doc.childCount - MARK_PADDING

			expect(padded.bulk).toBe(true)
			expect(count).toBe(alone.doc.childCount)
			expect(blocks(padded.doc, 0, count)).toEqual(blocks(alone.doc, 0, alone.doc.childCount))
		})
})
