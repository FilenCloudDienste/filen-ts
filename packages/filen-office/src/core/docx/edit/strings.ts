import { DEFAULT_PLACEHOLDERS, type ControlPlaceholders } from "../forms/controls"

// Text commands write into the document (Word writes these in its UI language): the placeholders of new content
// controls (a new drop-down list's first entry is the list one), an index entry's reference to another one, and a
// table of contents, index or bibliography without entries. Apart from the editing context, whose modules import the
// field modules that read these texts while loading.
export interface DocxEditStrings {
	readonly placeholders: ControlPlaceholders
	readonly noTocEntries: string
	// The reference to entry `term` ("See Fruit"): a whole text, as some languages put the word after the term.
	readonly indexSee: (term: string) => string
	readonly noIndexEntries: string
	readonly noSources: string
}

// Word's en-US texts.
export const DEFAULT_EDIT_STRINGS: DocxEditStrings = {
	placeholders: DEFAULT_PLACEHOLDERS,
	noTocEntries: "No table of contents entries found.",
	indexSee: term => `See ${term}`,
	noIndexEntries: "No index entries found.",
	noSources: "There are no sources in the current document."
}
