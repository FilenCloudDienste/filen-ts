import type { Mark, Node, NodeType } from "prosemirror-model"
import type { SpellingChecker } from "../../spelling/checker"
import {
	DictionaryChoice,
	type ParagraphScan,
	ParagraphWords,
	type RelativeIssue,
	spellingQuery,
	withoutInvisible
} from "../../spelling/words"
import { WORD_LETTER, wordSegments } from "../../text/index"
import type { DocxEditContext } from "../edit/context"
import { FormatResolver } from "../edit/formats"
import { docxSchema } from "../edit/schema"
import type { StoryPart } from "../model/index"
import type { ParagraphFormat } from "../styles/index"

// The words of one paragraph node to check, by Word's proofing rules: language from each run's w:lang slot
// for the word's script (styles and docDefaults included), nothing in noProof, hidden or deleted text,
// fields never (they are atoms: neither instructions nor results are text here), and Word's options:
// ignore words in UPPERCASE, words with numbers, Internet and file addresses; flag repeated words.

const marks = docxSchema.marks
const nodes = docxSchema.nodes

// One character per inline atom, so text offsets are the paragraph's content offsets. Zero-width atoms
// (range markers, Word's proofing marks, comment references, rendered page breaks) are Word_Break Format:
// a word around them stays one word. Deleted and hidden content reads as such characters too.
export const ZERO_WIDTH = "⁠"
const ZERO_WIDTH_ATOMS: ReadonlySet<NodeType> = new Set([nodes.marker, nodes.proof_err, nodes.comment_ref, nodes.rendered_break])
const SOFT_HYPHEN = "­"
const OBJECT = "￼"

export interface ScanOptions {
	// For text whose runs and styles name no language.
	readonly defaultLanguage: string | undefined
	readonly ignoreUppercase: boolean
	readonly ignoreWordsWithNumbers: boolean
	readonly ignoreAddresses: boolean
	readonly flagRepeated: boolean
}

const SLOT_LATIN = 0
const SLOT_EAST_ASIA = 1
const SLOT_COMPLEX = 2

// Which w:lang slot a script uses (Word: w:eastAsia for East Asian text, w:bidi for complex scripts).
function scriptSlot(cp: number): number {
	if (cp < 0x0590) return SLOT_LATIN
	if (cp <= 0x08ff || (cp >= 0x0900 && cp <= 0x0fff) || (cp >= 0x1780 && cp <= 0x17ff)) return SLOT_COMPLEX
	if ((cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xa960 && cp <= 0xa97f)) return SLOT_EAST_ASIA
	if ((cp >= 0xac00 && cp <= 0xd7ff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef)) return SLOT_EAST_ASIA
	if ((cp >= 0xfb1d && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff)) return SLOT_COMPLEX
	if (cp >= 0x20000 && cp <= 0x3ffff) return SLOT_EAST_ASIA

	return SLOT_LATIN
}

// A run's language and visibility facts by its styles, base and formatting marks.
export interface RunStyleFacts {
	readonly noProof: boolean
	// w:vanish or w:specVanish.
	readonly hidden: boolean
	// w:rtl or w:cs: the complex-script language slot applies.
	readonly complex: boolean
	readonly latin: string | undefined
	readonly eastAsia: string | undefined
	readonly bidi: string | undefined
}

const UNSEEN: RunStyleFacts = { noProof: true, hidden: true, complex: false, latin: undefined, eastAsia: undefined, bidi: undefined }

export function runStyleFacts(
	context: DocxEditContext,
	formats: FormatResolver,
	paragraph: ParagraphFormat,
	marksOf: readonly Mark[]
): RunStyleFacts {
	const style = formats.styleRun(paragraph, marksOf)
	const base = marks.run.isInSet(marksOf)?.attrs["base"] as number | undefined
	const props = base === undefined ? undefined : context.bases.get(base)?.props
	const lang = marks.lang.isInSet(marksOf)?.attrs as { latin: string | null; eastAsia: string | null; bidi: string | null } | undefined
	// w:noProof is a formatting mark (a command may have changed it).
	const noProof = marks.no_proof.isInSet(marksOf)?.attrs["value"] as boolean | null | undefined
	// Hidden as the formatting marks (Hidden toggled while editing, a field's formatting) and the source w:rPr no
	// mark carries say; cleared direct formatting keeps only the base's script flags.
	const shown = formats.resolvedRun(paragraph, marksOf)

	return {
		noProof: noProof ?? style.noProof,
		hidden: shown.vanish || shown.specVanish,
		complex: style.rtl || style.cs || props?.rtl === true || props?.cs === true,
		latin: lang?.latin ?? style.lang.latin,
		eastAsia: lang?.eastAsia ?? style.lang.eastAsia,
		bidi: lang?.bidi ?? style.lang.bidi
	}
}

// The w:lang slot that applies to text starting with code point `cp` in a run with `facts`.
export function runLanguage(facts: Pick<RunStyleFacts, "complex" | "latin" | "eastAsia" | "bidi">, cp: number): string | undefined {
	const slot = facts.complex ? SLOT_COMPLEX : scriptSlot(cp)

	return slot === SLOT_COMPLEX ? facts.bidi : slot === SLOT_EAST_ASIA ? facts.eastAsia : facts.latin
}

