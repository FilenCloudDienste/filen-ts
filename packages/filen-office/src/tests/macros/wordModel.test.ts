import { describe, expect, it } from "vitest"
import { MACRO_WORD_INTRINSICS, type MacroWordSelection } from "../../core/macros/model/word"
import { FakeDocxHost, wordHarness } from "./fixtures/fakeDocxHost"

// The Word object model against an in-memory text projection that answers the bridge
// protocol.

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

// Debug.Print lines with paragraph marks shown as "|".
function lines(body: string, page = new FakeDocxHost(), selection?: MacroWordSelection): string[] {
	const { result, lines: out } = wordHarness(main(body), page).run(selection === undefined ? {} : { selection })

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.error?.number} ${result.error?.description} ${result.terminationMessage ?? ""}`)
	}

	return out.map(line => line.replaceAll("\r", "|"))
}

// Err.Number and Err.Description after statement under On Error Resume Next, and the run's refusals.
function errorOf(statement: string, page = new FakeDocxHost()): { number: number; description: string; refusals: string[] } {
	const h = wordHarness(main(`On Error Resume Next\n${statement}\nDebug.Print Err.Number\nDebug.Print Err.Description`), page)
	const { result, lines: out } = h.run()

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.terminationMessage ?? ""}`)
	}

	return { number: Number(out[0]), description: out[1] ?? "", refusals: result.refusals.map(r => `${r.kind}:${r.name}`) }
}

describe("word model: ranges", () => {
	it("reads Content, Range, Start, End and the default member", () => {
		expect(
			lines(
				[
					"Debug.Print ActiveDocument.Content.Text",
					"Debug.Print ActiveDocument.Range(0, 5).Text",
					"Debug.Print ActiveDocument.Range(6, 11)",
					"Debug.Print ActiveDocument.Content.Start; ActiveDocument.Content.End; ActiveDocument.Content.StoryLength",
					"Debug.Print ActiveDocument.Range(3, 1000).End; ActiveDocument.Range(8, 2).Start",
					"Debug.Print ActiveDocument.Range().Characters.Count",
					"Debug.Print ActiveDocument.Characters(1).Text; ActiveDocument.Characters.Last.Start"
				].join("\n")
			)
		).toEqual(["Hello world|Second paragraph|", "Hello", "world", " 0  29  29 ", " 29  2 ", " 29 ", "H 28 "])
	})

	it("refuses negative positions", () => {
		expect(errorOf("Set r = ActiveDocument.Range(-1, 3)").number).toBe(4608)
		expect(errorOf("ActiveDocument.Range(0, 1).Start = -2").number).toBe(4608)
	})

	it("sets Start, End, SetRange and Collapse", () => {
		expect(
			lines(
				[
					"Set r = ActiveDocument.Range(0, 5)",
					"r.End = 11: Debug.Print r.Text",
					"r.Start = 6: Debug.Print r.Text",
					"r.SetRange 0, 4: Debug.Print r.Text",
					"r.Collapse wdCollapseEnd: Debug.Print r.Start; r.End",
					"r.Start = 20: Debug.Print r.Start; r.End",
					"Set d = r.Duplicate: d.End = 25: Debug.Print r.End; d.End"
				].join("\n")
			)
		).toEqual(["Hello world", "world", "Hell", " 4  4 ", " 20  20 ", " 20  25 "])
	})

	it("writes Text, InsertBefore, InsertAfter and Delete, and the range follows its new text", () => {
		const page = new FakeDocxHost()

		expect(
			lines(
				[
					"Set r = ActiveDocument.Range(6, 11)",
					'r.Text = "there"',
					"Debug.Print r.Start; r.End; r.Text",
					'r.InsertBefore "out "',
					'r.InsertAfter "!"',
					"Debug.Print r.Text",
					"ActiveDocument.Range(0, 6).Delete",
					"Debug.Print r.Start; r.Text",
					"Set c = ActiveDocument.Range(0, 0)",
					"Debug.Print c.Delete; ActiveDocument.Range(0, 4).Text"
				].join("\n"),
				page
			)
		).toEqual([" 6  11 there", "out there!", " 0 out there!", " 1 ut t"])
		expect(page.paragraphs()).toEqual(["ut there!", "Second paragraph"])
	})

	it("never removes or passes the final paragraph mark", () => {
		const page = new FakeDocxHost()

		lines('ActiveDocument.Content.Text = "Only"\nActiveDocument.Content.InsertAfter " more"', page)

		expect(page.text).toBe("Only more\r")

		lines("ActiveDocument.Content.Delete", page)

		expect(page.text).toBe("\r")
	})

	it("keeps ranges live across edits elsewhere", () => {
		const page = new FakeDocxHost()

		expect(
			lines(
				[
					"Set a = ActiveDocument.Range(6, 11)",
					"Set p = ActiveDocument.Range(12, 18)",
					'ActiveDocument.Range(0, 0).InsertBefore "Big "',
					"Debug.Print a.Text; a.Start; p.Text",
					"ActiveDocument.Range(0, 4).Delete",
					"Debug.Print a.Text; a.Start",
					'a.Text = "planet"',
					"Debug.Print p.Text; p.Start",
					"Set c = ActiveDocument.Range(5, 5)",
					'ActiveDocument.Range(5, 5).InsertAfter "X"',
					"Debug.Print c.Start"
				].join("\n"),
				page
			)
		).toEqual(["world 10 Second", "world 6 ", "Second 13 ", " 6 "])
	})

	it("normalizes line feeds and refuses other control characters", () => {
		const page = new FakeDocxHost(["a"])

		lines('ActiveDocument.Range(1, 1).InsertAfter "b" & vbCrLf & "c" & vbLf & "d" & vbTab & "e" & vbVerticalTab', page)

		expect(page.text).toBe("ab\rc\rd\te\v\r")
		expect(errorOf('ActiveDocument.Range(0, 0).Text = "x" & Chr(7)').number).toBe(438)
	})

	it("reads a story longer than one read in pieces, and caches what it read", () => {
		const page = new FakeDocxHost(["x".repeat(1_500_000), "tail"])

		expect(
			lines(
				[
					"Debug.Print Len(ActiveDocument.Content.Text)",
					"Debug.Print ActiveDocument.Paragraphs.Count; ActiveDocument.Paragraphs(2).Range.Text",
					"Debug.Print ActiveDocument.Range(1499998, 1500003).Text"
				].join("\n"),
				page
			)
		).toEqual([" 1500006 ", " 2 tail|", "xx|ta"])
		expect(
			page.log.filter(call => call.op === "docx.read").every(call => call.op === "docx.read" && call.to - call.from <= 1_048_576)
		).toBe(true)
		expect(page.reads()).toBeLessThanOrEqual(6)
	})

	it("takes the story length from the page at run start, else reads it once", () => {
		const given = new FakeDocxHost()
		const h = wordHarness(main('ActiveDocument.Range(0, 0).InsertBefore "A"\nDebug.Print ActiveDocument.Content.End'), given)

		expect(h.run().lines).toEqual([" 30 "])
		expect(given.reads()).toBe(0)

		const unknown = new FakeDocxHost()

		expect(wordHarness(main("Debug.Print ActiveDocument.Content.End"), unknown).run({ storyLength: null }).lines).toEqual([" 29 "])
		expect(unknown.reads()).toBe(1)

		// A length the page gets wrong is caught by the first read.
		const wrong = wordHarness(main("Debug.Print ActiveDocument.Range(0, 5).Text"), new FakeDocxHost()).run({ storyLength: 10 })

		expect(wrong.result.termination).toBe("protocol")

		// Garbage is ignored.
		const garbage = new FakeDocxHost()

		expect(wordHarness(main("Debug.Print ActiveDocument.Content.End"), garbage).run({ storyLength: -3 }).lines).toEqual([" 29 "])
		expect(garbage.reads()).toBe(1)
	})

	it("caps the word list as it is built (error 7)", () => {
		// Punctuation: every character is a word of its own, so the bounds pass the cap with the least text held.
		const page = new FakeDocxHost([",".repeat(2_100_000)])

		expect(errorOf("x = ActiveDocument.Words.Count", page).number).toBe(7)
	})

	it("refuses a range kept from an earlier run", () => {
		const h = wordHarness(
			[
				"Dim kept As Object",
				"Sub First()\nSet kept = ActiveDocument.Range(0, 5)\nDebug.Print kept.Text\nEnd Sub",
				"Sub Second()\nOn Error Resume Next\nDebug.Print kept.Text\nDebug.Print Err.Number\nEnd Sub"
			].join("\n")
		)

		expect(h.run({ name: "First" }).lines).toEqual(["Hello"])

		const second = h.run({ name: "Second" })

		expect(second.result.outcome).toBe("done")
		expect(second.lines.at(-1)).toBe(" 1004 ")
	})
})

