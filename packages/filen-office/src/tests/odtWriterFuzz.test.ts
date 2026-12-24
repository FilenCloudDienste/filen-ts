import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { strFromU8 } from "fflate"
import type { Transaction } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DocxSaveError } from "@filen/office/core/docx/write"
import { bytesSource } from "@filen/office/core/opc"
import { OdfPackage } from "../core/odf/index"
import { translateOdt } from "../core/odt/index"
import { OdtWriteRefusal, writeOdt, type OdtEdits } from "../core/odt/write/writer"
import { CORPUS_DIR } from "./corpusDir"
import { rng, type Rand } from "./fuzz/config"
import { baseOps } from "./fuzz/ops/base"
import { formattingOps } from "./fuzz/ops/formatting"
import type { EditOp, OpContext } from "./fuzz/ops/index"
import { noteOps } from "./fuzz/ops/notes"
import { tableOps } from "./fuzz/ops/tables"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, type OdtEditing } from "./odtWriteFixtures"

// Random edit sequences (the docx fuzzers' paged ops: typing, deleting, splitting, joining, formatting, lists, styles,
// tables, notes, undo) on ODF text documents, each saved through the ODT writer. A save either reads back as the edit made
// it, checked here independently of the writer's own proof (every paragraph's text in order, a note's where its
// reference is, and how many tables and rows), or is refused with a reason: no proof failure goes unreported.
// FILEN_OFFICE_ODT_FUZZ_RUNS sets the seeds per file (default 3), FILEN_OFFICE_ODT_FUZZ_FROM the first (default 0);
// corpus files are added where the corpus exists.
// A sampled corpus package the reader refuses (encrypted, or not a package) is left out; any other refusal fails.

const RUNS = Number(process.env["FILEN_OFFICE_ODT_FUZZ_RUNS"] ?? 3)
const FROM = Number(process.env["FILEN_OFFICE_ODT_FUZZ_FROM"] ?? 0)
const STEPS = 12
const OPS: readonly EditOp[] = [...baseOps, ...formattingOps, ...tableOps, ...noteOps].filter(op => op.harness === "paged")

const SYNTHETIC = odtBytes({
	automatic:
		'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="center"/></style:style>' +
		'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>' +
		'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.25in" fo:margin-left="0.5in"/></style:list-level-properties></text:list-level-style-number></text:list-style>',
	styles: '<style:style style:name="Standard" style:family="paragraph"/><style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:default-outline-level="1"><style:text-properties fo:font-size="16pt"/></style:style>',
	body:
		'<text:h text:style-name="Heading_20_1" text:outline-level="1">A heading line</text:h>' +
		'<text:p>First paragraph <text:span text:style-name="T1">with bold</text:span> and more words here</text:p>' +
		'<text:p text:style-name="P1">Centred café text<text:tab/>tabbed<text:line-break/>new line</text:p>' +
		'<text:list text:style-name="L1"><text:list-item><text:p>One item of a list</text:p></text:list-item><text:list-item><text:p>Two items of a list</text:p></text:list-item></text:list>' +
		'<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/><table:table-row><table:table-cell office:value-type="string"><text:p>A1 cell text</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>B1 cell text</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>A2 cell text</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>B2 cell text</text:p></table:table-cell></table:table-row></table:table>' +
		"<text:p>Last paragraph €uro</text:p>"
})

function corpusSample(): { name: string; bytes: Uint8Array }[] {
	const directory = join(CORPUS_DIR, "odt")

	if (!existsSync(directory)) return []

	return readdirSync(directory)
		.filter(name => name.endsWith(".odt"))
		.sort()
		.map(name => ({ name, bytes: new Uint8Array(readFileSync(join(directory, name))) }))
		.filter(file => file.bytes.length < 400_000)
		.filter((_, index) => index % 3 === 0)
}

function errorText(error: unknown): string {
	return (error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)).slice(0, 800)
}

// A transaction that cannot be built for this document is expected and only logged; a dispatch or command that
// throws is an editor crash, recorded through `crashed`.
// `pending`: commands still running after their operation.
function context(
	{ editor }: OdtEditing,
	rand: Rand,
	pending: Promise<unknown>[],
	crashed: (what: string, error: unknown) => void
): OpContext {
	return {
		rand,
		get session() {
			return editor.session
		},
		editor,
		numIds: [],
		styleIds: [],
		transact(label, build) {
			const session = editor.session
			let tr: Transaction | void

			try {
				tr = build(session.state.tr)
			} catch (error) {
				return `build threw ${String(error).slice(0, 60)}`
			}

			if (tr === undefined) return "noop"

			try {
				return String(session.dispatch(tr))
			} catch (error) {
				crashed(`dispatch ${label}`, error)

				return "dispatch threw"
			}
		},
		execute(label, command) {
			try {
				const done = editor.execute(command)

				if (typeof done === "boolean") return String(done)

				pending.push(done)

				return "async"
			} catch (error) {
				crashed(`execute ${label}`, error)

				return "execute threw"
			}
		}
	}
}

