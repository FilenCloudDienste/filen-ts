import { PdfEngineRefusal } from "../context"
import { graftOverlayPages, PdfOverlayError, type OverlayArtifact } from "../overlay"
import { isPageList, isRecord, type PdfCommandTable } from "./types"

// Page marks (a watermark, a header and footer, Bates numbers): the marks arrive laid out already (marksPrepare, an
// engine request made before the command: fonts load asynchronously, a command runs synchronously) as one overlay PDF
// with a page per marked page, grafted over the pages as pagination artifacts. One journal operation: one undo removes
// the marks from every page.

// An overlay page is a few hundred bytes of text drawing; the embedded faces come once.
const MAX_OVERLAY_BYTES = 64 * 1024 * 1024

export type PdfPageMarksCommandKind = "watermark" | "headerFooter" | "bates"

export interface PdfPageMarkCommands {
	// Overlay page k goes on page `pages[k]` (distinct 0-based pages).
	"pageMarks.add": { readonly pages: readonly number[]; readonly overlay: Uint8Array; readonly kind: PdfPageMarksCommandKind }
}

const ARTIFACTS: Readonly<Record<PdfPageMarksCommandKind, OverlayArtifact>> = {
	watermark: { subtype: "Watermark" },
	// Header and footer slots share one drawing per page.
	headerFooter: {},
	bates: {}
}

export const PAGE_MARK_COMMANDS: PdfCommandTable<PdfPageMarkCommands> = {
	"pageMarks.add": {
		tool: "content",
		parse: args => {
			if (!isRecord(args)) return null

			const { pages, overlay, kind } = args

			if (!isPageList(pages) || new Set(pages).size !== pages.length) return null
			if (!(overlay instanceof Uint8Array) || overlay.byteLength === 0 || overlay.byteLength > MAX_OVERLAY_BYTES) return null

			return kind === "watermark" || kind === "headerFooter" || kind === "bates" ? { pages, overlay, kind } : null
		},
		bytes: ({ overlay }) => overlay.byteLength,
		run: (context, { pages, overlay, kind }) => {
			const count = context.document.countPages()

			if (pages.some(page => page >= count)) throw new PdfEngineRefusal("badRequest", "no such page")

			try {
				graftOverlayPages(context.mupdf, context.document, pages, overlay, ARTIFACTS[kind])
			} catch (error) {
				// The pages changed size since the marks were laid out: lay them out again.
				if (error instanceof PdfOverlayError) throw new PdfEngineRefusal("badRequest", "stale")

				throw error
			}

			return [...pages].sort((a, b) => a - b)
		}
	}
}
