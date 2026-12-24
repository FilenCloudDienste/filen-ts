// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { unzipSync } from "fflate"
import { blankDocx, blankOdt } from "@filen/office/core/templates"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DocxFileMenu } from "@/features/preview/components/docxFileMenu"
import { docxTemplateAction, runDocxTemplateAction } from "@/features/preview/lib/docxTemplate"
import type { DriveItem } from "@/features/drive/lib/item"
import { ownedFileItem } from "@/tests/fixtures/sdk"
import "@/lib/i18n"

// New document from template and Save as template: the saved file retyped and uploaded beside it; the File menu offers
// the one the file's kind takes, held while the editor has unsaved edits.

const state = vi.hoisted(() => ({
	file: new Uint8Array() as Uint8Array,
	uploads: [] as { bytes: Uint8Array; extension: string }[]
}))

vi.mock("@/features/preview/lib/fileBytes", () => ({
	loadDriveFileBytes: () => Promise.resolve(state.file)
}))
vi.mock("@/features/drive/lib/convertedCopy", () => ({
	uploadConvertedCopy: (item: DriveItem, bytes: Uint8Array, extension: string) => {
		state.uploads.push({ bytes, extension })

		return Promise.resolve({ status: "saved", item, name: `copy.${extension}` })
	}
}))

afterEach(() => {
	cleanup()
	state.uploads.length = 0
})

function partText(bytes: Uint8Array, name: string): string {
	return new TextDecoder().decode(unzipSync(bytes)[name])
}

describe("docxTemplateAction", () => {
	it("offers New from template on templates and Save as template on documents", () => {
		expect(docxTemplateAction("Letter.DOTX")).toBe("fromTemplate")
		expect(docxTemplateAction("Letter.dotm")).toBe("fromTemplate")
		expect(docxTemplateAction("Letter.ott")).toBe("fromTemplate")
		expect(docxTemplateAction("Report.docx")).toBe("asTemplate")
		expect(docxTemplateAction("Report.docm")).toBe("asTemplate")
		expect(docxTemplateAction("Report.odt")).toBe("asTemplate")
		expect(docxTemplateAction("Report.rtf")).toBeUndefined()
		expect(docxTemplateAction("Report.doc")).toBeUndefined()
		expect(docxTemplateAction("README")).toBeUndefined()
	})
})

describe("runDocxTemplateAction", () => {
	it("uploads a .docx made from a .dotx, the main part typed as a document's", async () => {
		const { retypePackage } = await import("@filen/office/core/templates")
		const template = await retypePackage(await blankDocx({ locale: "en-US" }), "template")

		state.file = template?.bytes ?? new Uint8Array()

		const outcome = await runDocxTemplateAction(ownedFileItem("Letter.dotx", "application/octet-stream"), "fromTemplate")

		expect(outcome.status).toBe("saved")
		expect(state.uploads.map(upload => upload.extension)).toEqual(["docx"])
		expect(partText(state.uploads[0]?.bytes ?? new Uint8Array(), "[Content_Types].xml")).toContain("wordprocessingml.document.main+xml")
	})

	it("uploads an .ott saved from an .odt", async () => {
		state.file = await blankOdt({ locale: "en-US" })

		const outcome = await runDocxTemplateAction(ownedFileItem("Report.odt", "application/vnd.oasis.opendocument.text"), "asTemplate")

		expect(outcome.status).toBe("saved")
		expect(state.uploads.map(upload => upload.extension)).toEqual(["ott"])
		expect(partText(state.uploads[0]?.bytes ?? new Uint8Array(), "mimetype")).toBe("application/vnd.oasis.opendocument.text-template")
	})

	it("leaves the file's own bytes usable when they already are of the kind asked for", async () => {
		const { retypePackage } = await import("@filen/office/core/templates")
		const report = await blankDocx({ locale: "en-US" })
		const template = (await retypePackage(report, "template"))?.bytes ?? new Uint8Array()

		for (const { name, bytes, action, extension } of [
			{ name: "Report.docx", bytes: template, action: "asTemplate", extension: "dotx" },
			{ name: "Letter.dotx", bytes: report, action: "fromTemplate", extension: "docx" }
		] as const) {
			const length = bytes.length

			// The preview's buffer, which the open editor reads the package from on every save.
			state.file = bytes
			state.uploads.length = 0

			const outcome = await runDocxTemplateAction(ownedFileItem(name, "application/octet-stream"), action)
			const uploaded = state.uploads[0]?.bytes ?? new Uint8Array()

			expect(outcome.status).toBe("saved")
			expect(state.uploads.map(upload => upload.extension)).toEqual([extension])

			// The upload hands its buffer to the SDK worker.
			structuredClone(uploaded.buffer, { transfer: [uploaded.buffer as ArrayBuffer] })
			expect(length).toBeGreaterThan(0)
			expect(state.file.length).toBe(length)
		}
	})

	it("uploads nothing for a file that is not a package (a password-protected one)", async () => {
		state.file = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

		expect(await runDocxTemplateAction(ownedFileItem("Secret.docx", "application/octet-stream"), "asTemplate")).toEqual({
			status: "error",
			dto: null
		})
		expect(state.uploads).toEqual([])
	})
})

describe("the File menu's template item", () => {
	it("runs New document from template, and is held while edits are unsaved", async () => {
		const onSelect = vi.fn()
		const { rerender } = render(
			<TooltipProvider>
				<DocxFileMenu
					onDownloadPdf={undefined}
					template={{ action: "fromTemplate", pending: false, blocked: false, onSelect }}
				/>
			</TooltipProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "New document from template" }))
		expect(onSelect).toHaveBeenCalledTimes(1)

		rerender(
			<TooltipProvider>
				<DocxFileMenu
					onDownloadPdf={undefined}
					template={{ action: "asTemplate", pending: false, blocked: true, onSelect }}
				/>
			</TooltipProvider>
		)

		if (screen.queryByRole("menuitem", { name: /Save as template/u }) === null) {
			fireEvent.click(screen.getByRole("button", { name: "File" }))
		}

		const item = await screen.findByRole("menuitem", { name: /Save as template/u })

		expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).not.toBeNull()
		expect(item.textContent).toContain("Save your changes first")
	})
})
