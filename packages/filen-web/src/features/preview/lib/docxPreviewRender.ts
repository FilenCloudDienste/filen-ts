import { parseAsync, renderDocument, type Options } from "docx-preview"

// `renderAltChunks: false` is the one deliberate override of docx-preview's defaults: an altChunk part renders via
// `renderAltChunk`, which creates a real <iframe> and assigns raw HTML/MHT content to its `.srcdoc` — a real XSS
// vector for a file this app can receive from anyone via a share. frame-src/default-src don't govern srcdoc (confirmed
// empirically against this exact CSP: the markup still renders); the actual backstop is that a srcdoc document
// inherits its parent's CSP, and script-src here has no unsafe-inline. Disabling the option keeps the content out of
// the render entirely instead of depending on that inheritance alone.
//
// `experimental: true` governs exactly one thing in the installed build — tab-stop positioning: it makes renderTab
// register each tab span so refreshTabStops can measure and place it, and without it a document's tab stops collapse
// to a bare em space.
//
// `ignoreFonts: true`: embedded fonts would load from blob: URLs, which the app's `font-src 'self'` blocks, after
// docx-preview inflated each one for every reference to it.
//
// Every other option keeps docx-preview's own default (the page-like white-on-gray wrapper needs no extra styling).
const OPTIONS: Partial<Options> = { renderAltChunks: false, experimental: true, ignoreFonts: true }

// The part of docx-preview's WordDocument (untyped by the package) that loads pictures.
interface WordPictures {
	readonly documentPart: unknown
	readonly numberingPart: unknown
	getPathById: (part: unknown, id: string) => string | null
	loadDocumentImage: (id: string, part?: unknown) => Promise<string | null>
	loadNumberingImage: (id: string) => Promise<string | null>
}

// docx-preview inflates a picture and mints an object URL again for every reference to it, all at once. One of each
// per picture instead, so what assertDocxFallbackFits counted is what the document can take.
function sharePictures(document: WordPictures): void {
	const load = document.loadDocumentImage.bind(document)
	const urls = new Map<string | null, Promise<string | null>>()

	document.loadDocumentImage = async (id, part) => {
		const path = document.getPathById(part ?? document.documentPart, id)
		const url = urls.get(path) ?? load(id, part)

		urls.set(path, url)

		return url
	}
	document.loadNumberingImage = id => document.loadDocumentImage(id, document.numberingPart)
}

// docx-preview's renderAsync, with the pictures shared between its two steps. `bytes` goes straight into
// JSZip.loadAsync, which takes a Uint8Array.
export async function renderDocxPreview(bytes: Uint8Array, host: HTMLElement): Promise<void> {
	const document = (await parseAsync(bytes, OPTIONS)) as WordPictures

	sharePictures(document)
	host.replaceChildren(...(await renderDocument(document, OPTIONS)))
}
