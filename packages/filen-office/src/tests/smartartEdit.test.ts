import { describe, expect, it } from "vitest"
import { matcherOf } from "../core/presentation/edit/find"
import { parseDataModel } from "../core/smartart/data"
import {
	DATA_MODEL_EXT_URI,
	definitionIds,
	detachedDrawingRelId,
	diagramFindTexts,
	diagramOutline,
	editDiagramData,
	newDiagramData,
	withDrawingReference,
	type DiagramEdit,
	type DiagramOutlineNode
} from "../core/smartart/edit"
import { decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../core/xml/index"
import { data } from "./smartartFixtures"

// Editing a diagram's data model: node text, structure, find and replace, definitions; every edit keeps the bytes it
// does not touch and leaves a tree parseDataModel reads.

function doc(markup: string): XmlDocument {
	return parseXml(encodeUtf8(markup))
}

function edited(document: XmlDocument, edit: DiagramEdit): XmlDocument {
	const result = editDiagramData(document, edit)

	if (result.kind !== "edited") throw new Error(`not edited: ${JSON.stringify(result)}`)

	return parseXml(result.bytes)
}

function outline(document: XmlDocument): string[] {
	const nodes = diagramOutline(document) as readonly DiagramOutlineNode[]

	return nodes.map(node => `${"-".repeat(node.level)}${node.text}`)
}

const FLAT = doc(
	data([
		{ id: "a", text: "Alpha" },
		{ id: "b", text: "Beta" },
		{ id: "c", text: "Gamma" }
	])
)

const TREE = doc(
	data([
		{ id: "a", text: "A" },
		{ id: "a1", text: "A1", parent: "a" },
		{ id: "a2", text: "A2", parent: "a" },
		{ id: "a3", text: "A3", parent: "a" },
		{ id: "b", text: "B" }
	])
)

describe("SmartArt data edits", () => {
	it("lists the outline depth first in srcOrd order", () => {
		expect(outline(TREE)).toEqual(["-A", "--A1", "--A2", "--A3", "-B"])
	})

	it("sets a node's text, a line per paragraph, keeping its run and paragraph properties", () => {
		const styled = doc(
			data([{ id: "a", text: "x" }]).replace(
				"<a:p><a:r><a:t>x</a:t></a:r></a:p>",
				'<a:p><a:pPr algn="l"/><a:r><a:rPr b="1" lang="de-DE"/><a:t>x</a:t></a:r></a:p>'
			)
		)
		const after = edited(styled, { kind: "setNodeText", node: "a", text: "one\ntwo" })
		const text = decodeUtf8(after.bytes)

		expect(parseDataModel(after).points.get("a")?.paragraphs).toEqual(["one", "two"])
		expect(text.match(/<a:rPr b="1" lang="de-DE"\/>/gu)).toHaveLength(2)
		expect(text.match(/<a:pPr algn="l"\/>/gu)).toHaveLength(2)
	})

	it("clears the placeholder flag of a node given text, keeping its sample text and the other points' flags", () => {
		const flagged = data(
			[
				{ id: "a", text: "", prSet: 'phldrT="[Text]" phldr="1"' },
				{ id: "b", prSet: 'phldrT="[Text]" phldr="1"' }
			],
			[],
			'phldr="1"'
		)
		const prSets = (document: XmlDocument): string[] => decodeUtf8(document.bytes).match(/<dgm:prSet [^>]*\/>/gu) ?? []
		const [root, a, b] = prSets(doc(flagged))
		const cleared = expect.stringMatching(/^<dgm:prSet phldrT="\[Text\]"\s*\/>$/u) as string

		expect(prSets(edited(doc(flagged), { kind: "setNodeText", node: "a", text: "Hello" }))).toEqual([root, cleared, b])
		// A node without a dgm:t.
		expect(prSets(edited(doc(flagged), { kind: "setNodeText", node: "b", text: "Hello" }))).toEqual([root, a, cleared])
		expect(prSets(edited(doc(flagged), { kind: "setNodeText", node: "a", text: "" }))).toEqual([root, a, b])
	})

	const BOLD = '<a:rPr b="1" sz="2400"/>'
	const RED = '<a:rPr lang="de-DE" sz="1200"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr>'
	const FIELD = '<a:fld id="{1}" type="slidenum"><a:rPr i="1"/><a:t>7</a:t></a:fld>'
	const run = (rPr: string, text: string): string => `<a:r>${rPr}<a:t>${text}</a:t></a:r>`
	const node = (paragraphs: string): XmlDocument =>
		doc(data([{ id: "a", text: "x" }]).replace("<a:p><a:r><a:t>x</a:t></a:r></a:p>", paragraphs))
	// The paragraphs of the node after its text is set to each of `texts` in turn.
	const retyped = (paragraphs: string, ...texts: string[]): string => {
		let current = node(paragraphs)

		for (const text of texts) {
			current = edited(current, { kind: "setNodeText", node: "a", text })
			expect(diagramFindTexts(current)).toEqual([text])
		}

		return /<a:bodyPr\/>(.*?)<\/dgm:t>/u.exec(decodeUtf8(current.bytes))?.[1] ?? ""
	}

	it("keeps the formatting of a node emptied and typed again", () => {
		const emptied = RED.replaceAll("a:rPr", "a:endParaRPr")

		expect(retyped(`<a:p>${run(RED, "Old")}</a:p>`, "")).toBe(`<a:p>${emptied}</a:p>`)
		expect(retyped(`<a:p>${run(RED, "Old")}</a:p>`, "", "New")).toBe(`<a:p>${run(RED, "New")}</a:p>`)
		expect(retyped(`<a:p>${run(BOLD, "Old")}</a:p>`, "", "New")).toBe(`<a:p>${run(BOLD, "New")}</a:p>`)
		expect(retyped("<a:p><a:r><a:t>Old</a:t></a:r></a:p>", "")).toBe('<a:p><a:endParaRPr lang="en-US"/></a:p>')
		// A line typed after a pause.
		expect(retyped(`<a:p>${run(BOLD, "one")}</a:p>`, "one\n", "one\ntwo")).toBe(
			`<a:p>${run(BOLD, "one")}</a:p><a:p>${run(BOLD, "two")}<a:endParaRPr b="1" sz="2400"/></a:p>`
		)
		// The line after a break.
		expect(retyped(`<a:p>${run(BOLD, "T")}<a:br/>${run(RED, "old")}</a:p>`, "T\n", "T\nnew")).toBe(
			`<a:p>${run(BOLD, "T")}<a:br/>${run(RED, "new")}${emptied}</a:p>`
		)
	})

	it("changes only the runs a retyped node's new text differs in", () => {
		const mixed = `<a:p><a:pPr algn="l"/>${run(BOLD, "Title")}<a:br/>${run(RED, "details hre")}<a:endParaRPr lang="fr-FR"/></a:p>`

		expect(retyped(mixed, "Title\ndetails here")).toBe(mixed.replace("hre", "here"))
		expect(retyped(mixed, "Titles\ndetails hre")).toBe(mixed.replace("Title", "Titles"))
		// Two sends in a row, and a first letter replaced: the run's own formatting, not the one before it.
		expect(retyped(mixed, "Title\nDetails hre", "Title\nDetails here")).toBe(mixed.replace("details hre", "Details here"))
		// Unchanged text keeps every byte.
		expect(retyped(mixed, "Title\ndetails hre")).toBe(mixed)
		// Across a run boundary, the runs between gone.
		expect(retyped(`<a:p>${run(BOLD, "ab")}${run(RED, "cd")}${run("", "ef")}</a:p>`, "aXf")).toBe(
			`<a:p>${run(BOLD, "aX")}${run("", "f")}</a:p>`
		)
		// Text typed at a boundary continues the run before it.
		expect(retyped(`<a:p>${run(BOLD, "ab")}${run(RED, "cd")}</a:p>`, "abXcd")).toBe(`<a:p>${run(BOLD, "abX")}${run(RED, "cd")}</a:p>`)
		expect(retyped(`<a:p>${run(BOLD, "ab")}${run(RED, "cd")}</a:p>`, "Xabcd")).toBe(`<a:p>${run(BOLD, "Xab")}${run(RED, "cd")}</a:p>`)
		expect(retyped(`<a:p>${run(BOLD, "a &amp; b")}${run(RED, "c")}</a:p>`, "a & <bc")).toBe(
			`<a:p>${run(BOLD, "a &amp; &lt;b")}${run(RED, "c")}</a:p>`
		)
	})

	it("leaves no part of a run cut out of a word retyped with the text before it", () => {
		const italic = '<a:rPr i="1"/>'
		const two = `<a:p>${run(BOLD, "Hello ")}${run(italic, "world")}</a:p>`

		expect(retyped(two, "Goodbye friend")).toBe(`<a:p>${run(BOLD, "Goodbye friend")}</a:p>`)
		expect(retyped(`<a:p>${run(BOLD, "Smart")}${run(italic, "Art")}</a:p>`, "Import")).toBe(`<a:p>${run(BOLD, "Import")}</a:p>`)
		// The words after it, and before it, keep theirs.
		expect(retyped(`<a:p>${run(BOLD, "Hello ")}${run(italic, "world wide")}</a:p>`, "Goodbye friend wide")).toBe(
			`<a:p>${run(BOLD, "Goodbye friend")}${run(italic, " wide")}</a:p>`
		)
		expect(retyped(`<a:p>${run(RED, "a ")}${run(BOLD, "brave ")}${run(italic, "world")}</a:p>`, "a sword")).toBe(
			`<a:p>${run(RED, "a ")}${run(BOLD, "sword")}</a:p>`
		)
		// A word corrected, and text only deleted, leave the runs after them.
		expect(retyped(two, "Jello world")).toBe(two.replace("Hello", "Jello"))
		expect(retyped(two, "Hellorld")).toBe(`<a:p>${run(BOLD, "Hello")}${run(italic, "rld")}</a:p>`)
	})

	it("keeps the formatting of a line emptied before a break", () => {
		const br = `<a:br>${BOLD}</a:br>`
		const titled = `<a:p>${run(BOLD, "Title")}${br}${run(RED, "details")}</a:p>`

		expect(retyped(titled, "\ndetails", "New\ndetails")).toBe(titled.replace("Title", "New"))
		expect(retyped(`<a:p>${run(RED, "a")}<a:br>${RED}</a:br>${run(BOLD, "b")}${br}${run(RED, "c")}</a:p>`, "a\n\nc", "a\nX\nc")).toBe(
			`<a:p>${run(RED, "a")}<a:br>${RED}</a:br>${run(BOLD, "X")}${br}${run(RED, "c")}</a:p>`
		)
	})

	it("gives a line typed after a paragraph that paragraph's formatting", () => {
		const head = `<a:p>${run(BOLD, "Head")}</a:p>`
		const sub = `<a:p><a:pPr lvl="1"/>${run(RED, "b")}</a:p>`

		expect(retyped(head + sub, "Head\nsub\nb")).toBe(`${head}<a:p>${run(BOLD, "sub")}</a:p>${sub}`)
		expect(retyped(head + sub, "Head\n\nb", "Head\nsub\nb")).toBe(
			`${head}<a:p>${run(BOLD, "sub")}<a:endParaRPr b="1" sz="2400"/></a:p>${sub}`
		)
		expect(retyped(`<a:p>${run(BOLD, "T")}<a:br/>${run(RED, "b")}</a:p>`, "T\nX\nb")).toBe(
			`<a:p>${run(BOLD, "T")}</a:p><a:p>${run(BOLD, "X")}<a:br/>${run(RED, "b")}</a:p>`
		)
	})

	it("deletes a whole run or line, not one like it cut out of the text after it", () => {
		const italic = '<a:rPr i="1"/>'
		const sub = (rPr: string, text: string): string => `<a:p><a:pPr lvl="1"/>${run(rPr, text)}</a:p>`
		const line = (rPr: string, text: string): string => `<a:p>${run(rPr, text)}</a:p>`

		expect(retyped(`<a:p>${run("", "the ")}${run(BOLD, "tall ")}${run("", "tree")}</a:p>`, "the tree")).toBe(
			`<a:p>${run("", "the ")}${run("", "tree")}</a:p>`
		)
		expect(retyped(`<a:p>${run("", "The ")}${run(BOLD, "best")}${run("", " boat")}</a:p>`, "The boat")).toBe(
			`<a:p>${run("", "The ")}${run("", "boat")}</a:p>`
		)
		expect(retyped(`<a:p>${run(BOLD, "Step one: ")}${run("", "Start here")}</a:p>`, "Start here")).toBe(line("", "Start here"))
		// A run between two alike goes before the text at the line's start does.
		expect(retyped(`<a:p>${run(BOLD, "b")}${run(italic, "ab")}${run(RED, "c")}</a:p>`, "bc")).toBe(
			`<a:p>${run(BOLD, "b")}${run(RED, "c")}</a:p>`
		)
		// The first line, one between two others, and one of a paragraph's lines.
		expect(retyped(line(BOLD, "Sales") + sub(RED, "Support"), "Support")).toBe(sub(RED, "Support"))
		expect(retyped(line("", "Head") + line(italic, "Step 1 plan") + sub(RED, "Step 2 do"), "Head\nStep 2 do")).toBe(
			line("", "Head") + sub(RED, "Step 2 do")
		)
		expect(retyped(`<a:p>${run(BOLD, "Sales")}<a:br/>${run(RED, "Support")}</a:p>`, "Support")).toBe(line(RED, "Support"))
		// Lines alike in their runs too.
		const step = (pPr: string, number: string): string => `<a:p>${pPr}${run(BOLD, "Step ")}${run(RED, number)}</a:p>`

		expect(retyped(step("", "1") + step('<a:pPr lvl="1"/>', "2"), "Step 2")).toBe(step('<a:pPr lvl="1"/>', "2"))
		// An empty line beside a paragraph's end leaves the paragraphs apart.
		expect(retyped(`<a:p>${run(BOLD, "a")}<a:br/></a:p>${sub(RED, "b")}`, "a\nb")).toBe(line(BOLD, "a") + sub(RED, "b"))
	})

	it("inserts a whole line before one that starts alike", () => {
		const labelled = `<a:p><a:pPr lvl="1"/>${run(BOLD, "Goal: ")}${run("", "grow sales")}</a:p>`
		const head = `<a:p>${run(RED, "Head")}</a:p>`

		expect(retyped(head + labelled, "Head\nGoal: grow team\nGoal: grow sales")).toBe(
			`${head}<a:p>${run(RED, "Goal: grow team")}</a:p>${labelled}`
		)
		expect(retyped(labelled, "Goal: grow team\nGoal: grow sales")).toBe(
			`<a:p><a:pPr lvl="1"/>${run(BOLD, "Goal: grow team")}</a:p>${labelled}`
		)
	})

	it("leaves the last line as it is when it is typed again after itself", () => {
		const head = `<a:p>${run(BOLD, "Head")}</a:p>`
		const goal = `<a:p><a:pPr lvl="1"/>${run(RED, "Goal")}</a:p>`
		const mixed = `<a:p>${run(BOLD, "Goal: ")}${run("", "grow")}</a:p>`

		expect(retyped(head + goal, "Head\nGoal\nGoal")).toBe(head + goal + goal)
		expect(retyped(head + goal, "Head\nGoal\nnew\nGoal")).toBe(`${head}${goal}<a:p><a:pPr lvl="1"/>${run(RED, "new")}</a:p>${goal}`)
		expect(retyped(mixed, "Goal: grow\nGoal: grow")).toBe(`${mixed}<a:p>${run("", "Goal: grow")}</a:p>`)
	})

	it("keeps an untouched field and makes one typed into a plain run", () => {
		const paragraph = `<a:p>${run(BOLD, "p ")}${FIELD}</a:p>`

		expect(retyped(paragraph, "page 7")).toBe(`<a:p>${run(BOLD, "page ")}${FIELD}</a:p>`)
		expect(retyped(paragraph, "p 7x")).toBe(`<a:p>${run(BOLD, "p ")}${FIELD}${run('<a:rPr i="1"/>', "x")}</a:p>`)
		expect(retyped(paragraph, "p 8")).toBe(`<a:p>${run(BOLD, "p ")}${run('<a:rPr i="1"/>', "8")}</a:p>`)
	})

	it("splits a paragraph at a line typed, and joins paragraphs and lines at a break deleted", () => {
		const one = `<a:p><a:pPr lvl="1"/>${run(BOLD, "ab")}${run(RED, "cd")}</a:p>`
		const two = `<a:p><a:pPr algn="r"/>${run(RED, "ef")}<a:endParaRPr lang="fr-FR"/></a:p>`

		expect(retyped(one + two, "abc\nd\nef")).toBe(
			`<a:p><a:pPr lvl="1"/>${run(BOLD, "ab")}${run(RED, "c")}</a:p><a:p><a:pPr lvl="1"/>${run(RED, "d")}</a:p>${two}`
		)
		expect(retyped(one + two, "abcdef")).toBe(
			`<a:p><a:pPr lvl="1"/>${run(BOLD, "ab")}${run(RED, "cd")}${run(RED, "ef")}<a:endParaRPr lang="fr-FR"/></a:p>`
		)
		// Whole paragraphs deleted leave the others as they are.
		expect(retyped(one + two, "ef")).toBe(two)
		expect(retyped(one + two, "abcd")).toBe(one)
		expect(retyped(`<a:p>${run(BOLD, "ab")}<a:br/>${run(RED, "cd")}</a:p>${two}`, "abcd\nef")).toBe(
			`<a:p>${run(BOLD, "ab")}${run(RED, "cd")}</a:p>${two}`
		)
		// Lines changed on both sides of a paragraph's end keep their own formatting.
		expect(retyped(one + two, "abcX\nYf")).toBe(
			`<a:p><a:pPr lvl="1"/>${run(BOLD, "ab")}${run(RED, "cX")}</a:p><a:p><a:pPr algn="r"/>${run(RED, "Yf")}<a:endParaRPr lang="fr-FR"/></a:p>`
		)
	})

	it("never cuts a surrogate pair between runs", () => {
		// U+1F600 to U+1F601 share their first unit, U+1F600 to U+1FA00 their second.
		const smile = `<a:p>${run(BOLD, "a\u{1F600}")}${run(RED, "b")}</a:p>`

		expect(retyped(smile, "a\u{1F601}b")).toBe(smile.replace("\u{1F600}", "\u{1F601}"))
		expect(retyped(smile, "a\u{1FA00}b")).toBe(smile.replace("\u{1F600}", "\u{1FA00}"))
		expect(retyped(`<a:p>${run(BOLD, "\u{1F600}")}${run(RED, "\u{1F601}c")}</a:p>`, "\u{1F601}c")).toBe(
			`<a:p>${run(RED, "\u{1F601}c")}</a:p>`
		)
		expect(retyped(`<a:p>${run(BOLD, "c\u{1F600}")}${run(RED, "\u{1FA00}")}</a:p>`, "c\u{1F600}")).toBe(
			`<a:p>${run(BOLD, "c\u{1F600}")}</a:p>`
		)
	})

	it("keeps namespaces a paragraph or run declares itself", () => {
		const uri = "http://schemas.openxmlformats.org/drawingml/2006/main"
		const local = `<q:p xmlns:q="${uri}"><q:r><q:rPr b="1"/><q:t>ab</q:t></q:r><q:r><q:t>c</q:t></q:r></q:p>`

		expect(retyped(local, "aXbc")).toBe(local.replace("ab", "aXb"))
	})

	it("adds nodes after, before, below and above, with transitions and unique ids", () => {
		let current = edited(TREE, { kind: "addNode", relativeTo: "a2", position: "after", text: "N1", id: "n1" })

		expect(outline(current)).toEqual(["-A", "--A1", "--A2", "--N1", "--A3", "-B"])

		current = edited(current, { kind: "addNode", relativeTo: "a", position: "before", text: "N2" })
		expect(outline(current)).toEqual(["-N2", "-A", "--A1", "--A2", "--N1", "--A3", "-B"])

		current = edited(current, { kind: "addNode", relativeTo: "b", position: "below", text: "N3" })
		expect(outline(current)).toEqual(["-N2", "-A", "--A1", "--A2", "--N1", "--A3", "-B", "--N3"])

		current = edited(current, { kind: "addNode", relativeTo: "a", position: "above", text: "N4" })
		expect(outline(current)).toEqual(["-N2", "-N4", "--A", "---A1", "---A2", "---N1", "---A3", "-B", "--N3"])

		const model = parseDataModel(current)
		const ids = [...model.points.keys()]

		expect(new Set(ids.map(id => id.toUpperCase())).size).toBe(ids.length)
		expect(model.points.get("n1")?.paragraphs).toEqual(["N1"])
		// Each new node hangs with its parent and sibling transitions.
		expect(model.points.get("n1")?.parent?.children.map(child => child.type)).toContain("parTrans")
	})

	it("adds under the doc point into an empty diagram", () => {
		const empty = doc(data([]))
		const after = editDiagramData(empty, { kind: "addNode", relativeTo: "doc", position: "below", text: "First" })

		expect(after.kind).toBe("edited")
		expect(outline(parseXml((after as { bytes: Uint8Array }).bytes))).toEqual(["-First"])
		expect(editDiagramData(empty, { kind: "addNode", relativeTo: "doc", position: "after" }).kind).toBe("refused")
	})

	it("removes a node, its children taking its place, with its transitions and presentation points", () => {
		const withPres = doc(
			data(
				[
					{ id: "a", text: "A" },
					{ id: "a1", text: "A1", parent: "a" },
					{ id: "b", text: "B" }
				],
				[
					{ id: "pa", prSet: 'presName="box" presAssocID="a" presStyleIdx="0" presStyleCnt="2"' },
					{ id: "pb", prSet: 'presName="box" presAssocID="b" presStyleIdx="1" presStyleCnt="2"' }
				]
			).replace("</dgm:cxnLst>", '<dgm:cxn modelId="x" type="presOf" srcId="a" destId="pa"/></dgm:cxnLst>')
		)
		const after = edited(withPres, { kind: "removeNode", node: "a" })
		const text = decodeUtf8(after.bytes)
		const model = parseDataModel(after)

		expect(outline(after)).toEqual(["-A1", "-B"])
		expect(model.points.has("ap")).toBe(false)
		expect(model.points.has("as")).toBe(false)
		expect(model.points.has("pa")).toBe(false)
		expect(text).not.toContain('destId="pa"')
		// The style counts left are the old layout's: dropped.
		expect(text).not.toContain("presStyleCnt")
		expect(model.points.has("pb")).toBe(true)
	})

	it("promotes a node, its following siblings becoming its children, and demotes under the previous sibling", () => {
		const promoted = edited(TREE, { kind: "promote", node: "a2" })

		expect(outline(promoted)).toEqual(["-A", "--A1", "-A2", "--A3", "-B"])

		const demoted = edited(promoted, { kind: "demote", node: "a2" })

		expect(outline(demoted)).toEqual(["-A", "--A1", "--A2", "---A3", "-B"])
		expect(editDiagramData(TREE, { kind: "promote", node: "a" }).kind).toBe("refused")
		expect(editDiagramData(TREE, { kind: "demote", node: "a1" }).kind).toBe("refused")
	})

	it("moves a node with its subtree among its siblings, refusing past either end", () => {
		const down = edited(TREE, { kind: "moveNode", node: "a", direction: "down" })

		expect(outline(down)).toEqual(["-B", "-A", "--A1", "--A2", "--A3"])
		expect(outline(edited(TREE, { kind: "moveNode", node: "a3", direction: "up" }))).toEqual(["-A", "--A1", "--A3", "--A2", "-B"])
		expect(editDiagramData(TREE, { kind: "moveNode", node: "a", direction: "up" }).kind).toBe("refused")
		expect(editDiagramData(TREE, { kind: "moveNode", node: "zz", direction: "up" })).toMatchObject({ reason: "notFound" })
	})

	it("refuses an unknown node, typed", () => {
		expect(editDiagramData(TREE, { kind: "setNodeText", node: "nope", text: "x" })).toMatchObject({
			kind: "refused",
			reason: "notFound"
		})
		expect(editDiagramData(TREE, { kind: "removeNode", node: "doc" })).toMatchObject({ kind: "refused" })
	})

	it("keeps every byte an edit does not touch", () => {
		const extra = data([{ id: "a", text: "A" }]).replace(
			"</dgm:ptLst>",
			'<dgm:pt modelId="u" type="pres"><dgm:prSet custT="1"/><x:y xmlns:x="urn:x"/></dgm:pt></dgm:ptLst>'
		)
		const after = decodeUtf8(edited(doc(extra), { kind: "setNodeText", node: "a", text: "B" }).bytes)

		expect(after).toContain('<dgm:pt modelId="u" type="pres"><dgm:prSet custT="1"/><x:y xmlns:x="urn:x"/></dgm:pt>')
	})
})

describe("SmartArt find and replace", () => {
	const matcher = (query: string, caseSensitive = false) =>
		matcherOf({ query, caseSensitive }) as NonNullable<ReturnType<typeof matcherOf>>

	it("searches the text points in data order, paragraphs joined by a line feed", () => {
		expect(diagramFindTexts(FLAT)).toEqual(["Alpha", "Beta", "Gamma"])
	})

	it("replaces every match, case-insensitively, counting them", () => {
		const result = editDiagramData(FLAT, { kind: "replace", matcher: matcher("a"), replacement: "4" })

		expect(result).toMatchObject({ kind: "edited", replaced: 5 })
		expect(diagramFindTexts(parseXml((result as { bytes: Uint8Array }).bytes))).toEqual(["4lph4", "Bet4", "G4mm4"])
	})

	it("replaces only the match named, refusing it stale once gone", () => {
		const one = edited(FLAT, { kind: "replace", matcher: matcher("a"), replacement: "_", match: [2, 4, 5] })

		expect(diagramFindTexts(one)).toEqual(["Alpha", "Beta", "Gamm_"])
		expect(editDiagramData(one, { kind: "replace", matcher: matcher("a"), replacement: "_", match: [2, 4, 5] })).toMatchObject({
			reason: "stale"
		})
	})

	it("replaces across runs of one paragraph with the first run's formatting, never across a field or a paragraph", () => {
		const runs = doc(
			data([{ id: "a", text: "x" }]).replace(
				"<a:p><a:r><a:t>x</a:t></a:r></a:p>",
				'<a:p><a:r><a:rPr b="1"/><a:t>He</a:t></a:r><a:r><a:rPr i="1"/><a:t>llo W</a:t></a:r><a:fld id="f" type="slidenum"><a:t>7</a:t></a:fld></a:p><a:p><a:r><a:t>orld</a:t></a:r></a:p>'
			)
		)

		const greeting = edited(runs, { kind: "replace", matcher: matcher("hello"), replacement: "Bye" })
		const text = decodeUtf8(greeting.bytes)

		expect(diagramFindTexts(greeting)).toEqual(["Bye W7\norld"])
		expect(text).toContain('<a:r><a:rPr b="1"/><a:t>Bye</a:t></a:r><a:r><a:rPr i="1"/><a:t> W</a:t></a:r>')
		expect(editDiagramData(runs, { kind: "replace", matcher: matcher("w7"), replacement: "-" }).kind).toBe("unchanged")
		expect(editDiagramData(runs, { kind: "replace", matcher: matcher("7\no"), replacement: "-" }).kind).toBe("unchanged")
	})

	it("drops the drawing cache on every edit", () => {
		const cached = doc(
			data([{ id: "a", text: "A" }]).replace(
				"</dgm:cxnLst>",
				`</dgm:cxnLst><dgm:extLst><a:ext uri="${DATA_MODEL_EXT_URI}"><dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rId9" minVer="x"/></a:ext></dgm:extLst>`
			)
		)

		const after = edited(cached, { kind: "setNodeText", node: "a", text: "B" })

		// Detached (nothing draws the stale cache), the relationship kept for the writer.
		expect(decodeUtf8(after.bytes)).toContain('relId=""')
		expect(detachedDrawingRelId(after)).toBe("rId9")
		expect(detachedDrawingRelId(edited(after, { kind: "setNodeText", node: "a", text: "C" }))).toBe("rId9")
		expect(decodeUtf8(withDrawingReference(after, "rId3"))).toMatch(/<a:ext [^>]*><dsp:dataModelExt [^>]*relId="rId3"/u)
		expect(decodeUtf8(withDrawingReference(after, undefined))).not.toContain("dataModelExt")
	})
})

describe("SmartArt definitions and new diagrams", () => {
	it("switches the layout: the doc point names it and the presentation points go", () => {
		const withPres = doc(data([{ id: "a", text: "A" }], [{ id: "pa", prSet: 'presName="box" presAssocID="a"' }], 'loTypeId="old"'))
		const after = edited(withPres, { kind: "setDefinition", which: "layout", uniqueId: "urn:new", category: "list" })
		const model = parseDataModel(after)

		expect(model.pres).toHaveLength(0)
		expect(decodeUtf8(after.bytes)).toContain('loTypeId="urn:new"')
		expect(decodeUtf8(after.bytes)).toContain('loCatId="list"')
		expect(outline(after)).toEqual(["-A"])
	})

	it("switches style and colours, keeping the presentation points", () => {
		const withPres = doc(data([{ id: "a", text: "A" }], [{ id: "pa", prSet: 'presName="box" presAssocID="a"' }]))
		const after = edited(edited(withPres, { kind: "setDefinition", which: "style", uniqueId: "urn:s" }), {
			kind: "setDefinition",
			which: "colors",
			uniqueId: "urn:c"
		})

		expect(parseDataModel(after).pres).toHaveLength(1)
		expect(decodeUtf8(after.bytes)).toContain('qsTypeId="urn:s"')
		expect(decodeUtf8(after.bytes)).toContain('csTypeId="urn:c"')
	})

	it("builds a new diagram from texts, leading tabs as levels", () => {
		const created = doc(newDiagramData(["One", "\tOne.1", "\t\tdeep", "Two"], { layout: { uniqueId: "urn:l", category: "list" } }))

		expect(outline(created)).toEqual(["-One", "--One.1", "---deep", "-Two"])
		expect(decodeUtf8(created.bytes)).toContain('loTypeId="urn:l"')
	})

	it("reads a definition's uniqueId and category", () => {
		expect(
			definitionIds(
				doc(
					'<x:layoutDef xmlns:x="http://schemas.openxmlformats.org/drawingml/2006/diagram" uniqueId="u"><x:catLst><x:cat type="list" pri="1"/></x:catLst></x:layoutDef>'
				)
			)
		).toEqual({ uniqueId: "u", category: "list" })
	})

	it("names the drawing written at save in the data part's extLst", () => {
		const text = decodeUtf8(withDrawingReference(FLAT, "rId7"))

		expect(text).toContain('relId="rId7"')
		expect(parseDataModel(parseXml(encodeUtf8(text))).points.size).toBe(parseDataModel(FLAT).points.size)
	})
})
