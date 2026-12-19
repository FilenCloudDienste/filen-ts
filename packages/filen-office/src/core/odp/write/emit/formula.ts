import { FORMULA_MEDIA_TYPE, formulaContent, mathMarkup } from "../../../convert/text/odtMath"
import { bodyEquation, ommlMathTree, type MathRun } from "../../../presentation/math"
import { refused, type Refused, type ShapeNode } from "../../../presentation/model"
import { encodeUtf8 } from "../../../xml/index"
import type { OdpEmitContext, OdpStylesApi } from "../emit"
import { freeObjectPath } from "./chart"

// Equations in an ODP deck: Impress holds a formula as an object of its own (ODF 1.3 Part 3 §16, "Object N/" of
// type application/vnd.oasis.opendocument.formula, its content.xml a MathML math element), shown by a draw:frame. A
// text box whose text is one equation and nothing else is written as such a frame; equations in other text are their
// characters.

// a:rPr@sz's default (ECMA-376 Part 1 §21.1.2.3.9), in hundredths of a point: what an equation stating no size shows.
const DEFAULT_SIZE = 1800

// The equation a body holds alone: one paragraph, the equation and nothing else.
export function loneEquation(text: ShapeNode["text"]): MathRun | undefined {
	if (text === undefined || text.paragraphs.length !== 1) return undefined

	const at = bodyEquation(text)
	const runs = text.paragraphs[0]?.runs ?? []

	if (at === undefined || runs.some(run => run !== at.equation && (run.kind !== "r" || run.text !== ""))) return undefined

	return at.equation
}

// The equation of a new shape written as a formula object: a text box (not a placeholder) holding one equation alone.
export function formulaEquation(shape: ShapeNode): MathRun | undefined {
	return shape.kind === "sp" && shape.txBox === true && shape.ph === undefined ? loneEquation(shape.text) : undefined
}

// The formula object's MathML for `equation` at its size; undefined when it builds no MathML tree.
export function formulaMathml(equation: MathRun): string | undefined {
	const tree = ommlMathTree(equation.omml)

	return tree === undefined ? undefined : mathMarkup(tree, (equation.rPr.sz ?? DEFAULT_SIZE) / 100)
}

// The formula objects a save wrote, by MathML: the same equation written twice in a save is one object.
const written = new WeakMap<OdpStylesApi, Map<string, string>>()

// A new formula object holding `mathml` (its directory's manifest entry says it is a formula, Part 2 §4.3): its path.
export function addFormulaObject(styles: OdpStylesApi, context: OdpEmitContext, mathml: string): string | Refused {
	let held = written.get(styles)

	if (held === undefined) {
		held = new Map()
		written.set(styles, held)
	}

	const known = held.get(mathml)

	if (known !== undefined) return known

	const path = freeObjectPath(styles, context)

	if (path === undefined) return refused("tooLarge", "no free object name")

	styles.addEntry(`${path}/`, new Uint8Array(0), FORMULA_MEDIA_TYPE)
	styles.addEntry(`${path}/content.xml`, encodeUtf8(formulaContent(mathml)), "text/xml")
	held.set(mathml, path)

	return path
}

// The object a formula frame's equation is written to: a new one (never the file's, which another frame may show),
// or undefined when `pristine` (the shape as its file holds it) has an equation that writes the same MathML (its
// object kept as it is).
export function formulaObject(
	styles: OdpStylesApi,
	context: OdpEmitContext,
	equation: MathRun,
	pristine: ShapeNode | undefined
): string | Refused | undefined {
	const mathml = formulaMathml(equation)

	if (mathml === undefined) return refused("unsupported", "an equation without math")

	const before = pristine === undefined ? undefined : loneEquation(pristine.text)

	if (before !== undefined && formulaMathml(before) === mathml) return undefined

	return addFormulaObject(styles, context, mathml)
}
