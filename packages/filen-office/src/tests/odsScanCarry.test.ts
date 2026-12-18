import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { OdfNs } from "../core/odf/namespaces"
import { openOds } from "../core/ods/open"
import { A, E, OdsScanner, type ScanHandler } from "../core/ods/read/scan"
import { odsBytes, table } from "./odsFixtures"
import { budget, cpuMs } from "./timing"

// content.xml is pushed to the scanner in slices: a text run, comment, CDATA section or tag that spans slices is
// carried, and each push goes on from where the last one stopped searching, never from the carried item's start.

const PREFIXES: ReadonlyMap<string, string> = new Map([
	["office", OdfNs.office],
	["table", OdfNs.table],
	["text", OdfNs.text]
])

const decoder = new TextDecoder()

function events(content: string, chunk: number): string[] {
	const out: string[] = []
	const handler: ScanHandler = {
		open(element, selfClosing) {
			out.push(`open ${element} ${selfClosing} ${scanner.attribute(A["table:name"]) ?? "-"}`)

			if (element === E["office:annotation"]) scanner.captureElementMarkup()
		},
		close(element) {
			out.push(`close ${element}`)
		},
		text(text) {
			// Character data may come in pieces; joined, it is the same.
			const last = out.length - 1

			if (out[last]?.startsWith("text ") === true) out[last] += text
			else out.push(`text ${text}`)
		},
		paragraph() {
			out.push(`paragraph ${scanner.paragraphText()}`)
		},
		captured(element, markup) {
			out.push(`captured ${element} ${decoder.decode(markup)}`)
		}
	}
	const scanner = new OdsScanner(handler, PREFIXES)

	scanner.wantText = true

	const bytes = new TextEncoder().encode(content)

	for (let at = 0; at < bytes.length; at += chunk) scanner.push(bytes.subarray(at, at + chunk))

	scanner.end()

	return out
}

const CONTENT =
	"<office:body>" +
	"<office:spreadsheet>" +
	"<!-- a comment - with -- dashes -->" +
	"<?pi a ? b ?>" +
	"<table:table table:name=\"a > b 'quoted'\" >" +
	`<table:table xmlns:t2="${OdfNs.table}" t2:name='second "one"'/>` +
	"plain text &amp; more text" +
	"<![CDATA[ <not a tag> ]] ] ]]>" +
	"<office:annotation><text:p>kept <b>whole</b></text:p></office:annotation>" +
	"</table:table>" +
	"</office:spreadsheet>" +
	"</office:body>"

describe("the ODS scanner's carry", () => {
	it("reads the same events however content.xml is sliced", () => {
		const whole = events(CONTENT, CONTENT.length)

		expect(whole.length).toBeGreaterThan(8)
		expect(whole).toContain(`open ${E["table:table"]} true second "one"`)

		for (const chunk of [1, 2, 3, 4, 5, 7, 11, 13, 64]) expect(events(CONTENT, chunk)).toEqual(whole)
	})

	it("still refuses an unclosed comment, tag or CDATA section at the end", () => {
		for (const tail of ["<!-- open", "<table:table table:name='x", "<![CDATA[ open ]]", "<table:table"]) {
			expect(() => events(`<office:body>${tail}`, 3)).toThrow()
		}
	})

	it("opens a file holding long text runs in time linear in their length", async () => {
		const run = "x".repeat(48 * 1024 * 1024)
		const cell = `<table:table-row><table:table-cell office:value-type="string"><text:p>${run}</text:p></table:table-cell></table:table-row>`
		const bytes = odsBytes({ body: table("S", cell) })
		const started = cpuMs()
		const result = await openOds(bytesSource(bytes))
		const spent = cpuMs() - started

		if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

		// Re-scanning the carried run from its start on every 64 KB slice took seconds here.
		expect(spent).toBeLessThan(budget(1_500))
	}, 60_000)

	it("goes on through a long comment and a long tag without scanning them again", () => {
		// Carried markup is bounded at 4 MB.
		const comment = `<office:body><!--${"c-".repeat(1536 * 1024)} --></office:body>`
		const tag = `<office:body><table:table table:name="${"y".repeat(3 * 1024 * 1024)}"${" ".repeat(512 * 1024)}/></office:body>`
		const started = cpuMs()

		expect(events(comment, 4096)).toEqual([`open ${E["office:body"]} false -`, `close ${E["office:body"]}`])

		const opened = events(tag, 4096)

		expect(opened[1]?.startsWith(`open ${E["table:table"]} true yyy`)).toBe(true)
		expect(cpuMs() - started).toBeLessThan(budget(1_000))
	}, 60_000)
})
