// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DocxFileMenu } from "@/features/preview/components/docxFileMenu"
import { useDocxPdfExport, type DocxPdfExportTarget } from "@/features/preview/hooks/useDocxPdfExport"
import { PreviewDownloadableProvider } from "@/features/preview/lib/accessMode"
import { officeViewSettings } from "@/features/office/lib/officeViewSettings"
import "@/lib/i18n"

const exports = vi.hoisted(() => ({
	calls: [] as { kind: string; name: string; password: string | undefined }[],
	pages: [] as unknown[],
	markups: [] as unknown[],
	unlocks: [] as string[]
}))

vi.mock("@/features/preview/lib/docxPdf", () => ({
	downloadDocxPdf: (
		source: { kind: string },
		name: string,
		password?: string,
		_protection?: unknown,
		pages?: unknown,
		markup?: unknown
	) => {
		exports.calls.push({ kind: source.kind, name, password })
		exports.pages.push(pages)
		exports.markups.push(markup)

		return Promise.resolve()
	},
	unlockForPdf: (_bytes: Uint8Array, password: string) => {
		exports.unlocks.push(password)

		return Promise.resolve(
			password.startsWith("right") ? { verdict: "accepted", document: { release: () => undefined } } : { verdict: "wrong" }
		)
	}
}))

// Download as ▸ PDF, then every page in its dialog.
async function choosePdf(): Promise<void> {
	fireEvent.click(await screen.findByRole("menuitem", { name: "PDF document (.pdf)" }))

	const options = await screen.findByRole("dialog", { name: "Download as PDF" })

	expect(within(options).getByRole("radio", { name: "All" }).getAttribute("aria-checked")).toBe("true")
	fireEvent.click(within(options).getByRole("button", { name: "Download" }))
}

const target: DocxPdfExportTarget = { fileName: "Report.docx", source: () => ({ kind: "file", bytes: new Uint8Array([1]) }) }

function Harness({ exportTarget }: { exportTarget: DocxPdfExportTarget | null }) {
	const pdf = useDocxPdfExport(exportTarget)

	return (
		<TooltipProvider>
			<DocxFileMenu
				onDownloadPdf={pdf.onDownloadPdf}
				pdfProtected={pdf.pdfProtected}
			/>
			{pdf.prompt}
		</TooltipProvider>
	)
}

