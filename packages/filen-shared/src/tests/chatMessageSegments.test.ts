import { describe, expect, it } from "vitest"
import { segmentMessage, isEmojiOnly, type MessageSegment } from "@filen/shared"

// The segmentation pipeline is pure — assert the SEGMENT output directly (each app's render is a thin
// map over these). Link hardening and mention-label resolution are app-owned and tested there, not here.

function kinds(segments: MessageSegment[]): string[] {
	return segments.map(s => s.kind)
}

describe("segmentMessage", () => {
	it("returns [] for empty / undefined (undecryptable placeholder handled by the caller)", () => {
		expect(segmentMessage(undefined)).toEqual([])
		expect(segmentMessage("")).toEqual([])
	})

	it("keeps plain text as a single text segment", () => {
		expect(segmentMessage("just some words")).toEqual([{ kind: "text", value: "just some words" }])
	})

	it("detects an http(s) link and interleaves the surrounding text, carrying the raw matched string", () => {
		const segments = segmentMessage("see https://example.com/path now")

		expect(segments).toEqual([
			{ kind: "text", value: "see " },
			{ kind: "link", raw: "https://example.com/path" },
			{ kind: "text", value: " now" }
		])
	})

	it("renders a code fence as a code segment and does NOT linkify inside it (order: code before url)", () => {
		const segments = segmentMessage("```see https://x.com inside```")

		expect(segments).toEqual([{ kind: "code", code: "see https://x.com inside" }])
	})

	it("strips fences and surrounding blank lines from a code block", () => {
		const segments = segmentMessage("```\nconst x = 1\n```")

		expect(segments).toEqual([{ kind: "code", code: "const x = 1" }])
	})

	it.each([
		["spaces", "```\n    if x:\n        y()\n    z()\n```", "    if x:\n        y()\n    z()"],
		["tabs", "```\n\tfoo\n\tbar\n```", "\tfoo\n\tbar"],
		["CRLF line ends", "```\r\n  a\r\n  b\r\n```", "  a\r\n  b"],
		["blank lines before it", "```\n \t\n\n  a\n  b\n\n \n```", "  a\n  b"]
	])("keeps the first line's indentation in a multi-line code block: %s", (_name, message, code) => {
		expect(segmentMessage(message)).toEqual([{ kind: "code", code }])
	})

	it("trims a one-line code fence, and empties one that holds only blank lines", () => {
		expect(segmentMessage("```  a b  ```")).toEqual([{ kind: "code", code: "a b" }])
		expect(segmentMessage("```\n  \n```")).toEqual([{ kind: "code", code: "" }])
	})

	it("classifies @everyone and @email mentions", () => {
		expect(segmentMessage("@everyone hi")).toEqual([
			{ kind: "mention", everyone: true, email: null },
			{ kind: "text", value: " hi" }
		])

		expect(segmentMessage("hey @user@host.com")).toEqual([
			{ kind: "text", value: "hey " },
			{ kind: "mention", everyone: false, email: "user@host.com" }
		])
	})

	it.each(["john+filen@gmail.com", "a%b@host.com", "a_b.c-d@host.com"])("keeps the whole address of a mention of %s", email => {
		expect(segmentMessage(`hi @${email} ok`)).toEqual([
			{ kind: "text", value: "hi " },
			{ kind: "mention", everyone: false, email },
			{ kind: "text", value: " ok" }
		])
	})

	it("emits a linebreak segment for a newline", () => {
		expect(kinds(segmentMessage("a\nb"))).toEqual(["text", "linebreak", "text"])
	})

	it("detects an emoji shortcode segment (emoji has priority in the alternation order)", () => {
		expect(segmentMessage("hi :smile:")).toEqual([
			{ kind: "text", value: "hi " },
			{ kind: "emoji", shortcode: "smile", raw: ":smile:" }
		])
	})

	// The shortcode drops every colon, so an unresolved skin-tone form can only be shown as sent via raw.
	it("keeps a skin-tone shortcode's matched text as raw", () => {
		expect(segmentMessage("nice :thumbsup::skin-tone-2:")).toEqual([
			{ kind: "text", value: "nice " },
			{ kind: "emoji", shortcode: "thumbsupskin-tone-2", raw: ":thumbsup::skin-tone-2:" }
		])
	})
})