describe("word model: paragraphs, words and characters", () => {
	const three = (): FakeDocxHost => new FakeDocxHost(["One", "Two two", "Three"])

	it("counts, indexes and walks paragraphs", () => {
		expect(
			lines(
				[
					"Debug.Print ActiveDocument.Paragraphs.Count",
					"For Each p In ActiveDocument.Paragraphs: Debug.Print p.Range.Text: Next",
					"Debug.Print ActiveDocument.Paragraphs(2).Range.Text; ActiveDocument.Paragraphs.First.Range.Text; ActiveDocument.Paragraphs.Last.Range.Text",
					"Debug.Print ActiveDocument.Range(2, 6).Paragraphs.Count; ActiveDocument.Range(5, 5).Paragraphs(1).Range.Text",
					"Debug.Print ActiveDocument.Paragraphs(1).Next.Range.Text; ActiveDocument.Paragraphs(3).Previous.Range.Text",
					"Debug.Print ActiveDocument.Paragraphs(3).Next Is Nothing; ActiveDocument.Paragraphs(1).Previous Is Nothing"
				].join("\n"),
				three()
			)
		).toEqual([" 3 ", "One|", "Two two|", "Three|", "Two two|One|Three|", " 2 Two two|", "Two two|Two two|", "TrueTrue"])
		expect(errorOf("Set p = ActiveDocument.Paragraphs(4)", three()).number).toBe(5941)
	})

	it("adds paragraphs and patches the index without reading the story again", () => {
		const page = three()

		expect(
			lines(
				[
					"Debug.Print ActiveDocument.Paragraphs.Count",
					"For i = 1 To 50: ActiveDocument.Paragraphs.Add: Next",
					"Set p = ActiveDocument.Paragraphs.Add",
					'p.Range.InsertBefore "End"',
					"Debug.Print ActiveDocument.Paragraphs.Count; ActiveDocument.Paragraphs.Last.Range.Text",
					"Set q = ActiveDocument.Paragraphs.Add(ActiveDocument.Paragraphs(2).Range)",
					'q.Range.InsertBefore "New"',
					"Debug.Print ActiveDocument.Paragraphs(2).Range.Text; ActiveDocument.Paragraphs(3).Range.Text"
				].join("\n"),
				page
			)
		).toEqual([" 3 ", " 54 End|", "New|Two two|"])
		expect(page.paragraphs()).toHaveLength(55)
		expect(page.paragraphs().slice(0, 4)).toEqual(["One", "New", "Two two", "Three"])
		expect(page.paragraphs().at(-1)).toBe("End")
		// The length, then one pass to build the index, then reads of text the edits dropped.
		expect(page.reads()).toBeLessThanOrEqual(4)
	})

	it("edits paragraph after paragraph in time linear in the paragraph count", () => {
		const count = 4000
		const page = new FakeDocxHost(Array.from({ length: count }, (_, i) => `p${i}`))
		const h = wordHarness(
			main(
				[
					"c = ActiveDocument.Paragraphs.Count",
					'For i = 1 To c: ActiveDocument.Paragraphs(i).Range.InsertBefore "- ": Next',
					'For i = c To 1 Step -2: ActiveDocument.Paragraphs(i).Range.InsertAfter "!": Next',
					"Set r = ActiveDocument.Paragraphs(20).Range",
					'ActiveDocument.Range(r.Start, r.End - 1).Text = "y"',
					'ActiveDocument.Paragraphs(10).Range.Text = "x"',
					'ActiveDocument.Paragraphs(3).Range.InsertBefore "<"',
					"For Each p In ActiveDocument.Paragraphs",
					'    If p.Range.Start < 40 Then p.Range.InsertBefore "+"',
					"Next",
					"Debug.Print ActiveDocument.Paragraphs.Count; ActiveDocument.Paragraphs(c - 1).Range.Text; ActiveDocument.Paragraphs(19).Range.Text"
				].join("\n")
			),
			page
		)
		const { result, lines: out } = h.run()

		expect(result.outcome).toBe("done")

		// InsertAfter on a paragraph's range lands after its mark: at the start of the next paragraph.
		const expected = Array.from({ length: count }, (_, i) => `- p${i}`)

		for (let i = count - 1; i >= 0; i -= 2) {
			if (i + 1 < count) {
				expected[i + 1] = `!${expected[i + 1]}`
			} else {
				expected[i] = `${expected[i]}!`
			}
		}

		expected[19] = "y"
		expected.splice(9, 2, `x${expected[10]}`)
		expected[2] = `<${expected[2]}`

		let start = 0

		for (let i = 0; i < expected.length && start < 40; i++) {
			expected[i] = `+${expected[i]}`
			start += (expected[i] ?? "").length + 1
		}

		expect(page.paragraphs()).toEqual(expected)
		expect(out.map(line => line.replaceAll("\r", "|"))).toEqual([` ${count - 1} ${expected[count - 2]}|${expected[18]}|`])
		// Quadratic index upkeep would be 4000² = 16M steps for the first loop alone.
		expect(result.instructions).toBeLessThan(2_000_000)
	})

	it("keeps paragraphs live while a loop edits them", () => {
		const page = three()

		lines('For Each p In ActiveDocument.Paragraphs: p.Range.InsertBefore "- ": Next', page)

		expect(page.paragraphs()).toEqual(["- One", "- Two two", "- Three"])

		lines("For Each p In ActiveDocument.Paragraphs: p.Range.InsertParagraphAfter: Next", page)

		expect(page.paragraphs()).toEqual(["- One", "", "- Two two", "", "- Three", ""])
	})

	it("walks paragraphs a loop edits in time linear in the paragraph count", () => {
		const count = 8000
		const page = new FakeDocxHost(Array.from({ length: count }, (_, i) => `p${i}`))
		const h = wordHarness(main('For Each p In ActiveDocument.Paragraphs: p.Range.InsertBefore "- ": Next'), page)
		const { result } = h.run()

		expect(result.outcome).toBe("done")
		expect(page.paragraphs()).toEqual(Array.from({ length: count }, (_, i) => `- p${i}`))
		// Replaying every earlier edit for each paragraph would be count² / 2 = 32M steps.
		expect(result.instructions).toBeLessThan(4_000_000)
	})

	it("keeps paragraphs exact while a loop edits paragraphs it has not reached", () => {
		const page = new FakeDocxHost(["a", "b", "c", "d", "e", "f", "g"])

		// Each paragraph must be the whole paragraph the document has there now. The loop joins the fifth and sixth.
		expect(
			lines(
				[
					"Dim r(1 To 7)",
					"For i = 1 To 7: Set r(i) = ActiveDocument.Paragraphs(i).Range: Next",
					"i = 0",
					"For Each p In ActiveDocument.Paragraphs",
					"    i = i + 1",
					'    If i = 1 Then ActiveDocument.Paragraphs(3).Range.InsertBefore "xx"',
					'    If i = 2 Then ActiveDocument.Range(r(5).Start + 1, r(6).Start + 1).Text = "E"',
					'    If i = 3 Then ActiveDocument.Range(r(7).Start + 1, r(7).Start + 1).InsertBefore "z"',
					'    p.Range.InsertAfter "!"',
					'    If i = 4 Then p.Range.Text = "D" & vbCr',
					"    k = i: If i > 5 Then k = i - 1",
					"    Debug.Print p.Range.Text; p.Range.IsEqual(ActiveDocument.Paragraphs(k).Range)",
					"Next"
				].join("\n"),
				page
			)
		).toEqual(["a|True", "!b|True", "!xxc|True", "D|True", "!eE|True", "!eE|True", "!!gz!|True"])
		expect(page.paragraphs()).toEqual(["a", "!b", "!xxc", "D", "!eE", "!!gz!"])
	})

	it("keeps text inserted at a paragraph's start in the paragraph", () => {
		const built = new FakeDocxHost(["Intro"])

		expect(
			lines(
				[
					"Set p = ActiveDocument.Content.Paragraphs.Add",
					'p.Range.Text = "x"',
					'p.Range.Text = "Heading 1"',
					"p.Range.Font.Bold = True",
					"p.Alignment = wdAlignParagraphCenter",
					"Debug.Print p.Range.Text; ActiveDocument.Paragraphs.Last.Range.IsEqual(p.Range)",
					"p.Range.InsertParagraphAfter",
					"Debug.Print p.Range.Text; p.Next.Range.Text"
				].join("\n"),
				built
			)
		).toEqual(["Heading 1|True", "Heading 1||"])
		expect(built.paragraphs()).toEqual(["Intro", "Heading 1", ""])
		expect(built.formats).toEqual([
			{ from: 6, to: 16, run: { bold: true } },
			{ from: 6, to: 16, paragraph: { alignment: "center" } }
		])

		const looped = new FakeDocxHost(["One", "Two"])

		lines('For Each p In ActiveDocument.Paragraphs: p.Range.InsertBefore "- ": p.Range.Font.Bold = True: Next', looped)

		expect(looped.formats).toEqual([
			{ from: 0, to: 6, run: { bold: true } },
			{ from: 6, to: 12, run: { bold: true } }
		])
	})

	it("keeps a paragraph through edits made by other objects at its start", () => {
		const page = new FakeDocxHost(["Intro"])

		expect(
			lines(
				[
					"Set p = ActiveDocument.Content.Paragraphs.Add",
					// Two edits through one held range, the paragraph not looked at in between.
					"Set r = p.Range",
					'r.Text = "Heading"',
					"r.InsertParagraphAfter",
					"Debug.Print p.Range.Text",
					"p.Alignment = wdAlignParagraphCenter",
					// Text at the start of the last paragraph through the document, then a paragraph after it.
					"Set q = ActiveDocument.Paragraphs.Last",
					'ActiveDocument.Content.InsertAfter "tail"',
					"ActiveDocument.Content.InsertParagraphAfter",
					"Debug.Print q.Range.Text",
					// Whole paragraphs put before it leave it as it is.
					'q.Range.InsertBefore "new" & vbCr',
					"ActiveDocument.Paragraphs.Add q.Range",
					"Debug.Print q.Range.Text"
				].join("\n"),
				page
			)
		).toEqual(["Heading|", "tail|", "tail|"])
		expect(page.formats).toEqual([{ from: 6, to: 14, paragraph: { alignment: "center" } }])
		expect(page.paragraphs()).toEqual(["Intro", "Heading", "new", "", "tail", ""])
	})

	it("splits words as Word does and walks characters", () => {
		const page = new FakeDocxHost(["Hello, world. It's  ok"])

		expect(
			lines(
				[
					"Debug.Print ActiveDocument.Words.Count",
					'For Each w In ActiveDocument.Words: Debug.Print "[" & w.Text & "]": Next',
					"Debug.Print ActiveDocument.Words(3).Text; ActiveDocument.Words.First.Text; ActiveDocument.Range(0, 5).Words.Count",
					"Set ws = ActiveDocument.Words",
					'ActiveDocument.Range(0, 0).InsertBefore "Oh "',
					"Debug.Print ws.Count; ws(1).Text",
					"n = 0: For Each c In ActiveDocument.Range(0, 3).Characters: n = n + 1: Debug.Print c.Text: Next"
				].join("\n"),
				page
			)
		).toEqual([" 7 ", "[Hello]", "[, ]", "[world]", "[. ]", "[It's  ]", "[ok]", "[|]", "worldHello 1 ", " 8 Oh ", "O", "h", " "])
	})

	it("takes a character of two code units whole", () => {
		const page = new FakeDocxHost(["a\u{1F600}b", "\u{1F680}"])

		expect(
			lines(
				[
					"Set all = ActiveDocument.Characters",
					"Debug.Print all.Count; ActiveDocument.Content.End",
					'For Each c In all: Debug.Print "[" & c.Text & "]";: Next: Debug.Print',
					's = "": For i = 1 To all.Count: s = s & all(i).Text: Next: Debug.Print s = ActiveDocument.Content.Text',
					"Debug.Print ActiveDocument.Paragraphs(2).Range.Characters.First.Text; ActiveDocument.Range(4, 7).Characters.Last.Text",
					// A range ending or starting inside one covers all of it.
					"Debug.Print ActiveDocument.Range(0, 2).Characters.Count; ActiveDocument.Range(0, 2).Characters.Last.Text; ActiveDocument.Range(2, 4).Characters(1).Text",
					// The characters follow the edits without another read.
					'ActiveDocument.Range(0, 0).InsertBefore "\u{1F680}z"',
					"Debug.Print all.Count; all(1).Text; all(4).Text",
					"all(4).Delete",
					"Debug.Print ActiveDocument.Range(0, 0).Delete; all.Count; ActiveDocument.Content.Text",
					"For i = all.Count To 1 Step -1: all(i).Delete: Next"
				].join("\n"),
				page
			)
		).toEqual([
			" 6  8 ",
			"[a][\u{1F600}][b][|][\u{1F680}][|]",
			"True",
			"\u{1F680}\u{1F680}",
			" 2 \u{1F600}\u{1F600}",
			" 8 \u{1F680}\u{1F600}",
			" 1  6 zab|\u{1F680}|"
		])
		expect(page.text).toBe("\r")
	})

	it("walks characters in time linear in the story, a character across two reads whole", () => {
		const count = 20_000
		const page = new FakeDocxHost(["x\u{1F600}y".repeat(count / 4)])
		const { result, lines: out } = wordHarness(
			main(
				[
					"n = ActiveDocument.Characters.Count",
					'For i = 1 To n: If ActiveDocument.Characters(i).Text = "y" Then k = k + 1',
					"Next",
					'For Each c In ActiveDocument.Characters: If c.Text = "y" Then k = k + 1',
					"Next",
					"Debug.Print n; k"
				].join("\n")
			),
			page
		).run()

		expect(result.outcome).toBe("done")
		expect(out).toEqual([` ${String((count / 4) * 3 + 1)}  ${String(count / 2)} `])
		expect(result.instructions).toBeLessThan(2_000_000)
		expect(page.reads()).toBeLessThanOrEqual(2)

		const split = new FakeDocxHost([`${"x".repeat(1_048_575)}\u{1F600}`])

		expect(lines("Debug.Print ActiveDocument.Characters.Count; ActiveDocument.Characters(1048576).Text", split)).toEqual([
			" 1048577 \u{1F600}"
		])
	})

	it("indexes the words of an unchanged story in time linear in the word count", () => {
		const count = 8000
		const page = new FakeDocxHost([Array.from({ length: count }, (_, i) => `w${String(i)}`).join(" ")])
		const h = wordHarness(
			[
				"Sub Main()",
				"For i = 1 To ActiveDocument.Words.Count",
				'    If ActiveDocument.Words(i).Text = "w9 " Then ActiveDocument.Words(i).Bold = True: n = n + ActiveDocument.Range(0, 5).Words.Count',
				"    n = n + ActiveDocument.Paragraphs(1).Range.Words.Count - ActiveDocument.Range(0, 5).Words.Count",
				"Next",
				"Debug.Print n",
				"End Sub",
				"Sub Edited()",
				"Debug.Print ActiveDocument.Words.Count; ActiveDocument.Words(1).Text",
				'ActiveDocument.Range(0, 0).InsertBefore "New "',
				"Debug.Print ActiveDocument.Words.Count; ActiveDocument.Words(1).Text; ActiveDocument.Range(0, 9).Words(2).Text",
				"End Sub"
			].join("\n"),
			page
		)
		const { result, lines: out } = h.run()

		expect(result.outcome).toBe("done")
		expect(out).toEqual([` ${String((count + 1) * (count + 1 - 2) + 2)} `])
		expect(page.formats).toEqual([{ from: 27, to: 30, run: { bold: true } }])
		// Splitting the story again for each access would be some 47k steps each time.
		expect(result.instructions).toBeLessThan(4_000_000)

		const held = h.vm.ledger.held

		// The list is the run's: neither an edit nor the next run reads an old one, and nothing stays held.
		page.text = "Other text\r"
		expect(h.run({ name: "Edited" }).lines).toEqual([" 3 Other ", " 4 New Other"])
		expect(h.vm.ledger.held).toBe(held)
	})
})

