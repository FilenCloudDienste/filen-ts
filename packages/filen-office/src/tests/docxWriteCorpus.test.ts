import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage, THUMBNAIL_RELATIONSHIP } from "@filen/office/core/opc"
import { parseXml } from "@filen/office/core/xml"
import { buildDocxModel, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, openDocxEditContext } from "@filen/office/core/docx/edit"
import { DocxSaveError, saveDocx } from "@filen/office/core/docx/write"
import { CORPUS_DIR as CORPUS, corpusFiles } from "./corpusDir"
import type { Opened } from "./docxEditFixtures"
import { runEditScript } from "./docxWriteFixtures"
import { scriptOps } from "./fuzz/ops/index"
import { sameBytes } from "../core/docx/write/bytes"
import { changedBindings } from "../core/docx/forms/binding"
import { corePropertiesPart } from "../core/opc/coreProperties"

// The licensed real-world corpus is kept out of the repository (pnpm run corpus:fetch); this sweep runs only where it exists.
const EXTENSIONS = ["docx", "docm", "dotx", "dotm"]

// A refused package (the corpus holds encrypted and malformed files on purpose) opens as undefined; any other
// failure to open throws for the sweep to report.
async function openCorpusFile(bytes: Uint8Array): Promise<Opened | undefined> {
	const opened = await openDocxPackage(bytesSource(bytes))

	if (!opened.ok) return undefined

	const model = await buildDocxModel(opened.package)

	return { pkg: opened.package, model, context: await openDocxEditContext(opened.package, model) }
}

// Body children of a document part by content hash.
function blockHashes(bytes: Uint8Array): Map<number, number> {
	const document = parseXml(bytes)
	const out = new Map<number, number>()
	const root = document.documentElement()
	const body = document.firstChildElement(root)

	for (let child = document.firstChildElement(body); child >= 0; child = document.nextSiblingElement(child)) {
		let hash = 0x811c9dc5

		for (let i = document.start(child); i < document.end(child); i++) hash = Math.imul(hash ^ (bytes[i] ?? 0), 0x01000193)

		out.set(hash, (out.get(hash) ?? 0) + 1)
	}

	return out
}

// Top-level blocks of `after` whose bytes are none of `before`'s.
function newBlocks(before: Uint8Array, after: Uint8Array): number {
	const source = blockHashes(before)
	let count = 0

	for (const [hash, times] of blockHashes(after)) count += Math.max(0, times - (source.get(hash) ?? 0))

	return count
}

