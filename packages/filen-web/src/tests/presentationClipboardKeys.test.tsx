// @vitest-environment jsdom

import "@/tests/support/officeKeys"
import { useRef } from "react"
import { toast } from "sonner"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { slideRef, type DeckOp, type ShapeClip, type SlideClip, type SlideRef } from "@filen/office/core/presentation"
import type { ClipRequest, ClipResult, CommandResult, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection, type ShapeSelection } from "@filen/office/react/presentation"
import { i18n } from "@/lib/i18n"
import { SlideListContextMenu } from "@/features/presentation/components/contextMenu"
import { usePresentationClipboard, type PresentationClipboardCommands } from "@/features/presentation/hooks/usePresentationClipboard"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import {
	PresentationEditorContext,
	type PresentationEditor,
	type PresentationEditorScope
} from "@/features/presentation/hooks/usePresentationSession"
import { PresentationJobRefused } from "@/features/presentation/lib/presentationJobs"
import { clipboardPayload, forgetClips, heldClip } from "@/features/presentation/lib/presentationClipboard"

// Ctrl/Cmd+X, C and V on the slide and in the slide list (the browser's clipboard events), and the menus' Cut, Copy
// and Paste: a copy holds the worker's clip, a cut deletes what it copied as a step of its own, a paste of the held clip
// pastes it as one op and selects what it made, and a body being typed in keeps its own clipboard.

const jobs = vi.hoisted(() => ({ run: vi.fn<() => Promise<never>>() }))

vi.mock("@/features/presentation/lib/presentationJobs", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/presentation/lib/presentationJobs")>()),
	runPresentationJob: jobs.run
}))

const EMU = 9525
const SLIDE = slideRef(1)
const LAYOUT = slideRef(900)

