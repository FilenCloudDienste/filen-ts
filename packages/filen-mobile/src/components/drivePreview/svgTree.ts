import { type XmlAST } from "react-native-svg"
import { absoluteLength, viewBoxSize } from "@filen/shared/svgThumb"

// Checks on the element tree react-native-svg is about to draw. Its native draw pass follows references without
// a cycle check, on the main thread, where neither a catch nor an error boundary can stop it.

// Drawn elements, a reused one counted as often as it is drawn: far above any illustration, far below nested
// references that multiply at every level.
const MAX_DRAWN_ELEMENTS = 500_000

// Every level of nesting, by element or by reference, takes several native stack frames.
const MAX_DRAWN_DEPTH = 256

// More points than the outline of any element that is neither a path nor text.
const SHAPE_VERTICES = 10

// iOS draws markers along the outline of the glyphs.
const CHARACTER_VERTICES = 50

// A data: URI never reaches a host. Its declared type is ignored, as the native loaders do.
const EMBEDDED_IMAGE = /^\s*data:/i

// How the library reads a reference (idPattern in its lib/util.ts, urlIdPattern in its extractBrush.ts).
const ID_REFERENCE = /#([^)]+)'?\)?$/
const PAINT_REFERENCE = /^url\(#(.+)\)$/

// Every segment of a path takes at least one of these, an arc at least as many as the curves it becomes.
const PATH_TOKEN = /[a-df-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi

const REFERENCE_ATTRIBUTES = [
	["mask", "mask", "twice"],
	["clipPath", "clipPath", "once"],
	["filter", "filter", "once"],
	["marker", "marker", "perVertex"],
	["markerStart", "marker", "once"],
	["markerMid", "marker", "perVertex"],
	["markerEnd", "marker", "once"]
] as const

// What the library paints with where nothing is set.
const DEFAULT_PAINTS = [
	["fill", "black"],
	["stroke", "none"]
] as const

// The library keeps one id table for each of these tags, and one for every other element.
const OWN_TABLE_TAGS = new Set(["mask", "clipPath", "filter", "marker", "pattern"])

// Drawn on behalf of the element that refers to them, but painted by what surrounds them.
const DETACHED_TAGS = new Set(["mask", "marker", "pattern"])

// Take no paint attributes, and what they hold is drawn for an element elsewhere.
const UNPAINTED_TAGS = new Set(["defs", "symbol", "clipPath", "marker", "pattern"])

// Stands for every pattern `context-fill` or `context-stroke` can resolve to.
const CONTEXT_KEY = "context"

// The parser also yields numbers and `true`, which its types leave out.
type Props = { [name: string]: unknown }

// A key into the definitions, as "table#id", and how often its target is drawn: "content" is drawn once as part of
// the element, a mask by Android for its luminance and its alpha, a paint for every element that inherits it.
type Reference = { key: string; draws: "content" | "once" | "twice" | "perVertex" | "perElement" }

// An element, or the key of a reference: an id may repeat, and which element it resolves to differs by platform,
// so a key stands for all of them.
type Node = XmlAST | string

type Extent = {
	elements: number
	// Leaves out what is only drawn for a reference other than a use: a paint set here falls on each of these.
	content: number
	vertices: number
	hasMarkers: boolean
	depth: number
}

function attribute(element: XmlAST, name: string): unknown {
	const props: Props = element.props
	const style = props["style"]

	return props[name] ?? (typeof style === "object" && style !== null ? (style as Props)[name] : undefined)
}

function childElements(element: XmlAST): XmlAST[] {
	return element.children.filter(child => typeof child !== "string")
}

function dropExternalImage(element: XmlAST): void {
	const props: Props = element.props

	for (const name of ["href", "xlinkHref"]) {
		const value = props[name]

		if (typeof value !== "string" || !EMBEDDED_IMAGE.test(value)) {
			delete props[name]
		}
	}
}

// The key of the pattern a paint may resolve to. A gradient gets one too, which has no definition.
function patternKey(paint: unknown): string | undefined {
	if (paint === "context-fill" || paint === "context-stroke") {
		return CONTEXT_KEY
	}

	const id = typeof paint === "string" ? PAINT_REFERENCE.exec(paint)?.[1] : undefined

	return id === undefined ? undefined : `pattern#${id}`
}

// Paints come last: how often one is drawn depends on the rest of its element.
function referencesOf(element: XmlAST): Reference[] {
	const references: Reference[] = []

	const add = (table: string, value: unknown, pattern: RegExp, draws: Reference["draws"]) => {
		const id = typeof value === "string" ? pattern.exec(value)?.[1] : undefined

		if (id !== undefined) {
			references.push({ key: `${table}#${id}`, draws })
		}
	}

	if (element.tag === "use" || element.tag === "textPath") {
		add("element", element.props["href"] ?? element.props["xlinkHref"], ID_REFERENCE, "content")
	}

	for (const [name, table, draws] of REFERENCE_ATTRIBUTES) {
		add(table, attribute(element, name), ID_REFERENCE, draws)
	}

	for (const [name] of DEFAULT_PAINTS) {
		const key = patternKey(attribute(element, name))

		if (key !== undefined) {
			references.push({ key, draws: "perElement" })
		}
	}

	return references
}

function hasMarkers(references: Reference[]): boolean {
	return references.some(({ key }) => key.startsWith("marker#"))
}

function verticesOf(element: XmlAST): number {
	let vertices = SHAPE_VERTICES

	for (const path of [element.props["d"], element.props["points"]]) {
		if (typeof path === "string") {
			vertices += path.match(PATH_TOKEN)?.length ?? 0
		}
	}

	for (const child of element.children) {
		if (typeof child === "string") {
			vertices += child.length * CHARACTER_VERTICES
		}
	}

	return vertices
}

function timesDrawn(draws: Reference["draws"], by: Extent): number {
	switch (draws) {
		case "twice":
			return 2
		case "perVertex":
			return by.vertices
		case "perElement":
			return by.content
		default:
			return 1
	}
}

// Throws when the drawing never ends or is too large or too deep to draw.
function assertDrawable(root: XmlAST, definitions: Map<string, Node[]>, references: Map<XmlAST, Reference[]>): void {
	const countVertices = [...references.values()].some(list => list.some(({ draws }) => draws === "perVertex"))

	const enter = (node: Node) => {
		const isKey = typeof node === "string"
		const nodeReferences = isKey ? [] : (references.get(node) ?? [])
		const extent: Extent = {
			elements: isKey ? 0 : 1,
			content: isKey ? 0 : 1,
			vertices: isKey || !countVertices ? 0 : verticesOf(node),
			hasMarkers: hasMarkers(nodeReferences),
			depth: 0
		}

		return {
			node,
			targets: isKey ? (definitions.get(node) ?? []) : childElements(node),
			references: nodeReferences,
			next: 0,
			extent
		}
	}

	// "open" while a node's own edges are still being followed: reaching it again is a cycle.
	const extents = new Map<Node, Extent | "open">([[root, "open"]])
	const stack = [enter(root)]

	for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
		const { node, extent: own } = frame
		const reference = frame.references[frame.next - frame.targets.length]
		const target = frame.targets[frame.next] ?? reference?.key

		if (target === undefined) {
			own.depth += typeof node === "string" ? 0 : 1
			extents.set(node, own)
			stack.pop()

			continue
		}

		const extent = extents.get(target)

		if (extent === undefined) {
			extents.set(target, "open")
			stack.push(enter(target))

			continue
		}

		// A context paint resolves to the paint of the element a marker is on, which may be a context paint itself.
		if (extent === "open" || (target === CONTEXT_KEY && own.hasMarkers)) {
			throw new Error("SVG refers to itself")
		}

		const draws = reference?.draws ?? "content"

		if (typeof node === "string") {
			own.elements = Math.max(own.elements, extent.elements)
			own.content = Math.max(own.content, extent.content)
			own.vertices = Math.max(own.vertices, extent.vertices)
		} else if (draws === "content") {
			own.elements += extent.elements
			own.content += extent.content
			own.vertices += extent.vertices
		} else {
			own.elements += timesDrawn(draws, own) * extent.elements
		}

		own.hasMarkers ||= draws === "content" && extent.hasMarkers
		own.depth = Math.max(own.depth, extent.depth)
		frame.next++

		if (own.elements > MAX_DRAWN_ELEMENTS || own.depth >= MAX_DRAWN_DEPTH) {
			throw new Error("SVG is too complex")
		}
	}
}

// Content drawn in the middle of its own paint would inherit that paint and draw it again without end, also where
// only a shared <use> target passes it on: the native side leaves the last paint on a reused element. A paint set on
// the content itself stops that. Of the detached elements, only a mask hands on a paint of its own or from around it.
function paintDetachedContent(root: XmlAST, definitions: Map<string, Node[]>): void {
	const pending: { element: XmlAST; around: unknown[] }[] = [{ element: root, around: [] }]

	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { element, around } = next
		const children = childElements(element)
		const takesPaint = !UNPAINTED_TAGS.has(element.tag)

		const handedOn = DEFAULT_PAINTS.map(([name, defaultPaint], index) => {
			const own = takesPaint ? attribute(element, name) : undefined
			const key = patternKey(own)
			const isPattern = key !== undefined && definitions.has(key)
			const paint = takesPaint && !isPattern ? (own ?? around[index]) : undefined

			// A pattern a mask sets itself is one of its references, so it is known to end.
			if (DETACHED_TAGS.has(element.tag) && !isPattern) {
				for (const child of children) {
					if (attribute(child, name) === undefined) {
						const props: Props = child.props

						props[name] = paint ?? defaultPaint
					}
				}
			}

			return paint
		})

		for (const child of children) {
			pending.push({ element: child, around: handedOn })
		}
	}
}

