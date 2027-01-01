// @vitest-environment jsdom

import { StrictMode, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfAnnotationInfo } from "@filen/office/core/pdfedit/annotations"
import { MupdfPdfDocument, PageViewport, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditPhase, PdfEditSwap } from "@/features/pdf/session/swap"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

// Where the focus goes as annotations are placed, edited, changed and deleted, on a page column inside the preview
// overlay with an editor that answers a moment later: to the selected annotation, else to the page column, and never
// away from a control the user went to.

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const overlays = await import("@/features/pdf/annotations/annotationOverlays")
const { annotationStoreOf } = await import("@/features/pdf/annotations/annotationStore")

type Change = (session: PdfEditSessionModel) => Promise<unknown>
type OverlayName = keyof typeof overlays

const BOX: PdfAnnotationInfo = {
	page: 0,
	id: 9,
	type: "FreeText",
	rect: [100, 100, 300, 140],
	color: [0, 0, 0],
	interiorColor: null,
	opacity: 1,
	width: 1,
	author: "",
	created: null,
	modified: null,
	text: "Hi",
	replyTo: null,
	geometry: "rect",
	locked: false
}
const PLACED: PdfAnnotationInfo = { ...BOX, id: 77, rect: [300, 300, 500, 340] }

const turn = () => new Promise(resolve => setTimeout(resolve, 0))

// Long enough for a change to be made, rendered and its page read again: each of these waits for the one before.
async function settled(): Promise<void> {
	for (let step = 0; step < 8; step++) await act(turn)
}

// The page column in the overlay, on an editor holding `annotations`; a change makes them what `after` answers.
async function open(
	tool: OverlayName,
	options: {
		readonly variant?: string
		readonly annotations?: readonly PdfAnnotationInfo[]
		readonly after?: (command: string) => readonly PdfAnnotationInfo[]
	} = {}
) {
	let annotations = options.annotations ?? []
	let snapshot = { document: {}, touched: [0], state: { revision: 1 } }
	const listeners = new Set<() => void>()
	// `read`: what a read of the page's annotations waits for.
	const control: { finish: () => void; scrollAway: () => void; read: Promise<void> } = {
		finish: () => undefined,
		scrollAway: () => undefined,
		read: Promise.resolve()
	}
	const change = (next: readonly PdfAnnotationInfo[]): void => {
		annotations = next
		snapshot = { ...snapshot, document: {} }

		for (const listener of listeners) listener()
	}
	const dispatch = async (command: string) => {
		await Promise.resolve()
		change(options.after?.(command) ?? annotations)

		return { state: { revision: 1 }, ...(annotations.includes(PLACED) ? { created: { page: 0, id: PLACED.id } } : {}) }
	}
	const session = {
		dispatch,
		dispatchText: dispatch,
		engine: {
			call: async (op: string) => {
				if (op !== "annotations") throw new Error("not read here")

				await control.read
				await turn()

				return [{ page: 0, annotations }]
			}
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => listeners.delete(listener)
		},
		getSnapshot: () => snapshot
	} as unknown as PdfEditSessionModel
	const swap = {
		warm: vi.fn(),
		getSnapshot: () => ({ kind: "editing", session }) as unknown as PdfEditPhase
	} as unknown as PdfEditSwap
	const store = annotationStoreOf(swap)
	const document = Object.assign(Object.create(MupdfPdfDocument.prototype) as PdfDomDocument, {
		getPage: () => Promise.resolve({ getTextContent: () => Promise.resolve({ items: [] }) })
	})
	const viewport = new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 0 })

	store.bind(session)

	function Viewer() {
		const [active, setActive] = useState<OverlayName | null>(tool)
		const Overlay = active === null ? null : overlays[active]

		control.finish = () => {
			setActive("SelectOverlay")
		}
		control.scrollAway = () => {
			setActive(null)
		}

		return (
			<div
				role="dialog"
				tabIndex={-1}
			>
				<input aria-label="search" />
				<div data-preview-surface="">
					<div
						className="fo-pdf-scroller"
						tabIndex={-1}
					>
						{Overlay === null ? null : (
							<Overlay
								context={fakeToolContext({
									swap,
									finish: control.finish,
									edit: (run: Change) => void run(session).catch(() => undefined)
								})}
								page={0}
								viewport={viewport}
								widgets={null}
								editing
								document={document}
								variant={options.variant ?? null}
							/>
						)}
					</div>
				</div>
			</div>
		)
	}

	// As the app runs in development: its simulated unmounts take no focus from a text box just opened.
	const view = render(
		<StrictMode>
			<Viewer />
		</StrictMode>
	)
	const element = (selector: string): HTMLElement => {
		const found = view.container.querySelector<HTMLElement>(selector)

		if (found === null) throw new Error(`no ${selector}`)

		return found
	}

	await settled()

	return {
		store,
		change,
		control,
		overlay: screen.getByRole("dialog"),
		search: screen.getByRole("textbox", { name: "search" }),
		pages: element(".fo-pdf-scroller"),
		layer: () => element("[data-pdf-annotation-layer]"),
		editor: () => element("textarea"),
		annotation: (id: number) => element(`[data-annotation="${String(id)}"]`)
	}
}

