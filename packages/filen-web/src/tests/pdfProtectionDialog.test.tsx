// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { PdfProtectionDialog } from "@/features/office/components/pdfProtectionDialog"
import { exportPdfProtection, setPdfEncrypt } from "@/features/office/lib/pdfExportProtection"
import "@/lib/i18n"

// The root dialog an editor's PDF export asks while Encrypt with password is on.

function type(label: string, value: string): void {
	fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function input(label: string): HTMLInputElement {
	const element = screen.getByLabelText(label)

	if (!(element instanceof HTMLInputElement)) throw new Error(`no input: ${label}`)

	return element
}

function exportButton(): HTMLButtonElement {
	const button = screen.getByRole("button", { name: "Export" })

	if (!(button instanceof HTMLButtonElement)) throw new Error("no submit button")

	return button
}

afterEach(() => {
	cleanup()
	setPdfEncrypt(false)
})

describe("PdfProtectionDialog", () => {
	it("checks the permissions password before the export, then hands the protection over", async () => {
		render(<PdfProtectionDialog />)
		setPdfEncrypt(true)

		let chosen: Promise<unknown> = Promise.resolve()

		act(() => {
			chosen = exportPdfProtection()
		})

		expect(exportButton().disabled).toBe(true)
		fireEvent.click(screen.getByLabelText("Copying text and images"))
		type("Open password", "same")
		type("Permissions password", "same")
		expect(screen.getByText("The permissions password must differ from the open password.")).toBeTruthy()
		expect(exportButton().disabled).toBe(true)

		type("Permissions password", "owner")
		// Not credential fields: password managers leave them alone.
		expect(screen.getByLabelText("Permissions password").getAttribute("type")).toBe("text")
		expect(exportButton().disabled).toBe(false)
		fireEvent.click(exportButton())

		expect(await chosen).toEqual({ userPassword: "same", ownerPassword: "owner", permissions: { copy: false } })
	})

	it("starts every ask from an empty form with the passwords hidden", async () => {
		render(<PdfProtectionDialog />)
		setPdfEncrypt(true)

		let chosen: Promise<unknown> = Promise.resolve()

		act(() => {
			chosen = exportPdfProtection()
		})

		type("Open password", "secret")
		type("Permissions password", "owner")
		fireEvent.click(screen.getByLabelText("Show passwords"))
		fireEvent.click(screen.getByLabelText("Copying text and images"))
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(await chosen).toBeNull()

		act(() => {
			chosen = exportPdfProtection()
		})

		expect(input("Open password").value).toBe("")
		expect(input("Permissions password").value).toBe("")
		expect(input("Show passwords").checked).toBe(false)
		expect(input("Copying text and images").checked).toBe(true)

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(await chosen).toBeNull()
	})

	it("keeps form filling allowed while comments are, and frees it once they are not", () => {
		render(<PdfProtectionDialog />)
		setPdfEncrypt(true)

		act(() => {
			void exportPdfProtection()
		})

		const fill = input("Filling in forms")

		expect(fill.checked).toBe(true)
		expect(fill.disabled).toBe(true)

		fireEvent.click(screen.getByLabelText("Comments"))
		expect(fill.checked).toBe(true)
		expect(fill.disabled).toBe(false)

		fireEvent.click(fill)
		expect(fill.checked).toBe(false)

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
	})

	it("exports nothing when cancelled", async () => {
		render(<PdfProtectionDialog />)
		setPdfEncrypt(true)

		let chosen: Promise<unknown> = Promise.resolve()

		act(() => {
			chosen = exportPdfProtection()
		})

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		expect(await chosen).toBeNull()
	})
})