describe("word model: Find and Replace", () => {
	it("finds, redefines the range and continues after each match", () => {
		const page = new FakeDocxHost(["foo bar foo", "Foo"])

		expect(
			lines(
				[
					"Set r = ActiveDocument.Content",
					'With r.Find: .Text = "foo": n = 0: Do While .Execute: n = n + 1: Debug.Print r.Start; r.End: Loop: End With',
					"Debug.Print n; r.Find.Found",
					"Set r = ActiveDocument.Content",
					'Debug.Print r.Find.Execute(FindText:="foo", MatchCase:=True); r.Start',
					"Set r = ActiveDocument.Range(1, 11)",
					'Debug.Print r.Find.Execute(FindText:="foo", MatchWholeWord:=True); r.Start',
					"Set r = ActiveDocument.Range(0, 3)",
					'Debug.Print r.Find.Execute("bar"); r.Start; r.End'
				].join("\n"),
				page
			)
		).toEqual([" 0  3 ", " 8  11 ", " 12  15 ", " 3 False", "True 0 ", "True 8 ", "False 0  3 "])

		const finds = page.log.filter(call => call.op === "docx.find")

		expect(finds.every(call => call.op === "docx.find" && call.limit === 1)).toBe(true)
		expect(finds.some(call => call.op === "docx.find" && call.matchCase && call.text === "foo")).toBe(true)
		expect(finds.some(call => call.op === "docx.find" && call.wholeWord)).toBe(true)
	})

	it("replaces one match and the range becomes the replacement", () => {
		const page = new FakeDocxHost()

		expect(
			lines(
				[
					"Set r = ActiveDocument.Content",
					'Debug.Print r.Find.Execute(FindText:="world", ReplaceWith:="there", Replace:=wdReplaceOne)',
					"Debug.Print r.Text; r.Start; r.End"
				].join("\n"),
				page
			)
		).toEqual(["True", "there 6  11 "])
		expect(page.paragraphs()).toEqual(["Hello there", "Second paragraph"])
	})

	it("replaces all matches, with ^ codes and the found text", () => {
		const page = new FakeDocxHost(["a", "b", "c"])

		expect(
			lines(
				[
					"Set r = ActiveDocument.Content",
					'r.Find.Text = "^p": r.Find.Replacement.Text = "+"',
					"Debug.Print r.Find.Execute(Replace:=wdReplaceAll); r.End"
				].join("\n"),
				page
			)
		).toEqual(["True 6 "])
		expect(page.text).toBe("a+b+c\r")

		const words = new FakeDocxHost(["one two one", "one"])

		lines(
			[
				"Set r = ActiveDocument.Content",
				'With r.Find: .Text = "one": .Replacement.Text = "[^&]^t": .Execute Replace:=wdReplaceAll: End With',
				'Debug.Print ActiveDocument.Content.Find.Execute(FindText:="zzz", ReplaceWith:="x", Replace:=wdReplaceAll)'
			].join("\n"),
			words
		)

		expect(words.paragraphs()).toEqual(["[one]\t two [one]\t", "[one]\t"])
	})

	it("searches only inside a non-collapsed range, and wraps from the insertion point", () => {
		const page = new FakeDocxHost(["alpha beta", "gamma"])

		expect(
			lines(
				[
					"Set r = ActiveDocument.Range(6, 10)",
					'Debug.Print r.Find.Execute(FindText:="alpha")',
					'Selection.Find.Text = "alpha"',
					"Debug.Print Selection.Find.Execute; Selection.Start",
					"Selection.Collapse wdCollapseEnd",
					"Selection.Find.Wrap = wdFindContinue",
					"Debug.Print Selection.Find.Execute; Selection.Start; Selection.Text"
				].join("\n"),
				page,
				{ from: 8, to: 8 }
			)
		).toEqual(["False", "False 8 ", "True 0 alpha"])
	})

	it("replaces every match of the story with a wrapping ReplaceAll", () => {
		const recorded = (before: string, selection?: MacroWordSelection): string[] => {
			const page = new FakeDocxHost(["hello one hello two hello"])

			lines(
				[
					'With Selection.Find: .Text = "hello": .Replacement.Text = "bye": .Wrap = wdFindContinue: End With',
					before,
					"Debug.Print Selection.Find.Execute(Replace:=wdReplaceAll)"
				].join("\n"),
				page,
				selection
			)

			return page.paragraphs()
		}
		const all = ["bye one bye two bye"]

		// The caret inside a match.
		expect(recorded("", { from: 12, to: 12 })).toEqual(all)
		// After matches found, also past the wrap.
		expect(recorded("Selection.Find.Execute")).toEqual(all)
		expect(recorded("Selection.Find.Execute: Selection.Find.Execute")).toEqual(all)
		expect(recorded("Selection.Find.Execute: Selection.Find.Execute", { from: 18, to: 18 })).toEqual(all)

		// A range that a match redefined goes on over the story, as its single searches do.
		const content = new FakeDocxHost(["hello one hello two hello"])

		lines(
			[
				"With ActiveDocument.Content.Find",
				'.Text = "hello": .Replacement.Text = "bye": .Wrap = wdFindContinue: .Execute: .Execute Replace:=wdReplaceAll',
				"End With"
			].join("\n"),
			content
		)
		expect(content.paragraphs()).toEqual(all)

		// Text selected at the start does not limit it, nor does the span of a Range.
		for (const selection of [
			{ from: 0, to: 5 },
			{ from: 6, to: 9 },
			{ from: 10, to: 15 },
			{ from: 12, to: 22 }
		]) {
			expect(recorded("", selection)).toEqual(all)
		}

		const range = new FakeDocxHost(["hello one hello two hello"])

		lines(
			'ActiveDocument.Range(6, 9).Find.Execute FindText:="hello", Wrap:=wdFindContinue, ReplaceWith:="bye", Replace:=wdReplaceAll',
			range
		)
		expect(range.paragraphs()).toEqual(all)

		// Without Wrap, it stays inside the selection, or starts at the caret.
		for (const [selection, result] of [
			[{ from: 6, to: 16 }, "hello one bye two hello"],
			[{ from: 6, to: 9 }, "hello one hello two hello"],
			[{ from: 12, to: 12 }, "hello one hello two bye"]
		] as const) {
			const stop = new FakeDocxHost(["hello one hello two hello"])

			lines('Selection.Find.Execute FindText:="hello", Wrap:=wdFindStop, ReplaceWith:="bye", Replace:=wdReplaceAll', stop, selection)
			expect(stop.paragraphs()).toEqual([result])
		}
	})

	it("goes on past the selected text with Wrap, and stops at its end without", () => {
		const find = (text: string, wrap: string, selection: MacroWordSelection): string[] => {
			const loop = `Do While Selection.Find.Execute("${text}", Wrap:=${wrap}): Debug.Print Selection.Start: n = n + 1: If n > 9 Then Exit Do`

			return lines(`${loop}\nLoop`, new FakeDocxHost(["hello one hello two hello"]), selection)
		}

		// Inside the selection first, then after it, then up to its start.
		expect(find("hello", "wdFindContinue", { from: 6, to: 16 })).toEqual([" 10 ", " 20 ", " 0 "])
		expect(find("hello", "wdFindContinue", { from: 6, to: 9 })).toEqual([" 10 ", " 20 ", " 0 "])
		// Matches around the selection's end and its start.
		expect(find("two", "wdFindContinue", { from: 11, to: 17 })).toEqual([" 16 "])
		expect(find("one", "wdFindContinue", { from: 7, to: 15 })).toEqual([" 6 "])
		expect(find("hello", "wdFindContinue", { from: 0, to: 26 })).toEqual([" 0 ", " 10 ", " 20 "])

		expect(find("hello", "wdFindStop", { from: 6, to: 9 })).toEqual([])
		expect(find("two", "wdFindStop", { from: 11, to: 17 })).toEqual([])

		const page = new FakeDocxHost(["name here", "TITLE"])

		lines('Selection.Find.Execute "TITLE", Wrap:=wdFindContinue\nSelection.TypeText "Report"', page, { from: 0, to: 4 })
		expect(page.paragraphs()).toEqual(["name here", "Report"])
	})

	it("finds a match around the insertion point when it wraps, once", () => {
		const find =
			'Do While Selection.Find.Execute("hello", Wrap:=wdFindContinue): Debug.Print Selection.Start: n = n + 1: If n > 9 Then Exit Do'

		// The only match, then the second of two past the wrap.
		expect(
			lines(
				'Debug.Print Selection.Find.Execute("hello", Wrap:=wdFindContinue); Selection.Start',
				new FakeDocxHost(["say hello now"]),
				{ from: 6, to: 6 }
			)
		).toEqual(["True 4 "])
		expect(lines(`${find}\nLoop`, new FakeDocxHost(["hello one hello two hello"]), { from: 12, to: 12 })).toEqual([
			" 20 ",
			" 0 ",
			" 10 "
		])
		// One that starts at the insertion point is found before the wrap only.
		expect(lines(`${find}\nLoop`, new FakeDocxHost(["hello one hello"]), { from: 10, to: 10 })).toEqual([" 10 ", " 0 "])
	})

	it("searches the whole story for each text a wrapping search asks for", () => {
		const story = "bravo alpha caret here zulu yankee"
		const caret = { from: 14, to: 14 }
		const finds = (texts: readonly string[], selection: MacroWordSelection): string[] =>
			lines(
				texts
					.map(text => `Debug.Print Selection.Find.Execute("${text}", Wrap:=wdFindContinue); Selection.Start; Selection.Text`)
					.join("\n"),
				new FakeDocxHost([story]),
				selection
			)

		// The one before the caret, then the one after it; both after it, the later one first; each again after a wrap.
		expect(finds(["alpha", "zulu"], caret)).toEqual(["True 6 alpha", "True 23 zulu"])
		expect(finds(["yankee", "zulu", "bravo"], caret)).toEqual(["True 28 yankee", "True 23 zulu", "True 0 bravo"])
		expect(finds(["alpha", "zulu", "alpha", "zulu"], caret)).toEqual(["True 6 alpha", "True 23 zulu", "True 6 alpha", "True 23 zulu"])
		// Around and inside the last match.
		expect(finds(["alpha", "o alpha c"], caret)).toEqual(["True 6 alpha", "True 4 o alpha c"])
		expect(finds(["alpha", "lph"], caret)).toEqual(["True 6 alpha", "True 7 lph"])

		const formatted = new FakeDocxHost([story])
		const recorded = (text: string, format: string): string =>
			[
				"Selection.Find.ClearFormatting",
				`With Selection.Find: .Text = "${text}": .Forward = True: .Wrap = wdFindContinue: End With`,
				"Selection.Find.Execute",
				`Selection.Font.${format} = True`
			].join("\n")

		lines([recorded("alpha", "Bold"), recorded("zulu", "Italic")].join("\n"), formatted, caret)
		expect(formatted.formats).toMatchObject([
			{ from: 6, to: 11, run: { bold: true } },
			{ from: 23, to: 27, run: { italic: true } }
		])

		const replaced = new FakeDocxHost([story])
		const replaceOne = (text: string): string =>
			`Debug.Print Selection.Find.Execute(FindText:="${text}", ReplaceWith:="X", Replace:=wdReplaceOne, Wrap:=wdFindContinue)`

		expect(lines(["alpha", "zulu", "bravo"].map(replaceOne).join("\n"), replaced, caret)).toEqual(["True", "True", "True"])
		expect(replaced.paragraphs()).toEqual(["X X caret here X yankee"])

		// The same text with other options is another search too.
		expect(
			lines(
				[
					'Debug.Print Selection.Find.Execute("b", Wrap:=wdFindContinue); Selection.Start',
					'Debug.Print Selection.Find.Execute("b", MatchCase:=True, Wrap:=wdFindContinue); Selection.Start'
				].join("\n"),
				new FakeDocxHost(["B here b"]),
				{ from: 8, to: 8 }
			)
		).toEqual(["True 0 ", "True 7 "])
	})

	it("does not support wildcards, formatting, backward search, empty text or unknown ^ codes", () => {
		for (const statement of [
			'ActiveDocument.Content.Find.Execute FindText:="a*", MatchWildcards:=True',
			'ActiveDocument.Content.Find.Execute FindText:="a", Forward:=False',
			'ActiveDocument.Content.Find.Execute FindText:="a", Format:=True',
			'ActiveDocument.Content.Find.Execute FindText:=""',
			'ActiveDocument.Content.Find.Execute FindText:="^#"',
			'ActiveDocument.Content.Find.Execute FindText:="a", ReplaceWith:="^c", Replace:=wdReplaceAll',
			"ActiveDocument.Content.Find.Font.Bold = True"
		]) {
			const { number, description } = errorOf(statement)

			expect(number).toBe(438)
			expect(description).toContain("Not supported in Filen")
		}

		expect(errorOf('ActiveDocument.Content.Find.Text = String(256, "a")')).toMatchObject({
			number: 5854,
			description: "The string parameter is too long"
		})
		expect(errorOf('ActiveDocument.Content.Find.Replacement.Text = String(256, "a")').number).toBe(5854)
	})

	it("goes on past the original range after a match, as Word does, so a loop checks InRange", () => {
		const page = new FakeDocxHost(["x1 x2", "x3"])

		expect(
			lines(
				[
					"Set p = ActiveDocument.Paragraphs(1).Range",
					"Set r = ActiveDocument.Paragraphs(1).Range",
					'r.Find.Text = "x"',
					"Do While r.Find.Execute: Debug.Print r.Start; r.InRange(p): Loop",
					"Set r = ActiveDocument.Paragraphs(1).Range",
					'r.Find.Text = "x"',
					"Do While r.Find.Execute",
					"If Not r.InRange(p) Then Exit Do",
					"Debug.Print r.Start",
					"Loop",
					"Debug.Print p.IsEqual(ActiveDocument.Range(0, 6)); p.IsEqual(ActiveDocument.Range(0, 5))"
				].join("\n"),
				page
			)
		).toEqual([" 0 True", " 3 True", " 6 False", " 0 ", " 3 ", "TrueFalse"])
		expect(errorOf('x = ActiveDocument.Content.InRange("a")').number).toBe(13)
	})

	it("caps find results per run across ReplaceAll calls", () => {
		// Each ReplaceAll finds 600k matches, then its first replacement (the last match) is refused, so the second call
		// takes the run past 1M results.
		const page = new FakeDocxHost(["x".repeat(600_000)])

		page.protectedSpans.push([599_999, 600_000])

		const { result, lines: out } = wordHarness(
			main(
				[
					"On Error Resume Next",
					"For i = 1 To 2",
					'ActiveDocument.Content.Find.Execute FindText:="x", MatchCase:=True, ReplaceWith:="y", Replace:=wdReplaceAll',
					"Debug.Print Err.Number: Err.Clear",
					"Next"
				].join("\n")
			),
			page
		).run()

		expect(out).toEqual([" 1004 "])
		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("hostBudget")
	})

	it("releases a ReplaceAll's matches when a replacement raises", () => {
		// The last match is protected, so each first replacement is refused (1004); a ReplaceWith with a control
		// character raises 438 before anything is sent. Neither may leave the match list held.
		const page = new FakeDocxHost(["x".repeat(300_000)])
		const h = wordHarness(
			main(
				[
					"On Error Resume Next",
					'MsgBox "before"',
					"For i = 1 To 2",
					'ActiveDocument.Content.Find.Execute FindText:="x", MatchCase:=True, ReplaceWith:="y", Replace:=wdReplaceAll',
					"Debug.Print Err.Number: Err.Clear",
					"Next",
					'ActiveDocument.Content.Find.Execute FindText:="x", MatchCase:=True, ReplaceWith:="y" & Chr(7), Replace:=wdReplaceAll',
					"Debug.Print Err.Number: Err.Clear",
					'MsgBox "after"'
				].join("\n")
			),
			page
		)
		const answer = page.answer.bind(page)
		const held: number[] = []

		page.protectedSpans.push([299_999, 300_000])
		page.answer = message => {
			if (message.type === "call" && message.call.op === "dialog.msgbox") {
				held.push(h.vm.ledger.held)
			}

			return answer(message)
		}

		const { result, lines: out } = h.run()

		expect(result.outcome).toBe("done")
		expect(out).toEqual([" 1004 ", " 1004 ", " 438 "])
		expect(held).toHaveLength(2)
		expect(held[1]).toBe(held[0])
	})
})

