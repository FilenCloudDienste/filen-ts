import { type PresentationTextSpelling, TextSpellingScope } from "@filen/office/react/presentation"
import { useEffect, useState } from "react"
import { useOfficeSettings } from "@/features/office/lib/officeSettings"
import { defaultSpellingLanguage, documentSpellingChecker } from "@/features/spellcheck/lib/spellcheck"

// The deck's checker and options, for every body edited in it; undefined while the settings are unread or spelling
// is off (no dictionary loads then). Called once per deck: the checker stays open and Ignore All holds while the deck
// does, not only while one body is edited.
export function usePresentationSpelling(): PresentationTextSpelling | undefined {
	const settings = useOfficeSettings()
	const on = settings.settled && settings.spellCheck
	const [scope] = useState(() => new TextSpellingScope())

	useEffect(() => (on ? documentSpellingChecker.open?.() : undefined), [on])

	if (!on) return undefined

	return {
		checker: documentSpellingChecker,
		scope,
		options: {
			defaultLanguage: settings.proofingLanguage ?? defaultSpellingLanguage(),
			ignoreUppercase: settings.ignoreUppercase,
			ignoreWordsWithNumbers: settings.ignoreWordsWithNumbers,
			ignoreAddresses: settings.ignoreAddresses,
			flagRepeated: settings.flagRepeatedWords
		}
	}
}
