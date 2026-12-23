import { describe, expect, it } from "vitest"
import { fileIconKey } from "@/features/drive/lib/icon.logic"
import { EXTENSION_TIERS, previewCategoryForExtension, type PreviewCategory } from "@/features/drive/lib/preview.logic"

// Full extension-routing coverage lives in @filen/shared's fileIcon.test.ts now — fileIconKey here is
// a thin wrapper (icon.logic.ts) deriving `ext` via fileTypeExtension and delegating to the shared
// classifier, so this only proves the wrapper resolves a name (and mime) to the right key.
describe("fileIconKey", () => {
	it("routes image/video/audio by extension (case-insensitive)", () => {
		expect(fileIconKey("photo.PNG")).toBe("image")
		expect(fileIconKey("DSCF0001.HIF")).toBe("image")
		expect(fileIconKey("clip.mp4")).toBe("video")
		expect(fileIconKey("song.mp3")).toBe("audio")
	})

	it("gives media without a preview its glyph", () => {
		expect(fileIconKey("memo.amr")).toBe("audio")
		expect(fileIconKey("take.aifc")).toBe("audio")
		expect(fileIconKey("app.icns")).toBe("image")
	})

	it("routes document, archive and code types", () => {
		expect(fileIconKey("report.pdf")).toBe("pdf")
		expect(fileIconKey("deck.pptx")).toBe("ppt")
		expect(fileIconKey("bundle.zip")).toBe("archive")
		expect(fileIconKey("main.rs")).toBe("code")
		// .markdown and .ahk are code on web as on mobile.
		expect(fileIconKey("readme.markdown")).toBe("code")
		expect(fileIconKey("readme.mkd")).toBe("code")
		expect(fileIconKey("script.ahk")).toBe("code")
	})

	it("routes a well-known extensionless name like the extension it reads as", () => {
		expect(fileIconKey("LICENSE")).toBe("txt")
		expect(fileIconKey(".gitignore")).toBe("txt")
		expect(fileIconKey("Makefile")).toBe("code")
		expect(fileIconKey("Dockerfile")).toBe("code")
		expect(fileIconKey(".bashrc")).toBe("code")
	})

	it("routes Go's module files by their whole name, and newer formats to existing glyphs", () => {
		expect(fileIconKey("go.mod")).toBe("txt")
		expect(fileIconKey("go.sum")).toBe("txt")
		expect(fileIconKey("tracker.mod")).toBe("audio")
		expect(fileIconKey("film.srt")).toBe("txt")
		expect(fileIconKey("inbox.mbox")).toBe("txt")
		expect(fileIconKey("tracks.gpx")).toBe("code")
		expect(fileIconKey("flow.mmd")).toBe("code")
		expect(fileIconKey("flow.mermaid")).toBe("code")
		expect(fileIconKey("lib.aar")).toBe("archive")
		expect(fileIconKey("book.epub")).toBe("doc")
		expect(fileIconKey("part.stl")).toBe("cad")
		expect(fileIconKey("lib.dll")).toBe("exe")
		expect(fileIconKey("disk.vmdk")).toBe("iso")
	})

	// A Keynote package or a key file: Keynote's glyph only once a read found the package.
	it("gives a .key the presentation glyph once a read found it is Keynote's", () => {
		expect(fileIconKey("deck.key")).toBe("other")
		expect(fileIconKey("deck.key", null, undefined, "iworkPackage")).toBe("ppt")
		expect(fileIconKey("server.key", null, undefined, "notIworkPackage")).toBe("other")
		expect(fileIconKey("report.pages")).toBe("doc")
		expect(fileIconKey("budget.numbers")).toBe("xls")
		expect(fileIconKey("report", "application/vnd.apple.pages")).toBe("doc")
	})

	it("routes by mime when the extension is missing or unknown, never over a known one", () => {
		expect(fileIconKey("clip", "video/mp4")).toBe("video")
		expect(fileIconKey("export.dat", "text/plain")).toBe("txt")
		expect(fileIconKey("photo.jpg", "video/mp4")).toBe("image")
		expect(fileIconKey("mystery", "application/octet-stream")).toBe("other")
	})

	it("falls back to other for an unknown extension or a nameless (undecryptable) file", () => {
		expect(fileIconKey("mystery.xyz")).toBe("other")
		expect(fileIconKey("")).toBe("other")
	})
})

describe("fileIconKey for the image formats", () => {
	it("gives every image the image glyph but Photoshop's, which keeps its own", () => {
		for (const name of ["a.jpg", "b.png", "c.svg", "d.heic", "e.qoi", "f.jxl", "g.tif", "h.svgz"]) {
			expect(fileIconKey(name), name).toBe("image")
		}

		expect(fileIconKey("art.psd")).toBe("psd")
		expect(fileIconKey("art.psb")).toBe("psd")
		expect(fileIconKey("figure.eps")).toBe("psd")
	})
})

// Every file this app opens as a document, spreadsheet or presentation shows a type glyph, never the generic one a user
// reads as "cannot be opened".
const OFFICE_CATEGORIES: ReadonlySet<PreviewCategory> = new Set<PreviewCategory>(["docx", "spreadsheet", "presentation"])

const OFFICE_EXTENSIONS: readonly string[] = EXTENSION_TIERS.filter(([, category]) => OFFICE_CATEGORIES.has(category))
	.flatMap(([extensions]) => [...extensions])
	.filter(extension => {
		const category = previewCategoryForExtension(extension)

		return category !== null && OFFICE_CATEGORIES.has(category)
	})

describe("fileIconKey for the office formats", () => {
	it.each(OFFICE_EXTENSIONS)("gives .%s a type glyph", extension => {
		expect(fileIconKey(`file.${extension}`)).not.toBe("other")
	})
})
