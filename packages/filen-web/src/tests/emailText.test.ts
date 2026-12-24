import { describe, expect, it } from "vitest"
import { emailText, htmlText } from "@/features/preview/lib/emailText"
import type { EmailMessage } from "@/features/preview/lib/emailReading"

// A message as plain text: headers, the body's text (HTML read as text, nothing that runs or styles), attachment names,
// bounded.

const MESSAGE: EmailMessage = {
	subject: "Numbers",
	from: "Anna <anna@example.com>",
	to: ["me@example.com", "Bob <bob@example.com>"],
	cc: [],
	addressesOmitted: 0,
	sender: null,
	replyTo: [],
	fromIdnDomain: null,
	date: "2026-11-16T09:14:00.000Z",
	html: null,
	htmlTooLarge: false,
	text: "Hello",
	textTruncated: false,
	attachments: [],
	partsSkipped: 0,
	hasSource: true
}

describe("htmlText", () => {
	it("reads text and line breaks, skipping scripts, styles, comments and the head", () => {
		expect(
			htmlText(
				"<html><head><title>T</title><style>p{}</style></head><body><!-- hidden --><p>One &lt;two&gt;&#33;</p><script>run()</script><div>Three&nbsp;four</div>Five<br>Six</body></html>",
				1000
			)
		).toBe("One <two>!\nThree four\nFive\nSix")
	})

	it("stops reading once it has enough, and leaves an unclosed skipped element's rest out", () => {
		expect(htmlText("<p>word</p>".repeat(100_000), 50).length).toBeLessThan(100)
		expect(htmlText("<p>a</p><script>never closed", 100)).toBe("a")
	})
})

describe("htmlText's references", () => {
	it("decodes every named and numeric reference, and never reads one as markup", () => {
		expect(htmlText("<p>It&rsquo;s here &ndash; Gr&uuml;&szlig;e &euro;5 &#252;</p>", 1000)).toBe(
			"It\u2019s here \u2013 Gr\u00fc\u00dfe \u20ac5 \u00fc"
		)
		expect(htmlText("<p>&lt;b&gt;x&lt;/b&gt; &amp;lt;</p>", 1000)).toBe("<b>x</b> &lt;")
	})

	it("drops zero-width padding, within one element and across several", () => {
		const padding = "&nbsp;&zwnj;&#8203;&zwj;&lrm;&rlm;&#8288;&#847;&#8199;&shy;&#65279;"

		expect(htmlText(`Hi${padding.repeat(150)}there`, 1000)).toBe("Hi there")
		expect(htmlText(`<div>${"<span>&zwnj;</span><span>&nbsp;</span>".repeat(150)}</div><p>Body</p>`, 1000)).toBe("Body")
		expect(htmlText(`Hi${"&zwnj;".repeat(150)}there`, 1000)).toBe("Hithere")
	})

	it("keeps a joiner inside a word or an emoji", () => {
		expect(htmlText("<p>\u0645\u06cc&zwnj;\u062e\u0648 \u{1f469}&zwj;\u{1f4bb}</p>", 1000)).toBe(
			"\u0645\u06cc\u200c\u062e\u0648 \u{1f469}\u200d\u{1f4bb}"
		)
		expect(htmlText("\u0645\u06cc<b>&zwnj;\u062e\u0648</b>", 1000)).toBe("\u0645\u06cc\u200c\u062e\u0648")
	})
})

describe("htmlText's limit", () => {
	// A table with `indent` before every tag, one item a row.
	const table = (rows: number, indent: string): string =>
		`${`${indent}<tr>${indent}<td>Item</td>${indent}</tr>`.repeat(rows)}${indent}<p>Total</p>`

	it("counts no white space that is not in the text", () => {
		for (const indent of [`\n${" ".repeat(200)}`, `\r\n${"\t".repeat(40)}\r\n`, "&zwnj;&nbsp;".repeat(100)]) {
			const read = htmlText(table(60, indent), 1000)

			expect(read.split(/\s+/u)).toEqual([...Array.from({ length: 60 }, () => "Item"), "Total"])
			expect(read).not.toMatch(/\r|\n{3}/u)
			expect(htmlText(table(600, indent), 1000).length).toBeGreaterThan(1000)
		}
	})

	it("counts inline data as what replaces it, also when tags divide it", () => {
		expect(htmlText(`<p>${"QUJD".repeat(1250)}</p><p>end</p>`, 1000)).toBe("[data]\nend")
		expect(htmlText(`<p>${"<b>QUJD</b>".repeat(1250)}</p><p>end</p>`, 1000)).toBe("[data]\nend")
	})
})

