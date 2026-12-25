import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { findInStory, replaceAll, replaceMatches } from "@filen/office/core/docx/edit"
import { joinForward, splitParagraph } from "@filen/office/core/docx/paged"
import { RESOLVE_BULK } from "../core/docx/review/accept"
import { odtBytes } from "./odtFixtures"
import { editOdt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Page breaks in an OpenDocument text: the format has one before a paragraph (fo:break-before) and none inside it.

const BODY = "<text:p>First paragraph</text:p><text:p>Second paragraph</text:p>"

// A paragraph style that starts a new page.
const BROKEN = '<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>'

const edit = (body = BODY): Promise<OdtEditing> => editOdt(odtBytes({ body }))

function select({ session }: OdtEditing, from: number, to = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function shape(editing: OdtEditing): [string, unknown][] {
	const out: [string, unknown][] = []

	editing.session.state.doc.descendants(node => {
		if (node.type.name === "paragraph") out.push([node.textContent, node.attrs["pageBreakBefore"]])
	})

	return out
}

function holdsBreak(editing: OdtEditing): boolean {
	let found = false

	editing.session.state.doc.descendants(node => {
		if (node.type.name === "break") found = true
	})

	return found
}

// Saves, and what the saved file opens as.
async function reopened(editing: OdtEditing): Promise<[string, unknown][]> {
	const { bytes } = await saveOdt(editing)

	expect(await zipPartText(bytes)).toContain('fo:break-before="page"')

	const again = await editOdt(bytes)

	expect(again.locked).toBe(0)

	return shape(again)
}

describe("page breaks in an ODT", () => {
	it.each([
		["start", 1, 1, ["", "First paragraph"]],
		["middle", 6, 6, ["First", " paragraph"]],
		["end", 16, 16, ["First paragraph", ""]],
		["selection", 6, 7, ["First", "paragraph"]]
	] as const)("starts a paragraph on a new page, saved and opened again (%s)", async (_name, from, to, halves) => {
		const editing = await edit()
		const { editor, session } = editing

		select(editing, from, to)
		expect(editor.execute({ type: "insert.pageBreak" })).toBe(true)
		expect(holdsBreak(editing)).toBe(false)
		expect(shape(editing)).toEqual([
			[halves[0], null],
			[halves[1], true],
			["Second paragraph", null]
		])
		expect(session.state.selection.$from.parent).toBe(session.state.doc.child(1))
		expect(session.state.selection.$from.parentOffset).toBe(0)
		expect((await reopened(editing)).map(([text, flag]) => [text, flag === true])).toEqual([
			[halves[0], false],
			[halves[1], true],
			["Second paragraph", false]
		])
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(shape(editing)).toEqual([
			["First paragraph", null],
			["Second paragraph", null]
		])
	})

	it("replaces a selection across paragraphs, and leaves a paragraph its own break", async () => {
		const editing = await edit()
		const { editor } = editing

		select(editing, 6)
		expect(editor.execute({ type: "insert.pageBreak" })).toBe(true)
		// The paragraph with a break, split by another.
		select(editing, editing.session.state.doc.child(0).nodeSize + 5)
		expect(editor.execute({ type: "insert.pageBreak" })).toBe(true)
		expect(shape(editing)).toEqual([
			["First", null],
			[" par", true],
			["agraph", true],
			["Second paragraph", null]
		])

		const across = await edit()

		select(across, 6, across.session.state.doc.child(0).nodeSize + 7)
		expect(across.editor.execute({ type: "insert.pageBreak" })).toBe(true)
		expect(shape(across).map(([text]) => text)).toEqual(["First", " paragraph"])
		await reopened(across)
	})

	it("keeps the break when the empty paragraph after it goes", async () => {
		const editing = await edit()
		const { editor, session } = editing

		select(editing, 16)
		expect(editor.execute({ type: "insert.pageBreak" })).toBe(true)

		const joined = joinForward(session.state, session.formats)

		expect(joined !== null && joined !== false && session.dispatch(joined)).toBe(true)
		expect(shape(editing)).toEqual([
			["First paragraph", null],
			["Second paragraph", true]
		])
		expect(await reopened(editing)).toEqual([
			["First paragraph", null],
			["Second paragraph", true]
		])
	})

	it("keeps the break of an empty paragraph a tracked deletion strikes, wherever it is accepted or rejected", async () => {
		for (const saved of [false, true])
			for (const type of ["review.acceptAll", "review.rejectAll"] as const) {
				const editing = await editOdt(
					odtBytes({ automatic: BROKEN, body: '<text:p>One</text:p><text:p text:style-name="P1"/><text:p>Two</text:p>' })
				)
				const { session } = editing

				editing.opened.context.identity.author = "Ann"
				editing.opened.context.review.tracking = true
				select(editing, session.state.doc.child(0).nodeSize + 1)

				const joined = joinForward(session.state, session.formats)

				expect(joined !== null && joined !== false && session.dispatch(joined)).toBe(true)
				expect(shape(editing)).toEqual([
					["One", null],
					["", true],
					["Two", null]
				])

				const back = saved ? await editOdt((await saveOdt(editing)).bytes) : editing

				back.opened.context.review.tracking = false
				expect(await back.editor.execute({ type })).toBe(true)
				expect([saved, type, shape(back)]).toEqual([
					saved,
					type,
					type === "review.acceptAll"
						? [
								["One", null],
								["Two", true]
							]
						: [
								["One", null],
								["", true],
								["Two", null]
							]
				])
				await reopened(back)
			}
	})

	it("takes a break between two paragraphs with the tracked deletion of the mark before it, as an untracked one", async () => {
		for (const tracking of [true, false]) {
			const editing = await editOdt(
				odtBytes({
					automatic: BROKEN,
					body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p><text:p text:style-name="P1">Three</text:p>'
				})
			)
			const { session, opened, editor } = editing

			opened.context.identity.author = "Ann"
			opened.context.review.tracking = tracking
			select(editing, 4)

			const joined = joinForward(session.state, session.formats)

			expect(joined !== null && joined !== false && session.dispatch(joined)).toBe(true)
			if (tracking) expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
			expect([tracking, shape(editing)]).toEqual([
				tracking,
				[
					["OneTwo", null],
					["Three", true]
				]
			])
			await reopened(editing)
		}
	})

	it("leaves a paragraph with a break as it was when a tracked Enter before its text is taken back", async () => {
		const editing = await editOdt(
			odtBytes({
				automatic: BROKEN,
				body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>'
			})
		)
		const { session, opened } = editing
		const at = session.state.doc.child(0).nodeSize + 1
		const { doc } = session.state

		opened.context.identity.author = "Ann"
		opened.context.review.tracking = true
		select(editing, at)

		const split = splitParagraph(session.state, session.formats)

		expect(split !== null && session.dispatch(split)).toBe(true)
		expect(shape(editing)).toHaveLength(3)
		select(editing, at)

		const joined = joinForward(session.state, session.formats)

		expect(joined !== null && joined !== false && session.dispatch(joined)).toBe(true)
		expect(session.state.doc.eq(doc)).toBe(true)
		await reopened(editing)
	})

	describe("of the paragraphs around one a tracked change takes whole", () => {
		const TEXTS = ["Aaa", "Bbb", "Ccc", "Ddd", "Eee"]
		const ORIGINAL = ["Aaa", "|Bbb", "Ccc", "|Ddd", "Eee"]

		const lines = (editing: OdtEditing): string[] => shape(editing).map(([text, flag]) => `${flag === true ? "|" : ""}${text}`)
		// The position before paragraph `index` (each a text of three letters).
		const at = (index: number): number => index * 5

		// The document edited (tracked, unless `type` is undefined) and its changes resolved; saved and opened again.
		async function resolved(
			change: (editing: OdtEditing) => unknown,
			type: "review.acceptAll" | "review.rejectAll" | undefined,
			padding = ""
		): Promise<string[]> {
			const editing = await editOdt(
				odtBytes({
					automatic: BROKEN,
					body: TEXTS.map((text, k) => `<text:p${k % 2 === 1 ? ' text:style-name="P1"' : ""}>${text}</text:p>`).join("") + padding
				})
			)

			editing.opened.context.identity.author = "Ann"
			editing.opened.context.review.tracking = type !== undefined
			await change(editing)
			editing.opened.context.review.tracking = false
			if (type !== undefined) expect(await editing.editor.execute({ type })).toBe(true)

			const out = lines(editing)

			expect(lines(await editOdt((await saveOdt(editing)).bytes))).toEqual(out)

			return out.slice(0, padding === "" ? undefined : 5)
		}

		const move =
			(index: number, direction: 1 | -1) =>
			async (editing: OdtEditing): Promise<void> => {
				select(editing, at(index) + 2)
				expect(await editing.editor.execute({ type: "paragraph.move", direction })).toBe(true)
			}

		it.each([
			[0, 1],
			[1, 1],
			[1, -1],
			[2, 1],
			[2, -1],
			[3, 1],
			[3, -1]
		] as const)("stay through moving paragraph %i by %i, accepted or rejected", async (index, direction) => {
			expect(await resolved(move(index, direction), "review.rejectAll")).toEqual(ORIGINAL)
			expect(await resolved(move(index, direction), "review.acceptAll")).toEqual(await resolved(move(index, direction), undefined))
		})

		it.each([
			[0, 1],
			[1, 0],
			[1, 2],
			[1, 4],
			[2, 3]
		])("stay when a copy of paragraph %i put in before paragraph %i is rejected", async (from, to) => {
			const insert = ({ session }: OdtEditing): void => {
				const { doc, tr } = session.state

				expect(session.dispatch(tr.replace(at(to), at(to), doc.slice(at(from), at(from + 1))))).toBe(true)
			}

			expect(await resolved(insert, "review.rejectAll")).toEqual(ORIGINAL)
		})

		it.each([
			["text", (session: OdtEditing["session"]) => session.state.tr.insertText("new")],
			[
				"paragraphs",
				(session: OdtEditing["session"]) => session.state.tr.replaceSelection(session.state.doc.slice(at(2) + 1, at(3) + 1))
			]
		] as const)("come back when %s typed over a paragraph's start with an Enter is rejected", async (name, make) => {
			const typed = (editing: OdtEditing): void => {
				const { session } = editing

				select(editing, at(1) + 1)

				if (name === "text") {
					const split = splitParagraph(session.state, session.formats)

					expect(split !== null && session.dispatch(split)).toBe(true)
					select(editing, at(1) + 1)
				}

				expect(session.dispatch(make(session))).toBe(true)
				expect(lines(editing).slice(0, 3)).toEqual(["Aaa", name === "text" ? "|new" : "|Ccc", name === "text" ? "Bbb" : "|Bbb"])
			}

			expect(await resolved(typed, "review.rejectAll")).toEqual(ORIGINAL)
		})

		it.each([
			[0, ["|Bbb", "Ccc", "|Ddd", "Eee"]],
			[1, ["Aaa", "Ccc", "|Ddd", "Eee"]],
			[2, ["Aaa", "|Bbb", "|Ddd", "Eee"]],
			[3, ["Aaa", "|Bbb", "Ccc", "Eee"]]
		])("stay when the deletion of paragraph %i is accepted", async (index, left) => {
			const remove = (editing: OdtEditing): void => {
				select(editing, at(index) + 1, at(index + 1) + 1)
				expect(editing.session.dispatch(editing.session.state.tr.deleteSelection())).toBe(true)
			}

			expect(await resolved(remove, "review.acceptAll")).toEqual(left)
			expect(await resolved(remove, "review.rejectAll")).toEqual(ORIGINAL)
		})

		it("stay when the same resolves as one rebuild of the blocks", async () => {
			const padding = "<text:p>Padding</text:p>".repeat(RESOLVE_BULK)
			const all = async (editing: OdtEditing): Promise<void> => {
				const { session } = editing

				await move(1, -1)(editing)

				for (let k = 0; k < RESOLVE_BULK; k++)
					session.dispatch(session.state.tr.insertText("x", session.state.doc.content.size - 9 * k - 3))
			}

			expect(await resolved(all, "review.rejectAll", padding)).toEqual(ORIGINAL)
			expect(await resolved(all, "review.acceptAll", padding)).toEqual(["|Bbb", "Aaa", "Ccc", "|Ddd", "Eee"])
		})

		it("go with an empty paragraph deleted together with the one before it", async () => {
			const editing = await editOdt(
				odtBytes({
					automatic: BROKEN,
					body: '<text:p>One</text:p><text:p text:style-name="P1"/><text:p>Two</text:p>'
				})
			)

			editing.opened.context.identity.author = "Ann"
			editing.opened.context.review.tracking = true
			select(editing, 1, 8)
			expect(editing.session.dispatch(editing.session.state.tr.deleteSelection())).toBe(true)
			expect(await editing.editor.execute({ type: "review.acceptAll" })).toBe(true)
			expect(lines(editing)).toEqual(["Two"])
		})
	})

	it("puts none in while changes are tracked, whose new paragraph the format could not record", async () => {
		const editing = await edit()

		editing.opened.context.identity.author = "Ann"
		editing.opened.context.review.tracking = true
		select(editing, 6)

		const before = shape(editing)

		expect(editing.editor.snapshot().enabled["insert.pageBreak"]).toBe(false)
		expect(editing.editor.execute({ type: "insert.pageBreak" })).toBe(false)
		expect(shape(editing)).toEqual(before)
	})

	it("makes page breaks of ^m in a replacement the same way, and none of ^n", async () => {
		for (const all of [false, true]) {
			const editing = await edit()
			const { session } = editing
			const matches = findInStory(session.state.doc, " ")
			const result = all ? replaceAll(session.state, " ", "a^mb^pc") : null
			const tr = all ? (result !== null && "tr" in result ? result.tr : null) : replaceMatches(session.state, matches, " ", "a^mb^pc")

			if (tr === null) throw new Error("not replaced")

			expect(session.dispatch(tr)).toBe(true)
			expect(holdsBreak(editing)).toBe(false)
			expect(shape(editing)).toEqual([
				["Firsta", null],
				["b", true],
				["cparagraph", null],
				["Seconda", null],
				["b", true],
				["cparagraph", null]
			])
			expect((await reopened(editing)).map(([, flag]) => flag === true)).toEqual([false, true, false, false, true, false])
		}

		const { session } = await edit()

		expect(replaceMatches(session.state, findInStory(session.state.doc, " "), " ", "^n")).toBeNull()
		expect(replaceAll(session.state, " ", "^n")).toEqual({ refused: "unreplaceable" })
	})
})
