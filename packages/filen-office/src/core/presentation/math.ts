import { mathText } from "../docx/pdf/math"
import { ommlToMathTree, type MathElement } from "../math/index"
import { MAX_LATEX_LENGTH, latexToOmml, type LatexError } from "../math/latex"
import { OMML_NAMESPACE } from "../math/ommlWriter"
import { firstRunProperties, ommlStringTree, treeXml, withRunProperties, type XChild, type XElement } from "../math/ommlTrack"
import { ommlToLatex } from "../math/toLatex"
import { NS_W } from "../odt/wml"
import { encodeUtf8, parseXml, type XmlDocument } from "../xml/index"
import type { Run, RunProps, TextBody } from "./model"
import { standaloneRunProps, standaloneRunPropsXml } from "./render/markup"

// Equations in slide text (a14:m around an m:oMath or m:oMathPara, ECMA-376 Part 1 §22.1): the form the model holds
// an equation's XML in, its MathML tree for layout, its LaTeX for editing, and a new or edited equation typed as
// LaTeX. PowerPoint gives every math run DrawingML run properties (a:rPr in m:r, where Word has w:rPr); an edited
// equation keeps those of the one it replaces.

export const A14_NAMESPACE = "http://schemas.microsoft.com/office/drawing/2010/main"

export type MathRun = Extract<Run, { readonly kind: "math" }>

function isElement(child: XChild | undefined): child is XElement {
	return typeof child === "object"
}

// The equation `omml` (its XML as the model holds it, `tree` that XML read when the caller has it) as text: its tokens
// in reading order, fractions, scripts and radicals written linearly; what find and the outline see, and what a
// consumer without Office Math shows. Its m:t characters when it builds no MathML tree.
export function equationText(omml: string, tree?: XElement): string {
	const math = ommlMathTree(omml)

	if (math !== undefined) return mathText(math)

	const read = tree ?? ommlStringTree(omml)

	return read === undefined ? "" : ommlText(read)
}

// An equation's `text` without the white space, parentheses and row marks that set it out: the same for an equation read
// back from a form that holds its layout otherwise (MathML has an equation array only as a matrix). Of the two bars over
// a base, the accent's and the overline's, it has one.
export function equationCharacters(text: string): string {
	return text.replace(/[\s();]+/gu, "").replaceAll("\u00af", "\u203e")
}

function ommlText(tree: XElement): string {
	let out = ""
	const stack: XChild[] = [tree]

	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		if (!isElement(next)) continue

		if (next.name === "m:t") {
			for (const child of next.children) if (!isElement(child)) out += child

			continue
		}

		for (let k = next.children.length - 1; k >= 0; k--) {
			const child = next.children[k]

			if (child !== undefined) stack.push(child)
		}
	}

	return out
}

// An equation's XML as the model holds it: as ommlTree writes the element (math and other prefixes as it names
// them, namespaces other than math declared on the root), so a written equation reads back as the same string.
export function canonicalOmml(omml: string): string | undefined {
	const tree = ommlStringTree(omml)

	return tree === undefined || (tree.name !== "m:oMath" && tree.name !== "m:oMathPara") ? undefined : treeXml(tree)
}

// The equation's XML standing alone: its m: prefix declared on its root, and w: when it uses WordprocessingML (run
// properties Word writes), which the model's form leaves undeclared. A prefix the root already binds (ommlTree puts a
// descendant's binding of another namespace there) is not declared a second time.
export function declaredOmml(omml: string): string {
	const start = /^<m:oMath(?:Para)?(?:\s[^>]*)?>/u.exec(omml)?.[0] ?? ""
	const bound = (prefix: string): boolean => new RegExp(`\\sxmlns:${prefix}\\s*=`, "u").test(start)
	const math = bound("m") ? "" : ` xmlns:m="${OMML_NAMESPACE}"`
	const word = !bound("w") && /[<\s]w:/u.test(omml) ? ` xmlns:w="${NS_W}"` : ""

	return omml.replace(/^<m:oMath(?:Para)?/u, tag => `${tag}${math}${word}`)
}