describe("word model: formatting", () => {
	it("writes Font, ParagraphFormat and Style as docx.format patches", () => {
		const page = new FakeDocxHost()

		lines(
			[
				"With ActiveDocument.Range(0, 5).Font",
				'.Bold = True: .Italic = False: .Underline = wdUnderlineSingle: .Size = 12.3: .Name = "Arial": .Color = RGB(255, 0, 0)',
				"End With",
				"ActiveDocument.Range(6, 11).Bold = True",
				"ActiveDocument.Paragraphs(1).Alignment = wdAlignParagraphCenter",
				"ActiveDocument.Range(13, 13).ParagraphFormat.Alignment = wdAlignParagraphJustify",
				'ActiveDocument.Paragraphs(2).Style = "heading 1"',
				"ActiveDocument.Range(0, 1).Style = wdStyleTitle",
				"ActiveDocument.Range(3, 3).Font.Bold = True"
			].join("\n"),
			page
		)

		expect(page.formats).toEqual([
			{ from: 0, to: 5, run: { bold: true } },
			{ from: 0, to: 5, run: { italic: false } },
			{ from: 0, to: 5, run: { underline: true } },
			{ from: 0, to: 5, run: { size: 12.5 } },
			{ from: 0, to: 5, run: { font: "Arial" } },
			{ from: 0, to: 5, run: { color: 0xff0000 } },
			{ from: 6, to: 11, run: { bold: true } },
			{ from: 0, to: 12, paragraph: { alignment: "center" } },
			{ from: 13, to: 13, paragraph: { alignment: "justify" } },
			{ from: 12, to: 29, paragraph: { style: "heading 1" } },
			{ from: 0, to: 1, paragraph: { style: "title" } }
		])
	})

	it("refuses reads, toggles and values it cannot express", () => {
		expect(errorOf("x = ActiveDocument.Range(0, 5).Font.Bold").number).toBe(438)
		expect(errorOf("x = ActiveDocument.Paragraphs(1).Alignment").number).toBe(438)
		expect(errorOf("ActiveDocument.Range(0, 5).Font.Bold = wdToggle").number).toBe(438)
		expect(errorOf("ActiveDocument.Range(0, 5).Font.Underline = wdUnderlineDouble").number).toBe(438)
		expect(errorOf("ActiveDocument.Range(0, 5).Font.Color = wdColorAutomatic").number).toBe(438)
		expect(errorOf("ActiveDocument.Range(0, 5).Font.Size = 2000").number).toBe(4608)
		expect(errorOf("ActiveDocument.Range(0, 5).Font.Color = &H1000000").number).toBe(1004)
		expect(errorOf('ActiveDocument.Range(0, 5).Style = "Fancy"').number).toBe(5941)
		expect(errorOf("ActiveDocument.Paragraphs(1).Alignment = wdAlignParagraphDistribute").number).toBe(438)
	})
})

