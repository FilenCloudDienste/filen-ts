import type { OdfFacts, OdfEncryption, OdfOpenFailure, StyleScope } from "../odf/index"
import type { LinkedPart } from "../opc/package"

// What a translated block approximates or leaves out. A block with any of these is shown as LibreOffice would
// show it as closely as WordprocessingML allows, and must not be re-serialized from the translation on save.
export type OdtLossyReason =
	// style:next-style-name chains beyond a first page (A → B → C), or a first page whose layout differs.
	| "masterPageChain"
	// Headers or footers of a fixed height (svg:height): WordprocessingML headers always grow.
	| "fixedHeaderHeight"
	// A page background a page colour cannot show: an image, gradient or hatch, or page styles of different colours
	// (w:background is the whole document's).
	| "pageBackground"
	// A page style for left or right pages only: its section starts on such a page, its later pages are not kept to
	// that side.
	| "pageUsage"
	// Line numbering w:lnNumType cannot hold: numbers right of the text or on inner or outer sides, a format other
	// than decimal, empty lines or text boxes counted otherwise, a separator, or a paragraph restarting the count.
	| "lineNumbering"
	// style:line-spacing (leading added to each line), approximated as a multiple.
	| "lineSpacingLeading"
	// fo:text-transform lowercase or capitalize.
	| "textTransform"
	// Text rotation, combining, ruby or a character effect without an equivalent.
	| "textEffect"
	// A text property WordprocessingML has no form for (an overline, a line-through colour, East Asian bold, italic or
	// size apart from the Latin text's, a raise with its own size, kerning...): not shown; a rewrite keeps it from
	// the source span style.
	| "untranslatedText"
	// draw:chain-next-name: text flowing from one text box into another.
	| "chainedTextBox"
	// Frames anchored to another frame, or to a page other than the first, or that flow with the text
	// (style:flow-with-text true: kept on their anchor's page, not inside its text area).
	| "frameAnchor"
	// A chart, formula or embedded object shown from its replacement image or as a placeholder.
	| "embeddedObject"
	// An image whose format the viewer cannot draw, shown as a placeholder.
	| "unsupportedImage"
	// Cropping (fo:clip) or image adjustments (luminance, contrast, gamma, colour mode).
	| "imageAdjustment"
	// An index (table of contents, alphabetical, bibliography...) kept as the entries it shows: its definition
	// (the *-source element) and its link to what it indexes are left out.
	| "index"
	// A bookmark between blocks, left out (WordprocessingML's would have to move into a paragraph).
	| "bookmark"
	// Shapes drawn through their geometry: connectors, measures, groups flattened, unknown preset types.
	| "shapeApproximated"
	// Fields with no WordprocessingML equivalent (variables, sequences, conditional text, database fields, the number of
	// another page than the current one): their shown result is kept as text, but for a page number in a header or footer,
	// whose one result would repeat on every page: the current page's is shown.
	| "fieldAsText"
	// text:section protection, unbalanced columns, or section-level note collection.
	| "sectionProperties"
	// More than nine list levels, or a list label WordprocessingML cannot express.
	| "listLevel"
	// Tables wider than 63 columns, repeated rows cut short, or a table that may not break between rows.
	| "tableLimit"
	// A table's space above or below (fo:margin-top/bottom) with no paragraph beside it to carry it: not shown.
	| "tableSpacing"
	// Tracked changes the translation cannot show whole: a deletion holding a table, or one across paragraph marks
	// inside a hyperlink or a field.
	| "trackedChange"
	// An element the translator does not know; its text content is kept.
	| "unknownElement"
	// Basic or script libraries (Basic/, Scripts/): a WordprocessingML package holds neither (its macros are VBA).
	| "macros"

