// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { setNumberRegion } from "@/tests/support/numberRegion"

// Numbers follow the browser's region, words the UI language: an English UI in a German browser.

vi.mock("@filen/office/core/docx/paged", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/core/docx/paged")>()),
	docxWordCount: () =>
		Promise.resolve({ pages: 12, words: 1234, characters: 5678, charactersWithSpaces: 6789, paragraphs: 34, lines: 1500 })
}))

beforeEach(async () => {
	setNumberRegion("de-DE")
	await import("@/lib/i18n")
}, 30_000)

afterEach(() => {
	cleanup()
})

describe("numbers in catalog strings", () => {
	it("are grouped as the browser's region writes them", async () => {
		const { i18n } = await import("@/lib/i18n")

		expect(i18n.language).toBe("en")
		expect(i18n.t("videos:videosGridCount", { count: 1234 })).toBe("1.234 titles")
		expect(i18n.t("videos:videosGridCount", { count: 1234.5 })).toBe("1.234,5 titles")
	})

	it("keep the percent style", async () => {
		const { i18n } = await import("@/lib/i18n")

		expect(i18n.t("videos:videosCardPercentWatched", { fraction: 0.5 })).toBe("50\u00a0% watched")
	})

	it("keep the decimals a call site asks for", async () => {
		const { i18n } = await import("@/lib/i18n")
		const lineSpacing = (value: number): string =>
			i18n.t("preview:previewDocxLineSpacingValue", { value, formatParams: { value: { minimumFractionDigits: 1 } } })

		expect([1, 1.15, 2].map(lineSpacing)).toEqual(["1,0", "1,15", "2,0"])
		expect(i18n.t("videos:videosGridCount", { count: 1 })).not.toContain("1,0")
	})

	it("write fractional points and degrees with the region's decimal sign", async () => {
		const { i18n } = await import("@/lib/i18n")

		expect(i18n.t("preview:previewDocxTableBorderPoints", { points: 0.25 })).toBe("0,25 pt")
		expect(i18n.t("preview:previewPptxShapeOutlinePoints", { points: 2.25 })).toBe("2,25 pt")
		expect(i18n.t("preview:previewImageEditDegrees", { degrees: -2.5 })).toBe("-2,5°")
	})

	it("build no formatter per number shown", async () => {
		const { i18n } = await import("@/lib/i18n")

		i18n.t("videos:videosGridCount", { count: 1 })
		i18n.t("videos:videosCardPercentWatched", { fraction: 0.1 })

		const built = vi.mocked(Intl.NumberFormat).mock.calls.length

		i18n.t("videos:videosGridCount", { count: 2 })
		i18n.t("videos:videosCardPercentWatched", { fraction: 0.2 })

		expect(vi.mocked(Intl.NumberFormat).mock.calls.length).toBe(built)
	})
})

describe("numbers formatted beside them", () => {
	it("follow the region in the Word Count dialog", async () => {
		const { DocxWordCountDialog } = await import("@/features/preview/components/docxWordCount")
		const editor = { body: { session: { state: { selection: { from: 0, to: 0, empty: true } } } } } as unknown as PagedEditor

		render(
			<DocxWordCountDialog
				editor={editor}
				store={undefined}
				open
				onOpenChange={() => undefined}
			/>
		)

		expect(await screen.findByText("1.234")).toBeTruthy()
	}, 30_000)
})