// Stands for a note's number, which ODF keeps with the note wherever the edit put text before it.
const NUMBER = "\ue000"
// The custom marks the note operations give.
const MARKS = ["*", "†", "a)", "§§"]

interface NoteText {
	readonly key: string
	// The custom mark at its reference.
	readonly label: string | undefined
	readonly text: string
}

interface DocumentText {
	readonly body: string
	// The notes by where their references are.
	readonly notes: readonly NoteText[]
}

const TEXT = /<w:(?:t|delText)(?: [^>]*)?>([^<]*)<\/w:(?:t|delText)>/gu

function textIn(markup: string): string {
	return [...markup.matchAll(TEXT)].map(match => match[1]).join("")
}

function plain(text: string): string {
	return text.replace(
		/&(lt|gt|amp|quot|apos);/gu,
		(_entity, name: string) => ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" })[name] ?? ""
	)
}

// Markup whose tabs, breaks in notes and hyphens are the characters they are.
function characters(markup: string): string {
	return markup
		.replaceAll("<w:softHyphen/>", "<w:t>­</w:t>")
		.replaceAll("<w:noBreakHyphen/>", "<w:t>‑</w:t>")
		.replaceAll("<w:tab/>", "<w:t>\t</w:t>")
}

// The text of each note by kind and id: its paragraphs each ended by ¶, its number a NUMBER.
function notesOf(parts: ReadonlyMap<string, Uint8Array>): Map<string, string> {
	const notes = new Map<string, string>()

	for (const kind of ["foot", "end"]) {
		const part = parts.get(`word/${kind}notes.xml`)

		if (part === undefined) continue

		for (const [, id = "", inner = ""] of strFromU8(part).matchAll(
			new RegExp(`<w:${kind}note w:id="(\\d+)">([\\s\\S]*?)</w:${kind}note>`, "gu")
		))
			notes.set(
				`${kind}:${id}`,
				plain(
					textIn(
						characters(inner)
							.replace(/<w:(?:foot|end)noteRef\/>/gu, `<w:t>${NUMBER}</w:t>`)
							.replaceAll("<w:br/>", "<w:t>\n</w:t>")
							.replace(/<\/?w:p(?:\s[^>]*)?>/gu, tag => (tag === "</w:p>" || tag.endsWith("/>") ? "<w:t>¶</w:t>" : ""))
					)
				)
			)
	}

	return notes
}

// The custom mark at the start of `after`, what follows a reference in the document: the text left in the reference's run,
// or else in the run after it.
function markAt(after: string): string | undefined {
	const [, own = "", next = ""] = /^([\s\S]*?)<\/w:r>(?:<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>)?/u.exec(after) ?? []
	const mark = plain(textIn(own) || textIn(next))

	return mark === "" ? undefined : mark
}

// Every paragraph's text in order (an optional or non-breaking hyphen as the character it is, a note's reference as its
// kind), the tables and rows, and the notes.
function documentText(parts: ReadonlyMap<string, Uint8Array>): DocumentText {
	const texts = notesOf(parts)
	const notes: NoteText[] = []
	const xml = characters(strFromU8(parts.get("word/document.xml") as Uint8Array)).replace(
		/<w:(foot|end)noteReference\b[^>]*\bw:id="(\d+)"[^>]*\/>/gu,
		(reference, kind: string, id: string, at: number, whole: string) => {
			notes.push({
				key: `${kind}:${id}`,
				label: reference.includes('w:customMarkFollows="1"') ? markAt(whole.slice(at + reference.length)) : undefined,
				text: texts.get(`${kind}:${id}`) ?? "?"
			})

			return `<w:t>${kind}[]</w:t>`
		}
	)
	const text = [...xml.matchAll(/<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/gu)]
		.map(paragraph => textIn(paragraph[0]))
		.join("\n")

	return {
		body: `${plain(text)}\n#tables ${(xml.match(/<w:tbl>/gu) ?? []).length} rows ${(xml.match(/<w:tr[ >]/gu) ?? []).length}`,
		notes
	}
}

// `text` with one `mark` taken out, wherever it stands, and with the space after it too.
function without(text: string, mark: string): string[] {
	const out: string[] = []

	for (let at = text.indexOf(mark); at >= 0; at = text.indexOf(mark, at + 1)) {
		const before = text.slice(0, at)
		const after = text.slice(at + mark.length)

		out.push(before + after)
		if (after.startsWith(" ")) out.push(before + after.slice(1))
	}

	return out
}

// What an edited note can read as without its number or mark, which ODF keeps apart from its text: its mark is the
// reference's, or the one from before the edit changed that (`former`, or one an operation gave). It has none where the
// edit took it out.
function editedTexts(note: NoteText, former: string | undefined): readonly string[] {
	// A pasted copy of the number is as little text as the first.
	if (note.label === undefined) return [note.text, note.text.replace(`${NUMBER} `, "")].map(text => text.replaceAll(NUMBER, ""))

	const text = note.text.replaceAll(NUMBER, "")
	const marks = [...new Set([note.label, ...(former === undefined ? MARKS : [former])])]
	const start = text.replace(/^¶+/u, "")

	return [...marks.flatMap(mark => without(text, mark)), ...(marks.some(mark => start.startsWith(`${mark} `)) ? [] : [text])]
}