type Opened = Awaited<ReturnType<typeof open>>

// A press on the page as the browser makes it: the focus goes to the nearest focusable element around what was pressed.
function press(target: HTMLElement, from: readonly [number, number], to = from): void {
	fireEvent.pointerDown(target, { clientX: from[0], clientY: from[1], button: 0, pointerId: 1 })

	if (target.isConnected) target.closest<HTMLElement>("[tabindex]")?.focus()
	if (to !== from) fireEvent.pointerMove(target, { clientX: to[0], clientY: to[1], button: 0, pointerId: 1 })

	fireEvent.pointerUp(target, { clientX: to[0], clientY: to[1], button: 0, pointerId: 1 })
}

function typeBox(opened: Opened, text: string): void {
	press(opened.layer(), [300, 300])
	fireEvent.change(opened.editor(), { target: { value: text } })
}

const selectedId = (opened: Opened) => opened.store.getState().selected?.id

beforeEach(() => {
	Element.prototype.setPointerCapture = () => undefined
})

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(Element.prototype, "setPointerCapture")
})

describe("the focus after an annotation is placed", () => {
	it("goes to a text box ended by a press elsewhere on the page, or with Ctrl+Enter", async () => {
		for (const end of [
			(opened: Opened) => {
				press(opened.layer(), [50, 700])
			},
			(opened: Opened) => {
				fireEvent.keyDown(opened.editor(), { key: "Enter", ctrlKey: true })
			}
		]) {
			const opened = await open("TextBoxOverlay", { after: () => [PLACED] })

			typeBox(opened, "A note")
			end(opened)
			await settled()

			expect(selectedId(opened)).toBe(PLACED.id)
			expect(document.activeElement).toBe(opened.annotation(PLACED.id))
			cleanup()
		}
	})

	it.each([
		["a rectangle", "ShapesOverlay", "Square"],
		["a line", "ShapesOverlay", "Line"],
		["a measurement", "MeasureOverlay", "distance"],
		["a stamp", "StampOverlay", "Approved"]
	] as const)("goes to %s", async (_name, tool, variant) => {
		const opened = await open(tool, { variant, after: () => [PLACED] })

		press(opened.layer(), [300, 300], variant === "Approved" ? [300, 300] : [500, 340])
		await settled()

		expect(selectedId(opened)).toBe(PLACED.id)
		expect(document.activeElement).toBe(opened.annotation(PLACED.id))
	})

	it("goes to a highlight once its tool ends, which stays for the next one", async () => {
		const opened = await open("MarkupOverlay", { variant: "Highlight", after: () => [PLACED] })

		press(opened.layer(), [300, 300], [500, 300])
		await settled()
		expect(selectedId(opened)).toBe(PLACED.id)
		expect(document.activeElement).toBe(opened.pages)

		act(opened.control.finish)
		expect(document.activeElement).toBe(opened.annotation(PLACED.id))
	})

	it("stays in a field the user went to while the annotation was made", async () => {
		const opened = await open("TextBoxOverlay", { after: () => [PLACED] })

		typeBox(opened, "A note")
		act(() => {
			opened.search.focus()
		})
		await settled()

		expect(selectedId(opened)).toBe(PLACED.id)
		expect(document.activeElement).toBe(opened.search)
	})

	it("goes to an annotation selected with the focus left on the overlay", async () => {
		const opened = await open("SelectOverlay", { annotations: [BOX] })

		opened.overlay.focus()
		act(() => {
			opened.store.selectRef({ page: 0, id: BOX.id })
		})

		expect(document.activeElement).toBe(opened.annotation(BOX.id))
	})
})

