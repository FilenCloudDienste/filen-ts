import { describe, expect, it } from "vitest"
import {
	joinPunctuation,
	layoutText,
	parseHexColor,
	pillColor,
	textDirection,
	textFont,
	textRasterKey,
	wrapLines,
	type Segmenters
} from "@/features/preview/videoEdit/gl/textRaster.logic"
import type { TextOverlay } from "@/features/preview/videoEdit/types"

const words = new Intl.Segmenter("en", { granularity: "word" })
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" })
const SEGMENTERS: Segmenters = {
	words: text => Array.from(words.segment(text), part => part.segment),
	graphemes: text => Array.from(graphemes.segment(text), part => part.segment)
}

// Every grapheme is 10 px wide.
function measure(text: string): number {
	return Array.from(graphemes.segment(text)).length * 10
}

describe("textDirection", () => {
	it("follows the first strong letter", () => {
		expect(textDirection("Hello")).toBe("ltr")
		expect(textDirection("שלום world")).toBe("rtl")
		expect(textDirection("123 مرحبا")).toBe("rtl")
		expect(textDirection("  42 hello مرحبا")).toBe("ltr")
		expect(textDirection("😀 123")).toBe("ltr")
	})
})

describe("joinPunctuation", () => {
	function units(text: string): string[] {
		return joinPunctuation(SEGMENTERS.words(text)).filter(unit => unit.trim() !== "")
	}

	it("keeps closing marks with the word before and opening ones with the word after", () => {
		expect(units("We love you, Anna!")).toEqual(["We", "love", "you,", "Anna!"])
		expect(units("It costs 20% (really)")).toEqual(["It", "costs", "20%", "(really)"])
		expect(units("¿Qué? ¡Hola!")).toEqual(["¿Qué?", "¡Hola!"])
		expect(units("foo(bar) a)(b")).toEqual(["foo", "(bar)", "a)", "(b"])
		expect(units("今日は「いい」天気。")).toEqual(["今日", "は", "「いい」", "天気。"])
	})

	it("puts a currency sign with its amount, before or after it", () => {
		expect(units("only $100 or 5€, US$20")).toEqual(["only", "$100", "or", "5€,", "US", "$20"])
	})

	it("puts a hash or an at sign with the word after it, unless the word ends with it", () => {
		expect(units("#fun with @anna! mail (@home) in C# or C#, ok")).toEqual([
			"#fun",
			"with",
			"@anna!",
			"mail",
			"(@home)",
			"in",
			"C#",
			"or",
			"C#,",
			"ok"
		])
	})

	it("keeps names and addresses whole around an ampersand or an at sign", () => {
		expect(units("Join Q&A at AT&T, R & D or a&(b)")).toEqual(["Join", "Q&A", "at", "AT&T,", "R", "&", "D", "or", "a&", "(b)"])
		expect(units("mail anna@filen.io! See.@anna")).toEqual(["mail", "anna@filen.io!", "See.", "@anna"])
	})

	it("keeps a math sign or symbol with the word it is written against", () => {
		expect(units("Love you <3")).toEqual(["Love", "you", "<3"])
		expect(units("C++ at +5° or 1 + 1")).toEqual(["C++", "at", "+5°", "or", "1", "+", "1"])
		expect(units("25°C in ©2026 Filen™ wow™️")).toEqual(["25°C", "in", "©2026", "Filen™", "wow", "™️"])
		expect(units("楽しい～")).toEqual(["楽しい～"])
	})

	it("tells an opening quote from a closing one", () => {
		expect(units(`"Hi," she said, 'now'.`)).toEqual([`"Hi,"`, "she", "said,", "'now'."])
		expect(units("“Hi” «oui» „Hallo“, „Hallo“ und „Hallo“-Ruf")).toEqual([
			"“Hi”",
			"«oui»",
			"„Hallo“,",
			"„Hallo“",
			"und",
			"„Hallo“-",
			"Ruf"
		])
	})

	it("keeps a run of marks whole", () => {
		expect(units('Really?! wait... ("yes")!')).toEqual(["Really?!", "wait...", '("yes")!'])
	})

	it("leaves a mark between spaces on its own and the break after a hyphen", () => {
		expect(joinPunctuation(SEGMENTERS.words("a - b ... c"))).toEqual(["a", " ", "-", " ", "b", " ", "...", " ", "c"])
		expect(units("well-known")).toEqual(["well-", "known"])
		expect(joinPunctuation(SEGMENTERS.words("..."))).toEqual(["..."])
		expect(joinPunctuation(SEGMENTERS.words(""))).toEqual([])
	})

	it("never breaks at a no-break space", () => {
		expect(units("Joyeux anniversaire Anna\u00a0! Oui\u202f?")).toEqual(["Joyeux", "anniversaire", "Anna\u00a0!", "Oui\u202f?"])
		expect(units("dit «\u00a0Bonjour\u00a0», «\u202foui\u202f» et")).toEqual([
			"dit",
			"«\u00a0Bonjour\u00a0»,",
			"«\u202foui\u202f»",
			"et"
		])
		expect(units("10\u00a0000\u00a0€ (page\u00a0(2)) 👍\u00a0ok")).toEqual(["10\u00a0000\u00a0€", "(page\u00a0(2))", "👍\u00a0ok"])
		expect(joinPunctuation(SEGMENTERS.words("a \u00a0b\u00a0 (c"))).toEqual(["a", " ", "\u00a0b\u00a0", " ", "(c"])
	})

	it("keeps times, ratios and dates whole", () => {
		expect(units("at 10:30, 24/7 or 24/12/2026 in 9:16")).toEqual(["at", "10:30,", "24/7", "or", "24/12/2026", "in", "9:16"])
		expect(units("10:30-11:45 and/or 5: 6 7:(8)")).toEqual(["10:30-", "11:45", "and/", "or", "5:", "6", "7:", "(8)"])
	})

	it("looks past the invisible direction marks around punctuation", () => {
		expect(units('אותך!\u200f (\u200fאנה)\u200f, "\u200fכן"\u200f')).toEqual(["אותך!\u200f", "(\u200fאנה)\u200f,", '"\u200fכן"\u200f'])
		expect(units("ab)\u200f(\u200fcd $\u200f5 «\u200fe» f\u200e#\u200eg")).toEqual([
			"ab)\u200f",
			"(\u200fcd",
			"$\u200f5",
			"«\u200fe»",
			"f\u200e",
			"#\u200eg"
		])
		expect(units("US$\u200e20 a«\u200e(b")).toEqual(["US", "$\u200e20", "a", "«\u200e(b"])
		expect(units('\u200f"שלום"')).toEqual(['\u200f"שלום"'])
		expect(units("10\u200f:\u200f30 5\u00a0\u200f€ Anna\u00a0\u200fB")).toEqual([
			"10\u200f:\u200f30",
			"5\u00a0\u200f€",
			"Anna\u00a0\u200fB"
		])
	})

	it("keeps the break at a zero-width space", () => {
		expect(units("and/\u200bor 24/\u200b7")).toEqual(["and/", "\u200b", "or", "24/", "\u200b", "7"])
	})

	it("leaves emoji breakable", () => {
		expect(units("wow👍🏽😀!")).toEqual(["wow", "👍🏽", "😀!"])
	})

	it("loses no text", () => {
		const text = ` "(¿a$5?)" #b@c… —d– (“e”) 👍!f\t$ € ,g `

		expect(joinPunctuation(SEGMENTERS.words(text)).join("")).toBe(text)
	})
})

