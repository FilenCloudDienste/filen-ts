import {
	quadBounds,
	rectsOverlap,
	type RedactionFailure,
	type RedactionFinding,
	type RedactionMark,
	type RedactionPlace,
	type RedactionPreset,
	type RedactionQuery,
	type RedactRect
} from "@filen/office/core/pdfedit/redactVerify"
import { editedCopyName } from "@/features/drive/lib/copyName"
import type { previewPdfRedaction } from "@/locales/en/previewPdf/redaction"

// Pure rules of the redaction UI: the copy's name, the failure reason's wording, the labels of marks, and the Find
// & redact form's terms and query.

type RedactionKey = keyof typeof previewPdfRedaction

// Where a redacted file goes: a copy beside the original by default, or a new version of this file.
export type RedactionDestination = { readonly kind: "copy"; readonly name: string } | { readonly kind: "inPlace" }

export type RedactMode = "area" | "text" | "find"

// "report.pdf" → "report (redacted).pdf", then "report (redacted 2).pdf"… skipping names in `taken` (lowercased).
// `suffix(n)` words the suffix ("redacted", "redacted 2").
export function redactedCopyName(original: string, suffix: (n: number) => string, taken: ReadonlySet<string>): string {
	return editedCopyName(original, "pdf", suffix, taken)
}

// The keys a phrase is worded with: the failure reasons and the marks' labels.
type PhraseKey = Extract<
	RedactionKey,
	`previewPdfRedactReason${string}` | `previewPdfRedactMark${"Text" | "TextUnknown" | "Area" | "Page"}`
>

// Every value a phrase's key may read (each reads only its own), so any of them is worded from one object.
// (Mapped, not an interface: the catalog's typed options need its implicit index signature.)
export type PhraseParams = Readonly<Record<"page", number> & Record<"term" | "text", string>>

export interface Phrase {
	readonly key: PhraseKey
	readonly params: PhraseParams
}

function phrase(key: PhraseKey, params: Partial<PhraseParams> = {}): Phrase {
	return { key, params: { page: 0, term: "", text: "", ...params } }
}

const TERM_PLACES: Readonly<Record<RedactionPlace, PhraseKey>> = {
	page: "previewPdfRedactReasonTermPage",
	annotation: "previewPdfRedactReasonTermAnnotation",
	field: "previewPdfRedactReasonTermField",
	bookmark: "previewPdfRedactReasonTermBookmark",
	metadata: "previewPdfRedactReasonTermMetadata",
	attachment: "previewPdfRedactReasonTermAttachment",
	tags: "previewPdfRedactReasonTermTags",
	file: "previewPdfRedactReasonTermFile"
}

const METADATA: Readonly<Record<Extract<RedactionFailure, { code: "metadata" }>["what"], PhraseKey>> = {
	info: "previewPdfRedactReasonInfo",
	xmp: "previewPdfRedactReasonXmp",
	attachments: "previewPdfRedactReasonAttachments",
	scripts: "previewPdfRedactReasonScripts",
	pieceInfo: "previewPdfRedactReasonPieceInfo"
}

// The {{reason}} of "The redacted file didn't pass the check, so it wasn't saved: {{reason}}."
export function failureReason(failure: RedactionFailure): Phrase {
	switch (failure.code) {
		case "revisions":
			return phrase("previewPdfRedactReasonRevisions")
		case "text":
			return phrase("previewPdfRedactReasonText", { page: failure.page })
		case "image":
			return phrase("previewPdfRedactReasonImage", { page: failure.page })
		case "drawing":
			return phrase("previewPdfRedactReasonDrawing", { page: failure.page })
		case "term":
			return phrase(
				failure.place === "page" && failure.page === undefined ? "previewPdfRedactReasonTermFile" : TERM_PLACES[failure.place],
				{ term: failure.term, page: failure.page ?? 0 }
			)
		case "metadata":
			return phrase(METADATA[failure.what])
		case "hiddenData":
			return phrase("previewPdfRedactReasonHiddenData")
		case "unreadable":
			return phrase("previewPdfRedactReasonUnreadable", { page: failure.page })
	}
}

// How a mark reads in the review list: a text mark by its text, when the engine read any under it.
export function markLabel(mark: RedactionMark): Phrase {
	if (mark.kind === "page") return phrase("previewPdfRedactMarkPage")
	if (mark.kind === "area") return phrase("previewPdfRedactMarkArea")

	const text = mark.text

	return text === undefined || text.trim().length === 0
		? phrase("previewPdfRedactMarkTextUnknown")
		: phrase("previewPdfRedactMarkText", { text: text.length > 60 ? `${text.slice(0, 59)}…` : text })
}

// The terms (or patterns) with a typed one added: trimmed, ignored when empty or already there (compared as typed).
export function addTerm(terms: readonly string[], typed: string): readonly string[] {
	const term = typed.trim()

	return term.length === 0 || terms.includes(term) ? terms : [...terms, term]
}

