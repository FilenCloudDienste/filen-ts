import { describe, expect, it } from "vitest"
import { MeasureCache, ParagraphBuilder, ParagraphLayouter, StyleTable } from "../core/text/index"
import { HitTester } from "../core/text/hitTest"
import { FakeMeasurer, harness, layOut, testFont } from "./textFixtures"

// A canvas that always kerns, keeping the strings it was asked for. A string holding anything but ASCII measures
// 7 px whatever its length, as shaped text is not as wide as its characters.
class RecordingMeasurer extends FakeMeasurer {
	readonly asked: string[] = []

	constructor() {
		super(false)
	}

	override measure(font: string, kerning: boolean, texts: readonly string[], count: number, widths: Float64Array): void {
		super.measure(font, kerning, texts, count, widths)

		for (let i = 0; i < count; i++) {
			const text = texts[i] ?? ""

			this.asked.push(text)

			if (/[^ -~]/.test(text)) widths[i] = 7
		}
	}
}

const ARABIC = "\u0627\u0644\u0639\u0631\u0628\u064a\u0629"

const SHAPED: readonly (readonly [string, string])[] = [
	["Arabic", ARABIC],
	["Devanagari", "\u0935\u093f\u0926\u094d\u092f\u093e\u0930\u094d\u0925\u0940"],
	["Thai", "\u0e17\u0e35\u0e48"],
	["an emoji joined by ZWJ", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
	["an emoji with a skin tone", "\u{1f44d}\u{1f3fd}"],
	["a flag", "\u{1f1e9}\u{1f1ea}"],
	["a symbol with a variation selector", "\u2764\ufe0f"],
	["a symbol with a skin tone", "\u261d\u{1f3fd}"],
	["a keycap", "1\u20e3"],
	["an emoji joined to a symbol", "\u{1f469}\u200d\u2695\ufe0f"],
	["a decomposed accent", "e\u0301"],
	["a Cyrillic letter with a titlo", "\u0430\u0483"],
	["a pointed Hebrew letter", "\u05e9\u05b8"],
	["an Ethiopic letter with a gemination mark", "\u1260\u135f"],
	["conjoining jamo", "\u1112\u1161\u11ab"],
	["kana with a combining voicing mark", "\u304b\u3099"],
	["Persian with ZWNJ", "\u0645\u06cc\u200c\u062e"]
]

const ALONE: readonly (readonly [string, string])[] = [
	["Latin", "AVATAR"],
	["Latin with accents", "\u00c9t\u00e9\u0151\u1ebf"],
	["Greek", "\u0391\u03b8\u03ae\u03bd\u03b1\u1f00"],
	["Cyrillic", "\u0413\u0410\u0432\u0491\u051a"],
	["unpointed Hebrew", "\u05e9\u05dc\u05d5\u05dd"],
	["punctuation", "\u201cA\u201d\u2014\u2026\u20ac"],
	["Georgian", "\u10e5\u10d0\u10e0\u10d7\u10e3\u10da\u10d8\u1c90"],
	["Amharic", "\u12a0\u121b\u122d\u129b\u1361"],
	["Chinese", "\u4e2d\u6587\u3001"],
	["kana", "\u304b\u30ac\u30fc"],
	["Hangul syllables", "\ud55c\uae00"],
	["full width forms", "\uff21\uff01"]
]

describe("unkerned text on a canvas that always kerns", () => {
	it.each(SHAPED)("measures %s as one string", (_, text) => {
		const measurer = new RecordingMeasurer()
		const cache = new MeasureCache(measurer)
		const font = cache.font("20px x", false)

		expect(cache.width(font, `x${text}`, 1, text.length + 1)).toBe(7)
		expect(measurer.asked).toEqual([text])
		// Cached whole.
		expect(cache.width(font, text, 0, text.length)).toBe(7)
		expect(measurer.asked).toEqual([text])
	})

	it.each(SHAPED)("probes %s as one string, uncached", (_, text) => {
		const measurer = new RecordingMeasurer()
		const cache = new MeasureCache(measurer)

		expect(cache.measure(cache.font("20px x", false), text, 0, text.length)).toBe(7)
		expect(measurer.asked).toEqual([text])
		expect(cache.entries).toBe(0)
	})

	it.each(ALONE)("sums the characters of %s", (_, text) => {
		const measurer = new RecordingMeasurer()
		const cache = new MeasureCache(measurer)
		const font = cache.font("20px x", false)

		cache.width(font, text, 0, text.length)
		cache.measure(font, text, 0, text.length)
		expect(measurer.asked).toEqual([...new Set(text)])
	})

	it("measures only what shapes as one string in a mixed word", () => {
		const measurer = new RecordingMeasurer()
		const cache = new MeasureCache(measurer)
		const font = cache.font("20px x", false)
		const text = "AVe\u0301AV\u{1f600}"

		// A, V, A at 10 px; the accent and the emoji at 7, each with the letter before it.
		expect(cache.width(font, text, 0, text.length)).toBe(44)
		expect(measurer.asked).toEqual(["A", "V", "e\u0301", "V\u{1f600}"])
		// Only the last one is measured again, as it may be cut short.
		expect(cache.measure(font, text, 0, text.length)).toBe(44)
		expect(measurer.asked).toEqual(["A", "V", "e\u0301", "V\u{1f600}", "V\u{1f600}"])
	})

	it("gives a mixed string with a run too long to be cached its width", () => {
		const cache = new MeasureCache(new RecordingMeasurer())
		const font = cache.font("20px x", false)
		const text = `AV ${ARABIC.repeat(20)} AV`

		expect(cache.width(font, text, 0, text.length)).toBe(57)
		expect(cache.measure(font, text, 0, text.length)).toBe(57)
	})

	it.each([
		["an emoji", "AVA AVA \u{1f600} AVA AVA"],
		["an emoji right after a word", "AVA AVA\u{1f600} AVA AVA"],
		["a decomposed accent", "AVA AVe\u0301 AVA AVA"]
	])("puts the caret where the text is drawn after %s", (_, text) => {
		const h = harness(false)
		const base = h.style({ kerning: false })
		const views = layOut(h, builder => builder.append(text, base), { width: 1000 })
		const hit = new HitTester(h.styles)

		// One fragment, whose prefixes are measured.
		expect(views.map(view => view.fragments.length)).toEqual([1])

		// The last word starts its own width before the line's end.
		const last = text.length - 3
		const start = (views[0]?.width ?? 0) - 30

		expect(hit.xAtOffset(h.out, 0, text, last)).toBeCloseTo(start, 6)
		expect(hit.xAtOffset(h.out, 0, text, last + 2)).toBeCloseTo(start + 20, 6)

		for (let offset = last - 4; offset < text.length; offset++) {
			expect(hit.offsetAtX(h.out, 0, text, hit.xAtOffset(h.out, 0, text, offset))).toBe(offset)
		}
	})

	it("keeps the queue position of a string measured whole", () => {
		const cache = new MeasureCache(new RecordingMeasurer())
		const font = cache.font("20px x", false)

		expect(cache.request(font, "ab", 0, 2)).toBeNaN()
		expect(cache.ticket).toBe(-1)

		// Too long to be cached: only the ticket leads to its width.
		const long = ARABIC.repeat(20)

		expect(cache.request(font, long, 0, long.length)).toBeNaN()

		const ticket = cache.ticket

		expect(ticket).toBe(2)
		cache.flush()
		expect(cache.result(ticket)).toBe(7)
		expect(cache.request(font, "ab", 0, 2)).toBe(20)
	})

	it("gives a paragraph's words the widths they are drawn with", () => {
		const measurer = new RecordingMeasurer()
		const styles = new StyleTable(new MeasureCache(measurer))
		const base = styles.add({ font: testFont(), size: 20, kerning: false })
		const text = `${ARABIC} AVA ${ARABIC} ${ARABIC.repeat(20)}`
		const prepared = new ParagraphLayouter(styles).prepare(new ParagraphBuilder().reset(base).append(text, base).finish(), {
			rtl: true
		})
		const widths: (number | undefined)[] = []

		for (let item = 0; item < prepared.count; item++) {
			if ((prepared.contentEnd[item] ?? 0) > (prepared.start[item] ?? 0)) widths.push(prepared.width[item])
		}

		expect(widths).toEqual([7, 30, 7, 7])
		expect(measurer.asked.filter(asked => asked === ARABIC)).toHaveLength(1)
	})
})