// An equation on a line of its own (m:oMathPara), not inside its line's text.
export function isDisplayOmml(omml: string): boolean {
	return omml.startsWith("<m:oMathPara")
}

interface ParsedOmml {
	readonly document: XmlDocument
	readonly node: number
}

function parseOmml(omml: string): ParsedOmml | undefined {
	try {
		const document = parseXml(encodeUtf8(`<math xmlns:m="${OMML_NAMESPACE}">${omml}</math>`))
		const node = document.firstChildElement(document.documentElement())

		return node < 0 ? undefined : { document, node }
	} catch {
		return undefined
	}
}

function mathTreeOf(omml: string): MathElement | undefined {
	const parsed = parseOmml(omml)

	try {
		return parsed === undefined ? undefined : ommlToMathTree(parsed.document, parsed.node)
	} catch {
		return undefined
	}
}

// Trees of the equations laid out lately, by XML: a slide is laid out again on every edit, its equations unchanged.
const TREES = new Map<string, MathElement | null>()
const MAX_TREES = 64

// The MathML tree an equation is laid out and painted from; undefined when it has none.
export function ommlMathTree(omml: string): MathElement | undefined {
	const cached = TREES.get(omml)

	if (cached !== undefined) {
		TREES.delete(omml)
		TREES.set(omml, cached)

		return cached ?? undefined
	}

	const tree = mathTreeOf(omml) ?? null

	if (TREES.size >= MAX_TREES) {
		const oldest = TREES.keys().next()

		if (oldest.done !== true) TREES.delete(oldest.value)
	}

	TREES.set(omml, tree)

	return tree ?? undefined
}

export interface EquationLatex {
	readonly latex: string
	// Editing it as LaTeX loses what the equation has beyond the subset LaTeX is read in.
	readonly lossy: boolean
	readonly display: boolean
}

// An equation as LaTeX, to edit it as text.
export function ommlLatex(omml: string): EquationLatex {
	const display = isDisplayOmml(omml)
	const parsed = parseOmml(omml)

	try {
		const read = parsed === undefined ? undefined : ommlToLatex(parsed.document, parsed.node)

		// LaTeX longer than an edit may give is no LaTeX to edit it as.
		if (read !== undefined && read.latex.length <= MAX_LATEX_LENGTH) return { latex: read.latex, lossy: read.lossy, display }
	} catch {
		// Unreadable: edited anew.
	}

	return { latex: "", lossy: true, display }
}

// The DrawingML run properties of an equation's first math run that has them (m:r's a:rPr).
function drawingRunProperties(root: XElement): XElement | undefined {
	return firstRunProperties(root, name => name.endsWith(":rPr") && name !== "m:rPr")
}

