import { beforeEach, describe, expect, it, vi } from "vitest"

// Field evaluation and the editing context import each other: whichever of their modules loads first, what they read
// while loading must be there.
describe("document field modules", () => {
	beforeEach(() => {
		vi.resetModules()
	})

	it.each([
		["edit/context", () => import("../core/docx/edit/context")],
		["fields/bibliography", () => import("../core/docx/fields/bibliography")],
		["fields/evaluate", () => import("../core/docx/fields/evaluate")],
		["fields/indexes", () => import("../core/docx/fields/indexes")],
		["fields/toc", () => import("../core/docx/fields/toc")]
	])("load with %s first", async (_name, load) => {
		await expect(load()).resolves.toBeDefined()
	})
})
