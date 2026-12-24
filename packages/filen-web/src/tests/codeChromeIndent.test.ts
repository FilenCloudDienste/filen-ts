import { describe, expect, it } from "vitest"
import { detectIndent, type CodeIndent } from "@/features/preview/lib/codeChrome"

// A top-level block comment: its lines start with one space.
const HEADER = ["/*", ...Array.from({ length: 14 }, (_, index) => ` * Line ${String(index)}`), " */"].join("\n")

function block(indent: string): string {
	return ["int main() {", `${indent}if (a) {`, `${indent}${indent}b();`, `${indent}}`, `${indent}return 0;`, "}"].join("\n")
}

describe("detectIndent", () => {
	it.each<[string, string, CodeIndent]>([
		["tabs", block("\t"), "tabs"],
		["tabs under a block comment", `${HEADER}\n${block("\t")}`, "tabs"],
		["two spaces", block("  "), 2],
		["two spaces under a block comment", `${HEADER}\n${block("  ")}`, 2],
		["four spaces under a block comment", `${HEADER}\n${block("    ")}`, 4],
		["eight spaces", block("        "), 8],
		["a block comment alone", HEADER, 2],
		["no indentation", "a\nb\n", 2]
	])("reads %s", (_name, text, expected) => {
		expect(detectIndent(text)).toBe(expected)
	})
})
