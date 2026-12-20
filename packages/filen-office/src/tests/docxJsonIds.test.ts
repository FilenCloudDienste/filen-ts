import { describe, expect, it, vi } from "vitest"
import { Step } from "prosemirror-transform"
import { Selection } from "prosemirror-state"
import { docxSchema } from "../core/docx/edit/schema"
import { registerSelection, registerStep } from "../core/docx/edit/jsonIds"

// prosemirror's id tables outlive a module reset (they live in its own, externalized module), so the editor's
// modules must load again in the same realm without throwing on their step and selection ids.
describe("step and selection JSON ids", () => {
	it("load again after a module reset, and the ids still read back", async () => {
		await import("../core/docx/edit/marks")
		await import("../core/docx/edit/attrs")
		await import("../core/docx/objects/group")

		vi.resetModules()

		const marks = await import("../core/docx/edit/marks")
		await import("../core/docx/edit/attrs")
		await import("../core/docx/objects/group")

		const bold = docxSchema.marks.bold.create({ value: true, cs: true })
		const step = new marks.SetMarksStep([{ from: 1, to: 2, mark: bold }], bold)

		expect(Step.fromJSON(docxSchema, step.toJSON()).toJSON()).toEqual(step.toJSON())
		expect(Step.fromJSON(docxSchema, { stepType: "docxSetAttrs", entries: [] }).toJSON()).toEqual({
			stepType: "docxSetAttrs",
			entries: []
		})
	})

	it("still refuse a different class claiming a taken id", async () => {
		await import("../core/docx/edit/marks")
		await import("../core/docx/objects/group")

		abstract class OtherStep extends Step {}
		abstract class OtherSelection extends Selection {}

		expect(() => registerStep("docxSetMarks", OtherStep)).toThrow(RangeError)
		expect(() => registerSelection("docxDrawings", OtherSelection)).toThrow(RangeError)
	})
})
