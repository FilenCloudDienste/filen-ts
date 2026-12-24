// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetCommand, SheetExternalLink, SheetFileKind, SheetRefusal } from "@filen/office/core/sheet"
import type { SheetGridState } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { breakLinkRefusalKey, useSheetExternalLinks } from "@/features/spreadsheet/data/externalLinks"
import { ribbonShape } from "@/features/spreadsheet/toolbar/ribbonRelay"

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError } }))

// Edit Links: the workbook's links listed from the session, and Break Link sent for the one selected.

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(Element.prototype, "getAnimations")
	toastError.mockClear()
})

const LINK: SheetExternalLink = {
	book: "1",
	kind: "workbook",
	source: "file:///C:/Books/Prices.xlsx",
	sheets: ["Prices"],
	values: true,
	formulas: 3
}

function harness(
	links: readonly SheetExternalLink[],
	canEdit: boolean,
	answer: { readonly ok: boolean; readonly refusal?: SheetRefusal } = { ok: true }
) {
	const query = vi.fn(() => Promise.resolve(links))
	const command = vi.fn((_command: SheetCommand) => Promise.resolve(answer))
	const grid = {
		model: { session: { query }, intent: () => Promise.resolve(), command },
		state: { version: 0 }
	} as unknown as SheetGridState

	function View({ text, kind = "xlsx" }: { text: boolean; kind?: SheetFileKind }) {
		const extension = useSheetExternalLinks({ grid, kind, canEdit, text })

		return (
			<>
				<button
					type="button"
					disabled={extension.ribbon?.editLinks === undefined}
					onClick={extension.ribbon?.editLinks}
				>
					open links
				</button>
				{extension.dialogs}
			</>
		)
	}

	return { query, command, View }
}

describe("Edit Links", () => {
	it("is offered on the ribbon for a workbook, not for a text file", () => {
		const { View } = harness([], true)
		const { rerender } = render(<View text={false} />)

		expect(screen.getByText("open links").hasAttribute("disabled")).toBe(false)

		rerender(<View text />)
		expect(screen.getByText("open links").hasAttribute("disabled")).toBe(true)

		// An OpenDocument or legacy workbook's links are not read: no list that would say it has none.
		for (const kind of ["ods", "ots", "xls"] as const) {
			rerender(
				<View
					text={false}
					kind={kind}
				/>
			)
			expect(screen.getByText("open links").hasAttribute("disabled")).toBe(true)
		}

		rerender(
			<View
				text={false}
				kind="xltm"
			/>
		)
		expect(screen.getByText("open links").hasAttribute("disabled")).toBe(false)
		expect(ribbonShape({})).not.toBe(ribbonShape({ editLinks: () => undefined }))
	})

	it("lists the links and breaks the one selected after asking", async () => {
		const { View, query, command } = harness([LINK], true)

		render(<View text={false} />)
		await act(async () => {
			fireEvent.click(screen.getByText("open links"))
			await Promise.resolve()
		})

		expect(query).toHaveBeenCalledWith("externalLinks.list", {})
		expect(screen.getByText(LINK.source ?? "")).toBeTruthy()
		expect(screen.getByText(preview.previewSheetLinksStatusSaved)).toBeTruthy()

		const breakButton = screen.getByRole("button", { name: preview.previewSheetLinksBreak })

		expect(breakButton.hasAttribute("disabled")).toBe(true)

		fireEvent.click(screen.getByRole("option"))
		fireEvent.click(breakButton)

		const confirm = await screen.findAllByRole("button", { name: preview.previewSheetLinksBreak })

		const confirmButton = confirm.at(-1)

		if (confirmButton === undefined) throw new Error("no confirm button")

		await act(async () => {
			fireEvent.click(confirmButton)
			await Promise.resolve()
		})

		expect(command).toHaveBeenCalledWith({ type: "externalLinks.break", book: "1" })
	})

	it("says why a Break Link was refused and closes the confirmation", async () => {
		const { View } = harness([LINK], true, { ok: false, refusal: { reason: "protectedSheet" } })

		render(<View text={false} />)
		await act(async () => {
			fireEvent.click(screen.getByText("open links"))
			await Promise.resolve()
		})
		fireEvent.click(screen.getByRole("option"))
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetLinksBreak }))

		const confirmButton = (await screen.findAllByRole("button", { name: preview.previewSheetLinksBreak })).at(-1)

		if (confirmButton === undefined) throw new Error("no confirm button")

		await act(async () => {
			fireEvent.click(confirmButton)
			await Promise.resolve()
		})

		expect(toastError).toHaveBeenCalledWith(preview.previewSheetLinksBreakProtected, { id: "protectedSheet" })
		expect(screen.queryByText(preview.previewSheetLinksBreakTitle)).toBeNull()
		// The link stays selected in the list for another try.
		expect(screen.getByRole("option").getAttribute("aria-selected")).toBe("true")
	})

	it("names each refusal Break Link can meet", () => {
		expect(breakLinkRefusalKey({ reason: "protectedSheet" }, "xlsx")).toBe("previewSheetLinksBreakProtected")
		expect(breakLinkRefusalKey({ reason: "structureLocked", detail: "unreadSheet" }, "xlsx")).toBe("previewSheetLinksBreakUnread")
		expect(breakLinkRefusalKey({ reason: "unsupported", detail: "externalLink" }, "xlsx")).toBe("previewSheetLinksBreakGone")
		expect(breakLinkRefusalKey({ reason: "unsupported" }, "xlsx")).toBe("previewSheetUnsupported")
	})

	it("shows the links but breaks none in a workbook that cannot be edited", async () => {
		const { View } = harness([LINK], false)

		render(<View text={false} />)
		await act(async () => {
			fireEvent.click(screen.getByText("open links"))
			await Promise.resolve()
		})
		fireEvent.click(screen.getByRole("option"))

		expect(screen.getByRole("button", { name: preview.previewSheetLinksBreak }).hasAttribute("disabled")).toBe(true)
	})

	it("says when the workbook links to nothing", async () => {
		const { View } = harness([], true)

		render(<View text={false} />)
		await act(async () => {
			fireEvent.click(screen.getByText("open links"))
			await Promise.resolve()
		})

		expect(screen.getByText(preview.previewSheetLinksEmpty)).toBeTruthy()
	})
	it("keeps the links listed while the dialog closes", async () => {
		const { View } = harness([LINK], true)

		render(<View text={false} />)
		await act(async () => {
			fireEvent.click(screen.getByText("open links"))
			await Promise.resolve()
		})

		// An exit animation that never ends holds the closing dialog on screen.
		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: new Promise<never>(() => undefined), pending: false, playState: "running" }]
		})

		const [button] = screen.getAllByRole("button", { name: preview.previewSheetLinksClose })

		if (button === undefined) throw new Error("no close button")

		fireEvent.click(button)

		const popup = screen.getByText(preview.previewSheetLinksTitle).closest("[data-slot=dialog-content]")

		expect(popup?.hasAttribute("data-closed")).toBe(true)
		expect(screen.getByText(LINK.source ?? "")).toBeTruthy()
		expect(screen.queryByText(preview.previewSheetLinksEmpty)).toBeNull()
	})
})