describe("word model: Selection", () => {
	it("starts at the editor's selection, reads it and types over it", () => {
		const page = new FakeDocxHost()

		expect(
			lines(
				[
					"Debug.Print Selection.Text; Selection.Start; Selection.End",
					'Selection.TypeText "there"',
					"Debug.Print Selection.Start; Selection.End; Selection.Range.Start",
					"Selection.TypeParagraph",
					'Selection.TypeText "Next"',
					"ActiveDocument.Range(0, 5).Select",
					"Debug.Print Selection.Text"
				].join("\n"),
				page,
				{ from: 6, to: 11 }
			)
		).toEqual(["world 6  11 ", " 11  11  11 ", "Hello"])
		expect(page.paragraphs()).toEqual(["Hello there", "Next", "Second paragraph"])
	})

	it("is the start of the story without a selection, and clamps one past the end", () => {
		expect(lines("Debug.Print Selection.Start; Selection.End")).toEqual([" 0  0 "])
		expect(lines("Debug.Print Selection.Start; Selection.End", new FakeDocxHost(), { from: 5, to: 500 })).toEqual([" 5  29 "])
	})
})

describe("word model: documents, application and refusals", () => {
	it("answers Document and Application members without identity", () => {
		const h = wordHarness(
			main(
				[
					'Debug.Print ActiveDocument.Name; "|"; ActiveDocument.FullName; "|"; ActiveDocument.Path; "|"',
					'Debug.Print Application.UserName; "|"; Application.Path; "|"; Application.Name',
					"Debug.Print Documents.Count; Documents(1).Name; TypeName(ActiveDocument)",
					'Application.StatusBar = "Working"'
				].join("\n")
			)
		)
		const { lines: out } = h.run({ init: { workbookName: "Report.docm" } })

		expect(out).toEqual(["Report.docm|Report.docm||", "||Microsoft Word", " 1 Report.docmDocument"])
		expect(h.page.statuses).toEqual(["Working"])
	})

	it("runs ThisDocument's code with Me as the document", () => {
		const h = wordHarness([{ name: "ThisDocument", kind: "document", source: main("Debug.Print Me.Range(0, 5).Text") }])

		expect(h.run().lines).toEqual(["Hello"])
	})

	it("refuses other documents, saving, links and identity", () => {
		expect(errorOf('Documents.Open "C:\\x.docx"')).toMatchObject({ number: 1004, refusals: ["documents:Documents.open"] })
		expect(errorOf("Documents.Add")).toMatchObject({ number: 1004 })
		expect(errorOf("ActiveDocument.Save")).toMatchObject({ number: 1004, refusals: ["lifecycle:Document.save"] })
		expect(errorOf("ActiveDocument.PrintOut").number).toBe(1004)
		expect(errorOf("ActiveDocument.VBProject.VBComponents.Count").number).toBe(1004)
		expect(errorOf("Set h = ActiveDocument.Content.Hyperlinks").number).toBe(1004)
		expect(errorOf("Application.Quit").number).toBe(1004)
	})

	it("refuses tables, fields and other stories as scope cuts", () => {
		for (const statement of [
			"x = ActiveDocument.Tables.Count",
			"x = ActiveDocument.Fields.Count",
			"x = ActiveDocument.Content.Footnotes.Count"
		]) {
			const { number, description } = errorOf(statement)

			expect(number).toBe(438)
			expect(description).toContain("Not supported in Filen")
		}
	})

	it("has no member for escape-attempt names", () => {
		for (const name of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
			expect(errorOf(`x = CallByName(ActiveDocument, "${name}", VbGet)`).number).toBe(438)
			expect(errorOf(`x = CallByName(ActiveDocument.Content, "${name}", VbGet)`).number).toBe(438)
		}
	})

	it("raises a protected write as 1004 at its statement and leaves the text", () => {
		const page = new FakeDocxHost()

		page.protectedSpans.push([0, 5])

		expect(errorOf('ActiveDocument.Range(0, 5).Text = "Bye"', page).number).toBe(1004)
		expect(errorOf("ActiveDocument.Range(1, 2).Font.Bold = True", page).number).toBe(1004)
		expect(page.paragraphs()).toEqual(["Hello world", "Second paragraph"])
		expect(page.formats).toEqual([])
	})

	it("ends the run when the page applies an edit differently from the model", () => {
		const page = new FakeDocxHost()

		page.drift = "?"

		const { result } = wordHarness(
			main('On Error Resume Next\nActiveDocument.Range(0, 0).Text = "A"\nDebug.Print ActiveDocument.Range(20, 25).Text'),
			page
		).run()

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("protocol")
	})

	it("ends the run on a find reply outside the search", () => {
		const page = new FakeDocxHost()
		const answer = page.answer.bind(page)

		page.answer = message => {
			const reply = answer(message)

			if (message.type === "call" && message.call.op === "docx.find" && reply.reply.outcome === "ok") {
				return { ...reply, reply: { outcome: "ok", result: { matches: Uint32Array.from([0, 99]), more: false } } }
			}

			return reply
		}

		const { result } = wordHarness(main('On Error Resume Next\nx = ActiveDocument.Content.Find.Execute("Hello")'), page).run()

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("protocol")
	})

	it("shows MsgBox through the page", () => {
		const page = new FakeDocxHost()

		expect(lines('Debug.Print MsgBox("Hi", vbOKCancel)', page)).toEqual([" 1 "])
		expect(page.dialogs).toHaveLength(1)
	})

	it("keeps DisplayAlerts as a WdAlertLevel", () => {
		expect(
			lines(
				[
					"Debug.Print Application.DisplayAlerts",
					"Application.DisplayAlerts = wdAlertsMessageBox: Debug.Print Application.DisplayAlerts",
					"Application.DisplayAlerts = False: Debug.Print Application.DisplayAlerts",
					"Application.DisplayAlerts = True: Debug.Print Application.DisplayAlerts",
					"Application.DisplayAlerts = wdAlertsNone: Debug.Print Application.DisplayAlerts"
				].join("\n")
			)
		).toEqual(["-1 ", "-2 ", " 0 ", "-1 ", " 0 "])
	})

	it("has Word's constants", () => {
		expect(MACRO_WORD_INTRINSICS.get("wdreplaceall")).toMatchObject({ value: 2 })
		expect(MACRO_WORD_INTRINSICS.get("wdalertsmessagebox")).toMatchObject({ value: -2 })
		expect(MACRO_WORD_INTRINSICS.get("wdstyleheading1")).toMatchObject({ value: -2 })
		expect(MACRO_WORD_INTRINSICS.get("vbcrlf")).toMatchObject({ value: "\r\n" })
	})
})

