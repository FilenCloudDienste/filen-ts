// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { zipSync } from "fflate"
import type { File } from "@filen/sdk-rs"
import "@/lib/i18n"

// Embedded files in the editors' File menus: the files an Office Open XML document embeds, read from the saved file
// when the submenu opens and each saved as an octet-stream download, a program marked so; nothing for a format that
// embeds no package parts or where the file may not be downloaded.

const { fileBytes, downloadBlob } = vi.hoisted(() => ({ fileBytes: vi.fn(), downloadBlob: vi.fn() }))

vi.mock("@/features/drive/lib/downloadAs", () => ({ fileBytes, startDownloadAs: vi.fn() }))
vi.mock("@/lib/downloadBlob", () => ({ downloadBlob }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { DownloadAsItemProvider } from "@/features/drive/components/editorDownloadAs"
import { DocxFileMenu } from "@/features/preview/components/docxFileMenu"
import { PreviewDownloadableProvider } from "@/features/preview/lib/accessMode"

const ascii = (text: string) => new TextEncoder().encode(text)
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

function file(name: string): DriveItem {
	return narrowItem({
		uuid: "33333333-3333-3333-3333-333333333333",
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "application/octet-stream", modified: 0n, size: 1n, key: "key", version: 2 } }
	} satisfies File)
}

function documentWith(embeddings: Record<string, Uint8Array>): Uint8Array {
	const rels = Object.keys(embeddings)
		.map((name, k) => `<Relationship Id="rId${String(k + 1)}" Type="${R}/package" Target="embeddings/${name}"/>`)
		.join("")

	return zipSync({
		"[Content_Types].xml": ascii('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
		"word/document.xml": ascii("<document/>"),
		"word/_rels/document.xml.rels": ascii(
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`
		),
		...Object.fromEntries(Object.entries(embeddings).map(([name, bytes]) => [`word/embeddings/${name}`, bytes]))
	})
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

async function openEmbedded(name: string, downloadable = true): Promise<void> {
	render(
		<PreviewDownloadableProvider
			downloadable={downloadable}
			onDownload={vi.fn()}
		>
			<DownloadAsItemProvider item={file(name)}>
				<DocxFileMenu onDownloadPdf={downloadable ? vi.fn() : undefined} />
			</DownloadAsItemProvider>
		</PreviewDownloadableProvider>
	)

	if (!downloadable) return

	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "File" }))
		await settle()
	})

	const sub = screen.queryByRole("menuitem", { name: "Embedded files" })

	if (sub === null) return

	await act(async () => {
		sub.focus()
		fireEvent.keyDown(sub, { key: "ArrowRight" })
		await settle()
	})
}

beforeEach(() => {
	fileBytes.mockReset()
	downloadBlob.mockReset()
})

afterEach(() => {
	cleanup()
})

describe("the File menu's Embedded files", () => {
	it("lists the saved document's embedded files and saves one as an octet-stream download", async () => {
		const workbook = zipSync({ "xl/workbook.xml": ascii("<workbook/>") })

		fileBytes.mockResolvedValue({ bytes: documentWith({ "Budget.xlsx": workbook }), owned: true })
		await openEmbedded("report.docx")

		const entry = screen.getByRole("menuitem", { name: "Budget.xlsx" })

		await act(async () => {
			fireEvent.click(entry)
			await settle()
		})

		expect(downloadBlob).toHaveBeenCalledTimes(1)

		const [name, blob] = downloadBlob.mock.calls[0] as [string, Blob]

		expect(name).toBe("Budget.xlsx")
		expect(blob.type).toBe("application/octet-stream")
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(workbook)
	})

	it("marks a program and says when there is nothing or the file is password-protected", async () => {
		fileBytes.mockResolvedValue({ bytes: documentWith({ "setup.exe": zipSync({ "a.txt": ascii("x") }) }), owned: true })
		await openEmbedded("report.docx")

		expect(screen.getByText("Program or script: can run code when opened")).toBeTruthy()
		cleanup()

		fileBytes.mockResolvedValue({ bytes: documentWith({}), owned: true })
		await openEmbedded("report.docx")

		expect(screen.getByRole("menuitem", { name: "No embedded files" })).toBeTruthy()
		cleanup()

		fileBytes.mockResolvedValue({ bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), owned: true })
		await openEmbedded("report.docx")

		expect(screen.getByRole("menuitem", { name: "Not available for a password-protected file" })).toBeTruthy()
	})

	it("is not offered for a format without embedded packages, nor where the file may not be downloaded", async () => {
		await openEmbedded("letter.rtf")

		expect(screen.queryByRole("menuitem", { name: "Embedded files" })).toBeNull()
		cleanup()

		await openEmbedded("report.docx", false)

		expect(screen.queryByRole("menuitem", { name: "Embedded files" })).toBeNull()
		expect(fileBytes).not.toHaveBeenCalled()
	})
})