describe("wrapLines", () => {
	it("breaks at word boundaries and drops the space a line breaks at", () => {
		expect(wrapLines("the quick brown fox", 110, measure, SEGMENTERS)).toEqual(["the quick", "brown fox"])
	})

	it("keeps explicit line breaks, empty lines included", () => {
		expect(wrapLines("one\n\ntwo", 1000, measure, SEGMENTERS)).toEqual(["one", "", "two"])
	})

	it("breaks a word wider than a line between graphemes, never inside an emoji sequence", () => {
		const family = "👨‍👩‍👧"

		expect(wrapLines(`abcdef${family}gh`, 40, measure, SEGMENTERS)).toEqual(["abcd", `ef${family}`, "gh"])
		expect(wrapLines(`abc${family}${family}${family}${family}${family}`, 40, measure, SEGMENTERS)).toEqual([
			`abc${family}`,
			`${family}${family}${family}${family}`
		])
	})

	it("never strands a mark from its word", () => {
		expect(wrapLines("We love you, Anna!", 170, measure, SEGMENTERS)).toEqual(["We love you,", "Anna!"])
		expect(wrapLines("Happy birthday, Anna!", 140, measure, SEGMENTERS)).toEqual(["Happy", "birthday,", "Anna!"])
		expect(wrapLines("It costs 20% (really)", 140, measure, SEGMENTERS)).toEqual(["It costs 20%", "(really)"])
		expect(wrapLines("Not really?!", 110, measure, SEGMENTERS)).toEqual(["Not", "really?!"])
		expect(wrapLines("Joyeux anniversaire Anna\u00a0!", 240, measure, SEGMENTERS)).toEqual(["Joyeux anniversaire", "Anna\u00a0!"])
		expect(wrapLines("Join Q&A now", 70, measure, SEGMENTERS)).toEqual(["Join", "Q&A now"])
		expect(wrapLines("Love you <3", 100, measure, SEGMENTERS)).toEqual(["Love you", "<3"])
		expect(wrapLines("Party at 10:30", 120, measure, SEGMENTERS)).toEqual(["Party at", "10:30"])
		expect(wrapLines("אני אוהב אותך!\u200f", 130, measure, SEGMENTERS)).toEqual(["אני אוהב", "אותך!\u200f"])
	})

	it("breaks a word wider than a line with its marks", () => {
		expect(wrapLines("(abcdef)", 40, measure, SEGMENTERS)).toEqual(["(abc", "def)"])
	})

	it("wraps scripts written without spaces where their words break", () => {
		const lines = wrapLines("今日はいい天気ですね", 40, measure, SEGMENTERS)

		expect(lines.join("")).toBe("今日はいい天気ですね")
		expect(lines.every(line => measure(line) <= 40)).toBe(true)
	})
})

