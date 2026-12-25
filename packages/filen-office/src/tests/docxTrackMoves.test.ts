import { unzipSync } from "fflate"
import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DocxEditorSession, docxSchema } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { RESOLVE_BULK, resolveChanges, storyReviewIndex, type ReviewScope } from "../core/docx/review/accept"
import { ReviewKind, revisionMarkId } from "../core/docx/review/index"
import { minuteDate } from "../core/docx/review/track"
import { openBytes, openSpec, type Opened } from "./docxEditFixtures"
import { p, type SyntheticDocx } from "./docxSynthetic"

// Tracked moves (Word's Track moves): dragged text, and text cut and then pasted, is recorded as a move.

const marks = docxSchema.marks
const NOW = Date.UTC(2026, 9, 12, 13, 25, 41)
const DATE = minuteDate(NOW)

interface Tracked extends Opened {
	readonly session: DocxEditorSession
}

async function tracked(spec: SyntheticDocx): Promise<Tracked> {
	const opened = await openSpec(spec)

	opened.context.identity.author = "Ann"
	opened.context.identity.now = () => NOW
	opened.context.review.tracking = true

	return { ...opened, session: new DocxEditorSession(opened.context) }
}

// Text with its revision marks: {<moved from<}, {>moved to>}, [-deleted-], [+inserted+], markers as |kind|.
function shown(doc: Node): string[] {
	const out: string[] = []

	doc.descendants(node => {
		if (node.type !== docxSchema.nodes.paragraph) return true

		let text = ""

		node.forEach(child => {
			if (child.type === docxSchema.nodes.marker) {
				text += `|${String(child.attrs["kind"])}|`

				return
			}

			const value = child.text ?? `<${child.type.name}>`

			text += marks.move_from.isInSet(child.marks)
				? `{<${value}<}`
				: marks.move_to.isInSet(child.marks)
					? `{>${value}>}`
					: marks.deletion.isInSet(child.marks)
						? `[-${value}-]`
						: marks.insertion.isInSet(child.marks)
							? `[+${value}+]`
							: value
		})
		out.push(
			text
				.replace(/<\}\{</g, "")
				.replace(/>\}\{>/g, "")
				.replace(/-\]\[-/g, "")
				.replace(/\+\]\[\+/g, "")
		)

		return false
	})

	return out
}

// Where `text` starts in the session's document.
function find(session: DocxEditorSession, text: string): number {
	let at = -1

	session.state.doc.descendants((node, pos) => {
		if (at < 0 && node.isText) {
			const index = (node.text ?? "").indexOf(text)

			if (index >= 0) at = pos + index
		}

		return at < 0
	})

	if (at < 0) throw new Error(`no ${text}`)

	return at
}

// Where the moved copy of `text` starts.
function copyOf(session: DocxEditorSession, text: string): number {
	let at = -1

	session.state.doc.descendants((node, pos) => {
		if (node.isText && marks.move_to.isInSet(node.marks) !== undefined && node.text?.includes(text) === true)
			at = pos + node.text.indexOf(text)

		return true
	})

	if (at < 0) throw new Error(`no copy of ${text}`)

	return at
}

// The id of the mark on the moved copy of `text`.
function moveId(session: DocxEditorSession, text: string): string {
	const mark = marks.move_to.isInSet(session.state.doc.nodeAt(copyOf(session, text))?.marks ?? [])

	if (mark === undefined) throw new Error("no move")

	return revisionMarkId(mark)
}

// The id of the format change the review index lists.
function formatId(session: DocxEditorSession): string {
	const entry = storyReviewIndex(session)
		.entries()
		.find(candidate => candidate.kind === ReviewKind.FORMAT)

	if (entry === undefined) throw new Error("no format change")

	return entry.id
}

// A drag of [from, to) dropped at `at` (a position of the document before the drag), as the view makes it.
function drag(session: DocxEditorSession, from: number, to: number, at: number): boolean {
	const state = session.state
	const slice = state.doc.slice(from, to)
	const tr = state.tr.setSelection(TextSelection.create(state.doc, from, to)).deleteSelection()
	const pos = tr.mapping.map(at)

	return session.dispatch(tr.replaceRange(pos, pos, slice).setMeta("uiEvent", "drop"))
}

