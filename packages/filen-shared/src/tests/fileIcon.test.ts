import { describe, expect, it } from "vitest"
import { fileIconKey, type FileIconSets } from "@filen/shared"

// Plain predicate stubs — no import of either app's real image/video/audio extension sets: this
// exercises fileIconKey's own routing, not either app's coverage.
const STUB_IMAGE_EXTENSIONS = new Set(["png", "svg", "heic", "nef"])
const STUB_VIDEO_EXTENSIONS = new Set(["mp4"])
const STUB_AUDIO_EXTENSIONS = new Set(["mp3"])

const stubSets: FileIconSets = {
	isImage: ext => STUB_IMAGE_EXTENSIONS.has(ext),
	isVideo: ext => STUB_VIDEO_EXTENSIONS.has(ext),
	isAudio: ext => STUB_AUDIO_EXTENSIONS.has(ext)
}

describe("fileIconKey", () => {
	it("routes image/video/audio through the injected sets", () => {
		expect(fileIconKey("png", stubSets)).toBe("image")
		expect(fileIconKey("svg", stubSets)).toBe("image")
		expect(fileIconKey("heic", stubSets)).toBe("image")
		// Camera RAW shares the plain image glyph on purpose: FileIconKey is an exhaustive union keyed
		// to concrete SVG assets, so a distinct "raw" key would mean shipping a new one.
		expect(fileIconKey("nef", stubSets)).toBe("image")
		expect(fileIconKey("mp4", stubSets)).toBe("video")
		expect(fileIconKey("mp3", stubSets)).toBe("audio")
	})

	it("checks image/video/audio before any fixed extension branch", () => {
		// "pdf" is normally the pdf branch — an injected set can still claim it as image/video/audio,
		// proving the injected sets are consulted first.
		expect(fileIconKey("pdf", { isImage: () => true, isVideo: () => false, isAudio: () => false })).toBe("image")
	})

	it("routes document and office types", () => {
		expect(fileIconKey("pdf", stubSets)).toBe("pdf")
		expect(fileIconKey("txt", stubSets)).toBe("txt")
		expect(fileIconKey("doc", stubSets)).toBe("doc")
		expect(fileIconKey("docx", stubSets)).toBe("doc")
		expect(fileIconKey("pptx", stubSets)).toBe("ppt")
		expect(fileIconKey("xlsx", stubSets)).toBe("xls")
	})

	// Every format a spreadsheet opens as: workbooks, templates, macro-enabled ones and tabular text.
	// Every format a document opens as: Word documents, templates, macro-enabled ones, OpenDocument text and rich text.
	it.each("doc docx docm dotx dotm dot odt ott rtf".split(" "))("routes .%s to the document glyph", ext => {
		expect(fileIconKey(ext, stubSets)).toBe("doc")
	})

	it.each("xls xlsx xlsm xltx xltm xlt csv tsv tab ods ots".split(" "))("routes .%s to the spreadsheet glyph", ext => {
		expect(fileIconKey(ext, stubSets)).toBe("xls")
	})

	// Every format a presentation opens as: decks, templates, shows, macro-enabled ones, OpenDocument and 97–2003.
	it.each("ppt pptx pptm potx potm ppsx ppsm pps pot odp otp".split(" "))("routes .%s to the presentation glyph", ext => {
		expect(fileIconKey(ext, stubSets)).toBe("ppt")
	})

	it("routes archives, code, binaries and platform packages", () => {
		expect(fileIconKey("zip", stubSets)).toBe("archive")
		expect(fileIconKey("rs", stubSets)).toBe("code")
		expect(fileIconKey("md", stubSets)).toBe("code")
		expect(fileIconKey("log", stubSets)).toBe("code")
		expect(fileIconKey("ahk", stubSets)).toBe("code")
		expect(fileIconKey("exe", stubSets)).toBe("exe")
		expect(fileIconKey("apk", stubSets)).toBe("android")
		expect(fileIconKey("ipa", stubSets)).toBe("apple")
		expect(fileIconKey("iso", stubSets)).toBe("iso")
		expect(fileIconKey("dmg", stubSets)).toBe("iso")
		expect(fileIconKey("cad", stubSets)).toBe("cad")
		expect(fileIconKey("psd", stubSets)).toBe("psd")
	})

	it.each("pkg rar tar zip 7zip 7z gz tgz xz txz bz2 tbz tbz2 tb2 zst tzst lz4 br lz lzma tlz".split(" "))(
		"routes .%s to archive",
		ext => {
			expect(fileIconKey(ext, stubSets)).toBe("archive")
		}
	)

	// CODE_FILE_EXTENSIONS excludes "markdown" (each app used to compose it back in independently,
	// and mobile's inline switch never did), but this classifier's own table includes it directly.
	it("routes markdown as code", () => {
		expect(fileIconKey("markdown", stubSets)).toBe("code")
		expect(fileIconKey("mkd", stubSets)).toBe("code")
	})

	it.each([
		["archive", "aab aar war ear xpi crx whl nupkg vsix appx msix kmz cbz cbt cb7 cbr"],
		["doc", "epub mobi fb2 pages msg"],
		["xls", "numbers"],
		["txt", "eml mbox ics ifb ical vcf vcard srt vtt ass ssa smi sami"],
		["code", "ipynb gpx kml geojson mmd excalidraw"],
		["cad", "stl gltf glb 3mf fbx ply usdz dxf"],
		["audio", "mid midi kar rmi xm s3m mptm wma"],
		["image", "dcm dicom"],
		["psd", "psb ai eps"],
		["exe", "dll msi sys efi scr ocx cpl elf so ko axf dylib"],
		["iso", "img vhdx vmdk"]
	] as const)("routes each of the %s glyph's newer formats to it", (key, extensions) => {
		for (const extension of extensions.split(" ")) {
			expect(fileIconKey(extension, stubSets), extension).toBe(key)
		}
	})

	// Media the injected sets do not claim: an app's sets may hold only what its players open.
	it.each([
		["audio", "ogg oga opus amr aiff aif aifc caf weba mka ac3 eac3 ec3 dts mp2 mpa"],
		["video", "mpg mpeg vob flv f4v ogv asf wmv avi divx mkv mk3d webm qt"],
		["image", "tif tiff jxl jfif jpe pjpeg pjp icns qoi svgz"],
		["image", "3fr erf iiq kdc mos mrw nrw rwl srf x3f"]
	] as const)("routes %s formats no injected set claims to their glyph", (key, extensions) => {
		for (const extension of extensions.split(" ")) {
			expect(fileIconKey(extension, stubSets), extension).toBe(key)
		}
	})

	it("asks the injected sets before the media rows", () => {
		expect(fileIconKey("webm", { isImage: () => false, isVideo: () => false, isAudio: ext => ext === "webm" })).toBe("audio")
	})

	// Each of these means more than one format; it gets a glyph once a read can tell which.
	it.each("mod it obj db key vhd raw".split(" "))("leaves .%s on the generic glyph", ext => {
		expect(fileIconKey(ext, stubSets)).toBe("other")
	})

	// A .key is a Keynote package or a key file: the presentation glyph only once a read found the package.
	it("gives .key its glyph once a read found what it means", () => {
		expect(fileIconKey("key", stubSets, true)).toBe("ppt")
		expect(fileIconKey("key", stubSets, false)).toBe("other")
		expect(fileIconKey("pptx", stubSets, true)).toBe("ppt")
	})

	it("falls back to other for an unrecognised or empty extension", () => {
		expect(fileIconKey("xyz", stubSets)).toBe("other")
		expect(fileIconKey("", stubSets)).toBe("other")
	})
})