describe("htmlText's tags", () => {
	it("ends a tag at a > outside its quoted values, and keeps a bare < as text", () => {
		expect(htmlText('<img alt="a>b" src="data:image/png;base64,iVBORw0KGgo"><p title=\'x>y\'>shown</p>1 < 2', 1000)).toBe(
			"shown\n1 < 2"
		)
	})
})

describe("emailText", () => {
	it("leaves out inline data a body carries as text", () => {
		const base64 = "QUJD".repeat(40)

		expect(
			emailText({ ...MESSAGE, text: `see data:image/png;base64,iVBORw0KGgo and ${base64} end` }, 1000).endsWith(
				"\n\nsee [data] and [data] end"
			)
		).toBe(true)
	})

	it("reads past inline data millions of characters long", () => {
		const run = "A".repeat(8_000_000)

		expect(emailText({ ...MESSAGE, text: `Hi ${run}== end` }, 1000).endsWith("\n\nHi [data] end")).toBe(true)
		expect(emailText({ ...MESSAGE, text: null, html: `<p>Hi</p><p>${run}</p>end` }, 1000).endsWith("\n\nHi\n[data]\nend")).toBe(true)
	})

	it("is one past its limit whenever text was left out, inline data or not", () => {
		const base64 = "QUJD".repeat(750)
		const words = "word ".repeat(1000)

		expect(emailText({ ...MESSAGE, text: `${base64} ${words}` }, 4000)).toHaveLength(4001)
		expect(emailText({ ...MESSAGE, subject: base64, text: words }, 4000)).toHaveLength(4001)
		expect(emailText({ ...MESSAGE, text: null, html: `<p>${base64}</p>${"<p>\n          word</p>".repeat(1000)}` }, 4000)).toHaveLength(
			4001
		)
		expect(emailText({ ...MESSAGE, text: `${base64} the end` }, 1000).endsWith("\n\n[data] the end")).toBe(true)
	})

	it("gives the headers, the text body and the attachment names", () => {
		const attachment = {
			name: "report.pdf",
			mimeType: "application/pdf",
			size: 3,
			blob: new Blob(["pdf"]),
			contentId: null,
			imageType: null
		}

		expect(emailText({ ...MESSAGE, attachments: [attachment] }, 1000)).toBe(
			"From: Anna <anna@example.com>\nTo: me@example.com, Bob <bob@example.com>\nDate: 2026-11-16T09:14:00.000Z\nSubject: Numbers\nAttachments: report.pdf\n\nHello"
		)
	})

	it("reads the HTML's text when there is no text body, and is at most one past its limit", () => {
		expect(emailText({ ...MESSAGE, text: null, html: "<p>Only <b>HTML</b></p>" }, 1000).endsWith("\n\nOnly HTML")).toBe(true)
		expect(emailText({ ...MESSAGE, text: "z ".repeat(5000) }, 200)).toHaveLength(201)
	})

	it("keeps the headers to their share, lists cut and counted, so the body is always read", () => {
		const to = Array.from({ length: 200 }, (_, index) => `person${String(index)}@example.com`)
		const attachments = Array.from({ length: 1000 }, (_, index) => ({ name: `file-${String(index)}.pdf` }))
		const extract = emailText({ ...MESSAGE, to, addressesOmitted: 50, attachments, text: "the body" }, 4000)
		const [head = ""] = extract.split("\n\n")

		expect(head.length).toBeLessThanOrEqual(1000)
		expect(head).toMatch(/^To: person0@example.com, .* and \d+ more$/mu)
		expect(head).toMatch(/^Attachments: file-0.pdf, .* and \d+ more$/mu)
		expect(extract.endsWith("\n\nthe body")).toBe(true)
	})
})