export interface FindRedactForm {
	readonly terms: readonly string[]
	// Custom patterns (compilePattern: "#" digit, "@" letter, "?" letter or digit).
	readonly patterns: readonly string[]
	readonly matchCase: boolean
	readonly wholeWord: boolean
	readonly presets: readonly RedactionPreset[]
}

export const DEFAULT_FIND_FORM: FindRedactForm = { terms: [], patterns: [], matchCase: false, wholeWord: false, presets: [] }

export function findQuery(form: FindRedactForm): RedactionQuery {
	const options = { matchCase: form.matchCase, wholeWord: form.wholeWord }

	return {
		terms: form.terms.map(text => ({ text, ...options })),
		presets: form.presets,
		patterns: form.patterns.map(text => ({ text, ...options }))
	}
}

export function canSearch(form: FindRedactForm): boolean {
	return form.terms.length > 0 || form.patterns.length > 0 || form.presets.length > 0
}

export function togglePreset(presets: readonly RedactionPreset[], preset: RedactionPreset, on: boolean): readonly RedactionPreset[] {
	const without = presets.filter(item => item !== preset)

	return on ? [...without, preset] : without
}

// The selected findings, in document order.
export function selectedFindings(findings: readonly RedactionFinding[], selected: ReadonlySet<string>): RedactionFinding[] {
	return findings.filter(finding => selected.has(finding.id))
}

// The findings a pending text mark still covers (by id): a finding counts as marked while every one of its quads
// overlaps a text mark's quad on its page. A mark removed from the review list since leaves its finding unmarked.
export function markedFindings(findings: readonly RedactionFinding[], marks: readonly RedactionMark[]): ReadonlySet<string> {
	const byPage = new Map<number, RedactRect[]>()

	for (const mark of marks) {
		if (mark.kind !== "text") continue

		const rects = byPage.get(mark.page) ?? []

		for (const quad of mark.quads) rects.push(quadBounds(quad))

		byPage.set(mark.page, rects)
	}

	const marked = new Set<string>()

	for (const finding of findings) {
		const rects = byPage.get(finding.page)

		if (
			rects !== undefined &&
			finding.quads.length > 0 &&
			finding.quads.every(quad => rects.some(rect => rectsOverlap(rect, quadBounds(quad))))
		)
			marked.add(finding.id)
	}

	return marked
}

// Whether two answers of one query are the same: every finding on the same page, with the same text in the same place.
export function sameFindings(a: readonly RedactionFinding[], b: readonly RedactionFinding[]): boolean {
	return (
		a.length === b.length &&
		a.every((finding, index) => {
			const other = b[index]

			return (
				other !== undefined &&
				finding.page === other.page &&
				finding.text === other.text &&
				finding.quads.length === other.quads.length &&
				finding.quads.every((quad, at) => {
					const against = other.quads[at]

					return against !== undefined && quad.every((value, corner) => value === against[corner])
				})
			)
		})
	)
}

// Whether a choice among `findings` still says which ones are meant when the same query answers the same again. Pages
// whose findings are all alike (a letterhead's) may have changed places without a difference in the answer: they have to
// have the same ones chosen.
export function choiceCarriesOver(findings: readonly RedactionFinding[], chosen: readonly RedactionFinding[]): boolean {
	if (chosen.length === findings.length) return true

	const ids = new Set(chosen.map(finding => finding.id))
	const pages = new Map<number, { found: string; choice: string }>()

	for (const { id, page, text, quads } of findings) {
		const held = pages.get(page) ?? { found: "", choice: "" }

		held.found += JSON.stringify([text, quads])
		held.choice += ids.has(id) ? "1" : "0"
		pages.set(page, held)
	}

	const choices = new Map<string, string>()

	for (const { found, choice } of pages.values()) {
		if ((choices.get(found) ?? choice) !== choice) return false

		choices.set(found, choice)
	}

	return true
}

// The held marks with those of `pages` read again, in document order (a page's own keep the order they were read in).
export function mergePageMarks(
	held: readonly RedactionMark[],
	pages: ReadonlySet<number>,
	read: readonly RedactionMark[]
): readonly RedactionMark[] {
	return [...held.filter(mark => !pages.has(mark.page)), ...read].sort((a, b) => a.page - b.page)
}

// The pages with pending marks, in order (each is one Apply step).
export function markedPages(marks: readonly RedactionMark[]): number[] {
	return [...new Set(marks.map(mark => mark.page))].sort((a, b) => a - b)
}

// The error a save throws when the written file failed the redaction check (save/pdfSave.ts PdfRedactionRefusedError),
// told by its name so this module stays free of the save pipeline.
export function isRedactionRefusal(error: unknown): error is Error & { readonly failure: RedactionFailure } {
	return error instanceof Error && error.name === "PdfRedactionRefusedError" && "failure" in error
}
