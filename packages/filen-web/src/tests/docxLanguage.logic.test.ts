import { describe, expect, it } from "vitest"
import { NO_VALUES } from "@filen/office/core/docx/edit"
import { NO_LANGUAGE, languageChoices, languageCommand, languageForm } from "@/features/preview/components/docxLanguage.logic"

describe("docx Language dialog", () => {
	it("prefills the selection's language and proofing", () => {
		expect(languageForm({ ...NO_VALUES, language: "de-DE", noProof: "off" })).toEqual({ language: "de-DE", noProof: false })
		expect(languageForm({ ...NO_VALUES, language: "mixed", noProof: "mixed" })).toEqual({ language: NO_LANGUAGE, noProof: "mixed" })
		expect(languageForm({ ...NO_VALUES, language: "", noProof: "on" })).toEqual({ language: NO_LANGUAGE, noProof: true })
	})

	it("sends the language and the switch only where it changed, the switch alone without a language", () => {
		const initial = { language: "en-US", noProof: false } as const

		expect(languageCommand(initial, initial)).toEqual({ type: "language.set", language: "en-US" })
		expect(languageCommand(initial, { language: "ar-SA", noProof: true })).toEqual({
			type: "language.set",
			language: "ar-SA",
			noProof: true
		})
		expect(languageCommand({ language: NO_LANGUAGE, noProof: "mixed" }, { language: NO_LANGUAGE, noProof: "mixed" })).toBeNull()
		expect(languageCommand({ language: NO_LANGUAGE, noProof: false }, { language: NO_LANGUAGE, noProof: false })).toBeNull()
		expect(languageCommand({ language: NO_LANGUAGE, noProof: "mixed" }, { language: "he-IL", noProof: "mixed" })).toEqual({
			type: "language.set",
			language: "he-IL"
		})
	})

	it("applies Do not check spelling to a selection of mixed or no language", () => {
		expect(languageCommand({ language: NO_LANGUAGE, noProof: "mixed" }, { language: NO_LANGUAGE, noProof: true })).toEqual({
			type: "language.set",
			noProof: true
		})
		expect(languageCommand({ language: NO_LANGUAGE, noProof: true }, { language: NO_LANGUAGE, noProof: false })).toEqual({
			type: "language.set",
			noProof: false
		})
	})

	it("offers named languages sorted by name, the selection's own among them", () => {
		const choices = languageChoices("en-US", "en")

		expect(choices.find(choice => choice.value === "ar-SA")?.label).toMatch(/Arabic/)
		expect(choices.filter(choice => choice.value === "en-US")).toHaveLength(1)
		expect(choices.map(choice => choice.label)).toEqual(
			[...choices.map(choice => choice.label)].sort((a, b) => a.localeCompare(b, "en"))
		)
		expect(languageChoices("gd-GB", "en").some(choice => choice.value === "gd-GB")).toBe(true)
	})
})
