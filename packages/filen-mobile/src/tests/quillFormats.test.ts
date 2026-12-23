import { describe, it, expect } from "vitest"
import { listKind, nextListValue } from "@/components/textEditor/richText/quillFormats"

describe("listKind", () => {
	it("reads one kind from a value or a mix of checklist states", () => {
		expect(listKind("ordered")).toBe("ordered")
		expect(listKind("bullet")).toBe("bullet")
		expect(listKind("checked")).toBe("checklist")
		expect(listKind(["checked", "unchecked"])).toBe("checklist")
	})

	it("is null without a list or for different kinds", () => {
		expect(listKind(undefined)).toBeNull()
		expect(listKind(["ordered", "bullet"])).toBeNull()
		expect(listKind(["checked", "bullet"])).toBeNull()
	})
})

describe("nextListValue", () => {
	it("turns the active kind off, a half-checked checklist included", () => {
		expect(nextListValue("ordered", "ordered")).toBe(false)
		expect(nextListValue("bullet", "bullet")).toBe(false)
		expect(nextListValue("unchecked", "checklist")).toBe(false)
		expect(nextListValue(["checked", "unchecked"], "checklist")).toBe(false)
	})

	it("switches to the requested kind otherwise", () => {
		expect(nextListValue(undefined, "checklist")).toBe("unchecked")
		expect(nextListValue("checked", "bullet")).toBe("bullet")
		expect(nextListValue(["ordered", "checked"], "checklist")).toBe("unchecked")
	})
})