// Middleware for the library's parse(): drops every image the file does not embed, which would otherwise be
// fetched from a host of its author's choice, and throws for a drawing the native side cannot survive.
export function prepareSvgTree(root: XmlAST): XmlAST {
	const definitions = new Map<string, Node[]>()
	const references = new Map<XmlAST, Reference[]>()
	const inheritedPatterns = new Set<string>()
	const markedPatterns = new Set<string>()
	let inheritsContext = false
	const pending = [root]

	for (let element = pending.pop(); element !== undefined; element = pending.pop()) {
		if (element.tag === "image" || element.tag === "feImage") {
			dropExternalImage(element)
		}

		const id = attribute(element, "id")

		// An <svg> is never the target of a reference.
		if (id !== undefined && element.tag !== "svg") {
			const key = `${OWN_TABLE_TAGS.has(element.tag) ? element.tag : "element"}#${String(id)}`
			const defined = definitions.get(key)

			if (defined === undefined) {
				definitions.set(key, [element])
			} else {
				defined.push(element)
			}
		}

		const elementReferences = referencesOf(element)

		if (elementReferences.length > 0) {
			references.set(element, elementReferences)

			const patterns = elementReferences.filter(({ key }) => key.startsWith("pattern#")).map(({ key }) => key)

			if (element.tag === "use" || element.children.length > 0) {
				patterns.forEach(key => inheritedPatterns.add(key))
				inheritsContext ||= elementReferences.some(({ key }) => key === CONTEXT_KEY)
			} else if (hasMarkers(elementReferences)) {
				patterns.forEach(key => markedPatterns.add(key))
			}
		}

		for (const child of childElements(element)) {
			pending.push(child)
		}
	}

	definitions.set(CONTEXT_KEY, [...inheritedPatterns, ...markedPatterns])

	assertDrawable(root, definitions, references)

	// A context paint hands on what it resolves to: the pattern of an element with markers.
	if ([...inheritedPatterns, ...(inheritsContext ? markedPatterns : [])].some(key => definitions.has(key))) {
		paintDetachedContent(root, definitions)
	}

	return root
}

// The viewBox that lets a document without a usable one scale with the preview: its declared size. undefined
// when it has its own, or states no size.
export function derivedViewBox(props: Props | undefined): string | undefined {
	const viewBox = props?.["viewBox"]

	if (typeof viewBox === "string" && viewBoxSize(viewBox) !== undefined) {
		return undefined
	}

	const width = absoluteLength(String(props?.["width"]))
	const height = absoluteLength(String(props?.["height"]))

	return width === undefined || height === undefined ? undefined : `0 0 ${width} ${height}`
}