// Cuts [from, to) and returns what the clipboard holds.
function cut(session: DocxEditorSession, from: number, to: number) {
	const slice = session.state.doc.slice(from, to)
	const state = session.state

	expect(
		session.dispatch(
			state.tr
				.setSelection(TextSelection.create(state.doc, from, to))
				.deleteSelection()
				.setMeta("uiEvent", "cut")
		)
	).toBe(true)

	return slice
}

function paste(session: DocxEditorSession, at: number, slice: ReturnType<typeof cut>): boolean {
	const state = session.state
	const tr = state.tr.setSelection(TextSelection.create(state.doc, at)).replaceSelection(slice)

	return session.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste"))
}

async function save(opened: Opened, session: DocxEditorSession): Promise<{ bytes: Uint8Array; xml: string }> {
	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

	if (result.bytes === undefined) throw new Error("no bytes")

	return { bytes: result.bytes, xml: new TextDecoder().decode(unzipSync(result.bytes)["word/document.xml"]) }
}

function moveCount(doc: Node): number {
	let count = 0

	doc.descendants(node => {
		if (marks.move_from.isInSet(node.marks) !== undefined || marks.move_to.isInSet(node.marks) !== undefined) count++
		if (node.type === docxSchema.nodes.marker && String(node.attrs["kind"]).startsWith("move")) count++

		return true
	})

	return count
}

const FROM_RANGE = "|moveFromRangeStart|{<Moved. <}|moveFromRangeEnd|"
const TO_RANGE = "|moveToRangeStart|{>Moved. >}|moveToRangeEnd|"