export interface OdtOrigin {
	// The ODF stream the block was read from, and its byte span [start, end) there: empty for a paragraph the translation
	// adds after a table, the section's end in it.
	readonly stream: "content.xml" | "styles.xml"
	readonly start: number
	readonly end: number
	// The WordprocessingML part written for it, and the range [first, first + count) of top-level blocks
	// (w:body, w:hdr or w:ftr children) it became; count 0 for a block that wrote nothing there (tracked-change
	// records, declarations).
	readonly part: string
	readonly first: number
	readonly count: number
	readonly lossy: readonly OdtLossyReason[]
	// A block of the body: the translator's state as it began (Translator.blockState).
	readonly state?: string | undefined
}

export type OdtOpenFailure = OdfOpenFailure | "malformed"

// The list style a w:num is an instance of; `shared`: lists of other styles continue it (text:continue-list), so that
// text:continue-numbering, which goes by the style, may not.
export interface NumberingStyle {
	readonly style: string
	readonly scope: StyleScope
	readonly shared: boolean
}

export interface OdtTranslation {
	// The WordprocessingML package's parts by zip entry name; pictures stay in the ODF archive until read.
	readonly parts: ReadonlyMap<string, Uint8Array | LinkedPart>
	readonly origins: readonly OdtOrigin[]
	// The origins' byte offsets are into content.xml as stored (false: as transcoded from UTF-16).
	readonly originsExact: boolean
	readonly facts: OdfFacts
	// Reasons any block was lossy, with how many blocks each; a reason only the document's styles or note
	// settings have counts once.
	readonly lossy: ReadonlyMap<OdtLossyReason, number>
	// Embedded objects shown from a replacement or as a placeholder, by kind.
	readonly objects: ReadonlyMap<string, number>
	// Each w:num's ODF list style and the stream naming it (the outline style is "\u0000outline").
	readonly numbering: ReadonlyMap<number, NumberingStyle>
	// Picture parts by the package entry they hold.
	readonly media: ReadonlyMap<string, string>
	// The own sizes (points) of the pictures `media` names that say theirs, by package entry (frames.ts pictureSize).
	readonly pictureSizes?: ReadonlyMap<string, { readonly width: number; readonly height: number }>
	// The JPEGs read past their first bytes for their own size that gave none (header too far in, stream cut short).
	readonly unsizedPictures?: ReadonlySet<string>
	// Each section (each w:sectPr, in order) by the master page and page layout it was read from.
	// Each section's page style (its first page's follower, when the first is a first page), page layout, the
	// master page it starts with, and whether its columns are a text:section's, not its page layout's.
	readonly sections: readonly {
		readonly master: string
		readonly layout: string | undefined
		readonly start?: string
		readonly columned: boolean
	}[]
	// The translator's state past the body's last block (Translator.blockState).
	readonly endState?: string | undefined
	// The space above and below (twips) of each table of the body that has some, by its index among the body's blocks:
	// the paragraphs beside it carry it (Translator.spaceTable).
	readonly tableSpacing?: ReadonlyMap<number, OdtTableSpacing>
	// The body's blocks, by index, that only end a section after a table: of no element (BodyFlow.closeSection).
	readonly carriers?: ReadonlySet<number>
	// The office:name of each named annotation, by the w:id of the comment it became.
	readonly annotationNames?: ReadonlyMap<string, string>
	// The w:ids of the comments whose name another gives as the one it answers (loext:parent-name), in the midst of a
	// thread too: the translation has every reply answer the thread's first.
	readonly annotationsAnswered?: ReadonlySet<string>
	// The text:id of each note that has one, by its kind and the w:id it became ("footnote:1", "endnote:1").
	readonly noteIds?: ReadonlyMap<string, string>
}

export interface OdtTableSpacing {
	readonly top: number
	readonly bottom: number
}

export type OdtTranslateResult =
	| { readonly ok: true; readonly translation: OdtTranslation }
	| { readonly ok: false; readonly reason: OdtOpenFailure; readonly message: string; readonly encryption?: OdfEncryption }
