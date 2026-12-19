import { describe, expect, it, vi } from "vitest"
import { slideRef, type DeckOp, type Xfrm } from "@filen/office/core/presentation"
import type { SmartArtInfo } from "@filen/office/core/smartart"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { convertibleTextShape, convertSmartArt, smartArtPane } from "@/features/presentation/components/ribbon/insertSmartArt"

// The SmartArt conversions the page sends: Convert to Text and to Shapes put what they make where the diagram was (its
// place among the slide's shapes, as the worker's outline lists them), and Convert to SmartArt takes only one text
// shape of the slide itself.

vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }))

const ref = slideRef(9)
const BOX: Xfrm = { x: 1, y: 2, cx: 300, cy: 200, rot: 0, flipH: false, flipV: false }
const INFO: SmartArtInfo = {
	root: "0",
	nodes: [
		{ id: "a", level: 1, type: "node", text: "A" },
		{ id: "b", level: 2, type: "node", text: "B" }
	],
	deckDefinitions: []
}

function editor(options: { readonly fail?: boolean; readonly info?: SmartArtInfo } = {}) {
	const sent: DeckOp[] = []
	const smartArtShapes = vi.fn(() =>
		options.fail === true
			? Promise.reject(new Error("refused"))
			: Promise.resolve({ shape: { raw: new Uint8Array([1]) }, relationships: [] })
	)
	const session = {
		outline: vi.fn(() =>
			Promise.resolve({
				slide: ref,
				revision: 1,
				shapes: [
					{ id: 2, name: "Title", hidden: false, role: "placeholder" },
					{ id: 4, name: "Diagram", hidden: false, role: "smartart" }
				]
			})
		),
		smartArtShapes,
		smartArtInfo: vi.fn(() => Promise.resolve(options.info ?? INFO))
	} as unknown as PresentationSessionApi

	return {
		sent,
		session,
		smartArtShapes,
		command: (op: DeckOp): Promise<CommandResult> => {
			sent.push(op)

			return Promise.resolve({ ok: true } as CommandResult)
		}
	}
}