// What a saved note reads as without its number or mark and the space the translation writes after it.
function savedTexts(note: NoteText): readonly string[] {
	return without(note.text, `${note.label ?? NUMBER} `)
}

// Where a saved document reads otherwise than edited; undefined: nowhere.
function difference(saved: DocumentText, edited: DocumentText, former: ReadonlyMap<string, string | undefined>): string | undefined {
	if (saved.body !== edited.body) {
		let at = 0

		while (saved.body[at] === edited.body[at]) at++

		const around = (text: string): string => JSON.stringify(text.slice(Math.max(0, at - 40), at + 80))

		return `the text reads ${around(saved.body)}, edited ${around(edited.body)}`
	}

	for (const [k, note] of saved.notes.entries()) {
		const was = edited.notes[k]
		const texts = was === undefined ? [] : editedTexts(was, former.get(was.key))

		if (!savedTexts(note).some(text => texts.includes(text)))
			return `note ${k} reads ${JSON.stringify(note)}, edited ${JSON.stringify(was)}`
	}

	return undefined
}

describe("ODT writer fuzz", () => {
	it("saves random edit sequences as edited or refuses them with a reason", { timeout: 3_600_000 }, async () => {
		const files = [{ name: "synthetic", bytes: SYNTHETIC }, ...corpusSample()]

		const outcomes = { saved: 0, refused: 0, steps: 0 }
		const reasons = new Map<string, number>()
		const unopened = new Map<string, string>()
		const findings: string[] = []

		for (const file of files) {
			const pkg = await OdfPackage.open(bytesSource(file.bytes), { kinds: ["text"] })

			if (!pkg.ok) {
				unopened.set(file.name, pkg.reason)

				continue
			}

			for (let run = FROM; run < FROM + RUNS; run++) {
				const rand = rng(0x0d7 + run * 7919 + file.bytes.length)
				const editing = await editOdt(file.bytes)

				editing.opened.context.identity.author = "Fuzz"

				const log: string[] = []
				const crashed = (what: string, error: unknown): void => {
					findings.push(`${file.name} run ${run}: ${what} threw ${errorText(error)}\n${log.join("\n")}`)
				}

				const pending: Promise<unknown>[] = []

				for (let step = 0; step < STEPS; step++) {
					const op = OPS[Math.floor(rand() * OPS.length)]

					if (op === undefined) continue

					try {
						log.push(
							`${op.name}: ${await op.run(context(editing, rand, pending, (what, error) => crashed(`op ${op.name} ${what}`, error)))}`
						)
						await Promise.all(pending.splice(0))
					} catch (error) {
						crashed(`op ${op.name}`, error)
					}

					outcomes.steps++
				}

				let edits: OdtEdits

				try {
					edits = await odtEditsOf(editing)
				} catch (error) {
					if (!(error instanceof DocxSaveError)) {
						crashed("save preparation", error)

						continue
					}

					// The docx writer's gates refused the edited document: a refusal with its reason.
					outcomes.refused++
					reasons.set(`docx ${error.reason}`, (reasons.get(`docx ${error.reason}`) ?? 0) + 1)

					continue
				}

				try {
					const written = await writeOdt(editing.source, edits)
					const read = await translateOdt(bytesSource(written.bytes))

					expect(read.ok, `${file.name} run ${run}`).toBe(true)

					if (!read.ok) continue

					const parts = editing.source.translation.parts as ReadonlyMap<string, Uint8Array>
					const differs = difference(
						documentText(read.translation.parts as ReadonlyMap<string, Uint8Array>),
						documentText(new Map([...parts, ...(edits.parts as ReadonlyMap<string, Uint8Array>)])),
						new Map(documentText(parts).notes.map(note => [note.key, note.label]))
					)

					if (differs === undefined) outcomes.saved++
					else findings.push(`${file.name} run ${run}: ${differs}\n${log.join("\n")}`)
				} catch (error) {
					if (!(error instanceof OdtWriteRefusal)) throw error

					outcomes.refused++
					reasons.set(
						`${error.reason}: ${error.message.slice(0, 200)}`,
						(reasons.get(`${error.reason}: ${error.message.slice(0, 200)}`) ?? 0) + 1
					)
				}
			}
		}

		console.log("odt fuzz", outcomes, Object.fromEntries([...reasons].sort((a, b) => b[1] - a[1]).slice(0, 25)), {
			unopened: Object.fromEntries(unopened)
		})

		expect([...unopened.values()].filter(reason => reason !== "encrypted" && reason !== "invalidPackage")).toEqual([])
		expect(findings.slice(0, 10)).toEqual([])
		expect(outcomes.saved).toBeGreaterThan(0)
	})
})