describe("the focus when what had it leaves the page", () => {
	it("goes to the pages after Escape in a new text box, and after an edit of an existing one", async () => {
		const placing = await open("TextBoxOverlay")

		typeBox(placing, "Dropped")
		fireEvent.keyDown(placing.editor(), { key: "Escape" })
		await settled()
		expect(document.activeElement).toBe(placing.pages)
		cleanup()

		for (const key of [{ key: "Escape" }, { key: "Enter", ctrlKey: true }]) {
			const opened = await open("SelectOverlay", { annotations: [BOX] })

			fireEvent.doubleClick(opened.annotation(BOX.id))
			expect(document.activeElement).toBe(opened.editor())
			fireEvent.change(opened.editor(), { target: { value: "Hi there" } })
			fireEvent.keyDown(opened.editor(), key)
			await settled()

			expect(selectedId(opened)).toBeUndefined()
			expect(document.activeElement).toBe(opened.pages)
			cleanup()
		}
	})

	it("comes back to the selected annotation once its page is read again after a change", async () => {
		const opened = await open("SelectOverlay", { annotations: [BOX] })

		press(opened.annotation(BOX.id), [150, 120])
		expect(document.activeElement).toBe(opened.annotation(BOX.id))

		let answer: () => void = () => undefined

		opened.control.read = new Promise(resolve => {
			answer = resolve
		})
		// An undone move, say: same annotation, another place.
		act(() => {
			opened.change([{ ...BOX, rect: [110, 100, 310, 140] }])
		})
		await settled()
		expect(document.activeElement).toBe(opened.pages)

		answer()
		await settled()
		expect(document.activeElement).toBe(opened.annotation(BOX.id))
	})

	it("goes to the pages when the selected annotation is undone, and stays there when it is redone", async () => {
		const opened = await open("SelectOverlay", { annotations: [BOX] })

		press(opened.annotation(BOX.id), [150, 120])
		act(() => {
			opened.change([])
		})
		await settled()
		expect(selectedId(opened)).toBeUndefined()
		expect(document.activeElement).toBe(opened.pages)

		act(() => {
			opened.change([BOX])
		})
		await settled()
		expect(document.activeElement).toBe(opened.pages)
	})

	it("goes to the pages when the popover deletes the annotation, or the page scrolls out of view", async () => {
		const deleting = await open("SelectOverlay", { annotations: [BOX], after: () => [] })

		act(() => {
			deleting.store.selectRef({ page: 0, id: BOX.id })
		})

		const button = screen.getByRole("button", { name: "previewPdfAnnotDelete" })

		button.focus()
		fireEvent.click(button)
		await settled()
		expect(document.activeElement).toBe(deleting.pages)
		cleanup()

		const scrolling = await open("SelectOverlay", { annotations: [BOX] })

		press(scrolling.annotation(BOX.id), [150, 120])
		act(scrolling.control.scrollAway)
		await settled()
		expect(document.activeElement).toBe(scrolling.pages)
	})
})