describe("segmentMessage — where a link ends", () => {
	// Both apps open a link segment's raw string, so a closing character left in it corrupts the URL.
	it.each([
		['"https://example.com/path"', '"', "https://example.com/path", '"'],
		["'https://example.com'", "'", "https://example.com", "'"],
		["`https://example.com`", "`", "https://example.com", "`"],
		["<https://example.com/path>", "<", "https://example.com/path", ">"],
		["('https://example.com/path'),", "('", "https://example.com/path", "'),"]
	])("leaves the closing character of %s out of the link", (wrapped, before, url, after) => {
		expect(segmentMessage(`see ${wrapped} now`)).toEqual([
			{ kind: "text", value: `see ${before}` },
			{ kind: "link", raw: url },
			{ kind: "text", value: `${after} now` }
		])
	})

	it("keeps an apostrophe a letter or digit follows in the path, and ends the host at any apostrophe", () => {
		expect(segmentMessage("https://en.wikipedia.org/wiki/Hitchhiker's_Guide")).toEqual([
			{ kind: "link", raw: "https://en.wikipedia.org/wiki/Hitchhiker's_Guide" }
		])
		expect(segmentMessage("https://example.com/l'été")).toEqual([{ kind: "link", raw: "https://example.com/l'été" }])
		expect(segmentMessage("https://example.com's pricing")).toEqual([
			{ kind: "link", raw: "https://example.com" },
			{ kind: "text", value: "'s pricing" }
		])
	})

	it("keeps an apostrophe in the path that a Latin, Cyrillic, Hebrew or astral letter follows", () => {
		for (const path of ["d'Artagnan", "x'\u0416\u0443\u043a", "x'\u05d2\u05d9\u05e8", "x'\ud835\udc00"]) {
			expect(segmentMessage(`https://example.com/${path}`)).toEqual([{ kind: "link", raw: `https://example.com/${path}` }])
		}
	})

	// These scripts put no apostrophe inside a word, and often no space after a closing quote, so the apostrophe is one.
	it.each([
		["Japanese", "\u65e5\u672c"],
		["Korean", "\ud55c\uad6d"],
		["Chinese beyond the first plane", "\ud840\udc00"],
		["Thai", "\u0e44\u0e17\u0e22"],
		["halfwidth katakana", "\uff76\uff80"]
	])("ends the link at an apostrophe that %s follows", (_name, word) => {
		expect(segmentMessage(`https://example.com/x'${word}`)).toEqual([
			{ kind: "link", raw: "https://example.com/x" },
			{ kind: "text", value: `'${word}` }
		])
	})

	it.each([
		[
			"\ub9c1\ud06c\ub294 'https://example.com/docs'\ub97c \ud655\uc778\ud558\uc138\uc694",
			"\ub9c1\ud06c\ub294 '",
			"https://example.com/docs",
			"'\ub97c \ud655\uc778\ud558\uc138\uc694"
		],
		[
			"'https://example.com/docs'\u3092\u898b\u3066\u304f\u3060\u3055\u3044",
			"'",
			"https://example.com/docs",
			"'\u3092\u898b\u3066\u304f\u3060\u3055\u3044"
		],
		["'https://example.com/docs'\u91cc\u6709\u8bf4\u660e", "'", "https://example.com/docs", "'\u91cc\u6709\u8bf4\u660e"],
		["'https://example.com/docs'\u0e04\u0e23\u0e31\u0e1a", "'", "https://example.com/docs", "'\u0e04\u0e23\u0e31\u0e1a"],
		[
			`'https://app.filen.io/d/0b0d4b5e-7c0e-4d8e-9f2a-1a2b3c4d5e6f#${"ab".repeat(32)}'\ub97c \uc5f4\uc5b4\ubd10`,
			"'",
			`https://app.filen.io/d/0b0d4b5e-7c0e-4d8e-9f2a-1a2b3c4d5e6f#${"ab".repeat(32)}`,
			"'\ub97c \uc5f4\uc5b4\ubd10"
		]
	])("ends a quoted link the next word follows at its quote: %s", (message, before, url, after) => {
		expect(segmentMessage(message)).toEqual([
			{ kind: "text", value: before },
			{ kind: "link", raw: url },
			{ kind: "text", value: after }
		])
	})

	// These are non-ASCII, which the check for a letter after an apostrophe otherwise accepts.
	it.each([
		["a no-break space", "\u00a0"],
		["a narrow no-break space", "\u202f"],
		["an ideographic space", "\u3000"],
		["an emoji", "\ud83d\ude00"],
		["an emoji in the symbol blocks", "\u2705"],
		["an ideographic full stop", "\u3002"],
		["a fullwidth comma", "\uff0c"],
		["an ellipsis", "\u2026"],
		["an em dash", "\u2014"],
		["a closing double quote", "\u201d"],
		["a closing guillemet", "\u00bb"],
		["an Arabic question mark", "\u061f"],
		["a danda", "\u0964"]
	])("ends a quoted link before its closing quote when %s follows it", (_name, after) => {
		expect(segmentMessage(`see 'https://example.com/a'${after}now`)).toEqual([
			{ kind: "text", value: "see '" },
			{ kind: "link", raw: "https://example.com/a" },
			{ kind: "text", value: `'${after}now` }
		])
	})

	it("segments what follows a link's end in the same pass, a code fence across whitespace included", () => {
		expect(segmentMessage('["https://a.example.com","https://b.example.com"]:gigachad:')).toEqual([
			{ kind: "text", value: '["' },
			{ kind: "link", raw: "https://a.example.com" },
			{ kind: "text", value: '","' },
			{ kind: "link", raw: "https://b.example.com" },
			{ kind: "text", value: '"]' },
			{ kind: "emoji", shortcode: "gigachad", raw: ":gigachad:" }
		])
		expect(segmentMessage('"https://example.com"```a b```')).toEqual([
			{ kind: "text", value: '"' },
			{ kind: "link", raw: "https://example.com" },
			{ kind: "text", value: '"' },
			{ kind: "code", code: "a b" }
		])
	})

	it("ends every link of a message-length run with no spaces", () => {
		const segments = segmentMessage('http://a"'.repeat(7274))

		expect(segments).toHaveLength(14548)
		expect(segments.filter(segment => segment.kind === "link" && segment.raw === "http://a")).toHaveLength(7274)
	})
})

