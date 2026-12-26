// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type AccessibilityReport, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { AccessibilityPane } from "@/features/presentation/components/accessibilityPane"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { ACCESSIBILITY_RECHECK_MS, createAccessibilityPane } from "@/features/presentation/lib/accessibilityPane"
import { previewPptxArrange } from "@/locales/en/previewPptx/arrange"
import { previewPptxReview } from "@/locales/en/previewPptx/review"
import "@/lib/i18n"

// The Accessibility pane: the deck's issues as errors and warnings by kind, checked when it opens and again after
// edits settle; an issue's click shows its slide and selects its object.

i18n.addResourceBundle("en", "preview", { ...previewPptxArrange, ...previewPptxReview }, true, false)

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

const first = slideRef(256)
const second = slideRef(257)
const INFO = {
	format: "pptx",
	slides: [
		{ ref: first, hidden: false },
		{ ref: second, hidden: false }
	],
	editable: true
} as unknown as OpenInfo

const REPORT: AccessibilityReport = {
	issues: [
		{ kind: "missingAltText", slide: first, index: 0, object: { id: 4, name: "", role: "picture" } },
		{ kind: "missingTitle", slide: second, index: 1 },
		{ kind: "lowContrast", slide: first, index: 0, object: { id: 3, name: "TextBox 2", role: "shape" }, ratio: 1.6 }
	],
	capped: false
}

function mount(report: AccessibilityReport) {
	const selection = createShapeSelection()
	const store = createAccessibilityPane()
	const accessibility = vi.fn(() => Promise.resolve(report))
	const shown: number[] = []
	const editor: PresentationRibbonEditor = {
		info: INFO,
		render: undefined,
		selection,
		session: { accessibility } as unknown as PresentationSessionApi,
		command: (_op: DeckOp): Promise<CommandResult> => Promise.resolve({ ok: true, revision: 1, dirty: true })
	}
	const pane = (revision: number) => (
		<AccessibilityPane
			editor={editor}
			store={store}
			deck={{ abortCall: () => undefined }}
			revision={revision}
			phone={false}
			onShow={index => {
				shown.push(index)
			}}
			onLeave={() => undefined}
		/>
	)

	store.setOpen(true)

	let view = render(pane(1))

	return {
		store,
		// The editor takes the pane away (a slide show, the Slide Master view) and draws it again.
		remount: () => {
			view.unmount()
			view = render(pane(1))
		},
		selection,
		accessibility,
		shown,
		rerender: (revision: number) => {
			view.rerender(pane(revision))
		}
	}
}