describe.skipIf(!existsSync(CORPUS))("docx writer over the real-world corpus", () => {
	it("writes every unedited document back byte for byte", { timeout: 900_000 }, async () => {
		const failures: string[] = []
		let files = 0
		let identical = 0

		for (const file of corpusFiles(EXTENSIONS)) {
			const name = file.slice(CORPUS.length + 1)
			const bytes = new Uint8Array(readFileSync(file))
			let opened: Opened | undefined

			try {
				opened = await openCorpusFile(bytes)
			} catch (error) {
				failures.push(`${name}: open: ${error instanceof Error ? error.message : String(error)}`)
				continue
			}

			if (opened === undefined || opened.model.body === undefined || opened.context.gate.length > 0) continue

			files++

			try {
				const session = new DocxEditorSession(opened.context, { proof: null })
				const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

				if (result.changedParts.length === 0 && result.bytes !== undefined && sameBytes(result.bytes, bytes)) identical++
				else failures.push(`${name}: ${result.changedParts.join(", ") || "bytes differ"}`)
			} catch (error) {
				failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		console.log(`unedited: ${identical}/${files} byte-identical`)
		expect(failures).toEqual([])
		// Fewer means lost coverage: about 330 corpus documents open ungated with a body.
		expect(files).toBeGreaterThanOrEqual(315)
	})

	it("saves the scripted edits of every document through gate 2", { timeout: 1_800_000 }, async () => {
		const failures: string[] = []
		const reasons: Record<string, number> = {}
		const edits: Record<string, number> = {}
		let files = 0
		let saved = 0
		let slowest = { name: "", ms: 0 }

		for (const file of corpusFiles(EXTENSIONS)) {
			const name = file.slice(CORPUS.length + 1)
			const bytes = new Uint8Array(readFileSync(file))
			let opened: Opened | undefined

			try {
				opened = await openCorpusFile(bytes)
			} catch (error) {
				failures.push(`${name}: open: ${error instanceof Error ? error.message : String(error)}`)
				continue
			}

			if (opened === undefined || opened.model.body === undefined || opened.context.gate.length > 0) continue

			files++

			const start = performance.now()

			try {
				const script = runEditScript(opened)

				for (const edit of script.done) edits[edit] = (edits[edit] ?? 0) + 1

				const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: script.sessions })
				if (result.bytes === undefined) throw new Error("No bytes")

				const written = await OpcPackage.open(bytesSource(result.bytes))
				const types = await written.contentTypes()
				const allowed = new Set([
					"word/document.xml",
					"word/numbering.xml",
					"word/styles.xml",
					"word/_rels/document.xml.rels",
					"[Content_Types].xml"
				])
				const writes = new Set(scriptOps().flatMap(op => (script.done.includes(op.name) ? (op.writes ?? []) : [])))
				const declared = (part: string): boolean => {
					const type = types.typeOf(part) ?? ""

					return writes.has(type) || writes.has(type.replace(/^.*[./]([\w-]+)\+xml$/, "$1"))
				}
				// Every save that changes the document stamps the core properties, as Word does.
				const core = await corePropertiesPart(opened.pkg.opc)
				// The nodes of bound controls an edit gave another value (a field's result put in one).
				const bound = script.sessions.some(({ story, state }) => changedBindings(story.part, story.doc, state.doc).size > 0)
				const unexpected = result.changedParts.filter(
					part =>
						!allowed.has(part) &&
						part !== opened.pkg.mainPart &&
						part !== core &&
						!part.endsWith(".rels") &&
						!(bound && part.startsWith("customXml/item")) &&
						!declared(part)
				)

				if (unexpected.length > 0) failures.push(`${name}: unexpected changed parts ${unexpected.join(", ")}`)

				// The package's preview picture goes with every save that changes the document.
				const previews = (await opened.pkg.relationships("")).all.flatMap(relationship =>
					relationship.type === THUMBNAIL_RELATIONSHIP &&
					relationship.partName !== undefined &&
					opened?.pkg.has(relationship.partName) === true
						? [relationship.partName]
						: []
				)

				if (result.changedParts.length > 0 && previews.some(preview => written.has(preview))) failures.push(`${name}: preview kept`)
				if (written.zip.entries.length + previews.length < opened.pkg.opc.zip.entries.length) failures.push(`${name}: entries lost`)

				// Only the edited blocks are new bytes: every other top-level block is one of the source's.
				const changedBlocks = newBlocks(await opened.pkg.opc.read(opened.pkg.mainPart), await written.read(opened.pkg.mainPart))

				if (changedBlocks > script.done.length + 1)
					failures.push(`${name}: ${changedBlocks} blocks changed for ${script.done.length} edits`)

				saved++
			} catch (error) {
				const reason = error instanceof DocxSaveError ? error.reason : "exception"

				reasons[reason] = (reasons[reason] ?? 0) + 1
				failures.push(`${name}: ${reason}: ${error instanceof Error ? error.message.slice(0, 600) : String(error)}`)
			}

			const ms = performance.now() - start

			if (ms > slowest.ms) slowest = { name, ms }
		}

		console.log(
			`edit suite: ${saved}/${files} saved; edits ${JSON.stringify(edits)}; failures ${JSON.stringify(reasons)}; slowest ${slowest.name} ${slowest.ms.toFixed(0)} ms`
		)
		expect(failures).toEqual([])
		// Fewer means lost coverage: about 330 corpus documents open ungated with a body.
		expect(files).toBeGreaterThanOrEqual(315)
	})
})