describe("segmentMessage — punctuation after a link", () => {
	it.each([
		["Read ", "https://example.com/docs/install", "."],
		["see ", "https://filen.io", ", and"],
		["(see ", "https://example.com/a", "), thanks"],
		["(see ", "https://example.com/a", ".)"],
		["(see ", "https://example.com/a", "?!)."],
		["[docs](", "https://example.com/a", ")"],
		["[{", "https://example.com/a", "}]:"],
		["(", "https://en.wikipedia.org/wiki/Foo_(bar)", ").)"],
		["wait ", "https://example.com/a", "..."],
		["wait ", "https://example.com/a", "\u2026"],
		["\u8bf7\u770b ", "https://example.com/a", "\u3002"],
		["\u8bf7\u770b ", "https://example.com/a", "\uff0c \u8c22\u8c22"],
		["\uff08\u8bf7\u770b ", "https://example.com/a", "\uff09\u3002"],
		["\u300c", "https://example.com/a", "\u300d\u3001"]
	])("leaves it out of the link: %s%s%s", (before, url, after) => {
		expect(segmentMessage(`${before}${url}${after}`)).toEqual([
			{ kind: "text", value: before },
			{ kind: "link", raw: url },
			{ kind: "text", value: after }
		])
	})

	it.each([
		"https://en.wikipedia.org/wiki/Foo_(bar)",
		"https://zh.wikipedia.org/wiki/Foo\uff08bar\uff09",
		"https://example.com/a(b.)",
		"https://example.com/?ids[]=1&ids[]",
		"http://[::1]",
		"https://example.com/a.b,c;d:e!f?g=h",
		"https://example.com/a/"
	])("keeps %s whole", url => {
		expect(segmentMessage(url)).toEqual([{ kind: "link", raw: url }])
	})

	it("loses no character when only the scheme is left", () => {
		expect(segmentMessage("https://...)")).toEqual([
			{ kind: "link", raw: "https://" },
			{ kind: "text", value: "...)" }
		])
	})

	it("segments what follows the punctuation", () => {
		expect(segmentMessage("https://a.example.com.\n(https://b.example.com) :smile:")).toEqual([
			{ kind: "link", raw: "https://a.example.com" },
			{ kind: "text", value: "." },
			{ kind: "linebreak" },
			{ kind: "text", value: "(" },
			{ kind: "link", raw: "https://b.example.com" },
			{ kind: "text", value: ") " },
			{ kind: "emoji", shortcode: "smile", raw: ":smile:" }
		])
	})

	// Recounting the brackets for every cut character takes seconds on these.
	it.each([
		["closing brackets", ")".repeat(65_000)],
		["punctuation", ".".repeat(65_000)],
		["both in turn", ".)".repeat(32_500)]
	])("cuts a message-length run of %s in linear time", (_name, tail) => {
		const start = performance.now()
		const segments = segmentMessage(`https://example.com/a${tail}`)
		const elapsed = performance.now() - start

		expect(segments).toEqual([
			{ kind: "link", raw: "https://example.com/a" },
			{ kind: "text", value: tail }
		])
		expect(elapsed).toBeLessThan(500)
	})
})

describe("isEmojiOnly", () => {
	function emojiOnly(text: string | undefined): boolean {
		return isEmojiOnly(segmentMessage(text))
	}

	it("is true only when the message is entirely emoji shortcodes (jumbo candidate)", () => {
		expect(emojiOnly(":smile:")).toBe(true)
		expect(emojiOnly(":smile::wave:")).toBe(true)
		expect(emojiOnly(":thumbsup::skin-tone-2:")).toBe(true)
	})

	it("ignores blank text and line breaks at either end", () => {
		expect(emojiOnly("  :smile:\t")).toBe(true)
		expect(emojiOnly("\n :smile::wave: \n")).toBe(true)
	})

	it("is false when anything but emoji sits between them", () => {
		expect(emojiOnly(":smile: :wave:")).toBe(false)
		expect(emojiOnly(":smile:\n:wave:")).toBe(false)
	})

	it("is false when any non-emoji text remains, or there is no emoji at all", () => {
		expect(emojiOnly(":smile: hi")).toBe(false)
		expect(emojiOnly("```:smile:```")).toBe(false)
		expect(emojiOnly("hello")).toBe(false)
		expect(emojiOnly("  \n ")).toBe(false)
		expect(emojiOnly("")).toBe(false)
		expect(emojiOnly(undefined)).toBe(false)
	})
})
