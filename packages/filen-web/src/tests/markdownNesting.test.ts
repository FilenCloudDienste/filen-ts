import { describe, expect, it } from "vitest"
import { MAX_MARKDOWN_NESTING, markdownNestsTooDeep } from "@/features/preview/lib/markdownNesting"

const DEEP = MAX_MARKDOWN_NESTING + 1

describe("markdownNestsTooDeep", () => {
	it.each([
		["lists on one line", `${"- ".repeat(DEEP)}x`],
		["ordered lists", `${"1. ".repeat(DEEP)}x`],
		["quotes", `${">".repeat(DEEP)}x`],
		["quotes with spaces", `${"> ".repeat(DEEP)}x`],
		["mixed containers", `${"> - 1) ".repeat(DEEP / 3 + 1)}x`],
		["footnotes", `${"[^a]: ".repeat(DEEP)}x`],
		["lists nested line by line", Array.from({ length: DEEP }, (_, level) => `${"  ".repeat(level)}- a`).join("\n")],
		["lists nested by tabs", Array.from({ length: DEEP }, (_, level) => `${"\t".repeat(level)}- a`).join("\n")],
		["lines ending in a carriage return", `a\r${"- ".repeat(DEEP)}x`],
		["a byte order mark", `\uFEFF${"- ".repeat(DEEP)}x`],
		["lists before a no-break space", `${"- ".repeat(DEEP)}\u00A0`],
		["after a closed fence", `\`\`\`\ncode\n\`\`\`\n${"- ".repeat(DEEP)}x`],
		["after a fence's line in a comment", `<!--\n\`\`\`\n-->\n${"- ".repeat(DEEP)}x`],
		["after a list item's fence", `- a\n  \`\`\`\n${"- ".repeat(DEEP)}x`]
	])("counts %s", (_, text) => {
		expect(markdownNestsTooDeep(text)).toBe(true)
	})

	it.each([
		["nesting at the limit", `${"- ".repeat(MAX_MARKDOWN_NESTING)}x\n`.repeat(3)],
		["ordinary lists", "- a\n  - b\n    1. c\n\n> quote\n> > inner\n".repeat(500)],
		["thematic breaks", `${"- ".repeat(300)}\n\n${"* ".repeat(300)}\n\n${"-".repeat(300)}\n`],
		["an underline of a heading", `Title\n${"=".repeat(300)}\n`],
		["fenced code", `\`\`\`text\n${">".repeat(300)} log\n${"- ".repeat(300)}x\n\`\`\`\n`],
		["deeply indented code", `~~~\n${" ".repeat(400)}- x\n~~~\n\n${`${" ".repeat(400)}- x\n`.repeat(20)}`],
		["a long row of numbers", `${"1.5 ".repeat(300)}\n`]
	])("lets %s pass", (_, text) => {
		expect(markdownNestsTooDeep(text)).toBe(false)
	})

	it.each([
		["a long document", "Some *text* with **bold** and [a link](https://example.com/a_b).\n\n".repeat(5000)],
		["a tight list of links", "- [**a**](https://example.com) and `b`\n".repeat(5000)],
		["a tight numbered list", Array.from({ length: 5000 }, (_, at) => `${String(at + 1)}. [a](b) *c*\n   more`).join("\n")],
		["a long table", `| a | b |\n|---|:-:|\n${"| [a](b) | **c** `d*` |\n".repeat(5000)}`],
		["a long table after HTML", `<p align="center">x</p>\n\n| a | b |\n|---|---|\n${"| [a](b) | c<br> |\n".repeat(5000)}`],
		["words with underscores", "snake_case_name ".repeat(5000)],
		["one long paragraph of links", "[a](b) ".repeat(5000)],
		["a list nested by tabs", `- Bookmarks\n${"\t- [title](https://example.com)\n".repeat(5000)}`],
		["a fenced log after HTML", `<details>\n\n\`\`\`\n${"[10:00:01] [INFO] done\n".repeat(5000)}\`\`\`\n</details>\n`],
		["fenced data", `\`\`\`json\n${"[[1],[2]],\n".repeat(5000)}\`\`\`\n`]
	])("lets %s pass", (_, text) => {
		expect(markdownNestsTooDeep(text)).toBe(false)
	})
})
