import { describe, expect, it } from "vitest"
import { assertSealedUpload } from "@/features/office/lib/sealedUpload"
import { encryptedOds, encryptedWorkbook, plainOds, plainWorkbook } from "@/tests/encryptedWorkbookFixtures"

describe("a protected workbook's upload guard", () => {
	it("passes a sealed workbook", async () => {
		await expect(assertSealedUpload(await encryptedWorkbook("agile"), "office")).resolves.toBeUndefined()
	})

	it("passes a sealed OpenDocument workbook", async () => {
		await expect(assertSealedUpload(await encryptedOds(), "odf")).resolves.toBeUndefined()
	})

	it("stops the plain zip, and bytes that are no workbook at all", async () => {
		for (const bytes of [plainWorkbook(), await plainOds(), new Uint8Array(0)]) {
			await expect(assertSealedUpload(bytes, "office")).rejects.toThrow(/not sealed/)
			await expect(assertSealedUpload(bytes, "odf")).rejects.toThrow(/not sealed/)
		}
	})

	it("stops a workbook sealed as the other format", async () => {
		await expect(assertSealedUpload(await encryptedWorkbook("agile"), "odf")).rejects.toThrow(/not sealed/)
		await expect(assertSealedUpload(await encryptedOds(), "office")).rejects.toThrow(/not sealed/)
	})
})