describe("layoutText", () => {
	it("sizes the font from the output height and the box from its lines", () => {
		const layout = layoutText({ text: "hello world", size: 0.05 }, { width: 1920, height: 1080 }, measure, SEGMENTERS)

		expect(layout.fontPx).toBe(54)
		expect(layout.lines).toEqual(["hello world"])
		expect(layout.width).toBe(110 + 2 * layout.padX)
		expect(layout.height).toBe(layout.lineHeight + 2 * layout.padY)
		expect(layout.direction).toBe("ltr")
	})

	it("wraps to the frame's width", () => {
		const layout = layoutText({ text: "aaaa bbbb cccc", size: 0.1 }, { width: 120, height: 100 }, measure, SEGMENTERS)

		expect(layout.lines.length).toBeGreaterThan(1)
		expect(layout.width).toBeLessThanOrEqual(120)
	})
})

describe("textRasterKey", () => {
	const base = { id: "a", text: "hi", startSec: 0, endSec: 1, x: 0.5, y: 0.5, size: 0.1, color: "#ffffff", background: true }

	it("changes with the content, the look and the output size", () => {
		const key = textRasterKey(base, { width: 1920, height: 1080 })

		expect(textRasterKey({ ...base, text: "ho" }, { width: 1920, height: 1080 })).not.toBe(key)
		expect(textRasterKey({ ...base, color: "#000000" }, { width: 1920, height: 1080 })).not.toBe(key)
		expect(textRasterKey({ ...base, background: false }, { width: 1920, height: 1080 })).not.toBe(key)
		expect(textRasterKey(base, { width: 1280, height: 720 })).not.toBe(key)
	})

	it("ignores position and timing", () => {
		const moved: TextOverlay = { ...base, x: 0.1, y: 0.9, startSec: 4, endSec: 9 }

		expect(textRasterKey(moved, { width: 1920, height: 1080 })).toBe(textRasterKey(base, { width: 1920, height: 1080 }))
	})
})

describe("colours", () => {
	it("parses hex colours", () => {
		expect(parseHexColor("#fff")).toEqual([1, 1, 1])
		expect(parseHexColor("#00ff0080")).toEqual([0, 1, 0])
		expect(parseHexColor("red")).toBeNull()
	})

	it("puts a dark pill under light text and a light one under dark text", () => {
		expect(pillColor("#ffffff")).toBe("rgba(0, 0, 0, 0.6)")
		expect(pillColor("#ffd400")).toBe("rgba(0, 0, 0, 0.6)")
		expect(pillColor("#000000")).toBe("rgba(255, 255, 255, 0.85)")
		expect(pillColor("#1a237e")).toBe("rgba(255, 255, 255, 0.85)")
	})

	it("names the system font stack with emoji faces", () => {
		expect(textFont(40)).toMatch(/^600 40px system-ui,.*"Apple Color Emoji"/)
	})
})