describe("docx tracked moves", () => {
	it("records a drag as a move, writes it as Word does and reads it back", async () => {
		const doc = await tracked({ body: p("Moved. Stays.") + p("Target.") })
		const session = doc.session
		const from = find(session, "Moved. ")

		expect(drag(session, from, from + 7, find(session, "Target."))).toBe(true)
		expect(shown(session.state.doc)).toEqual([`${FROM_RANGE}Stays.`, `${TO_RANGE}Target.`])

		const { xml, bytes } = await save(doc, session)

		expect(xml).toMatch(
			new RegExp(
				`<w:moveFromRangeStart w:id="(\\d+)" w:name="(move\\d+)" w:author="Ann" w:date="${DATE}"/>` +
					`<w:moveFrom w:id="\\d+" w:author="Ann" w:date="${DATE}"><w:r><w:t xml:space="preserve">Moved. </w:t></w:r></w:moveFrom>` +
					'<w:moveFromRangeEnd w:id="\\1"/>'
			)
		)
		expect(xml).toMatch(
			new RegExp(
				`<w:moveToRangeStart w:id="(\\d+)" w:name="(move\\d+)" w:author="Ann" w:date="${DATE}"/>` +
					`<w:moveTo w:id="\\d+" w:author="Ann" w:date="${DATE}"><w:r><w:t xml:space="preserve">Moved. </w:t></w:r></w:moveTo>` +
					'<w:moveToRangeEnd w:id="\\1"/>'
			)
		)

		const names = [...xml.matchAll(/RangeStart w:id="\d+" w:name="([^"]+)"/g)].map(match => match[1])

		expect(names).toHaveLength(2)
		expect(names[0]).toBe(names[1])

		const reopened = new DocxEditorSession((await openBytes(bytes)).context)

		expect(shown(reopened.state.doc)).toEqual([`${FROM_RANGE}Stays.`, `${TO_RANGE}Target.`])
	})

	it("records a cut and the paste after it as one move, in the paste's undo step", async () => {
		const doc = await tracked({ body: p("Moved. Stays.") + p("Target.") })
		const session = doc.session
		const from = find(session, "Moved. ")
		const slice = cut(session, from, from + 7)

		expect(shown(session.state.doc)).toEqual(["[-Moved. -]Stays.", "Target."])
		expect(paste(session, find(session, "Target."), slice)).toBe(true)
		expect(shown(session.state.doc)).toEqual([`${FROM_RANGE}Stays.`, `${TO_RANGE}Target.`])
		await expect(save(doc, session)).resolves.toBeDefined()

		// Undo takes the paste back: the cut is a deletion again.
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(shown(session.state.doc)).toEqual(["[-Moved. -]Stays.", "Target."])
	})

	it("accepts and rejects a recorded move as a pair", async () => {
		for (const accept of [true, false]) {
			const doc = await tracked({ body: p("Moved. Stays.") + p("Target.") })
			const session = doc.session
			const from = find(session, "Moved. ")

			drag(session, from, from + 7, find(session, "Target."))

			// Resolving at the destination resolves the source too.
			const at = find(session, "Target.") - 2
			const outcome = resolveChanges(session, storyReviewIndex(session), { from: at, to: at }, accept)

			expect(session.dispatch(outcome.tr as never)).toBe(true)
			expect(moveCount(session.state.doc)).toBe(0)
			expect(shown(session.state.doc)).toEqual(accept ? ["Stays.", "Moved. Target."] : ["Moved. Stays.", "Target."])
			await expect(save(doc, session)).resolves.toBeDefined()
		}
	})

	it("leaves a move alone when another change on its text is resolved", async () => {
		for (const accept of [true, false]) {
			const doc = await tracked({ body: p("Moved text here. Stays.") + p("Target.") })
			const session = doc.session
			const from = find(session, "Moved ")

			drag(session, from, from + 17, find(session, "Target."))

			const before = shown(session.state.doc)
			const copy = copyOf(session, "text")

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, copy, copy + 4)))
			expect(session.execute({ type: "format.bold" })).toBe(true)

			const id = formatId(session)

			for (const scope of [{ id }, { ids: new Set([id]) }]) {
				const outcome = resolveChanges(session, storyReviewIndex(session), scope, accept)

				expect(outcome.resolved).toBe(1)
				expect(shown(outcome.tr?.doc ?? session.state.doc)).toEqual(before)
			}
		}
	})

	it("resolves the moves chosen among others by their ids, not one only a format change was chosen in", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const text = (value: string, rPr = ""): string => `<w:r>${rPr}<w:t xml:space="preserve">${value}</w:t></w:r>`
		const side = (kind: "From" | "To", id: number, name: string, runs: string): string =>
			`<w:move${kind}RangeStart w:id="${String(id)}" w:name="${name}" ${stamp}/><w:move${kind} w:id="${String(id + 1)}" ${stamp}>${runs}</w:move${kind}>` +
			`<w:move${kind}RangeEnd w:id="${String(id)}"/>`
		const bold = '<w:rPr><w:b/><w:rPrChange w:id="50" w:author="Eve" w:date="2026-01-01T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr>'
		const body =
			`<w:p>${side("From", 10, "move1", text("one "))}${text("A")}</w:p><w:p>${side("To", 20, "move1", text("one ", bold))}${text("B")}</w:p>` +
			`<w:p>${side("From", 30, "move2", text("two "))}${text("C")}</w:p><w:p>${side("To", 40, "move2", text("two "))}${text("D")}</w:p>`

		for (const accept of [true, false]) {
			const { session } = await tracked({ body })
			const before = shown(session.state.doc)
			const index = storyReviewIndex(session)
			const ids = new Set([formatId(session), moveId(session, "two ")])

			session.dispatch(resolveChanges(session, index, { ids }, accept).tr as never)
			expect(shown(session.state.doc)).toEqual([before[0], before[1], ...(accept ? ["C", "two D"] : ["two C", "D"])])
			expect(index.entries().some(entry => entry.kind === ReviewKind.FORMAT)).toBe(false)
		}
	})

	it("resolves one of two moves side by side and leaves the other whole", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const paragraph = (kind: "From" | "To", id: number, text: string): string =>
			`<w:p><w:pPr><w:rPr><w:move${kind} w:id="${String(id)}" ${stamp}/></w:rPr></w:pPr>` +
			(text === "" ? "" : `<w:move${kind} w:id="${String(id + 1)}" ${stamp}><w:r><w:t>${text}</w:t></w:r></w:move${kind}>`) +
			"</w:p>"
		// (The markers stand between the paragraphs: one list holds the end of one range and the start of the next.)
		const side = (kind: "From" | "To", id: number, name: string, texts: readonly string[]): string =>
			`<w:move${kind}RangeStart w:id="${String(id)}" w:name="${name}" ${stamp}/>` +
			`${texts.map((text, k) => paragraph(kind, id + 1 + k * 2, text)).join("")}<w:move${kind}RangeEnd w:id="${String(id)}"/>`
		const sides = (kind: "From" | "To", id: number, second: readonly string[]): string =>
			side(kind, id, "move1", ["one"]) + side(kind, id + 10, "move2", second)
		const texts = (doc: Node): string[] => {
			const out: string[] = []

			doc.descendants(node => {
				if (node.isTextblock) out.push(node.textContent)
			})

			return out
		}
		const dragged = async (): Promise<DocxEditorSession> => {
			const { session } = await tracked({ body: p("First one. Second two. Rest") + p("Before B.") + p("Before C.") })

			for (const [text, target] of [
				["First one. ", "Before B."],
				["Second two. ", "Before C."]
			] as const)
				drag(session, find(session, text), find(session, text) + text.length, find(session, target))

			return session
		}
		const read =
			(...second: string[]) =>
			async (): Promise<DocxEditorSession> =>
				(await tracked({ body: sides("From", 10, second) + p("Mid") + sides("To", 40, second) + p("End") })).session

		for (const [open, names, accepted, rejected] of [
			[
				dragged,
				["First", "Second"],
				["Rest", "First one. Before B.", "Second two. Before C."],
				["First one. Second two. Rest", "Before B.", "Before C."]
			],
			[read("two"), ["one", "two"], ["Mid", "one", "two", "End"], ["one", "two", "Mid", "End"]],
			// The second starts with an empty paragraph.
			[read("", "two"), ["one", "two"], ["Mid", "one", "", "two", "End"], ["one", "", "two", "Mid", "End"]]
		] as const)
			for (const accept of [true, false])
				for (const order of [names, [...names].reverse()]) {
					const session = await open()

					for (const name of order) {
						const id = moveId(session, name)

						session.dispatch(resolveChanges(session, storyReviewIndex(session), { id }, accept).tr as never)
					}

					expect(texts(session.state.doc)).toEqual(accept ? accepted : rejected)
					expect(shown(session.state.doc)).toEqual(texts(session.state.doc))
					expect(JSON.stringify(session.state.doc.toJSON())).not.toMatch(/move(From|To)Range|"move_(from|to)"/)
				}
	})

	it("resolves any move of a document whose last one ends behind its last paragraph", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const side = (kind: "From" | "To", id: number, name: string, text: string): string =>
			`<w:move${kind}RangeStart w:id="${String(id)}" w:name="${name}" ${stamp}/>` +
			`<w:p><w:pPr><w:rPr><w:move${kind} w:id="${String(id + 1)}" ${stamp}/></w:rPr></w:pPr>` +
			`<w:move${kind} w:id="${String(id + 2)}" ${stamp}><w:r><w:t>${text}</w:t></w:r></w:move${kind}></w:p>` +
			`<w:move${kind}RangeEnd w:id="${String(id)}"/>`
		const last = side("From", 10, "move1", "last") + p("Mid")
		const one = last + side("To", 20, "move1", "last")
		const two =
			last + side("From", 30, "move2", "other") + p("Mid2") + side("To", 40, "move2", "other") + side("To", 20, "move1", "last")
		const texts = (doc: Node): string[] => {
			const out: string[] = []

			doc.descendants(node => {
				if (node.isTextblock) out.push(node.textContent)
			})

			return out
		}
		// Both sides of the move of `text`, by the id of its text, by its paragraph's mark and by a selection in it.
		const scopes = (session: DocxEditorSession, text: string): ReviewScope[] => {
			const out: ReviewScope[] = []

			session.state.doc.descendants((node, pos) => {
				if (node.type !== docxSchema.nodes.paragraph || node.textContent !== text) return

				const at = pos + 1

				out.push(
					{ id: `#${String(node.attrs["src"])}` },
					{ from: at + 1, to: at + 2 },
					{ from: pos + node.nodeSize - 1, to: pos + node.nodeSize }
				)
				node.forEach(child => {
					for (const mark of child.marks)
						if (mark.type === marks.move_from || mark.type === marks.move_to) out.push({ id: revisionMarkId(mark) })
				})
			})

			return out
		}

		for (const [body, text, accepted, rejected] of [
			[one, "last", ["Mid", "last"], ["last", "Mid"]],
			// (The other move's range ends right before the last paragraph: it stays, empty and its mark skipped.)
			[two, "last", ["Mid", "other", "Mid2", "other", "last"], ["last", "Mid", "other", "Mid2", "other", ""]],
			[two, "other", ["last", "Mid", "Mid2", "other", "last"], ["last", "Mid", "other", "Mid2", "last"]]
		] as const) {
			for (const accept of [true, false]) {
				const { session } = await tracked({ body })
				const { tr, skipped } = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

				session.dispatch(tr as never)
				expect(texts(session.state.doc)).toEqual(
					body === one
						? accept
							? accepted
							: rejected
						: accept
							? ["Mid", "Mid2", "other", "last"]
							: ["last", "Mid", "other", "Mid2"]
				)
				expect(skipped).toBe(0)
				expect(storyReviewIndex(session).entries()).toHaveLength(0)
			}

			const count = scopes((await tracked({ body })).session, text).length

			expect(count).toBe(8)

			for (const accept of [true, false])
				for (let k = 0; k < count; k++) {
					const { session } = await tracked({ body })
					const scope = scopes(session, text)[k] as ReviewScope
					const { tr, skipped } = resolveChanges(session, storyReviewIndex(session), scope, accept)
					const name = `${text} ${JSON.stringify(scope)} ${String(accept)}`

					session.dispatch(tr as never)
					expect(texts(session.state.doc), name).toEqual(accept ? accepted : rejected)
					expect(skipped, name).toBe(!accept && body === two && text === "last" ? 1 : 0)
					expect(storyReviewIndex(session).entries().length, name).toBe((body === one ? 0 : 4) + skipped)
				}
		}
	})

	it("takes the side of a move that goes away whole where it is the last paragraph", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const side = (kind: "From" | "To", id: number, inside = "", end = ""): string =>
			`<w:p><w:pPr><w:rPr><w:move${kind} w:id="${String(id)}" ${stamp}/></w:rPr></w:pPr>` +
			`<w:move${kind}RangeStart w:id="${String(id + 1)}" w:name="move1" ${stamp}/>` +
			`<w:move${kind} w:id="${String(id + 2)}" ${stamp}><w:r><w:t>moved</w:t></w:r></w:move${kind}>${inside}` +
			`<w:move${kind}RangeEnd w:id="${String(id + 1)}"/>${end}</w:p>`
		// Enough changes for one rebuild of the blocks they touch.
		const many = Array.from(
			{ length: RESOLVE_BULK },
			(_, k) => `<w:p><w:ins w:id="${String(100 + k)}" ${stamp}><w:r><w:t>x</w:t></w:r></w:ins></w:p>`
		).join("")
		const bookmark = '<w:bookmarkStart w:id="90" w:name="here"/><w:bookmarkEnd w:id="90"/>'

		for (const padding of ["", many])
			for (const accept of [true, false]) {
				const last = accept ? "From" : "To"
				const body = side(accept ? "To" : "From", 10) + p("Mid") + padding
				const end = (doc: Node): string[] => shown(doc).slice(padding === "" ? 0 : 2 + RESOLVE_BULK)
				const kept = padding === "" ? ["moved", "Mid"] : []
				const doc = await tracked({ body: body + side(last, 20) })
				const session = doc.session
				const before = session.state.doc
				const all = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

				expect(all.skipped).toBe(0)
				session.dispatch(all.tr as never)
				expect(end(session.state.doc)).toEqual(kept)
				expect(storyReviewIndex(session).entries()).toHaveLength(0)

				const reopened = new DocxEditorSession((await openBytes((await save(doc, session)).bytes)).context)

				expect(end(reopened.state.doc)).toEqual(kept)
				expect(storyReviewIndex(reopened).entries()).toHaveLength(0)
				expect(session.execute({ type: "history.undo" })).toBe(true)
				expect(session.state.doc.eq(before)).toBe(true)

				// A bookmark in it outlives the move, and the paragraph with it.
				const marked = (await tracked({ body: body + side(last, 20, "", bookmark) })).session
				const outcome = resolveChanges(marked, storyReviewIndex(marked), { all: true }, accept)

				expect(outcome.skipped).toBe(1)
				marked.dispatch(outcome.tr as never)
				expect(end(marked.state.doc)).toEqual([...kept, "|bookmarkStart||bookmarkEnd|"])
			}

		// The move alone, by its id or a selection in it: another change in the paragraph keeps it, its mark still
		// tracked, and goes with it the next time.
		for (const accept of [true, false]) {
			const other = accept
				? `<w:del w:id="91" ${stamp}><w:r><w:delText>new</w:delText></w:r></w:del>`
				: `<w:ins w:id="91" ${stamp}><w:r><w:t>new</w:t></w:r></w:ins>`
			const body = side(accept ? "To" : "From", 10) + p("Mid") + side(accept ? "From" : "To", 20, other)

			for (const selected of [true, false]) {
				const { session } = await tracked({ body })
				const id = moveId(session, "moved")
				const at = accept ? find(session, "new") - "moved".length : copyOf(session, "moved")
				const scope: ReviewScope = selected ? { from: at, to: at + "moved".length } : { id }
				const { tr, skipped } = resolveChanges(session, storyReviewIndex(session), scope, accept)

				expect(skipped).toBe(1)
				session.dispatch(tr as never)
				expect(shown(session.state.doc)).toEqual(["moved", "Mid", accept ? "[-new-]" : "[+new+]"])
				expect(storyReviewIndex(session).entries()).toHaveLength(2)

				session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr as never)
				expect(shown(session.state.doc)).toEqual(["moved", "Mid"])
				expect(storyReviewIndex(session).entries()).toHaveLength(0)
			}
		}
	})

	it("keeps the mark of a paragraph only another move's range marker holds at the end", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const range = (kind: "From" | "To", id: number, name: string, content: (end: string) => string, inside: boolean): string => {
			const end = `<w:move${kind}RangeEnd w:id="${String(id)}"/>`

			return `<w:move${kind}RangeStart w:id="${String(id)}" w:name="${name}" ${stamp}/>${content(inside ? end : "")}${inside ? "" : end}`
		}
		const para = (kind: "From" | "To", id: number, text: string, start = ""): string =>
			`<w:p><w:pPr><w:rPr><w:move${kind} w:id="${String(id)}" ${stamp}/></w:rPr></w:pPr>${start}` +
			`<w:move${kind} w:id="${String(id + 1)}" ${stamp}><w:r><w:t>${text}</w:t></w:r></w:move${kind}></w:p>`
		const many = Array.from(
			{ length: RESOLVE_BULK },
			(_, k) => `<w:p><w:r><w:t>y</w:t></w:r><w:ins w:id="${String(100 + k)}" ${stamp}><w:r><w:t>x</w:t></w:r></w:ins></w:p>`
		).join("")
		const texts = (doc: Node): string[] => {
			const out: string[] = []

			doc.descendants(node => {
				if (node.isTextblock && !node.textContent.startsWith("y")) out.push(node.textContent)
			})

			return out
		}

		// The other move's range ends before the first of the last two paragraphs or inside it, by one step an
		// operation or one rebuild.
		for (const inside of [false, true])
			for (const bulk of [false, true])
				for (const accept of [true, false]) {
					const [stays, goes] = accept ? (["To", "From"] as const) : (["From", "To"] as const)
					const body =
						range(stays, 10, "other", () => para(stays, 11, "other"), false) +
						range(stays, 20, "moved", () => para(stays, 21, "one") + para(stays, 23, "two"), false) +
						p("Mid") +
						(bulk ? many : "") +
						(inside
							? range(goes, 30, "other", end => para(goes, 31, "other") + para(goes, 41, "one", end), true) +
								para(goes, 43, "two")
							: range(goes, 30, "other", () => para(goes, 31, "other"), false) +
								range(goes, 40, "moved", () => para(goes, 41, "one") + para(goes, 43, "two"), false))
					const { session } = await tracked({ body })
					const ids = new Set<string>()

					session.state.doc.descendants(node => {
						if (node.type === docxSchema.nodes.paragraph && ["one", "two"].includes(node.textContent))
							ids.add(`#${String(node.attrs["src"])}`)

						for (const mark of node.marks)
							if (node.isText && ["one", "two", "x"].includes(node.text ?? "") && "author" in mark.attrs)
								ids.add(revisionMarkId(mark))
					})

					const { tr, skipped } = resolveChanges(session, storyReviewIndex(session), { ids }, accept)
					const name = `${String(inside)} ${String(bulk)} ${String(accept)}`

					session.dispatch(tr as never)
					expect(texts(session.state.doc), name).toEqual(["other", "one", "two", "Mid", "other", ""])
					expect(skipped, name).toBe(1)
					expect(session.state.doc.lastChild?.attrs["revision"], name).not.toBe(0)

					const last = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

					session.dispatch(last.tr as never)
					expect(last.skipped, name).toBe(0)
					expect(texts(session.state.doc), name).toEqual(["other", "one", "two", "Mid"])
					expect(storyReviewIndex(session).entries(), name).toHaveLength(0)
				}
	})

	it("leaves no markers of a range inside a resolved one", async () => {
		const stamp = 'w:author="Bob" w:date="2026-01-01T00:00:00Z"'
		const side = (id: number, name: string, content: string): string =>
			`<w:moveFromRangeStart w:id="${String(id)}" w:name="${name}" ${stamp}/>${content}<w:moveFromRangeEnd w:id="${String(id)}"/>`
		const text = (id: number, value: string): string =>
			`<w:moveFrom w:id="${String(id)}" ${stamp}><w:r><w:t>${value}</w:t></w:r></w:moveFrom>`
		const { session } = await tracked({
			body: `<w:p>${side(10, "move1", text(11, "one") + side(20, "move2", text(21, "two")) + text(12, "three"))}</w:p>${p("End")}`
		})
		const id = storyReviewIndex(session).entries()[0]?.id ?? ""

		session.dispatch(resolveChanges(session, storyReviewIndex(session), { id }, false).tr as never)
		expect(shown(session.state.doc)).toEqual(["onetwothree", "End"])
	})

	it("records a deletion and an insertion where the document asks for moves not to be tracked", async () => {
		const doc = await tracked({ body: p("Moved. Stays.") + p("Target."), settings: "<w:doNotTrackMoves/>" })
		const session = doc.session
		const from = find(session, "Moved. ")

		expect(drag(session, from, from + 7, find(session, "Target."))).toBe(true)
		expect(shown(session.state.doc)).toEqual(["[-Moved. -]Stays.", "[+Moved. +]Target."])

		const slice = cut(session, find(session, "Stays."), find(session, "Stays.") + 6)

		expect(paste(session, find(session, "Target."), slice)).toBe(true)
		expect(moveCount(session.state.doc)).toBe(0)
		expect(shown(session.state.doc)).toEqual(["[-Moved. Stays.-]", "[+Moved. Stays.+]Target."])
	})

	it("keeps a copy and paste and a paste after another edit an insertion", async () => {
		const doc = await tracked({ body: p("Moved. Stays.") + p("Target.") })
		const session = doc.session

		// A copy: nothing was cut.
		const from = find(session, "Moved. ")

		paste(session, find(session, "Target."), session.state.doc.slice(from, from + 7))
		expect(shown(session.state.doc)).toEqual(["Moved. Stays.", "[+Moved. +]Target."])

		// Something typed between the cut and the paste.
		const slice = cut(session, find(session, "Stays."), find(session, "Stays.") + 6)

		session.dispatch(session.state.tr.insertText("x", find(session, "Target.")))
		paste(session, find(session, "Target."), slice)
		expect(moveCount(session.state.doc)).toBe(0)
		expect(shown(session.state.doc)).toEqual(["Moved. [-Stays.-]", "[+Moved. xStays.+]Target."])
	})

	it("drags text a deletion is recorded on as a deletion and an insertion", async () => {
		const doc = await tracked({ body: p("One two.") + p("Target.") })
		const session = doc.session

		expect(session.dispatch(session.state.tr.delete(find(session, "two"), find(session, "two") + 3))).toBe(true)

		const from = find(session, "One")

		// The dragged range takes the deleted word with it.
		expect(drag(session, from, find(session, "."), find(session, "Target."))).toBe(true)
		expect(moveCount(session.state.doc)).toBe(0)
		expect(shown(session.state.doc)).toEqual(["[-One two-].", "[+One two+]Target."])
	})

	it("drags text an insertion is recorded on as a deletion and an insertion", async () => {
		const doc = await tracked({ body: p("One two.") + p("Target.") })
		const session = doc.session

		expect(session.dispatch(session.state.tr.insertText("new ", find(session, "two")))).toBe(true)
		expect(shown(session.state.doc)).toEqual(["One [+new +]two.", "Target."])

		const from = find(session, "One")

		// The dragged range takes the inserted word with it.
		expect(drag(session, from, find(session, "."), find(session, "Target."))).toBe(true)
		expect(moveCount(session.state.doc)).toBe(0)
		expect(shown(session.state.doc)).toEqual(["[-One two-].", "[+One new two+]Target."])
	})

	it("writes a move range's end with its start's id in a save after another", async () => {
		const doc = await tracked({ body: p("First") })
		const session = doc.session

		// Paragraphs without a source, as pasted ones: a block written before is written again as it was only while
		// no source item stands twice.
		const pasted = ["Some moved words", "The target here"].map(line => docxSchema.nodes.paragraph.create(null, docxSchema.text(line)))

		doc.context.review.tracking = false
		expect(session.dispatch(session.state.tr.insert(session.state.doc.content.size, pasted))).toBe(true)
		doc.context.review.tracking = true

		const from = find(session, "moved ")

		expect(drag(session, from, from + 6, find(session, "target"))).toBe(true)
		// The range's end into a paragraph of its own.
		expect(session.dispatch(session.state.tr.split(find(session, "target") - 1))).toBe(true)
		expect(shown(session.state.doc).at(-1)).toBe("|moveToRangeEnd|target here")

		const ids = (xml: string): string[][] =>
			["moveFrom", "moveTo"].map(kind =>
				[...xml.matchAll(new RegExp(`<w:${kind}Range(?:Start|End) [^>]*?w:id="(\\d+)"`, "g"))].map(match => match[1] ?? "")
			)
		const first = ids((await save(doc, session)).xml)

		expect(session.dispatch(session.state.tr.insertText("typed ", 1))).toBe(true)

		const second = ids((await save(doc, session)).xml)

		for (const [start, end] of [...first, ...second]) expect(end).toBe(start)
		expect(second.map(pair => pair.length)).toEqual([2, 2])
		// The change typed before it took an id: the ranges were numbered again.
		expect(second).not.toEqual(first)
	})
})