function slideRender(ref: SlideRef = SLIDE): SlideRender {
	const layer = (id: number, x: number) => ({
		shape: { slide: ref, id },
		role: "shape",
		drawing: { width: 100, height: 100 },
		matrix: [1, 0, 0, 1, x, 100],
		box: { id, xfrm: { x: x * EMU, y: 100 * EMU, cx: 100 * EMU, cy: 100 * EMU, rot: 0, flipH: false, flipV: false } }
	})

	return {
		ref,
		index: 0,
		revision: 1,
		hidden: false,
		background: {},
		layers: [layer(2, 100), layer(3, 400)],
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

const CLIP: ShapeClip = {
	kind: "shapes",
	format: "pptx",
	slide: SLIDE,
	shapes: [{ raw: new TextEncoder().encode("<p:sp/>") }],
	boxes: [{ x: 100 * EMU, y: 100 * EMU, cx: 100 * EMU, cy: 100 * EMU, rot: 0, flipH: false, flipV: false }],
	relationships: [],
	text: [["Hello"]]
}

const SLIDES_CLIP = { kind: "slides", format: "pptx", slides: [slideRef(1)], text: [["Hello"]] } as unknown as SlideClip

interface Harness {
	readonly selection: ShapeSelection
	readonly commands: DeckOp[]
	readonly clips: ClipRequest[]
	readonly commandsApi: { current: PresentationClipboardCommands | undefined }
	readonly run: ReturnType<typeof vi.fn>
	readonly takePictures: ReturnType<typeof vi.fn>
	// Pictures the slide's own paste handler took (a paste the document's listener left to it).
	readonly dropped: ReturnType<typeof vi.fn>
}

// `master`: the Slide Master view is open on a layout (the canvas shows it; the slide list's selection stays set).
// `slides`: how many the deck has, with those selected and the one in view (indices).
function mount({
	master = false,
	slides = 2,
	selected = [0],
	current = 0
}: { master?: boolean; slides?: number; selected?: readonly number[]; current?: number } = {}): Harness {
	const selection = createShapeSelection()
	const commands: DeckOp[] = []
	const clips: ClipRequest[] = []
	const commandsApi: Harness["commandsApi"] = { current: undefined }
	const run = vi.fn(() => Promise.resolve(true))
	const takePictures = vi.fn()
	const dropped = vi.fn()
	const refs = Array.from({ length: slides }, (_, index) => slideRef(index + 1))
	const info = { format: "pptx", size: { cx: 960 * EMU, cy: 540 * EMU }, editable: true }
	const session = {
		clip: (request: ClipRequest) => {
			clips.push(request)

			return Promise.resolve({ ok: true, clip: request.kind === "slides" ? SLIDES_CLIP : CLIP } as ClipResult)
		},
		clipParts: vi.fn(),
		image: vi.fn()
	}
	const editor = {
		editable: true,
		current,
		currentRef: refs[current],
		selection: refs.filter((_, index) => selected.includes(index)),
		document: {
			session,
			info,
			renders: new Map([
				[SLIDE, slideRender()],
				[LAYOUT, slideRender(LAYOUT)]
			]),
			slides: refs.map(ref => ({ ref, hidden: false }))
		},
		command: (op: DeckOp) => {
			commands.push(op)

			return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
		},
		run
	} as unknown as PresentationEditor

	function Editor() {
		const rootRef = useRef<HTMLDivElement | null>(null)

		commandsApi.current = usePresentationClipboard({
			editor,
			canvas: master ? LAYOUT : SLIDE,
			masterView: master,
			selection,
			slideEditor: { info } as unknown as PresentationRibbonEditor,
			rootRef,
			takePictures,
			t: i18n.getFixedT(null, "preview")
		})

		return (
			<div ref={rootRef}>
				<div
					className="fo-slide-rail"
					data-testid="rail"
					tabIndex={0}
				/>
				<div onPasteCapture={dropped}>
					<div
						data-fo-shape-edit=""
						data-testid="layer"
						tabIndex={0}
					/>
				</div>
				<div data-fo-text-editor="">
					<div
						contentEditable
						data-testid="body"
						tabIndex={0}
					/>
				</div>
			</div>
		)
	}

	selection.show(master ? LAYOUT : SLIDE)
	selection.set([2])
	render(<Editor />)

	return { selection, commands, clips, commandsApi, run, takePictures, dropped }
}

// `target`: what the browser sends the event to, the focused element unless given.
function clipboardEvent(
	type: "copy" | "cut" | "paste",
	data: { html?: string; text?: string; files?: readonly File[] } = {},
	target: Element | null = document.activeElement
): Event {
	const event = new Event(type, { bubbles: true, cancelable: true })

	Object.defineProperty(event, "clipboardData", {
		value: {
			getData: (format: string) => (format === "text/html" ? (data.html ?? "") : format === "text/plain" ? (data.text ?? "") : ""),
			setData: () => undefined,
			files: data.files ?? []
		}
	})

	act(() => {
		target?.dispatchEvent(event)
	})

	return event
}

afterEach(() => {
	cleanup()
	forgetClips()
})

describe("the presentation clipboard's keys", () => {
	it("copies the selected objects on Ctrl/Cmd+C and pastes them back on Ctrl/Cmd+V, one step down and right", async () => {
		const h = mount()

		screen.getByTestId("layer").focus()

		expect(clipboardEvent("copy").defaultPrevented).toBe(true)
		await waitFor(() => {
			expect(heldClip()?.clip).toBe(CLIP)
		})
		expect(h.clips).toEqual([{ kind: "shapes", slide: SLIDE, shapes: [2] }])

		const held = heldClip()

		if (held === undefined) throw new Error("no clip")

		expect(clipboardEvent("paste", clipboardPayload(held)).defaultPrevented).toBe(true)
		await waitFor(() => {
			expect(h.commands).toHaveLength(1)
		})
		expect(h.commands[0]).toMatchObject({ family: "shape", kind: "paste", slide: SLIDE, dx: 10 * EMU, dy: 10 * EMU })
	})

	it("cuts as the copy, then the delete of what it copied", async () => {
		const h = mount()

		screen.getByTestId("layer").focus()
		clipboardEvent("cut")
		await waitFor(() => {
			expect(h.commands).toEqual([{ family: "shape", kind: "delete", slide: SLIDE, shapes: [2] }])
		})
		expect(h.selection.getSnapshot().ids).toEqual([])
	})

	it("shows the slide after the ones a cut takes, as a delete does, whichever end of the selection is in view", async () => {
		const h = mount({ slides: 5, selected: [0, 1, 2], current: 2 })

		screen.getByTestId("rail").focus()
		clipboardEvent("cut")
		await waitFor(() => {
			expect(h.run).toHaveBeenCalledExactlyOnceWith({ family: "slide", kind: "delete", slides: [1, 2, 3] }, 0)
		})
	})

	// Firefox sends the event to the body when the focused element holds no text selection.
	it.each(["body", "layer"])("pastes a picture on the slide once with the event sent to the %s", target => {
		const h = mount()
		const picture = new File([Uint8Array.of(1)], "image.png", { type: "image/png" })

		screen.getByTestId("layer").focus()

		const event = clipboardEvent("paste", { files: [picture] }, target === "body" ? document.body : screen.getByTestId("layer"))

		expect(event.defaultPrevented).toBe(true)
		expect(h.takePictures).toHaveBeenCalledExactlyOnceWith([picture])
		expect(h.dropped).not.toHaveBeenCalled()
	})

	it("leaves a body being typed in its own clipboard", () => {
		const h = mount()

		screen.getByTestId("body").focus()

		expect(clipboardEvent("copy").defaultPrevented).toBe(false)
		expect(clipboardEvent("paste", { text: "typed" }).defaultPrevented).toBe(false)
		expect(h.clips).toEqual([])
	})

	it("does nothing on the slide with nothing selected", () => {
		const h = mount()

		act(() => {
			h.selection.clear()
		})
		screen.getByTestId("layer").focus()

		expect(clipboardEvent("copy").defaultPrevented).toBe(false)
		expect(h.clips).toEqual([])
	})
})

describe("copying slides whose deck closes while their picture is made", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	it("writes the text and HTML alone and shows no error", async () => {
		const written: string[][] = []
		const error = vi.spyOn(toast, "error")

		vi.stubGlobal(
			"ClipboardItem",
			class {
				readonly items: Record<string, Promise<Blob>>

				constructor(items: Record<string, Promise<Blob>>) {
					this.items = items
				}
			}
		)
		vi.stubGlobal("navigator", {
			clipboard: {
				write: async ([item]: { readonly items: Record<string, Promise<Blob>> }[]) => {
					await Promise.all(Object.values(item?.items ?? {}))
					written.push(Object.keys(item?.items ?? {}))
				}
			}
		})
		jobs.run.mockRejectedValue(new PresentationJobRefused({ kind: "refused", reason: "closed", detail: "closed" }))
		mount()
		screen.getByTestId("rail").focus()
		clipboardEvent("copy")

		await waitFor(() => {
			expect(written).toEqual([["text/plain", "text/html"]])
		})
		expect(jobs.run).toHaveBeenCalledOnce()
		expect(error).not.toHaveBeenCalled()
	})
})

describe("the clipboard in the Slide Master view", () => {
	it("never cuts, copies or pastes slides: the rail lists layouts, the slide list's selection is hidden", async () => {
		const h = mount({ master: true })

		act(() => {
			h.selection.clear()
		})
		expect(h.commandsApi.current?.scope()).toBeUndefined()

		screen.getByTestId("rail").focus()
		expect(clipboardEvent("cut").defaultPrevented).toBe(false)
		screen.getByTestId("layer").focus()
		expect(clipboardEvent("copy").defaultPrevented).toBe(false)
		act(() => {
			h.commandsApi.current?.copy(true)
		})
		await Promise.resolve()
		expect(h.clips).toEqual([])
		expect(h.run).not.toHaveBeenCalled()
	})

	it("copies the layout's selected objects and pastes them onto the layout", async () => {
		const h = mount({ master: true })

		expect(h.commandsApi.current?.scope()).toBe("shapes")

		screen.getByTestId("rail").focus()
		expect(clipboardEvent("copy").defaultPrevented).toBe(true)
		await waitFor(() => {
			expect(heldClip()?.clip).toBe(CLIP)
		})
		expect(h.clips).toEqual([{ kind: "shapes", slide: LAYOUT, shapes: [2] }])

		const held = heldClip()

		if (held === undefined) throw new Error("no clip")

		screen.getByTestId("layer").focus()
		expect(clipboardEvent("paste", clipboardPayload(held)).defaultPrevented).toBe(true)
		await waitFor(() => {
			expect(h.commands).toHaveLength(1)
		})
		expect(h.commands[0]).toMatchObject({ family: "shape", kind: "paste", slide: LAYOUT })
		expect(h.run).not.toHaveBeenCalled()
	})
})

describe("the slide list menu on a long press", () => {
	function mountList(selected: readonly number[]): { readonly go: ReturnType<typeof vi.fn> } {
		const go = vi.fn()
		const refs = [slideRef(1), slideRef(2), slideRef(3)]
		const editor = {
			editable: true,
			current: selected[0],
			selection: refs.filter((_, index) => selected.includes(index)),
			selectedIndices: new Set(selected),
			document: { slides: refs.map(ref => ({ ref, hidden: false })), info: { format: "pptx" } },
			layouts: [],
			slides: {},
			go
		} as unknown as PresentationEditor

		render(
			<PresentationEditorContext value={{ editor, view: {} } as unknown as PresentationEditorScope}>
				<SlideListContextMenu>
					<div data-testid="rail">
						{refs.map((ref, index) => (
							<div
								key={ref}
								data-fo-index={index}
								data-testid={`slide-${String(index)}`}
							>
								<span data-testid={`thumbnail-${String(index)}`} />
							</div>
						))}
					</div>
				</SlideListContextMenu>
			</PresentationEditorContext>
		)

		return { go }
	}

	function press(testId: string, heldMs: number): void {
		vi.useFakeTimers()

		try {
			const target = screen.getByTestId(testId)

			fireEvent.touchStart(target, { touches: [{ clientX: 10, clientY: 10 }] })
			act(() => {
				vi.advanceTimersByTime(heldMs)
			})
			fireEvent.touchEnd(target)
		} finally {
			vi.useRealTimers()
		}
	}

	it("selects the pressed slide as the menu opens, before any command acts", () => {
		const { go } = mountList([0])

		press("thumbnail-2", 600)

		expect(screen.getByRole("menu")).toBeTruthy()
		expect(go.mock.calls).toEqual([[2]])
	})

	it("keeps a selection the pressed slide is part of", () => {
		const { go } = mountList([0, 2])

		press("slide-2", 600)

		expect(screen.getByRole("menu")).toBeTruthy()
		expect(go).not.toHaveBeenCalled()
	})

	it("forgets a slide only touched: neither the touch nor a later menu beside the slides selects it", () => {
		const { go } = mountList([0])

		press("slide-1", 100)
		expect(go).not.toHaveBeenCalled()

		press("rail", 600)
		expect(screen.getByRole("menu")).toBeTruthy()
		expect(go).not.toHaveBeenCalled()
		cleanup()

		const next = mountList([0])

		press("slide-1", 100)
		fireEvent.contextMenu(screen.getByTestId("rail"))
		expect(screen.getByRole("menu")).toBeTruthy()
		expect(next.go).not.toHaveBeenCalled()
	})
})

describe("the slide list menu's clipboard", () => {
	it("offers Cut, Copy and Paste first, on the selected slides", () => {
		const clipboard = { copy: vi.fn(), paste: vi.fn(), scope: vi.fn() }
		const editor = {
			editable: true,
			current: 0,
			currentRef: SLIDE,
			selection: [SLIDE],
			selectedIndices: new Set([0]),
			document: { slides: [{ ref: SLIDE, hidden: false }], info: { format: "pptx" } },
			layouts: [],
			slides: { add: vi.fn(), duplicate: vi.fn(), remove: vi.fn() },
			go: vi.fn()
		} as unknown as PresentationEditor
		const scope = { editor, view: {}, clipboard } as unknown as PresentationEditorScope

		render(
			<PresentationEditorContext value={scope}>
				<SlideListContextMenu>
					<div data-testid="rail" />
				</SlideListContextMenu>
			</PresentationEditorContext>
		)
		fireEvent.contextMenu(screen.getByTestId("rail"))

		const items = screen.getAllByRole("menuitem").map(item => item.textContent)

		expect(items.slice(0, 3).map(item => item.replace(/[⌘^⌥⇧]|Ctrl|\+|[A-Z]$/gu, "").trim())).toEqual(["Cut", "Copy", "Paste"])

		fireEvent.click(screen.getByRole("menuitem", { name: /Cut/u }))
		expect(clipboard.copy).toHaveBeenCalledWith(true, "slides")
	})
})
