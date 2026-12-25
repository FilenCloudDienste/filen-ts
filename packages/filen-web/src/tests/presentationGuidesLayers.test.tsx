// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render } from "@testing-library/react"
import { slideRef, type SlideGuide } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { GuidedShapeLayer } from "@/features/presentation/components/viewAidsHost"
import type { PresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { registerAllActions } from "@/lib/keymap/actions"
import "@/lib/i18n"

// The slide canvas's guides layer and selection layer, side by side in one overlay element as the editor composes
// them: the selection layer hands a press that hits no shape to a guide under it, so neither may wrap its layer in
// an element of its own.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

registerAllActions()

const EMU_PER_PX = 9525
const SIZE = { cx: 9_144_000, cy: 6_858_000 }
const GUIDES: readonly SlideGuide[] = [{ axis: "x", at: 100 * EMU_PER_PX }]

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("presentation canvas guides under the selection layer", () => {
	it("sit beside it in one overlay element and take a press that hits no shape", async () => {
		let answer: (ok: boolean) => void = () => undefined
		const run = vi.fn(
			(_op: unknown) =>
				new Promise<boolean>(resolve => {
					answer = resolve
				})
		)
		const info = { size: SIZE, format: "pptx", editable: true, guides: GUIDES } as unknown as OpenInfo
		const editor = { editable: true, document: { info }, run } as unknown as PresentationEditor
		const ribbon = {
			render: {
				ref: slideRef(256),
				index: 0,
				revision: 1,
				hidden: false,
				background: {},
				layers: [],
				notesText: "",
				animated: false
			},
			info: { size: SIZE, editable: true },
			selection: createShapeSelection(),
			command: () => Promise.resolve({ ok: true, revision: 1, dirty: false })
		} as unknown as PresentationRibbonEditor
		const view = render(
			<div data-testid="overlay">
				<GuidedShapeLayer
					editor={editor}
					slideEditor={ribbon}
					info={info}
					shown={{ ruler: false, gridlines: false, guides: GUIDES }}
					scale={1}
					onEnterText={() => undefined}
				/>
			</div>
		)
		const overlay = view.getByTestId("overlay")
		const aids = overlay.querySelector<HTMLElement>("[data-fo-view-aids]")
		const layer = overlay.querySelector<HTMLElement>("[data-fo-shape-edit]")
		const strip = overlay.querySelector<HTMLElement>("[data-fo-guide]")

		if (aids === null || layer === null || strip === null) throw new Error("layers not drawn")

		expect(aids.parentElement).toBe(overlay)
		expect(layer.parentElement).toBe(overlay)

		vi.spyOn(aids, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0 } as DOMRect)

		const fire = (target: HTMLElement, type: string, clientX: number): void => {
			act(() => {
				target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX, clientY: 50 }))
			})
		}

		fire(layer, "pointerdown", 101)
		expect(strip.hasPointerCapture(1)).toBe(true)
		fire(strip, "pointermove", 201)
		fire(strip, "pointerup", 201)
		expect(run).toHaveBeenCalledTimes(1)
		expect(run.mock.calls[0]?.[0]).toMatchObject({ kind: "setViewAids", aids: { guides: [{ axis: "x", at: 200 * EMU_PER_PX }] } })

		// Drawn where it was dropped until the change is answered.
		const left = (): string | undefined => overlay.querySelector<HTMLElement>("[data-fo-guide]")?.style.left

		expect(left()).toBe("196.5px")
		await act(async () => {
			answer(false)
			await Promise.resolve()
		})
		expect(left()).toBe("96.5px")
	})
})
