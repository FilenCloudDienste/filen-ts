// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { renderRibbon } from "@/tests/docxRibbonHarness"

// Layout > Breaks in a document whose format holds some section breaks only (an OpenDocument text: a new page).

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

afterEach(() => {
	cleanup()
})

async function sectionBreaks(held?: readonly ["nextPage"]): Promise<Record<string, boolean>> {
	renderRibbon(held === undefined ? {} : { sectionBreaks: held })
	fireEvent.click(screen.getByRole("tab", { name: "Layout" }))
	fireEvent.click(screen.getByRole("button", { name: "Breaks" }))

	const out: Record<string, boolean> = {}

	for (const name of ["Next page", "Continuous", "Even page", "Odd page"])
		out[name] = (await screen.findByRole("menuitem", { name })).getAttribute("aria-disabled") !== "true"

	return out
}

it("turns off the section breaks the document's format does not hold", async () => {
	expect(await sectionBreaks()).toEqual({ "Next page": true, Continuous: true, "Even page": true, "Odd page": true })
	cleanup()
	expect(await sectionBreaks(["nextPage"])).toEqual({ "Next page": true, Continuous: false, "Even page": false, "Odd page": false })
})
