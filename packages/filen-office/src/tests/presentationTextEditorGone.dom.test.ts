// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import { PresentationError, type ShapeRef } from "../core/presentation/model"
import type { CommandResult, PresentationSessionApi } from "../dom/presentation/protocol"
import type { TextNavigation } from "../react/presentation/edit/text/navigate"
import { fakeSession, flushAll, mountEditor, SHAPE } from "./presentationTextEditorFixtures.dom"

// The text editor on a body a step took away: it goes to the cell the step names, or closes, the slide's canvas taking
// the focus the body had.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
	document.body.replaceChildren()
})

async function open(nearest: ShapeRef | undefined, answered: Promise<void> = Promise.resolve()) {
	const seen: { ops: DeckOp[]; to: TextNavigation[]; exits: number; refused: string[] } = { ops: [], to: [], exits: 0, refused: [] }
	const session: PresentationSessionApi = {
		...fakeSession(seen.ops, []),
		undo: (): Promise<CommandResult> =>
			answered.then(() => ({ ok: true, revision: 9, dirty: false, gone: nearest === undefined ? {} : { nearest } }))
	}
	const frame = document.createElement("div")
	const canvas = document.createElement("div")
	const host = document.createElement("div")

	frame.className = "fo-slide-frame"
	canvas.tabIndex = 0
	canvas.setAttribute("data-fo-shape-edit", "")
	frame.append(canvas, host)
	document.body.append(frame)

	const { root, editing } = await mountEditor(host, {
		session,
		shape: { ...SHAPE, cell: { row: 2, col: 0 } },
		onNavigate: to => seen.to.push(to),
		onExit: () => seen.exits++,
		onRefused: reason => seen.refused.push(reason)
	})

	return { seen, root, editing, canvas }
}

describe("the text editor whose body a step took away", () => {
	it("goes to the cell named", async () => {
		const nearest: ShapeRef = { ...SHAPE, cell: { row: 1, col: 0 } }
		const { seen, root, editing } = await open(nearest)

		await act(async () => {
			await editing.active?.undo()
		})
		await act(async () => root.unmount())
		expect(seen).toEqual({ ops: [], to: [{ kind: "open", shape: nearest }], exits: 0, refused: [] })
	})

	it("closes with none, the focus it had on the slide's canvas", async () => {
		const { seen, root, editing, canvas } = await open(undefined)

		expect(document.activeElement?.closest("[data-fo-text-editor]")).not.toBeNull()
		await act(async () => {
			await editing.active?.undo()
		})
		expect(document.activeElement).toBe(canvas)
		await flushAll()
		await act(async () => root.unmount())
		expect(seen).toEqual({ ops: [], to: [], exits: 1, refused: [] })
	})

	for (const nearest of [{ ...SHAPE, cell: { row: 1, col: 0 } }, undefined])
		it(`leaves the view as it is when it was left before the answer (${nearest === undefined ? "no" : "a"} cell named)`, async () => {
			const { promise, resolve } = Promise.withResolvers<void>()
			const { seen, root, editing } = await open(nearest, promise)
			const undone = editing.active?.undo()

			await act(async () => root.unmount())
			resolve()
			expect(await undone).toMatchObject({ ok: true })
			await flushAll()
			expect(seen).toEqual({ ops: [], to: [], exits: 0, refused: [] })
		})

	it("closes without a refusal on a cell gone before it opened", async () => {
		const seen = { exits: 0, refused: [] as string[] }
		const host = document.createElement("div")
		const mount = async (shape: ShapeRef): Promise<void> => {
			const { root } = await mountEditor(host, {
				session: {
					...fakeSession([], []),
					textSeed: () => Promise.reject(new PresentationError("unsupported", "no such table cell"))
				},
				shape,
				onExit: () => seen.exits++,
				onRefused: reason => seen.refused.push(reason)
			})

			await act(async () => root.unmount())
		}

		document.body.append(host)
		await mount({ ...SHAPE, cell: { row: 2, col: 0 } })
		expect(seen).toEqual({ exits: 1, refused: [] })
		await mount(SHAPE)
		expect(seen).toEqual({ exits: 2, refused: ["unsupported"] })
	})
})
