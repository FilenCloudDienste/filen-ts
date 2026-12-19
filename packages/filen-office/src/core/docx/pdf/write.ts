import type { PdfFaceSource } from "../../fonts/manager"
import { NO_HINTS, SUBSTITUTIONS, fallbackFor } from "../../fonts/substitutes"
import {
	PdfWriter,
	type PdfAConformance,
	type PdfAbortSignal,
	type PdfDeflate,
	type PdfImageDecoder,
	type PdfOutput,
	type PdfPage,
	type PdfProtection,
	type PdfRef,
	type RandomBytes
} from "../../pdfwrite/index"
import { PdfFontSet, type PdfFontAssets, type PdfFontFaceRequest } from "../../pdfwrite/fonts/index"
import type { Slicing } from "../../slicing"
import { styleLanguages } from "./lang"
import { DocxPagePainter, paintChangeBars, type DocxPdfRefusal, type PagePaintContext } from "./paint"
import type { DocxPdfComment, DocxPdfDocument, DocxPdfFace } from "./types"

// A laid-out document (DocxPdfDocument) as a tagged PDF (PDF 1.7, ISO 14289-1 PDF/UA-1): pages written one
// at a time as they are painted, fonts subset after the last page, bookmarks as named destinations, headings
// as the outline. A password encrypts it (AES-256). The output is a list of parts for a Blob.

export interface DocxPdfOptions {
	readonly assets: PdfFontAssets
	// Encrypts the PDF: one password (the source's own, for a password-protected document), or distinct open and
	// permissions passwords with restricted permissions.
	readonly password?: string | PdfProtection
	// An archival PDF/A file (not with `password`: a PDF/A file cannot be encrypted).
	readonly pdfa?: PdfAConformance
	// Same input, same bytes (no dates; tests).
	readonly deterministic?: boolean
	readonly signal?: PdfAbortSignal
	readonly slicing?: Slicing
	// Pages written so far of all.
	readonly onProgress?: (done: number, total: number) => void
	readonly deflate?: PdfDeflate | null
	readonly decoder?: PdfImageDecoder
	readonly random?: RandomBytes
	// Untagged output (no structure tree); tagged by default.
	readonly tagged?: boolean
	// BCP 47 language of a document that declares none (the app's locale): a tagged PDF must give one
	// (ISO 14289-1 §7.2).
	readonly lang?: string
	// The pages written, by 0-based index into doc.pages: ascending, distinct and within the document
	// (PdfWriterOptions.pages). Absent: every page.
	readonly pages?: readonly number[]
}

export interface DocxPdfReport {
	// Characters drawn as .notdef because no face has them, by ISO 15924 script.
	readonly missing: ReadonlyMap<string, number>
	// Content drawn approximately or left out, by kind.
	readonly refused: ReadonlyMap<DocxPdfRefusal, number>
}

export interface DocxPdfResult extends PdfOutput {
	readonly report: DocxPdfReport
}

// Requests for the styles' faces name them by index under this prefix (no document family starts with it).
const FACE_PREFIX = "\u0001face:"

function faceSource(face: DocxPdfFace): PdfFaceSource {
	if (face.kind === "bundled") return face

	const bytes = face.bytes

	return {
		kind: "embedded",
		key: face.key,
		read: async maxBytes => {
			if (bytes.length > maxBytes) throw new Error("The embedded font is larger than allowed")

			return Promise.resolve(bytes)
		},
		fsType: face.fsType,
		weight: face.weight,
		italic: face.italic,
		substitute: face.substitute
	}
}

// Families without a face of the document's own (an equation's text): the bundled substitute, as layout
// substitutes them.
function bundledSource(request: PdfFontFaceRequest): PdfFaceSource {
	const substitution = SUBSTITUTIONS.get(request.family.toLowerCase())
	const family = substitution?.family ?? fallbackFor(request.family, NO_HINTS, true).family ?? "arimo"

	return { kind: "bundled", family, weight: request.bold ? 700 : (substitution?.weight ?? 400), italic: request.italic }
}

function abortError(signal: PdfAbortSignal): unknown {
	return signal.reason ?? Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
}

// An abort surfaces as itself, whatever was under way (a font load wraps what stopped it).
export async function writeDocxPdf(doc: DocxPdfDocument, options: DocxPdfOptions): Promise<DocxPdfResult> {
	const signal = options.signal

	const aborted = (): boolean => signal?.aborted === true

	if (signal !== undefined && aborted()) throw abortError(signal)

	try {
		return await write(doc, options)
	} catch (error) {
		if (signal !== undefined && aborted()) throw abortError(signal)

		throw error
	}
}

const NO_PARTS: readonly string[] = []

// By page: the pictures of doc.mediaPages read before it is painted and let go after (undefined: none to read). A
// picture is read before the first page written that may draw it; one on no page written is never read.
function mediaPlan(doc: DocxPdfDocument, writer: PdfWriter): { reads: string[][]; releases: string[][] } | undefined {
	const pages = doc.mediaPages

	if (pages === undefined || pages.size === 0 || doc.readMedia === undefined) return undefined

	const reads: string[][] = []
	const releases: string[][] = []

	for (const [part, [first, last]] of pages) {
		let at = first

		while (at <= last && !writer.includesPage(at)) at++

		if (at > last) continue

		const read = (reads[at] ??= [])
		const release = (releases[last] ??= [])

		read.push(part)
		release.push(part)
	}

	return { reads, releases }
}