// An inline node's characters, one per position.
function charactersOf(node: Node, facts: RunStyleFacts): string {
	if (facts.hidden) return ZERO_WIDTH.repeat(node.nodeSize)
	if (node.isText) return node.text ?? ""
	if (node.type === nodes.hyphen) return node.attrs["soft"] === true ? SOFT_HYPHEN : "‑"
	if (node.type === nodes.tab) return "\t"
	if (node.type === nodes.break) return "\n"

	return OBJECT
}

const FACTS_LIMIT = 512

export class ParagraphScanner {
	private readonly context: DocxEditContext
	private readonly formats: FormatResolver
	private readonly checker: SpellingChecker
	private readonly options: ScanOptions
	// Run facts by marks (a text node's mark set), the last few hundred: a plain map (no weak references to
	// trace), emptied when full.
	private readonly facts = new Map<readonly Mark[], { readonly paragraph: ParagraphFormat; readonly facts: RunStyleFacts }>()
	private readonly dictionaries: DictionaryChoice

	constructor(context: DocxEditContext, part: StoryPart, checker: SpellingChecker, options: ScanOptions) {
		this.context = context
		this.formats = new FormatResolver(context, part)
		this.checker = checker
		this.options = options
		this.dictionaries = new DictionaryChoice(checker)
	}

	// The facts of an inline node; those of deleted content and of zero-width atoms are UNSEEN.
	private factsOf(paragraph: ParagraphFormat, node: Node): RunStyleFacts {
		if (ZERO_WIDTH_ATOMS.has(node.type)) return UNSEEN

		const marksOf = node.marks
		const cached = this.facts.get(marksOf)

		if (cached !== undefined && cached.paragraph === paragraph) return cached.facts

		const deleted = marks.deletion.isInSet(marksOf) !== undefined || marks.move_from.isInSet(marksOf) !== undefined
		const facts = deleted ? UNSEEN : runStyleFacts(this.context, this.formats, paragraph, marksOf)

		if (this.facts.size >= FACTS_LIMIT) this.facts.clear()

		this.facts.set(marksOf, { paragraph, facts })

		return facts
	}

	// The text of a paragraph node between two offsets of its content as its words are read.
	textBetween(paragraph: Node, from: number, to: number): string {
		const format = this.formats.paragraph(paragraph)
		let text = ""

		paragraph.nodesBetween(from, to, (node, pos) => {
			text += charactersOf(node, this.factsOf(format, node)).slice(Math.max(0, from - pos), to - pos)

			return false
		})

		return text
	}

	// The issues of a paragraph by the verdicts known now; words without one are added to `unknown`
	// (dictionary -> words) for the caller to check.
	scan(
		paragraph: Node,
		ignored: ReadonlySet<string>,
		ignoredRepeats: ReadonlySet<string>,
		unknown: Map<string, Set<string>>
	): ParagraphScan {
		const format = this.formats.paragraph(paragraph)
		const runStarts: number[] = []
		const runFacts: RunStyleFacts[] = []
		let text = ""

		paragraph.forEach(child => {
			const facts = this.factsOf(format, child)

			if (child.isText && !facts.hidden) {
				runStarts.push(text.length)
				runFacts.push(facts)
			}

			text += charactersOf(child, facts)
		})

		const issues: RelativeIssue[] = []

		if (runStarts.length === 0) return { issues, complete: true }

		const options = this.options
		const words = new ParagraphWords(text, options, this.checker, unknown)
		let run = 0
		let complete = true

		wordSegments(text, (start, end, flags) => {
			if ((flags & WORD_LETTER) === 0) {
				words.between(start, end)

				return
			}

			while (run + 1 < runStarts.length && (runStarts[run + 1] ?? 0) <= start) run++

			const facts = runStarts[run] !== undefined && (runStarts[run] ?? 0) <= start ? (runFacts[run] ?? UNSEEN) : UNSEEN

			if (facts.noProof) {
				words.skipped()

				return
			}

			const word = withoutInvisible(text.slice(start, end))
			// A segment takes in the zero-width characters after it: an issue ends with the word.
			let to = end

			while (text.charAt(to - 1) === ZERO_WIDTH) to--

			const language = runLanguage(facts, word.codePointAt(0) ?? 0) ?? options.defaultLanguage

			if (options.flagRepeated) {
				const repeated = words.repeats(word, start, end)

				if (repeated !== undefined && !ignoredRepeats.has(repeated)) {
					const dictionary = language === undefined ? undefined : this.dictionaries.for(language)

					issues.push({ from: start, to, kind: "repeated", word, language: language ?? "", dictionary: dictionary ?? "" })

					return
				}
			}

			if (!words.looksUp(word, start, end, flags)) return

			const query = spellingQuery(word)

			if (language === undefined || ignored.has(query)) return

			const dictionary = this.dictionaries.for(language)

			if (dictionary === undefined) return

			const correct = words.verdict(dictionary, query, end)

			if (correct === undefined) {
				complete = false
			} else if (!correct) {
				issues.push({ from: start, to, kind: "spelling", word, language, dictionary })
			}
		})

		return { issues, complete }
	}
}