// The start tags of the DrawingML run properties in an equation's XML as the model holds it (attribute values quoted with
// "), wherever they stand (m:r, m:ctrlPr): not Word's (w:rPr) nor math's own (m:rPr).
const DRAWING_RUN_PROPERTIES = /<(?!m:|w:)[\w.-]+:rPr(?=[\s/>])(?:[^>"]|"[^"]*")*/gu

// `omml` with every DrawingML font size it states (a:rPr sz, hundredths of a point) as `size` gives it; the same string
// when it states none.
export function mapEquationSizes(omml: string, size: (value: number) => number): string {
	return omml.replace(DRAWING_RUN_PROPERTIES, tag =>
		tag.replace(/(\ssz=")(\d+)"/u, (_, open: string, value: string) => `${open}${String(size(Number(value)))}"`)
	)
}

export type EquationRead = { readonly ok: true; readonly run: MathRun } | { readonly ok: false; readonly error: LatexError | null }

// `latex` as an equation run (on a line of its own when `display`). `replacing`: the equation it replaces, whose run
// properties (size, colour, font) it keeps. Empty input is no equation and no error.
export function latexEquation(latex: string, display: boolean, replacing?: MathRun): EquationRead {
	const written = latexToOmml(latex, display)

	if (!written.ok) return { ok: false, error: written.error.code === "empty" ? null : written.error }

	const tree = ommlStringTree(written.omml)

	if (tree === undefined) return { ok: false, error: null }

	const before = replacing === undefined ? undefined : ommlStringTree(replacing.omml)
	const rPr = before === undefined ? undefined : drawingRunProperties(before)

	// An equation without run properties of its own (one read from ODF MathML) keeps the run's.
	if (before === undefined || rPr === undefined || replacing === undefined) return equationRun(tree, undefined, replacing?.rPr ?? {})

	return equationRun(tree, { rPr, declarations: before.attrs.filter(([name]) => name.startsWith("xmlns:")) }, replacing.rPr)
}

interface OwnRunProperties {
	readonly rPr: XElement
	// The root's namespace declarations the element's prefixes need.
	readonly declarations: readonly (readonly [string, string])[]
}

function equationRun(tree: XElement, own: OwnRunProperties | undefined, rPr: RunProps): EquationRead {
	let given = tree

	if (own !== undefined) {
		const formatted = withRunProperties(tree, own.rPr)

		given = { name: formatted.name, attrs: [...own.declarations, ...formatted.attrs], children: formatted.children }
	}

	const omml = canonicalOmml(treeXml(given))

	return omml === undefined ? { ok: false, error: null } : { ok: true, run: { kind: "math", omml, text: equationText(omml), rPr } }
}

// A new equation `run` given the run properties where it is typed (`caret`), as PowerPoint formats a new equation:
// every math run takes them as its a:rPr, the run's model properties with them. An equation whose runs have their own
// is kept as it is.
export function withCaretRunProperties(run: MathRun, caret: RunProps): MathRun {
	const props = standaloneRunProps(caret)
	const tree = Object.keys(props).length === 0 ? undefined : ommlStringTree(run.omml)

	if (tree === undefined || drawingRunProperties(tree) !== undefined) return run

	const holder = ommlStringTree(`<m:oMath><m:r>${standaloneRunPropsXml(props)}</m:r></m:oMath>`)
	const rPr = holder === undefined ? undefined : drawingRunProperties(holder)

	if (holder === undefined || rPr === undefined) return run

	const declarations = holder.attrs.filter(([name]) => name.startsWith("xmlns:"))
	const read = equationRun(tree, { rPr, declarations }, props)

	return read.ok ? read.run : run
}

// The MathML tree `latex` paints as once inserted (a preview while it is typed); null when it has none.
export function latexMathTree(latex: string, display: boolean): { readonly tree: MathElement | null; readonly error: LatexError | null } {
	const read = latexEquation(latex, display)

	return read.ok ? { tree: ommlMathTree(read.run.omml) ?? null, error: null } : { tree: null, error: read.error }
}

export interface BodyEquation {
	readonly paragraph: number
	readonly run: number
	readonly equation: MathRun
}

// The one equation a body holds (what a shape selected whole edits); undefined with none or several.
export function bodyEquation(body: TextBody): BodyEquation | undefined {
	let found: BodyEquation | undefined

	for (let paragraph = 0; paragraph < body.paragraphs.length; paragraph++) {
		const runs = body.paragraphs[paragraph]?.runs ?? []

		for (let run = 0; run < runs.length; run++) {
			const equation = runs[run]

			if (equation?.kind !== "math") continue
			if (found !== undefined) return undefined

			found = { paragraph, run, equation }
		}
	}

	return found
}

// `body` with the equation at `at` replaced by `equation`.
export function withEquation(body: TextBody, at: BodyEquation, equation: MathRun): TextBody {
	return {
		...body,
		paragraphs: body.paragraphs.map((paragraph, index) =>
			index === at.paragraph ? { ...paragraph, runs: paragraph.runs.map((run, k) => (k === at.run ? equation : run)) } : paragraph
		)
	}
}