// The comments of each page (DocxPdfPage.index), in document order.
function commentsByPage(comments: readonly DocxPdfComment[]): Map<number, number[]> {
	const out = new Map<number, number[]>()

	comments.forEach((comment, index) => {
		let list = out.get(comment.page)

		if (list === undefined) {
			list = []
			out.set(comment.page, list)
		}

		list.push(index)
	})

	return out
}

// A page's comments as notes, each thread's first before the replies on the page, which name it (/IRT). A reply
// whose first comment is on a page written later or left out stands alone.
async function writeNotes(
	page: PdfPage,
	comments: readonly DocxPdfComment[],
	indices: readonly number[],
	written: Map<number, PdfRef>
): Promise<void> {
	for (const replies of [false, true]) {
		for (const index of indices) {
			const comment = comments[index]

			if (comment === undefined || comment.parent >= 0 !== replies) continue

			const parent = replies ? written.get(comment.parent) : undefined
			const ref = await page.note(comment.x, comment.y, {
				contents: comment.text,
				...(comment.author === "" ? {} : { author: comment.author }),
				...(comment.date === "" ? {} : { date: new Date(comment.date) }),
				...(parent === undefined ? {} : { inReplyTo: parent })
			})

			written.set(index, ref)
		}
	}
}

async function write(doc: DocxPdfDocument, options: DocxPdfOptions): Promise<DocxPdfResult> {
	const sources = doc.faces.map(faceSource)
	const fonts = new PdfFontSet({
		assets: options.assets,
		resolve: request => {
			if (request.family.startsWith(FACE_PREFIX)) {
				const source = sources[Number(request.family.slice(FACE_PREFIX.length))]

				if (source !== undefined) return source
			}

			return bundledSource(request)
		},
		...(options.signal === undefined ? {} : { signal: options.signal })
	})

	try {
		const writer = await PdfWriter.create({
			tagged: options.tagged !== false,
			deterministic: options.deterministic === true,
			title: doc.title,
			...(doc.properties === undefined ? {} : { properties: doc.properties }),
			...((doc.lang ?? options.lang) === undefined ? {} : { lang: doc.lang ?? options.lang }),
			...(options.password === undefined ? {} : { password: options.password }),
			...(options.pdfa === undefined ? {} : { pdfa: options.pdfa }),
			...(options.signal === undefined ? {} : { signal: options.signal }),
			...(options.slicing === undefined ? {} : { slicing: options.slicing }),
			...(options.deflate === undefined ? {} : { deflate: options.deflate }),
			...(options.decoder === undefined ? {} : { decoder: options.decoder }),
			...(options.random === undefined ? {} : { random: options.random }),
			...(options.pages === undefined ? {} : { pages: options.pages })
		})
		const requests: PdfFontFaceRequest[] = doc.styles.map(style => ({
			family: `${FACE_PREFIX}${style.face}`,
			bold: style.bold,
			italic: style.italic,
			slot: style.slot,
			...(style.language === undefined ? {} : { language: style.language })
		}))
		const refused = new Map<DocxPdfRefusal, number>()
		// The pictures held: those given, and those read for the page being painted and until their last page.
		const held = new Map(doc.media)
		const plan = mediaPlan(doc, writer)
		const context: PagePaintContext = {
			writer,
			fonts,
			doc,
			requests,
			langs: writer.tagged
				? styleLanguages(
						doc.styles.map(style => style.language),
						doc.lang ?? options.lang
					)
				: [],
			media: held,
			seen: new Set(),
			heading: 0,
			refused,
			yieldIfDue: () => writer.yieldIfDue()
		}

		// Every page's destinations and headings, written ones or not: the writer drops those on pages left out.
		for (const [name, target] of doc.destinations) writer.destination(name, { page: target.page, y: target.y })

		for (const entry of doc.outline) writer.outline(entry.title, entry.level, { page: entry.page, y: entry.y })

		const total = doc.pages.length
		const written = options.pages?.length ?? total
		let done = 0
		const comments = doc.comments ?? []
		const pageComments = commentsByPage(comments)
		const notes = new Map<number, PdfRef>()

		for (let index = 0; index < total; index++) {
			const data = doc.pages[index]

			if (data !== undefined && writer.includesPage(index)) {
				for (const part of plan?.reads[index] ?? NO_PARTS) {
					const bytes = held.has(part) ? undefined : await doc.readMedia?.(part)

					if (options.signal?.aborted === true) throw abortError(options.signal)
					if (bytes !== undefined && bytes !== null) held.set(part, bytes)
				}

				const page = writer.beginPage(data.width, data.height)
				const painter = new DocxPagePainter(context, page, data)

				await painter.paint()
				painter.closeAll()

				if (doc.changeBarColor !== undefined) paintChangeBars(page, data, doc.changeBarColor)

				const onPage = pageComments.get(data.index)

				if (onPage !== undefined) await writeNotes(page, comments, onPage, notes)

				await writer.endPage(page)
				options.onProgress?.(++done, written)
			}

			// Also after a page left out: a picture whose last page it is goes now.
			for (const part of plan?.releases[index] ?? NO_PARTS) held.delete(part)
		}

		const output = await writer.finish()

		const unshaped = fonts.unshaped()

		if (unshaped > 0) refused.set("shaping", unshaped)

		return { ...output, report: { missing: new Map(fonts.missing()), refused } }
	} finally {
		fonts.close()
	}
}
