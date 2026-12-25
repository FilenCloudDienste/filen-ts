import { describe, expect, it } from "vitest"
import { openRefusalKey, RETRYABLE_REFUSALS } from "@/features/presentation/lib/openRefusal"
import { previewPptxViewer } from "@/locales/en/previewPptx/viewer"

// What the viewer says when a deck refuses to open: each typed reason its own words, an encrypted package that was
// not unlocked included; anything else the generic failure.

describe("the viewer's words for a deck that refuses to open", () => {
	it("names a password-protected presentation that was not unlocked", () => {
		const key = openRefusalKey("encrypted")

		expect(key).toBe("previewPptxEncrypted")
		expect(previewPptxViewer[key as keyof typeof previewPptxViewer]).toMatch(/password/iu)
	})

	it("names a rights-managed deck", () => {
		expect(openRefusalKey("rightsManaged")).toBe("previewPptxRightsManaged")
	})

	it("keeps the generic failure for a reason without words of its own", () => {
		expect(openRefusalKey("stale")).toBe("previewPptxLoadFailed")
	})

	it("offers a second try only for a failure, never for what the file is", () => {
		expect([...RETRYABLE_REFUSALS].sort()).toEqual(["aborted", "closed", "failed"])
	})
})