describe("the Word document's File menu", () => {
	it("downloads the document as a PDF from File ▸ Download as ▸ PDF", async () => {
		exports.calls.length = 0
		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		await choosePdf()

		await waitFor(() => {
			expect(exports.calls).toEqual([{ kind: "file", name: "Report.docx", password: undefined }])
		})
	})

	it("exports the pages typed in Download as PDF's dialog, and none while they cannot be read", async () => {
		exports.calls.length = 0
		exports.pages.length = 0
		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "PDF document (.pdf)" }))

		const field = await screen.findByLabelText("Pages to include")
		const submit = screen.getByRole("button", { name: "Download" })

		fireEvent.change(field, { target: { value: "3-1" } })
		expect(submit.hasAttribute("disabled")).toBe(true)
		expect(screen.getByText("Enter page numbers such as 1-3, 7, 10-")).toBeTruthy()

		fireEvent.change(field, { target: { value: "5, 2-3" } })
		fireEvent.click(submit)

		await waitFor(() => {
			expect(exports.pages).toEqual([
				[
					{ first: 2, last: 3 },
					{ first: 5, last: 5 }
				]
			])
		})
	})

	it("offers the document showing markup as the review mode shows it, only for a document with markup", async () => {
		exports.markups.length = 0

		const { unmount } = render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={{ ...target, markup: () => "all" }} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "PDF document (.pdf)" }))
		fireEvent.click(await screen.findByRole("radio", { name: "Document showing markup" }))
		fireEvent.click(screen.getByRole("button", { name: "Download" }))

		await waitFor(() => {
			expect(exports.markups).toEqual(["all"])
		})
		unmount()

		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "PDF document (.pdf)" }))
		await screen.findByLabelText("Pages to include")

		expect(screen.queryByRole("radio", { name: "Document showing markup" })).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Download" }))

		await waitFor(() => {
			expect(exports.markups).toEqual(["all", undefined])
		})
	})

	it("offers PDF/A beside the PDF, off until chosen, and never for a protected document", async () => {
		const { unmount } = render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))

		const pdfa = await screen.findByRole("menuitemcheckbox", { name: "PDF/A (archival)" })

		expect(pdfa.getAttribute("aria-checked")).toBe("false")
		fireEvent.click(pdfa)
		await waitFor(() => {
			expect(officeViewSettings().pdfa).toBe(true)
		})
		unmount()

		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={{ ...target, encryptedFile: new Uint8Array([0xd0, 0xcf]) }} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))

		const locked = await screen.findByRole("menuitemcheckbox", { name: "PDF/A (archival)" })

		expect(locked.getAttribute("aria-checked")).toBe("false")
		expect(locked.getAttribute("aria-disabled")).toBe("true")
	})

	it("is not offered where the file may not be downloaded, nor in the trash", () => {
		const { rerender } = render(
			<PreviewDownloadableProvider downloadable={false}>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		expect(screen.queryByRole("button", { name: "File" })).toBeNull()

		// In the trash the overlay offers no Download: its handler is null.
		rerender(
			<PreviewDownloadableProvider
				downloadable
				onDownload={null}
			>
				<Harness exportTarget={target} />
			</PreviewDownloadableProvider>
		)

		expect(screen.queryByRole("button", { name: "File" })).toBeNull()
	})

	it("asks a password-protected document's password first and checks it", async () => {
		exports.calls.length = 0
		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={{ ...target, encryptedFile: new Uint8Array([0xd0, 0xcf]) }} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		await choosePdf()

		const field = await screen.findByLabelText("Document password")

		fireEvent.change(field, { target: { value: "not it" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		expect(await screen.findByText("That is not the document's password")).toBeTruthy()
		expect(exports.calls).toEqual([])

		fireEvent.change(screen.getByLabelText("Document password"), { target: { value: "right" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		// The prompt closes as the export starts, so it cannot start a second one.
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(exports.calls).toEqual([{ kind: "unlocked", name: "Report.docx", password: "right" }])
	})

	it("refuses a password the PDF cannot be protected with in the prompt, before the document is unlocked or laid out", async () => {
		exports.calls.length = 0
		exports.unlocks.length = 0

		const error = vi.spyOn(toast, "error").mockImplementation(() => "")

		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness exportTarget={{ ...target, encryptedFile: new Uint8Array([0xd0, 0xcf]) }} />
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		await choosePdf()
		// SASLprep prohibits control characters (RFC 4013 §2.3, RFC 3454 C.2.1).
		fireEvent.change(await screen.findByLabelText("Document password"), { target: { value: "right\u0007" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		await waitFor(() => {
			expect(error).toHaveBeenCalledWith("The PDF could not be made: this document's password cannot protect a PDF")
		})
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(exports.unlocks).toEqual([])
		expect(exports.calls).toEqual([])
		error.mockRestore()
	})

	it("checks a password-encrypted OpenDocument file's password as one and protects the editor's PDF with it", async () => {
		exports.calls.length = 0
		exports.unlocks.length = 0
		const checks: string[] = []

		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness
					exportTarget={{
						fileName: "Letter.odt",
						source: () => ({
							kind: "editor",
							live: () => Promise.reject(new Error("not laid out in this test")),
							markup: false
						}),
						encryptedFile: new Uint8Array([0x50, 0x4b]),
						checkPassword: password => {
							checks.push(password)

							return Promise.resolve(password.startsWith("right") ? "accepted" : "wrong")
						}
					}}
				/>
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		await choosePdf()
		fireEvent.change(await screen.findByLabelText("Document password"), { target: { value: "not it" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		expect(await screen.findByText("That is not the document's password")).toBeTruthy()
		expect(exports.calls).toEqual([])

		fireEvent.change(screen.getByLabelText("Document password"), { target: { value: "right" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(checks).toEqual(["not it", "right"])
		expect(exports.unlocks).toEqual([])
		expect(exports.calls).toEqual([{ kind: "editor", name: "Letter.odt", password: "right" }])
	})

	it("exports the package a viewer shows a password-encrypted OpenDocument file from once its password checks", async () => {
		exports.calls.length = 0
		exports.unlocks.length = 0

		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={() => undefined}
			>
				<Harness
					exportTarget={{
						fileName: "Letter.odt",
						source: () => ({ kind: "held", take: () => Promise.resolve(new Uint8Array([1])) }),
						encryptedFile: new Uint8Array([0x50, 0x4b]),
						checkPassword: password => Promise.resolve(password === "right" ? "accepted" : "wrong")
					}}
				/>
			</PreviewDownloadableProvider>
		)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download as" }))
		await choosePdf()
		fireEvent.change(await screen.findByLabelText("Document password"), { target: { value: "right" } })
		fireEvent.click(screen.getByRole("button", { name: "Download PDF" }))

		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(exports.unlocks).toEqual([])
		expect(exports.calls).toEqual([{ kind: "held", name: "Letter.odt", password: "right" }])
	})
})
