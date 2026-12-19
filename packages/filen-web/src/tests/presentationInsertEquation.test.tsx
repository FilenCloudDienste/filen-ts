// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { EditorState, TextSelection } from "prosemirror-state"
import { latexEquation, ommlLatex, slideRef, type DeckOp, type MathRun, type Run, type TextBody } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { bodyToDoc, createShapeSelection, createTextEditing, type TextEditController } from "@filen/office/react/presentation"
import { insertEquationGroups } from "@/features/presentation/components/ribbon/insertEquation"
import type { PresentationRibbonContext, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import "@/lib/i18n"

// Insert ▸ Equation on a slide: offered only where the deck can be edited; in text being edited a new equation goes in
// at the caret (the one selected there replaced), else into a text box of its own; the equation of the one shape
// selected opened as its LaTeX and replaced in its text. An OpenDocument deck takes a new equation as an object of its
// own even while text is edited.

const EMU = 9525
const ref = slideRef(256)

function infoOf(format: "pptx" | "odp"): OpenInfo {
	return {
		format,
		slides: [{ ref, hidden: false }],
		size: { cx: 960 * EMU, cy: 540 * EMU },
		editable: true
	} as unknown as OpenInfo
}

function mathRun(latex: string): MathRun {
	const read = latexEquation(latex, true)

	if (!read.ok) throw new Error(`no equation for ${latex}`)

	return read.run
}

function mathRunsOf(body: TextBody | undefined): MathRun[] {
	return (body?.paragraphs ?? []).flatMap(paragraph => paragraph.runs).filter((run: Run): run is MathRun => run.kind === "math")
}

interface Harness {
	readonly editor: PresentationRibbonEditor
	readonly sent: DeckOp[]
}

// A body being edited: its ProseMirror state, the caret at `caret` (a document position), commands run on it.
function editedBody(
	body: TextBody,
	caret: number
): { readonly controller: TextEditController; readonly run: ReturnType<typeof vi.fn>; readonly state: () => EditorState } {
	const { doc } = bodyToDoc(body)
	let state = EditorState.create({ doc, selection: TextSelection.create(doc, caret) })
	const run = vi.fn((command: (state: EditorState, dispatch?: (tr: EditorState["tr"]) => void) => boolean) =>
		command(state, tr => {
			state = state.apply(tr)
		})
	)
	const stub = {
		shape: { slide: ref, id: 3 },
		get state() {
			return state
		},
		run,
		subscribe: () => () => undefined
	}

	return { controller: stub as unknown as TextEditController, run, state: () => state }
}

function mathNodes(state: EditorState): MathRun[] {
	const found: MathRun[] = []

	state.doc.descendants(node => {
		if (node.type.name === "math")
			found.push({ kind: "math", omml: String(node.attrs["omml"]), text: String(node.attrs["text"]), rPr: {} })
	})

	return found
}

function harness(
	options: { format?: "pptx" | "odp"; selected?: { id: number; body: TextBody }; editing?: TextEditController } = {}
): Harness {
	const selection = createShapeSelection()
	const sent: DeckOp[] = []
	const render = { ref, index: 0, revision: 1, layers: [] } as unknown as SlideRender

	selection.show(ref)

	if (options.selected !== undefined) selection.set([options.selected.id])

	const body = options.selected?.body
	const session = {
		render: vi.fn(() => Promise.resolve([render])),
		textSeed: vi.fn(() =>
			body === undefined
				? Promise.reject(new Error("no text"))
				: Promise.resolve({ shape: { slide: ref, id: options.selected?.id ?? 0 }, revision: 1, body, resolved: [] })
		)
	} as unknown as PresentationSessionApi
	const text = createTextEditing()

	if (options.editing !== undefined) text.set(options.editing)

	const editor: PresentationRibbonEditor = {
		info: infoOf(options.format ?? "pptx"),
		render: undefined,
		selection,
		session,
		text,
		command: (op: DeckOp): Promise<CommandResult> => {
			sent.push(op)

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	}

	return { editor, sent }
}

function context(
	editor: PresentationRibbonEditor | undefined,
	extra: { readonly editable?: boolean; readonly masterView?: boolean } = {}
): PresentationRibbonContext {
	return {
		editable: extra.editable ?? true,
		masterView: extra.masterView ?? false,
		phone: false,
		selection: new Set(),
		t: i18n.t.bind(i18n),
		...(editor === undefined ? {} : { editor })
	}
}

function renderGroup(editor: PresentationRibbonEditor): void {
	const group = insertEquationGroups(context(editor)).find(candidate => candidate.id === "equation")

	if (group === undefined) throw new Error("no equation group")

	render(<>{group.content}</>)
}

function latexField(): HTMLTextAreaElement {
	return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "LaTeX" })
}

afterEach(() => {
	cleanup()
})

