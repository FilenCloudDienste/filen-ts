// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { FormatShapeDialog } from "@/features/presentation/components/ribbon/formatShapeDialog"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// Format Shape's fill tab: what holds Apply back is only what the chosen fill uses, and a picture it refuses is said in
// a presentation's words.

const toasts = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock("sonner", () => ({ toast: toasts }))

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const ref = slideRef(256)

function open(): DeckOp[] {
	const ops: DeckOp[] = []
	const selection = createShapeSelection()

	selection.show(ref)
	selection.set([1])
	render(
		<FormatShapeDialog
			editor={{
				info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
				render: {
					ref,
					index: 0,
					revision: 1,
					layers: [
						{
							shape: { slide: ref, id: 1 },
							role: "shape",
							drawing: {},
							matrix: [1, 0, 0, 1, 0, 0],
							box: { id: 1, xfrm: { x: 0, y: 0, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false } }
						}
					]
				} as unknown as SlideRender,
				selection,
				session: {} as PresentationSessionApi,
				command: (op: DeckOp): Promise<CommandResult> => {
					ops.push(op)

					return Promise.resolve({ ok: true, revision: 1, dirty: true })
				}
			}}
			section="fill"
			onClose={() => undefined}
		/>
	)

	return ops
}

function applyButton(): HTMLButtonElement {
	return screen.getByRole<HTMLButtonElement>("button", { name: "Apply" })
}

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("Format Shape ▸ Fill", () => {
	it.each(["", "150"])("a transparency of '%s' holds back only the fills that use it", typed => {
		const ops = open()

		fireEvent.click(screen.getByRole("radio", { name: "Solid" }))
		fireEvent.change(screen.getByLabelText("Transparency (%)"), { target: { value: typed } })
		expect(applyButton().disabled).toBe(true)

		fireEvent.click(screen.getByRole("radio", { name: "Gradient" }))
		expect(applyButton().disabled).toBe(true)

		fireEvent.click(screen.getByRole("radio", { name: "Pattern" }))
		expect(screen.queryByLabelText("Transparency (%)")).toBeNull()
		expect(applyButton().disabled).toBe(false)

		// Nothing to fill with yet.
		fireEvent.click(screen.getByRole("radio", { name: "Picture" }))
		expect(applyButton().disabled).toBe(true)

		fireEvent.click(screen.getByRole("radio", { name: "No fill" }))
		expect(applyButton().disabled).toBe(false)
		fireEvent.click(applyButton())

		expect(ops).toMatchObject([{ family: "shape", kind: "setProps", target: { slide: ref, id: 1 }, props: { fill: "none" } }])
	})

	it("refuses an HEIC picture in a presentation's words", async () => {
		open()
		fireEvent.click(screen.getByRole("radio", { name: "Picture" }))

		const input = document.querySelector<HTMLInputElement>('input[type="file"]')

		if (input === null) throw new Error("no file input")

		fireEvent.change(input, { target: { files: [new File([new Uint8Array(4)], "photo.heic", { type: "image/heic" })] } })

		await waitFor(() => {
			expect(toasts.error).toHaveBeenCalledWith("HEIC pictures can't be shown in presentations. Convert it to JPEG or PNG first.")
		})
	})
})