describe("word model: a Let of a member that returns a Range", () => {
	it("replaces the text of the Range", () => {
		for (const [statement, paragraphs] of [
			['ActiveDocument.Range(0, 3) = "x"', ["x", "two"]],
			['ActiveDocument.Paragraphs(1).Range = "x"', ["xtwo"]],
			['ActiveDocument.Words(1) = "x"', ["x", "two"]],
			['ActiveDocument.Words.Item(1) = "x"', ["x", "two"]],
			['ActiveDocument.Words.First = "x"', ["x", "two"]],
			['Set w = ActiveDocument.Words: w(1) = "x"', ["x", "two"]],
			['ActiveDocument.Range(0, 3).Words.Last = "x"', ["x", "two"]],
			['ActiveDocument.Range(0, 3).Characters(2) = "x"', ["oxe", "two"]],
			['ActiveDocument.Range(0, 3).Characters.Item(2) = "x"', ["oxe", "two"]],
			['ActiveDocument.Paragraphs(1).Range.Characters.First = "x"', ["xne", "two"]],
			['ActiveDocument.Range(0, 3).Characters.Last = "x"', ["onx", "two"]],
			['Set c = ActiveDocument.Characters: c(1) = "x"', ["xne", "two"]],
			['ActiveDocument.Range(0, 3).Duplicate = "x"', ["x", "two"]],
			['ActiveDocument.Range(0, 3).Select: Selection.Range = "x"', ["x", "two"]],
			['ActiveDocument.Range(0, 3).Select: Application.Selection = "x"', ["x", "two"]]
		] as const) {
			const page = new FakeDocxHost(["one", "two"])

			lines(statement, page)
			expect([statement, page.paragraphs()]).toEqual([statement, paragraphs])
		}
	})

	it("keeps Start and End numbers, and refuses Set and a Let of a method", () => {
		expect(lines("Set r = ActiveDocument.Range(0, 5): r.Start = 2: r.End = 4: Debug.Print r.Start; r.End")).toEqual([" 2  4 "])
		expect(errorOf("Set ActiveDocument.Paragraphs(1).Range = ActiveDocument.Content").number).toBe(438)

		const page = new FakeDocxHost()
		const text = page.text

		expect(errorOf('ActiveDocument.Range(0, 5).Delete = "x"', page).number).toBe(438)
		expect(page.text).toBe(text)
	})
})
