import { DICTIONARY_IDS } from "@filen/spellcheck"
import type { DocxEditorCommand, DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { languageName } from "@/lib/i18n/languageNames"

// Word's Language dialog (Review > Language): the language the selected text is marked as, and whether spelling
// skips it.

// The languages offered: those spelling has a dictionary for, and the common ones of other scripts (right to left,
// Indic, East Asian), whose text is then no longer checked as another language.
const OFFERED: readonly string[] = [
	...DICTIONARY_IDS.map(id => id.replace("_", "-")),
	"ar-SA",
	"he-IL",
	"fa-IR",
	"ur-PK",
	"hi-IN",
	"th-TH",
	"ja-JP",
	"ko-KR",
	"zh-CN",
	"zh-TW",
	"el-GR",
	"tr-TR",
	"uk-UA",
	"fi-FI",
	"nb-NO",
	"hu-HU",
	"ro-RO",
	"sk-SK",
	"bg-BG",
	"hr-HR",
	"id-ID",
	"vi-VN",
	"es-MX",
	"fr-CA"
]

// No language chosen yet: the selection's languages differ, or its text has none.
export const NO_LANGUAGE = ""

export interface DocxLanguageForm {
	readonly language: string
	readonly noProof: boolean | "mixed"
}

export function languageForm(values: DocxValuesSnapshot): DocxLanguageForm {
	const language = values.language

	return {
		language: language === null || language === "mixed" ? NO_LANGUAGE : language,
		noProof: values.noProof === "mixed" ? "mixed" : values.noProof === "on"
	}
}

// The languages to pick from, by name in the UI language; the selection's own among them when it is not one
// of the offered ones.
export function languageChoices(current: string, uiLanguage: string): { value: string; label: string }[] {
	const tags =
		current === NO_LANGUAGE || OFFERED.some(tag => tag.toLowerCase() === current.toLowerCase()) ? OFFERED : [current, ...OFFERED]

	return tags
		.map(tag => ({ value: tag, label: languageName(tag, uiLanguage) }))
		.sort((a, b) => a.label.localeCompare(b.label, uiLanguage))
}

// The command the dialog sends: the switch only where it changed; without a language picked (the selection's
// languages differ, or it has none), the switch alone, as Word applies it.
export function languageCommand(initial: DocxLanguageForm, form: DocxLanguageForm): DocxEditorCommand | null {
	const noProof = form.noProof === "mixed" || form.noProof === initial.noProof ? undefined : form.noProof

	if (form.language === NO_LANGUAGE) {
		return noProof === undefined ? null : { type: "language.set", noProof }
	}

	return noProof === undefined
		? { type: "language.set", language: form.language }
		: { type: "language.set", language: form.language, noProof }
}