describe("Insert ▸ Equation on a slide", () => {
	it("is offered only where the deck is edited, outside the master view", () => {
		const { editor } = harness()

		expect(insertEquationGroups(context(editor)).map(group => group.id)).toEqual(["equation"])
		expect(insertEquationGroups(context(editor, { editable: false }))).toEqual([])
		expect(insertEquationGroups(context(editor, { masterView: true }))).toEqual([])
		expect(insertEquationGroups(context(undefined))).toEqual([])
	})

	it("puts a new equation typed as LaTeX into a text box of its own", async () => {
		const { editor, sent } = harness()

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Insert equation" })
		fireEvent.change(latexField(), { target: { value: "x=\\frac{1}{2}" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})

		const op = sent[0] as Extract<DeckOp, { family: "shape"; kind: "insert" }>

		expect(op).toMatchObject({ family: "shape", kind: "insert", slide: ref })

		const runs = mathRunsOf(op.shape.text)

		expect(runs).toHaveLength(1)
		expect(ommlLatex(runs[0]?.omml ?? "")).toMatchObject({ latex: "x=\\frac{1}{2}", display: true })
	})

	it("keeps an equation that does not parse from going in, saying why", async () => {
		const { editor, sent } = harness()

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Insert equation" })
		fireEvent.change(latexField(), { target: { value: "\\frac{1}" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		await waitFor(() => {
			expect(latexField().getAttribute("aria-invalid")).toBe("true")
		})
		expect(sent).toEqual([])
	})

	it("opens the selected shape's equation as its LaTeX and replaces it in the shape's text", async () => {
		const before = mathRun("a^2")
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: { algn: "ctr" }, runs: [before] }] }
		const { editor, sent } = harness({ selected: { id: 7, body } })

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Edit equation" })
		expect(latexField().value).toBe("a^2")

		fireEvent.change(latexField(), { target: { value: "b_1" } })
		fireEvent.click(screen.getByRole("button", { name: "Update" }))

		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})

		const op = sent[0] as Extract<DeckOp, { family: "text"; kind: "setText" }>

		expect(op).toMatchObject({ family: "text", kind: "setText", target: { slide: ref, id: 7 } })

		const runs = mathRunsOf(op.body)

		expect(runs).toHaveLength(1)
		expect(ommlLatex(runs[0]?.omml ?? "")).toMatchObject({ latex: "b_1", display: true })
	})

	it("puts a new equation in at the caret of the text being edited, choosing its line, sending no deck command", async () => {
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "ab", rPr: {} }] }] }
		const edited = editedBody(body, 2)
		const { editor, sent } = harness({ editing: edited.controller })

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Insert equation" })
		expect(screen.getByRole("switch", { name: "On its own line" })).toBeTruthy()
		fireEvent.change(latexField(), { target: { value: "x^2" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		await waitFor(() => {
			expect(edited.run).toHaveBeenCalledTimes(1)
		})

		const runs = mathNodes(edited.state())

		expect(runs).toHaveLength(1)
		expect(ommlLatex(runs[0]?.omml ?? "")).toMatchObject({ latex: "x^2", display: false })
		// Between a and b, where the caret was (the equation's node holds its characters).
		expect(edited.state().doc.textContent).toBe("ax^2b")
		expect(sent).toEqual([])
	})

	it("replaces the equation selected at the caret in place, its line kept", async () => {
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [mathRun("a^2")] }] }
		// A caret in a paragraph holding one equation and nothing else: that equation is the one edited.
		const edited = editedBody(body, 1)
		const { editor, sent } = harness({ editing: edited.controller })

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Edit equation" })
		expect(latexField().value).toBe("a^2")
		expect(screen.queryByRole("switch", { name: "On its own line" })).toBeNull()

		fireEvent.change(latexField(), { target: { value: "b_1" } })
		fireEvent.click(screen.getByRole("button", { name: "Update" }))

		await waitFor(() => {
			expect(edited.run).toHaveBeenCalledTimes(1)
		})

		const runs = mathNodes(edited.state())

		expect(runs).toHaveLength(1)
		expect(ommlLatex(runs[0]?.omml ?? "")).toMatchObject({ latex: "b_1", display: true })
		expect(sent).toEqual([])
	})

	it("inserts into an OpenDocument deck as an object of its own, even while text is edited", async () => {
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "ab", rPr: {} }] }] }
		const edited = editedBody(body, 2)
		const { editor, sent } = harness({ format: "odp", editing: edited.controller })

		renderGroup(editor)
		fireEvent.click(screen.getByRole("button", { name: "Equation" }))
		await screen.findByRole("dialog", { name: "Insert equation" })
		expect(screen.queryByRole("switch", { name: "On its own line" })).toBeNull()
		fireEvent.change(latexField(), { target: { value: "\\sqrt{2}" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})

		const op = sent[0] as Extract<DeckOp, { family: "shape"; kind: "insert" }>

		expect(op).toMatchObject({ family: "shape", kind: "insert", slide: ref })
		expect(mathRunsOf(op.shape.text)).toHaveLength(1)
		expect(edited.run).not.toHaveBeenCalled()
		expect(mathNodes(edited.state())).toEqual([])
	})
})
