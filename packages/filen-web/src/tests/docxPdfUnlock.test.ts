import { describe, expect, it, vi } from "vitest"
import { unlockForPdf } from "@/features/preview/lib/docxPdf"

// The password check of a protected document's PDF opens the file again where the docx engine runs: what that open
// holds is let go unless the check hands the unlocked document on.

const engine = vi.hoisted(() => ({
	unlock: (): Promise<unknown> => Promise.resolve(undefined),
	dispose: vi.fn()
}))

vi.mock("@/features/preview/lib/docxEngine", () => ({
	DOCX_FONT_URLS: {},
	docxProtection: {
		open: () => Promise.resolve({ kind: "needsPassword", locked: { unlock: () => engine.unlock(), dispose: engine.dispose } })
	}
}))

const check = (): ReturnType<typeof unlockForPdf> => unlockForPdf(new Uint8Array([1]), "typed", new AbortController().signal)

describe("a protected document's password checked for its PDF", () => {
	it("lets the locked file go when the check rejects", async () => {
		engine.dispose.mockClear()
		engine.unlock = () => Promise.reject(new Error("Unlock failed"))

		await expect(check()).rejects.toThrow("Unlock failed")
		expect(engine.dispose).toHaveBeenCalledTimes(1)
	})

	it("lets the locked file go after a wrong password", async () => {
		engine.dispose.mockClear()
		engine.unlock = () => Promise.resolve({ ok: false, reason: "wrongPassword" })

		await expect(check()).resolves.toEqual({ verdict: "wrong" })
		expect(engine.dispose).toHaveBeenCalledTimes(1)
	})

	it("hands an unlocked document on with what it holds", async () => {
		const document = { release: () => undefined }

		engine.dispose.mockClear()
		engine.unlock = () => Promise.resolve({ ok: true, document })

		await expect(check()).resolves.toEqual({ verdict: "accepted", document })
		expect(engine.dispose).not.toHaveBeenCalled()
	})
})