describe("SmartArt conversions on the page", () => {
	it("converts to text in the diagram's place, one step", async () => {
		const host = editor()

		expect(await convertSmartArt(host, { slide: ref, id: 4 }, BOX, "text")).toBe(true)
		expect(host.sent).toMatchObject([
			{
				family: "batch",
				ops: [
					{ family: "shape", kind: "delete", shapes: [4] },
					{ family: "shape", kind: "insert", index: 1, shape: { id: 4, name: "TextBox 3", txBox: true } }
				]
			}
		])
	})

	it("converts to text from the outline read at the click, with the pane's unsent text in it", async () => {
		const host = editor({ info: { ...INFO, nodes: [{ id: "a", level: 1, type: "node", text: "A typed" }, ...INFO.nodes.slice(1)] } })
		const target = { slide: ref, id: 4 }
		const settled = vi.fn()

		smartArtPane.setDraft(
			"b",
			() => ({ family: "smartart", kind: "setNodeText", target, node: "b", text: "B unsent" }),
			vi.fn(),
			settled
		)

		try {
			expect(await convertSmartArt(host, target, BOX, "text")).toBe(true)
		} finally {
			smartArtPane.reset()
		}

		const runs = (op: DeckOp | undefined): string[] => {
			if (op?.family !== "batch") return []

			const insert = op.ops[1]?.family === "batch" ? op.ops[1].ops[1] : undefined

			return insert?.family === "shape" && insert.kind === "insert"
				? (insert.shape.text?.paragraphs ?? []).flatMap(paragraph => paragraph.runs.map(run => ("text" in run ? run.text : "")))
				: []
		}

		expect(host.sent).toMatchObject([{ family: "batch", ops: [{ kind: "setNodeText", node: "b" }, { family: "batch" }] }])
		expect(runs(host.sent[0])).toEqual(["A typed", "B unsent"])
		expect(settled).toHaveBeenCalledWith(expect.objectContaining({ node: "b" }), true)
	})

	it("converts to shapes from the worker's group, pasted under the diagram's id and put back in its place", async () => {
		const host = editor()

		expect(await convertSmartArt(host, { slide: ref, id: 4 }, BOX, "shapes")).toBe(true)
		expect(host.smartArtShapes).toHaveBeenCalledWith({ slide: ref, id: 4 }, { group: "Group 3", shape: "Shape" })
		expect(host.sent).toMatchObject([
			{
				ops: [
					{ kind: "delete", shapes: [4] },
					{ kind: "paste", ids: [4], dx: 0, dy: 0 },
					{ kind: "zOrder", shapes: [4], to: 1 }
				]
			}
		])
	})

	it("converts to shapes after the pane's unsent text is sent and answered, so the shapes are laid out with it", async () => {
		const host = editor()
		const target = { slide: ref, id: 4 }
		const settled = vi.fn()

		host.smartArtShapes.mockImplementation(() => {
			expect(host.sent).toMatchObject([{ kind: "setNodeText", node: "b", text: "B unsent" }])
			expect(settled).toHaveBeenCalledWith(expect.objectContaining({ node: "b" }), true)

			return Promise.resolve({ shape: { raw: new Uint8Array([1]) }, relationships: [] })
		})

		// The field's text counts as sent once taken.
		let unsent = true

		smartArtPane.setDraft(
			"b",
			() => {
				if (!unsent) return undefined

				unsent = false

				return { family: "smartart", kind: "setNodeText", target, node: "b", text: "B unsent" }
			},
			vi.fn(),
			settled
		)

		try {
			expect(await convertSmartArt(host, target, BOX, "shapes")).toBe(true)
		} finally {
			smartArtPane.reset()
		}

		expect(host.smartArtShapes).toHaveBeenCalledTimes(1)
		expect(host.sent).toMatchObject([
			{ family: "smartart", kind: "setNodeText", node: "b" },
			{
				ops: [
					{ kind: "delete", shapes: [4] },
					{ kind: "paste", ids: [4] },
					{ kind: "zOrder", shapes: [4] }
				]
			}
		])
	})

	it("keeps the pane's unsent text and converts nothing when sending it is refused", async () => {
		const host = editor()
		const target = { slide: ref, id: 4 }
		const settled = vi.fn()
		const refusing = {
			...host,
			command: (op: DeckOp): Promise<CommandResult> => {
				host.sent.push(op)

				return Promise.resolve({ ok: false } as CommandResult)
			}
		}

		smartArtPane.setDraft(
			"b",
			() => ({ family: "smartart", kind: "setNodeText", target, node: "b", text: "B unsent" }),
			vi.fn(),
			settled
		)

		try {
			expect(await convertSmartArt(refusing, target, BOX, "shapes")).toBe(false)
		} finally {
			smartArtPane.reset()
		}

		expect(settled).toHaveBeenCalledWith(expect.objectContaining({ node: "b" }), false)
		expect(host.smartArtShapes).not.toHaveBeenCalled()
		expect(host.sent).toMatchObject([{ kind: "setNodeText" }])
	})

	it("sends nothing when the worker refuses, or the diagram is not on the slide itself", async () => {
		const failing = editor({ fail: true })

		expect(await convertSmartArt(failing, { slide: ref, id: 4 }, BOX, "shapes")).toBe(false)
		expect(failing.sent).toEqual([])

		const missing = editor()

		expect(await convertSmartArt(missing, { slide: ref, id: 7 }, BOX, "text")).toBe(false)
		expect(missing.sent).toEqual([])
	})

	it("offers Convert to SmartArt for one text shape of the slide itself in a PowerPoint deck", () => {
		const layer = (id: number, role: string) => ({
			shape: { slide: ref, id },
			box: { id, xfrm: BOX, ...(role === "shape" ? { body: "shape" } : {}) },
			role,
			drawing: {},
			matrix: [1, 0, 0, 1, 0, 0]
		})
		const render = { ref, layers: [layer(2, "shape"), layer(5, "picture")] } as unknown as SlideRender
		const pptx = { info: { format: "pptx" } as OpenInfo, render }

		expect(convertibleTextShape(pptx, { slide: ref, ids: [2] })?.id).toBe(2)
		expect(convertibleTextShape(pptx, { slide: ref, ids: [5] })).toBeUndefined()
		expect(convertibleTextShape(pptx, { slide: ref, ids: [2, 5] })).toBeUndefined()
		expect(convertibleTextShape({ ...pptx, info: { format: "odp" } as OpenInfo }, { slide: ref, ids: [2] })).toBeUndefined()
	})
})
