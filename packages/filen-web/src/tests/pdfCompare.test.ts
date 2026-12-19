import { describe, expect, it, vi } from "vitest"
import type { PdfDocument } from "@filen/office/dom/pdf"

vi.mock("@/features/preview/lib/pdfjsModule", () => ({ PDFJS: {} }))
vi.mock("@/features/preview/lib/origin/rangeSource", () => ({ openOriginRangeSource: vi.fn() }))

const { runPdfCompare, compareFailureKey, compareKindKey } = await import("@/features/pdf/compare/compare.logic")
const { PdfCompareError, readPageTexts } = await import("@/features/pdf/compare/compareText")
const { COMPARE_TOOL } = await import("@/features/pdf/tools/compare.tool")
const { preview } = await import("@/locales/en/preview")

// A document whose pages carry `texts`, one text item each, counting the pages whose resources were dropped.
function fakeDocument(texts: readonly string[]): { document: PdfDocument; cleaned: () => number } {
	let cleaned = 0
	const document = {
		numPages: texts.length,
		getPage: (number: number) =>
			Promise.resolve({
				getTextContent: () => Promise.resolve({ items: [{ str: texts[number - 1] ?? "", hasEOL: false }] }),
				cleanup: () => {
					cleaned++
				}
			})
	} as unknown as PdfDocument

	return { document, cleaned: () => cleaned }
}

describe("Compare", () => {
	it("reads every page's text, dropping page resources only of its own document", async () => {
		const shown = fakeDocument(["first page", "second page"])
		const read: number[] = []

		await expect(readPageTexts(shown.document, false, new AbortController().signal, page => read.push(page))).resolves.toEqual([
			"first page",
			"second page"
		])
		expect(read).toEqual([1, 2])
		expect(shown.cleaned()).toBe(0)

		const own = fakeDocument(["a", "b", "c"])

		await readPageTexts(own.document, true, new AbortController().signal, () => undefined)
		expect(own.cleaned()).toBe(3)
	})

	it("stops reading once aborted", async () => {
		const controller = new AbortController()

		controller.abort()
		await expect(readPageTexts(fakeDocument(["a"]).document, false, controller.signal, () => undefined)).rejects.toThrow()
	})

	it("refuses more words than are compared", async () => {
		const huge = fakeDocument([Array.from({ length: 1_000_001 }, () => "w").join(" ")])

		await expect(readPageTexts(huge.document, false, new AbortController().signal, () => undefined)).rejects.toBeInstanceOf(
			PdfCompareError
		)
	})

	it("reads the earlier version first, reporting progress over both, and diffs earlier against shown", async () => {
		const progress: { read: number; total: number }[] = []
		const result = await runPdfCompare(
			{
				currentPages: 2,
				readEarlier: (onOpen, onPage) => {
					onOpen(1)
					onPage(1)

					return Promise.resolve(["pay 100 euros"])
				},
				readCurrent: onPage => {
					onPage(1)
					onPage(2)

					return Promise.resolve(["pay 250 euros", "signed"])
				}
			},
			step => progress.push(step)
		)

		expect(progress).toEqual([
			{ read: 0, total: 2 },
			{ read: 0, total: 3 },
			{ read: 1, total: 3 },
			{ read: 2, total: 3 },
			{ read: 3, total: 3 }
		])
		expect(result.changes).toEqual([
			{ kind: "changed", oldPage: 0, newPage: 0, removed: "100", added: "250" },
			{ kind: "added", oldPage: 0, newPage: 1, removed: "", added: "signed" }
		])
	})

	it("names every kind and failure, and is offered whenever online", () => {
		for (const kind of ["added", "removed", "changed"] as const) expect(preview[compareKindKey(kind)]).toBeTruthy()

		for (const failure of ["password", "tooLarge", "unreadable"] as const) expect(preview[compareFailureKey(failure)]).toBeTruthy()

		expect(COMPARE_TOOL.enabledWhen({ editable: false, online: true, tools: null, poisoned: true })).toEqual({ enabled: true })
		expect(COMPARE_TOOL.enabledWhen({ editable: true, online: false, tools: null })).toEqual({
			enabled: false,
			reasonKey: "previewPdfToolOffline"
		})
	})
})