describe("the Accessibility pane", () => {
	it("lists errors and warnings by kind, and an issue's click shows its slide and selects its object", async () => {
		const { selection, accessibility, shown } = mount(REPORT)
		const pane = await screen.findByRole("region", { name: "Accessibility" })

		expect(accessibility).toHaveBeenCalledTimes(1)
		expect(within(pane).getByRole("heading", { name: "Errors" })).toBeTruthy()
		expect(within(pane).getByRole("heading", { name: "Missing alternative text (1)" })).toBeTruthy()
		expect(within(pane).getByRole("heading", { name: "Missing slide title (1)" })).toBeTruthy()
		expect(within(pane).getByRole("heading", { name: "Warnings" })).toBeTruthy()

		fireEvent.click(within(pane).getByRole("button", { name: "TextBox 2 (slide 1, contrast 1.6:1)" }))
		expect(shown).toEqual([0])
		expect(selection.getSnapshot()).toMatchObject({ slide: first, ids: [3] })

		fireEvent.click(within(pane).getByRole("button", { name: "Picture 4 (slide 1)" }))
		expect(selection.getSnapshot().ids).toEqual([4])

		fireEvent.click(within(pane).getByRole("button", { name: "Slide 2" }))
		expect(shown).toEqual([0, 0, 1])
	})

	it("lists issues about objects that share an id on a slide", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined)

		mount({
			issues: [
				{ kind: "missingAltText", slide: first, index: 0, object: { id: 4, name: "", role: "picture" } },
				{ kind: "missingAltText", slide: first, index: 0, object: { id: 4, name: "", role: "picture" } }
			],
			capped: false
		})

		const pane = await screen.findByRole("region", { name: "Accessibility" })

		expect(within(pane).getAllByRole("button", { name: "Picture 4 (slide 1)" })).toHaveLength(2)
		expect(error.mock.calls.some(call => String(call[0]).includes("same key"))).toBe(false)
		error.mockRestore()
	})

	it("takes focus when it is opened with focus, not again when it is drawn again", () => {
		const { store, remount } = mount(REPORT)
		const slide = document.body.appendChild(document.createElement("button"))

		act(() => {
			store.setOpen(false)
		})
		act(() => {
			store.toggle(true)
		})
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close Accessibility pane" }))

		slide.focus()
		remount()
		expect(screen.getByRole("region", { name: "Accessibility" })).toBeTruthy()
		expect(document.activeElement).toBe(slide)
		slide.remove()
	})

	it("says when nothing was found", async () => {
		mount({ issues: [], capped: false })

		expect(await screen.findByText(/No accessibility issues found/u)).toBeTruthy()
	})

	it("does not say so when a slide could not be read", async () => {
		mount({ issues: [], capped: false, unreadable: true })

		expect(await screen.findByText("The presentation could not be checked.")).toBeTruthy()
		expect(screen.queryByText(/No accessibility issues found/u)).toBeNull()
	})

	it("checks again once a burst of edits settles, and not while closed", async () => {
		vi.useFakeTimers()

		const { store, accessibility, rerender } = mount(REPORT)

		await act(async () => {
			await Promise.resolve()
		})
		expect(accessibility).toHaveBeenCalledTimes(1)
		rerender(2)
		rerender(3)
		expect(accessibility).toHaveBeenCalledTimes(1)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ACCESSIBILITY_RECHECK_MS)
		})
		expect(accessibility).toHaveBeenCalledTimes(2)

		act(() => {
			store.setOpen(false)
		})
		rerender(4)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ACCESSIBILITY_RECHECK_MS)
		})
		expect(accessibility).toHaveBeenCalledTimes(2)
		expect(screen.queryByRole("region", { name: "Accessibility" })).toBeNull()
	})

	it("stops a check in the worker once a newer one is asked or the pane closes", async () => {
		vi.useFakeTimers()

		const store = createAccessibilityPane()
		const calls: Promise<AccessibilityReport>[] = []
		const accessibility = vi.fn(() => {
			const call = new Promise<AccessibilityReport>(() => undefined)

			calls.push(call)

			return call
		})
		const abort = vi.fn()
		const session = { accessibility }

		store.setOpen(true)
		store.request(session, 1, abort)
		expect(accessibility).toHaveBeenCalledTimes(1)
		expect(abort).not.toHaveBeenCalled()

		store.request(session, 2, abort)
		await vi.advanceTimersByTimeAsync(ACCESSIBILITY_RECHECK_MS)
		expect(accessibility).toHaveBeenCalledTimes(2)
		expect(abort).toHaveBeenCalledTimes(1)
		expect(abort).toHaveBeenLastCalledWith(calls[0])

		store.setOpen(false)
		expect(abort).toHaveBeenCalledTimes(2)
		expect(abort).toHaveBeenLastCalledWith(calls[1])
	})

	it("does not stop a check that has answered", async () => {
		const store = createAccessibilityPane()
		const accessibility = vi.fn(() => Promise.resolve(REPORT))
		const abort = vi.fn()

		store.setOpen(true)
		store.request({ accessibility }, 1, abort)
		await Promise.resolve()
		await Promise.resolve()
		expect(store.getSnapshot().report).toBe(REPORT)

		store.setOpen(false)
		expect(abort).not.toHaveBeenCalled()
	})
})
