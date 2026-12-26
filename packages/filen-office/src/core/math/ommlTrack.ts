import { appendAll } from "../arrays"
import {
	MC_NAMESPACE,
	NodeKind,
	Namespaces,
	encodeUtf8,
	escapeAttribute,
	escapeText,
	parseXml,
	selectAlternateContent,
	type XmlDocument
} from "../xml/index"
import { MATH_URIS, WORD_URIS } from "./namespaces"
import { ACCENT_NAMES, OBJECTS, RANGE_MARKERS, alphabet, isOn, understoodMath } from "./toLatex"

// Tracked changes inside equations, as Word records them (ISO/IEC 29500-1 §17.13.5, §22.1.2.23): math runs and
// other math objects wrapped in w:ins / w:del (CT_RunTrackChange holds m:EG_OMathMathElements), and the insertion
// or deletion of an object's own characters (a fraction bar, an operator, fences) as w:ins / w:del in the object's
// m:ctrlPr (CT_MathCtrlIns, CT_MathCtrlDel; Microsoft Learn: InsertedMathControl, DeletedMathControl). An equation
// is worked on as a small element tree with its names normalised to the m: and w: prefixes (other namespaces keep
// theirs, declared on the equation): its changes listed, accepted or rejected, the whole of it deleted or inserted,
// and an edit recorded as the difference between the equation and the new one.

const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"
const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

// Revision wrappers: what they record.
const WRAPPERS: Readonly<Record<string, "ins" | "del">> = { "w:ins": "ins", "w:moveTo": "ins", "w:del": "del", "w:moveFrom": "del" }
// Elements whose text is content (everything else between elements is layout whitespace).
const TEXT_ELEMENTS: ReadonlySet<string> = new Set(["m:t", "w:t", "w:delText", "w:instrText", "w:delInstrText"])

export interface XElement {
	readonly name: string
	readonly attrs: readonly (readonly [string, string])[]
	readonly children: readonly XChild[]
}

export type XChild = XElement | string

export interface OmmlStamp {
	readonly author: string
	readonly date: string
}

export interface OmmlRevision extends OmmlStamp {
	readonly kind: "ins" | "del"
	readonly id: string
}

// One change of an equation: its revisions of one kind, author and date (Word records one per run and object);
// named by the id of its first.
export type OmmlChange = OmmlRevision

function element(name: string, attrs: readonly (readonly [string, string])[], children: readonly XChild[]): XElement {
	return { name, attrs, children }
}

function isElement(child: XChild | undefined): child is XElement {
	return typeof child === "object"
}

function attr(node: XElement, name: string): string | undefined {
	return node.attrs.find(([key]) => key === name)?.[1]
}

// A property's value, prefixed or not.
function valueOf(property: XElement): string | undefined {
	return attr(property, "m:val") ?? attr(property, "val")
}

// ---- reading and writing ----------------------------------------------------------------------------------

function qualified(uri: string | undefined, local: string, prefix: string, declared: Map<string, string>): string {
	if (uri !== undefined && MATH_URIS.has(uri)) return `m:${local}`
	if (uri !== undefined && WORD_URIS.has(uri)) return `w:${local}`
	if (prefix === "xml") return `xml:${local}`
	if (prefix === "" || uri === undefined) return local

	declared.set(prefix, uri)

	return `${prefix}:${local}`
}

// The branch of an mc:AlternateContent that is read (null: none), kept by its element: the choice needs the
// namespaces declared where it was read.
const branches = new WeakMap<XElement, XElement | null>()

function convert(document: XmlDocument, namespaces: Namespaces, node: number, declared: Map<string, string>): XElement {
	const local = document.localName(node)
	const name = qualified(namespaces.elementUri(node), local, document.prefix(node), declared)
	const attrs: [string, string][] = []

	for (const attribute of document.attributes(node)) {
		const colon = attribute.name.indexOf(":")

		if (attribute.name === "xmlns" || attribute.name.startsWith("xmlns:")) continue
		if (colon < 0) {
			attrs.push([attribute.name, attribute.value])
		} else {
			const prefix = attribute.name.slice(0, colon)

			attrs.push([qualified(namespaces.uri(node, prefix), attribute.name.slice(colon + 1), prefix, declared), attribute.value])
		}
	}

	const children: XChild[] = []
	const text = TEXT_ELEMENTS.has(name)
	const alternate = local === "AlternateContent" && namespaces.elementUri(node) === MC_NAMESPACE
	const selected = alternate ? selectAlternateContent(namespaces, node, understoodMath) : -1
	let branch: XElement | null = null

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		const kind = document.kinds[child]

		if (kind === NodeKind.Element) {
			const converted = convert(document, namespaces, child, declared)

			children.push(converted)

			if (child === selected) branch = converted
		} else if (text && (kind === NodeKind.Text || kind === NodeKind.CData)) {
			try {
				children.push(document.text(child))
			} catch {
				// An unreadable character reference: left out.
			}
		}
	}

	const made = element(name, attrs, children)

	if (alternate) branches.set(made, branch)

	return made
}

const namespaceCache = new WeakMap<XmlDocument, Namespaces>()

// Element `node` (an m:oMath or m:oMathPara) of `document` as a tree; namespaces other than math and
// WordprocessingML declared on it.
export function ommlTree(document: XmlDocument, node: number, namespaces?: Namespaces): XElement {
	let scoped = namespaces?.document === document ? namespaces : namespaceCache.get(document)

	if (scoped === undefined) {
		scoped = new Namespaces(document, { lenient: true })
		namespaceCache.set(document, scoped)
	}

	const declared = new Map<string, string>()
	const root = convert(document, scoped, node, declared)

	return declared.size === 0
		? root
		: element(
				root.name,
				[...[...declared].map(([prefix, uri]): [string, string] => [`xmlns:${prefix}`, uri]), ...root.attrs],
				root.children
			)
}

// An equation's XML as the editor keeps it (m: and w: prefixed, undeclared) as a tree.
export function ommlStringTree(omml: string): XElement | undefined {
	try {
		const document = parseXml(encodeUtf8(`<math xmlns:m="${MATH}" xmlns:w="${WORD}">${omml}</math>`))
		const node = document.firstChildElement(document.documentElement())

		return node < 0 ? undefined : ommlTree(document, node)
	} catch {
		return undefined
	}
}

// The tree as XML (m: and w: prefixed, as the editor keeps an equation's XML).
export function treeXml(node: XElement): string {
	let out = `<${node.name}`

	for (const [name, value] of node.attrs) out += ` ${name}="${escapeAttribute(value)}"`

	if (node.children.length === 0) return `${out}/>`

	out += ">"

	for (const child of node.children) out += isElement(child) ? treeXml(child) : escapeText(child)

	return `${out}</${node.name}>`
}

// ---- revisions ----------------------------------------------------------------------------------------------

function revisionOf(node: XElement): OmmlRevision | undefined {
	const kind = WRAPPERS[node.name]

	return kind === undefined
		? undefined
		: { kind, id: attr(node, "w:id") ?? "", author: attr(node, "w:author") ?? "", date: attr(node, "w:date") ?? "" }
}

function propertiesOf(object: XElement): XElement | undefined {
	const name = `${object.name}Pr`

	return object.children.find((child): child is XElement => isElement(child) && child.name === name)
}

function controlOf(object: XElement): XElement | undefined {
	const control = propertiesOf(object)?.children.find((child): child is XElement => isElement(child) && child.name === "m:ctrlPr")

	return control?.children.find((child): child is XElement => isElement(child) && (child.name === "w:ins" || child.name === "w:del"))
}

// The revision of an object's characters (a deletion recorded after the author's insertion of it wins).
function controlRevisions(object: XElement): OmmlRevision[] {
	const control = controlOf(object)

	if (control === undefined) return []

	const own = revisionOf(control)
	const inner = control.children.find((child): child is XElement => isElement(child) && child.name === "w:del")
	const later = inner === undefined ? undefined : revisionOf(inner)

	return [own, later].filter((revision): revision is OmmlRevision => revision !== undefined)
}

// Each revision with the element recording it (a wrapper, or the mark in an object's m:ctrlPr), in document order.
function eachRevision(node: XElement, visit: (revision: OmmlRevision, mark: XElement) => void): void {
	const stack: XElement[] = [node]

	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const wrapper = revisionOf(next)

		if (wrapper !== undefined) visit(wrapper, next)

		if (OBJECTS.has(next.name)) {
			const control = controlOf(next)
			const own = control === undefined ? undefined : revisionOf(control)

			if (control !== undefined && own !== undefined) {
				visit(own, control)

				const later = control.children.find((child): child is XElement => isElement(child) && child.name === "w:del")
				const after = later === undefined ? undefined : revisionOf(later)

				if (later !== undefined && after !== undefined) visit(after, later)
			}
		}

		for (let k = next.children.length - 1; k >= 0; k--) {
			const child = next.children[k]

			if (isElement(child)) stack.push(child)
		}
	}
}

function groupKey(revision: OmmlRevision): string {
	return `${revision.kind}\u0000${revision.author}\u0000${revision.date}`
}

interface ChangeGroup {
	readonly change: OmmlChange
	readonly marks: Set<XElement>
}

const groupsOf = new WeakMap<XElement, readonly ChangeGroup[]>()

// The equation's changes as Word tells them apart: revisions of one kind, author and date with no unchanged run
// or object character between them are one change (another author's deletion nested in an insertion, and so
// interleaved with it, parts neither), named by its first revision's id (made unique in the equation).
function changeGroups(root: XElement): readonly ChangeGroup[] {
	const known = groupsOf.get(root)

	if (known !== undefined) return known

	const groups: ChangeGroup[] = []
	const ids = new Set<string>()
	// The change of each key open since the last unchanged content.
	const open = new Map<string, ChangeGroup>()
	const join = (revision: OmmlRevision, mark: XElement): void => {
		const key = groupKey(revision)
		const current = open.get(key)

		if (current !== undefined) {
			current.marks.add(mark)

			return
		}

		let id = revision.id

		for (let n = 2; ids.has(id); n++) id = `${revision.id}.${String(n)}`

		ids.add(id)

		const group: ChangeGroup = { change: { ...revision, id }, marks: new Set([mark]) }

		open.set(key, group)
		groups.push(group)
	}
	// Elements in document order, with whether a revision wrapper holds them.
	const stack: [XElement, boolean][] = [[root, false]]

	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const [node, inside] = next
		const wrapper = revisionOf(node)
		let held = inside

		if (wrapper !== undefined) {
			join(wrapper, node)
			held = true
		} else if (node.name === "m:r" && !inside && holdsMath(node)) {
			// Unchanged content between revisions parts them.
			open.clear()
		} else if (OBJECTS.has(node.name)) {
			const control = controlOf(node)
			const own = control === undefined ? undefined : revisionOf(control)

			if (control !== undefined && own !== undefined) {
				join(own, control)

				const later = control.children.find((child): child is XElement => isElement(child) && child.name === "w:del")
				const after = later === undefined ? undefined : revisionOf(later)

				if (later !== undefined && after !== undefined) join(after, later)
			} else if (!inside) {
				open.clear()
			}
		}

		for (let k = node.children.length - 1; k >= 0; k--) {
			const child = node.children[k]

			if (isElement(child)) stack.push([child, held])
		}
	}

	groupsOf.set(root, groups)

	return groups
}

// The equation's changes in document order.
export function treeChanges(root: XElement): OmmlChange[] {
	return changeGroups(root).map(group => group.change)
}

// Whether a revision inside `node` (itself included) is another author's.
function othersInside(node: XElement, author: string): boolean {
	let found = false

	eachRevision(node, revision => {
		if (revision.author !== author) found = true
	})

	return found
}

// Whether a tree holds math: a run with text or an object.
function holdsMath(node: XElement): boolean {
	if (OBJECTS.has(node.name)) return true
	if (node.name === "m:t") return node.children.some(child => typeof child === "string" && child !== "")

	return node.children.some(child => isElement(child) && holdsMath(child))
}

// The equation without what is left of nothing (an m:oMath of a display with no math), null when no math is left.
function settled(root: XElement): XElement | null {
	if (root.name === "m:oMathPara") {
		const lines = root.children.filter(child => !isElement(child) || child.name !== "m:oMath" || holdsMath(child))

		return lines.some(child => isElement(child) && child.name === "m:oMath") ? element(root.name, root.attrs, lines) : null
	}

	return holdsMath(root) ? root : null
}

// An object with its characters' revision replaced by `next` (none: the run properties they had).
function withControl(object: XElement, next: XElement | undefined): XElement {
	const control = controlOf(object)
	const properties = propertiesOf(object)
	const rPr = control?.children.find((child): child is XElement => isElement(child) && child.name === "w:rPr")
	const inner = next === undefined ? (rPr === undefined ? [] : [rPr]) : [next]
	const ctrlPr = element("m:ctrlPr", [], inner)

	if (properties === undefined) {
		return inner.length === 0
			? object
			: element(object.name, object.attrs, [element(`${object.name}Pr`, [], [ctrlPr]), ...object.children])
	}

	const kept = properties.children.filter(child => !isElement(child) || child.name !== "m:ctrlPr")
	const updated = element(properties.name, properties.attrs, inner.length === 0 ? kept : [...kept, ctrlPr])

	return element(
		object.name,
		object.attrs,
		object.children.map(child => (child === properties ? updated : child))
	)
}

function stampAttrs(id: string, stamp: OmmlStamp): (readonly [string, string])[] {
	return [["w:id", id], ["w:author", stamp.author], ...(stamp.date === "" ? [] : [["w:date", stamp.date] as const])]
}

// The run properties an object's characters have (in m:ctrlPr, or in its revision mark), for a mark around them.
function controlProperties(object: XElement): XElement[] {
	const ctrlPr = propertiesOf(object)?.children.find((child): child is XElement => isElement(child) && child.name === "m:ctrlPr")
	const holder = controlOf(object) ?? ctrlPr

	return (holder?.children ?? []).filter((child): child is XElement => isElement(child) && child.name === "w:rPr")
}

function markControl(object: XElement, kind: "ins" | "del", id: string, stamp: OmmlStamp): XElement {
	const current = controlOf(object)

	// Deleted after another author's insertion of it: the deletion inside the insertion (CT_MathCtrlIns).
	if (kind === "del" && current?.name === "w:ins") {
		const rPr = current.children.filter((child): child is XElement => isElement(child) && child.name === "w:rPr")
		const later = element("w:del", stampAttrs(id, stamp), [
			element(
				"w:rPr",
				[],
				rPr.flatMap(node => node.children)
			)
		])

		return withControl(object, element("w:ins", current.attrs, [later]))
	}

	// With its run properties (Word writes them; an empty mark would be a revision holding nothing).
	const properties = controlProperties(object)

	return withControl(object, element(`w:${kind}`, stampAttrs(id, stamp), properties.length > 0 ? properties : [element("w:rPr", [], [])]))
}

// ---- accepting and rejecting -------------------------------------------------------------------------------

function resolveChildren(children: readonly XChild[], select: (mark: XElement) => boolean, accept: boolean): XChild[] {
	const out: XChild[] = []

	for (const child of children) {
		if (!isElement(child)) {
			out.push(child)
			continue
		}

		const wrapper = revisionOf(child)

		if (wrapper !== undefined) {
			const inner = resolveChildren(child.children, select, accept)

			if (!select(child)) {
				if (inner.length > 0) out.push(element(child.name, child.attrs, inner))
			} else if ((wrapper.kind === "ins") === accept) {
				appendAll(out, inner)
			}

			continue
		}

		const resolved = OBJECTS.has(child.name) ? resolveObject(child, select, accept) : child

		if (resolved !== null) out.push(element(resolved.name, resolved.attrs, resolveChildren(resolved.children, select, accept)))
	}

	return out
}

// An object with its characters' revisions resolved; null when it goes.
function resolveObject(object: XElement, select: (mark: XElement) => boolean, accept: boolean): XElement | null {
	const control = controlOf(object)
	const own = control === undefined ? undefined : revisionOf(control)

	if (control === undefined || own === undefined) return object

	const later = control.children.find((child): child is XElement => isElement(child) && child.name === "w:del")
	const after = later === undefined ? undefined : revisionOf(later)
	const rPr = (node: XElement): XElement[] =>
		node.children.filter((child): child is XElement => isElement(child) && child.name === "w:rPr")

	if (own.kind === "del") {
		if (!select(control)) return object

		return accept ? null : withControl(object, undefined)
	}

	const deletedLater = later !== undefined && after !== undefined && select(later)

	// Inserted (and maybe deleted since).
	if (select(control) && !accept) return null
	if (deletedLater && later !== undefined) {
		if (accept) return null

		// The deletion rejected: inserted (or, accepted too, plain) with the properties it had.
		return select(control) ? withControl(object, undefined) : withControl(object, element("w:ins", control.attrs, rPr(later)))
	}

	if (!select(control)) return object

	return after === undefined || later === undefined
		? withControl(object, undefined)
		: withControl(object, element("w:del", later.attrs, rPr(later)))
}

function textOf(node: XElement): string {
	return node.children.filter(child => typeof child === "string").join("")
}

function runTextOf(run: XElement): string {
	let text = ""

	for (const child of run.children) if (isElement(child) && child.name === "m:t") text += textOf(child)

	return text
}

// Runs side by side with the same properties as one (and their text as one m:t, xml:space only where needed):
// what a resolution or an edit left split, as the equation reads.
export function normalizedTree(node: XElement): XElement {
	const out: XChild[] = []
	let last: { run: XElement; key: string; text: string } | undefined
	const flush = (): void => {
		if (last !== undefined) out.push(runWith(last.run, last.text))

		last = undefined
	}

	for (const child of node.children) {
		if (!isElement(child)) {
			flush()
			out.push(child)
			continue
		}

		const simple =
			child.name === "m:r" && child.children.every(part => isElement(part) && (part.name === "m:t" || part.name.endsWith("rPr")))

		if (!simple) {
			flush()
			out.push(normalizedTree(child))
			continue
		}

		const key = `${treeXml(
			element(
				"m:r",
				child.attrs,
				child.children.filter(part => isElement(part) && part.name !== "m:t")
			)
		)}`

		if (last !== undefined && last.key === key) {
			last.text += runTextOf(child)
		} else {
			flush()
			last = { run: child, key, text: runTextOf(child) }
		}
	}

	flush()

	return element(node.name, node.attrs, out)
}

// The equation with the revisions `select` takes (by the element recording each) accepted or rejected, null when
// nothing of it is left.
export function resolveTree(root: XElement, select: (mark: XElement) => boolean, accept: boolean): XElement | null {
	const resolved = settled(element(root.name, root.attrs, resolveChildren(root.children, select, accept)))

	return resolved === null ? null : normalizedTree(resolved)
}

// The revisions of the change named `id` (those named in a set; all of them without one); undefined when the equation
// has no such change.
export function changeSelector(root: XElement, id: string | ReadonlySet<string> | undefined): ((mark: XElement) => boolean) | undefined {
	if (id === undefined) return () => true

	if (typeof id !== "string") {
		const marks = new Set<XElement>()

		for (const group of changeGroups(root)) if (id.has(group.change.id)) for (const mark of group.marks) marks.add(mark)

		return marks.size === 0 ? undefined : mark => marks.has(mark)
	}

	const group = changeGroups(root).find(candidate => candidate.change.id === id)

	return group === undefined ? undefined : mark => group.marks.has(mark)
}

// ---- recording ------------------------------------------------------------------------------------------------

// Argument elements of an object (what holds math); property elements are the rest.
function isArgument(node: XChild): node is XElement {
	return isElement(node) && !node.name.endsWith("Pr") && node.name.startsWith("m:")
}

// Runs and objects of `children` (inside wrappers too) all marked `kind`: runs wrapped (consecutive ones in one
// wrapper), objects' characters marked and their arguments marked the same way. Content deleted already stays;
// what the author inserted and now deletes goes.
function markAll(children: readonly XChild[], kind: "ins" | "del", id: string, stamp: OmmlStamp): XChild[] {
	const out: XChild[] = []
	let pending: XChild[] = []
	const flush = (): void => {
		if (pending.length > 0) out.push(element(`w:${kind}`, stampAttrs(id, stamp), pending))

		pending = []
	}

	for (const child of children) {
		if (!isElement(child)) {
			out.push(child)
			continue
		}

		const wrapper = revisionOf(child)

		if (wrapper !== undefined) {
			flush()

			if (kind === "del" && wrapper.kind === "del") out.push(child)
			else if (
				kind === "del" &&
				wrapper.author === stamp.author &&
				wrapper.kind === "ins" &&
				!othersInside(element("m:e", [], child.children), stamp.author)
			)
				continue
			else out.push(element(child.name, child.attrs, markAll(child.children, kind, id, stamp)))

			continue
		}

		if (child.name === "m:r") {
			pending.push(child)
			continue
		}

		flush()

		if (OBJECTS.has(child.name)) {
			const revisions = controlRevisions(child)

			if (kind === "del" && revisions.some(revision => revision.kind === "del")) {
				out.push(child)
				continue
			}

			// The author's own insertion goes, unless another author changed something inside it since.
			if (
				kind === "del" &&
				revisions[0]?.kind === "ins" &&
				revisions[0].author === stamp.author &&
				!othersInside(child, stamp.author)
			)
				continue

			const marked = markControl(child, kind, id, stamp)

			out.push(
				element(
					marked.name,
					marked.attrs,
					marked.children.map(arg => (isArgument(arg) ? element(arg.name, arg.attrs, markArgument(arg, kind, id, stamp)) : arg))
				)
			)
			continue
		}

		out.push(child)
	}

	flush()

	return out
}

// An argument's content marked (a matrix row's cells, each).
function markArgument(arg: XElement, kind: "ins" | "del", id: string, stamp: OmmlStamp): XChild[] {
	if (arg.name === "m:mr")
		return arg.children.map(cell => (isArgument(cell) ? element(cell.name, cell.attrs, markAll(cell.children, kind, id, stamp)) : cell))

	return markAll(arg.children, kind, id, stamp)
}

function lines(root: XElement): XElement[] {
	return root.name === "m:oMathPara"
		? root.children.filter((child): child is XElement => isElement(child) && child.name === "m:oMath")
		: [root]
}

function eachLine(root: XElement, change: (line: XElement) => XElement): XElement {
	if (root.name !== "m:oMathPara") return change(root)

	return element(
		root.name,
		root.attrs,
		root.children.map(child => (isElement(child) && child.name === "m:oMath" ? change(child) : child))
	)
}

// A new equation inserted while changes are tracked: every run and object of it.
export function insertedTree(root: XElement, id: string, stamp: OmmlStamp): XElement {
	return eachLine(root, line => element(line.name, line.attrs, markAll(line.children, "ins", id, stamp)))
}

// The equation deleted while changes are tracked; null when it was all the author's own insertion (it goes).
export function deletedTree(root: XElement, id: string, stamp: OmmlStamp): XElement | null {
	return settled(eachLine(root, line => element(line.name, line.attrs, markAll(line.children, "del", id, stamp))))
}

// Whether every run and object of the equation is deleted (nothing of it shows in the final document).
export function treeDeleted(root: XElement): boolean {
	const visible = (children: readonly XChild[]): boolean =>
		children.some(child => {
			if (!isElement(child)) return false

			const wrapper = revisionOf(child)

			if (wrapper !== undefined) return wrapper.kind === "ins" && visible(child.children)
			if (child.name === "m:r") return holdsMath(child)
			if (OBJECTS.has(child.name)) return !controlRevisions(child).some(revision => revision.kind === "del")

			return visible(child.children)
		})

	return !lines(root).some(line => visible(line.children))
}

// ---- recording an edit ----------------------------------------------------------------------------------

type Chain = readonly XElement[]

// One character or object of an equation's argument, with the wrappers around it.
interface Unit {
	readonly kind: "char" | "object" | "fixed"
	readonly text: string
	readonly key: string
	// A root's key with the empty degree it shows counted: a root given a degree is the same object.
	readonly open?: string
	readonly node: XElement
	readonly chain: Chain
	// Shows in the final document (no deletion of it).
	readonly live: boolean
	// The author's own pending insertion: deleting it removes it.
	readonly own: boolean
	// The object (one an untracked edit takes out) the unit is inside.
	readonly parent?: Unit
}

const NEW_INSERTION: XElement = element("w:ins", [], [])
const NEW_DELETION: XElement = element("w:del", [], [])

// The look of a run as LaTeX says it (toLatex.ts), however its m:rPr spells it; one LaTeX has no command for as it
// is. `name`: a function's name, which reads back upright.
function runKey(run: XElement, name: boolean): string {
	const properties = run.children.find((child): child is XElement => isElement(child) && child.name === "m:rPr")
	const values = new Map((properties?.children ?? []).filter(isElement).map(child => [child.name, valueOf(child)] as const))
	const [script, style] = [values.get("m:scr"), values.get("m:sty")]
	const command = alphabet(script, style)
	const look =
		values.has("m:nor") && isOn(values.get("m:nor"))
			? "text"
			: command === null
				? `${script ?? "roman"} ${style ?? ""}`
				: name && command === ""
					? "mathrm"
					: command
	const others = [...values].filter(([property]) => !LOOK.has(property)).map(([property, value]) => `${property}=${value ?? ""}`)

	return [look, ...others.sort()].join(",")
}

const LOOK: ReadonlySet<string> = new Set(["m:nor", "m:scr", "m:sty"])

// Properties LaTeX says of an object (defaults as written out), and its arguments' shape: two objects with the
// same signature are the same object with other content.
const SIGNED: ReadonlySet<string> = new Set(["m:chr", "m:limLoc", "m:begChr", "m:endChr", "m:sepChr", "m:type", "m:pos"])
const DEFAULTS: Readonly<Record<string, string>> = {
	"m:d/m:begChr": "(",
	"m:d/m:endChr": ")",
	"m:d/m:sepChr": "|",
	"m:acc/m:chr": "hat",
	"m:groupChr/m:chr": "⏟",
	"m:groupChr/m:pos": "bot",
	"m:bar/m:pos": "bot",
	"m:nary/m:chr": "∫",
	"m:f/m:type": "bar"
}
// Arguments an object may hide, by the property hiding each.
const HIDDEN_BY: Readonly<Record<string, string>> = {
	"m:nary/m:sub": "m:subHide",
	"m:nary/m:sup": "m:supHide",
	"m:rad/m:deg": "m:degHide"
}

// Whether LaTeX says anything of an argument's content: whether collectUnits finds a live unit in it.
function written(children: readonly XChild[]): boolean {
	return children.some(child => {
		if (!isElement(child)) return false

		const wrapper = revisionOf(child)

		if (wrapper !== undefined) return wrapper.kind === "ins" && written(child.children)
		if (child.name === "m:r" || child.name === "w:r")
			return child.children.some(part => isElement(part) && part.name === textName(child) && textOf(part) !== "")
		if (OBJECTS.has(child.name)) return !controlRevisions(child).some(revision => revision.kind === "del")

		return written(containerContent(child))
	})
}

// Whether LaTeX leaves the argument `arg` of `object` out: a hidden one, and (unless `open`) a root's empty degree.
function hidden(object: XElement, arg: XElement, open = false): boolean {
	const by = HIDDEN_BY[`${object.name}/${arg.name}`]

	if (by === undefined) return false

	const property = propertiesOf(object)?.children.find((child): child is XElement => isElement(child) && child.name === by)

	return (property !== undefined && isOn(valueOf(property))) || (!open && arg.name === "m:deg" && !written(arg.children))
}

// The arguments of an object LaTeX writes.
function writtenArguments(object: XElement, open = false): XElement[] {
	return object.children.filter((child): child is XElement => isArgument(child) && !hidden(object, child, open))
}

function signature(object: XElement, open = false): string {
	const values: string[] = []
	const args = writtenArguments(object, open)

	for (const property of propertiesOf(object)?.children ?? []) {
		if (!isElement(property) || !SIGNED.has(property.name)) continue
		// A separator of one item separates nothing.
		if (property.name === "m:sepChr" && args.length < 2) continue

		const raw = valueOf(property) ?? ""
		const value = object.name === "m:acc" ? (ACCENT_NAMES.get(raw) ?? raw) : raw

		if (value !== DEFAULTS[`${object.name}/${property.name}`]) values.push(`${property.name}=${value}`)
	}

	const shape = args.map(arg => (arg.name === "m:mr" ? `mr${String(arg.children.filter(isArgument).length)}` : arg.name)).join(",")

	return `${object.name}|${values.sort().join(",")}|${shape}`
}

// The text element of a run: a w:r is text (\text{}).
function textName(run: XElement): string {
	return run.name === "w:r" ? "w:t" : "m:t"
}

// A run as units: its characters on a run of its properties alone, anything else in it (a break, a reference) on a
// run of its own between them. A page-break mark is a layout cache and goes.
function runUnits(run: XElement, name: boolean, unit: Pick<Unit, "chain" | "live" | "own">, out: Unit[]): void {
	const text = textName(run)
	const parts = run.children.filter(isElement).filter(part => part.name !== "w:lastRenderedPageBreak")
	const properties = parts.filter(part => part.name.endsWith("rPr"))
	const plain = run.name === "m:r" && run.children.every(part => !isElement(part) || part.name === "m:t" || part.name.endsWith("rPr"))
	const holder = plain
		? run
		: run.name === "m:r"
			? element(run.name, run.attrs, properties)
			: element("m:r", [], [element("m:rPr", [], [element("m:nor", [], [])]), ...properties])
	const key = runKey(holder, name)

	for (const part of parts) {
		if (part.name === text)
			for (const character of textOf(part)) out.push({ ...unit, kind: "char", text: character, key, node: holder })
		else if (!part.name.endsWith("rPr"))
			out.push({
				...unit,
				kind: "fixed",
				text: "",
				key: "",
				node: element(run.name, run.attrs, [...properties, part]),
				live: false,
				own: false
			})
	}
}

// What an element other than a run or an object (a content control, a hyperlink, a nested equation) holds of the
// equation, as toLatex.ts reads it.
function containerContent(container: XElement): readonly XChild[] {
	const branch = branches.get(container)
	const held = branch === undefined ? container.children : (branch?.children ?? [])

	return held.filter(child => isElement(child) && !child.name.endsWith("Pr") && child.name !== "w:fldData")
}

// The units of an argument's content, what LaTeX writes of it live. `name`: it is a function's name.
function collectUnits(
	children: readonly XChild[],
	chain: Chain,
	dead: boolean,
	own: boolean,
	author: string,
	out: Unit[],
	name = false
): void {
	for (const child of children) {
		if (!isElement(child)) continue

		const wrapper = revisionOf(child)

		if (wrapper !== undefined) {
			collectUnits(
				child.children,
				[...chain, child],
				dead || wrapper.kind === "del",
				own || (wrapper.kind === "ins" && wrapper.author === author),
				author,
				out,
				name
			)
		} else if (child.name === "m:r" || (child.name === "w:r" && !dead)) {
			runUnits(child, name, { chain, live: !dead, own }, out)
		} else if (OBJECTS.has(child.name)) {
			const revisions = controlRevisions(child)
			const inserted = revisions[0]?.kind === "ins" && revisions[0].author === author && !othersInside(child, author)

			out.push({
				kind: "object",
				text: "",
				key: signature(child),
				...(child.name === "m:rad" ? { open: signature(child, true) } : {}),
				node: child,
				chain,
				live: !dead && !revisions.some(revision => revision.kind === "del"),
				own: (own && !othersInside(child, author)) || inserted
			})
		} else {
			const inner: Unit[] = []

			collectUnits(containerContent(child), chain, dead, own, author, inner, name)

			// A container goes with an edit of the equation (LaTeX cannot say it), unless it holds nothing LaTeX says.
			if (inner.some(unit => unit.live)) appendAll(out, inner)
			else out.push({ kind: "fixed", text: "", key: "", node: child, chain, live: false, own: false })
		}
	}
}

// Whether unit `a` of the equation is `b` of the new one.
function same(a: Unit, b: Unit): boolean {
	return a.kind === b.kind && (a.key === b.key || a.open === b.key) && a.text === b.text
}

// Middles of two sequences compared in full no larger than this (cells): past it, a rewrite of a long
// equation is all deleted and inserted rather than compared (time stays bounded).
const MAX_COMPARED = 1 << 22

// The longest common subsequence of `a` and `b` (index pairs, in order): the common start and end taken off
// first, the middle by Hirschberg's method (memory linear in the lengths).
function common(a: readonly Unit[], b: readonly Unit[]): [number, number][] {
	let start = 0

	while (start < a.length && start < b.length && same(a[start] as Unit, b[start] as Unit)) start++

	let endA = a.length
	let endB = b.length

	while (endA > start && endB > start && same(a[endA - 1] as Unit, b[endB - 1] as Unit)) {
		endA--
		endB--
	}

	const out: [number, number][] = []

	for (let k = 0; k < start; k++) out.push([k, k])

	if ((endA - start) * (endB - start) <= MAX_COMPARED) middle(a, start, endA, b, start, endB, out)

	for (let k = 0; endA + k < a.length; k++) out.push([endA + k, endB + k])

	return out
}

// LCS lengths of a[from, to) against each prefix (forward) or suffix (backward) of b[b0, b1).
function lengths(a: readonly Unit[], from: number, to: number, b: readonly Unit[], b0: number, b1: number, forward: boolean): Uint32Array {
	const width = b1 - b0
	let previous = new Uint32Array(width + 1)
	let current = new Uint32Array(width + 1)

	for (let step = 0; step < to - from; step++) {
		const unit = a[forward ? from + step : to - 1 - step] as Unit

		current[forward ? 0 : width] = 0

		if (forward) {
			for (let j = 1; j <= width; j++)
				current[j] = same(unit, b[b0 + j - 1] as Unit)
					? (previous[j - 1] ?? 0) + 1
					: Math.max(previous[j] ?? 0, current[j - 1] ?? 0)
		} else {
			for (let j = width - 1; j >= 0; j--)
				current[j] = same(unit, b[b0 + j] as Unit) ? (previous[j + 1] ?? 0) + 1 : Math.max(previous[j] ?? 0, current[j + 1] ?? 0)
		}

		const swap = previous

		previous = current
		current = swap
	}

	return previous
}

function middle(a: readonly Unit[], a0: number, a1: number, b: readonly Unit[], b0: number, b1: number, out: [number, number][]): void {
	if (a1 <= a0 || b1 <= b0) return

	if (a1 - a0 === 1) {
		for (let j = b0; j < b1; j++) {
			if (same(a[a0] as Unit, b[j] as Unit)) {
				out.push([a0, j])

				return
			}
		}

		return
	}

	const half = (a0 + a1) >> 1
	const before = lengths(a, a0, half, b, b0, b1, true)
	const after = lengths(a, half, a1, b, b0, b1, false)
	let split = 0
	let best = -1

	for (let k = 0; k <= b1 - b0; k++) {
		const total = (before[k] ?? 0) + (after[k] ?? 0)

		if (total > best) {
			best = total
			split = k
		}
	}

	middle(a, a0, half, b, b0, b0 + split, out)
	middle(a, half, a1, b, b0 + split, b1, out)
}

// A piece of an argument's new content: a character of a run, or an element, and the wrappers around it.
interface Piece {
	readonly text?: string
	readonly run?: XElement
	readonly node?: XElement
	readonly chain: Chain
}

interface Recording {
	// Recorded as tracked changes (false: an edit changes the equation, changes it had stay as they are).
	readonly track: boolean
	readonly author: string
	readonly stamp: OmmlStamp
	readonly insertion: string
	readonly deletion: string
}

function wrapperFor(template: XElement, recording: Recording): XElement {
	if (template === NEW_INSERTION) return element("w:ins", stampAttrs(recording.insertion, recording.stamp), [])
	if (template === NEW_DELETION) return element("w:del", stampAttrs(recording.deletion, recording.stamp), [])

	return template
}

function runWith(run: XElement, text: string): XElement {
	const properties = run.children.filter((child): child is XElement => isElement(child) && child.name !== "m:t")
	const spaced = /^\s|\s$/.test(text)

	return element(run.name, run.attrs, [...properties, element("m:t", spaced ? [["xml:space", "preserve"]] : [], [text])])
}

// Pieces as elements: consecutive pieces under the same wrapper in one wrapper, consecutive characters of one
// run in one run.
function build(pieces: readonly Piece[], depth: number, recording: Recording): XChild[] {
	const out: XChild[] = []
	let at = 0

	while (at < pieces.length) {
		const piece = pieces[at] as Piece
		const wrapper = piece.chain[depth]

		if (wrapper !== undefined) {
			let end = at

			while (end < pieces.length && pieces[end]?.chain[depth] === wrapper) end++

			const made = wrapperFor(wrapper, recording)

			out.push(element(made.name, made.attrs, build(pieces.slice(at, end), depth + 1, recording)))
			at = end
			continue
		}

		if (piece.run !== undefined) {
			let text = ""
			let end = at

			while (end < pieces.length && pieces[end]?.run === piece.run && pieces[end]?.chain.length === depth)
				text += pieces[end++]?.text ?? ""

			out.push(runWith(piece.run, text))
			at = end
			continue
		}

		if (piece.node !== undefined) out.push(piece.node)

		at++
	}

	return out
}

// The units of an argument (its live ones too) and of its new content.
function argumentUnits(
	before: readonly XChild[],
	after: readonly XChild[],
	author: string,
	name: boolean
): { readonly old: readonly Unit[]; readonly live: readonly Unit[]; readonly fresh: readonly Unit[] } {
	const old: Unit[] = []
	const next: Unit[] = []

	collectUnits(before, [], false, false, author, old, name)
	collectUnits(after, [], false, false, author, next, name)

	return { old, live: old.filter(unit => unit.live), fresh: next.filter(unit => unit.kind !== "fixed") }
}

// Whether content of an equation breaks it into lines, as toLatex.ts reads it (a break inside an object breaks none),
// but for a run's m:brk: an edit makes its run plain.
function brokenLines(children: readonly XChild[]): boolean {
	return children.some(child => {
		if (!isElement(child) || OBJECTS.has(child.name)) return false

		const wrapper = revisionOf(child)

		if (wrapper !== undefined) return wrapper.kind === "ins" && brokenLines(child.children)
		if (child.name !== "m:r" && child.name !== "w:r") return brokenLines(containerContent(child))

		return child.children.some(part => isElement(part) && (part.name === "w:br" || part.name === "w:cr"))
	})
}

// Whether a unit is an alignment point (a bare & of a run that is neither text nor literal).
function isAlignment(unit: Unit): boolean {
	if (unit.kind !== "char" || unit.text !== "&") return false

	const looks = unit.node.children.find((child): child is XElement => isElement(child) && child.name === "m:rPr")?.children ?? []

	return !looks.some(look => isElement(look) && (look.name === "m:nor" || look.name === "m:lit") && isOn(valueOf(look)))
}

const PLAIN_RUN: XElement = element("m:r", [], [])

// The new content of an equation broken into lines with the alignment points of the old, which its LaTeX leaves out:
// each beside what it stood beside, else as far into what replaces that; gone with the text after it.
function withAlignments(live: readonly Unit[], fresh: readonly Unit[]): readonly Unit[] {
	// Alignment points, with the count of other units before each.
	const points: [Unit, number][] = []
	const others: Unit[] = []

	for (const unit of live) {
		if (isAlignment(unit)) points.push([unit, others.length])
		else others.push(unit)
	}

	if (points.length === 0) return fresh

	// Characters compared whatever their look: a run LaTeX has no look for is made anew.
	const bare = (unit: Unit): Unit => (unit.kind === "char" ? { ...unit, key: "" } : unit)
	const pairs = common(others.map(bare), fresh.map(bare))
	const out: Unit[] = []
	let pair = 0
	let from = 0

	for (const [unit, at] of points) {
		while ((pairs[pair]?.[0] ?? others.length) < at) pair++

		const [next, end] = pairs[pair] ?? [others.length, fresh.length]
		const [previous, start] = pairs[pair - 1] ?? [-1, -1]
		const kept = next === at && (at < others.length || previous === at - 1)

		if (!kept && end === start + 1) continue

		const to = Math.max(from, next === at && at < others.length ? end : Math.min(start + at - previous, end))

		appendAll(out, fresh.slice(from, to))
		from = to
		// One of a look LaTeX has no command for is made anew too.
		out.push(/[ ,]/.test(unit.key) ? { ...unit, key: "", node: PLAIN_RUN, chain: [], own: false } : { ...unit, chain: [], own: false })
	}

	appendAll(out, fresh.slice(from))

	return out
}

// The runs of new characters whose kept neighbour (the one before, else the one after) looks the same, their look
// (m:rPr) spelled as that one's: they stay one run.
function spelledRuns(
	live: readonly Unit[],
	fresh: readonly Unit[],
	pairs: readonly (readonly [number, number])[]
): ReadonlyMap<Unit, XElement> {
	const out = new Map<Unit, XElement>()
	const looks = (run: XElement): XElement | undefined =>
		run.children.find((child): child is XElement => isElement(child) && child.name === "m:rPr")
	const spell = (from: number, to: number, kept: Unit | undefined): void => {
		if (kept?.kind !== "char") return

		const look = looks(kept.node)
		const runs = new Map<XElement, XElement>()

		for (let k = from; k < to; k++) {
			const unit = fresh[k] as Unit

			if (unit.kind !== "char" || unit.key !== kept.key || out.has(unit)) continue

			let run = runs.get(unit.node)

			if (run === undefined) {
				run = element(unit.node.name, unit.node.attrs, [
					...(look === undefined ? [] : [look]),
					...unit.node.children.filter(child => !isElement(child) || child.name !== "m:rPr")
				])
				runs.set(unit.node, run)
			}

			out.set(unit, run)
		}
	}

	for (let k = 0; k <= pairs.length; k++) {
		const [before, after] = [pairs[k - 1], pairs[k]]
		const [from, to] = [before === undefined ? 0 : before[1] + 1, after?.[1] ?? fresh.length]

		if (from === to) continue

		spell(from, to, before === undefined ? undefined : live[before[0]])
		spell(from, to, after === undefined ? undefined : live[after[0]])
	}

	return out
}

// The new content of an argument: `before`'s, changed into `after`'s with what changed recorded. `name`: it is a
// function's name; `aligned`: it is a line of an equation that keeps its alignment points.
function diffArgument(
	before: readonly XChild[],
	after: readonly XChild[],
	recording: Recording,
	name: boolean,
	aligned: boolean
): XChild[] {
	let { old, live, fresh } = argumentUnits(before, after, recording.author, name)

	// A changed name keeps no letter of another look: it would read as several.
	if (name && (live.length !== fresh.length || live.some((unit, k) => unit.text !== fresh[k]?.text)))
		({ old, live, fresh } = argumentUnits(before, after, recording.author, false))

	if (aligned) fresh = withAlignments(live, fresh)

	const pairs = common(live, fresh)
	const spelled = spelledRuns(live, fresh, pairs)
	const pieces: Piece[] = []
	const partner = new Map(pairs)
	// Untracked, content the edit moves (wrapped in a new object, or out of one it takes away) keeps its changes.
	const carry = recording.track ? undefined : carrying(live, fresh, pairs, recording, spelled)
	const deleted = (unit: Unit): void => {
		if (carry !== undefined) {
			// Deleted content inside an object taken out stays deleted where it was.
			if (unit.kind === "object") appendAll(pieces, carry.dead(unit))

			return
		}

		if (unit.own) return

		if (unit.kind === "char") pieces.push({ text: unit.text, run: unit.node, chain: [...unit.chain, NEW_DELETION] })
		else pieces.push({ node: deletedObject(unit.node, recording), chain: unit.chain })
	}
	const inserted = (unit: Unit): void => {
		const carried = carry?.pieces.get(unit)

		if (carried !== undefined) pieces.push(carried)
		else if (unit.kind === "char")
			pieces.push({ text: unit.text, run: spelled.get(unit) ?? unit.node, chain: recording.track ? [NEW_INSERTION] : [] })
		else pieces.push({ node: recording.track ? insertedObject(unit.node, recording) : unit.node, chain: [] })
	}
	// Per live unit, the partner of the first one from it on that has one (past the end: all that is new).
	const upTo = new Array<number>(live.length + 1).fill(fresh.length)

	for (let k = live.length - 1; k >= 0; k--) upTo[k] = partner.get(k) ?? (upTo[k + 1] as number)

	let liveAt = 0
	let freshAt = 0
	const insertTo = (end: number): void => {
		while (freshAt < end) inserted(fresh[freshAt++] as Unit)
	}
	const emitOld = (unit: Unit): void => {
		if (unit.kind === "char") pieces.push({ text: unit.text, run: unit.node, chain: unit.chain })
		else pieces.push({ node: unit.node, chain: unit.chain })
	}

	for (const unit of old) {
		if (!unit.live) {
			// What replaces the content before a break or marker, or follows the last content, stays before it; with
			// no content at all, inside a range starting here.
			if (
				unit.kind === "fixed" &&
				(liveAt > 0
					? liveAt === live.length || !partner.has(liveAt - 1)
					: live.length === 0 && !(isRangeMarker(unit.node) && unit.node.name.endsWith("Start"))) &&
				unit.chain.every(wrapper => WRAPPERS[wrapper.name] !== "del")
			)
				insertTo(upTo[liveAt] as number)

			emitOld(unit)
			continue
		}

		const match = partner.get(liveAt)

		if (match === undefined) {
			deleted(unit)
		} else {
			// What is new before the match goes before it.
			insertTo(match)
			freshAt++

			if (unit.kind === "object")
				pieces.push({ node: diffObject(unit.node, fresh[match]?.node ?? unit.node, recording, name), chain: unit.chain })
			else emitOld(unit)
		}

		liveAt++
	}

	insertTo(fresh.length)

	return build(pieces, 0, recording)
}

// The content of an object's arguments (a matrix's cells), as children.
function argumentBodies(object: XElement): XChild[][] {
	const bodies: XChild[][] = []

	for (const arg of object.children) {
		if (!isArgument(arg)) continue

		for (const cell of arg.name === "m:mr" ? arg.children.filter(isArgument) : [arg])
			bodies.push(cell.children.filter(child => !isElement(child) || (child.name !== "m:argPr" && child.name !== "m:ctrlPr")))
	}

	return bodies
}

// Units of what an object holds, inside its wrappers (`chain`), each knowing the object.
function unitsInside(object: Unit, author: string): Unit[] {
	const out: Unit[] = []

	for (const body of argumentBodies(object.node)) {
		const inner: Unit[] = []

		collectUnits(body, object.chain, false, false, author, inner)

		for (const unit of inner) {
			if (!unit.live) continue

			const placed: Unit = { ...unit, parent: object }

			out.push(placed)

			if (placed.kind === "object") appendAll(out, unitsInside(placed, author))
		}
	}

	return out
}

// Deleted content (pending deletions) inside an object, as pieces; objects in `moved` went elsewhere whole.
function deadInside(object: XElement, chain: Chain, author: string, moved: ReadonlySet<XElement>): Piece[] {
	const pieces: Piece[] = []

	for (const body of argumentBodies(object)) {
		const inner: Unit[] = []

		collectUnits(body, chain, false, false, author, inner)

		for (const unit of inner) {
			if (unit.live) {
				if (unit.kind === "object" && !moved.has(unit.node)) appendAll(pieces, deadInside(unit.node, unit.chain, author, moved))
			} else if (unit.kind === "char") {
				pieces.push({ text: unit.text, run: unit.node, chain: unit.chain })
			} else if (unit.kind === "object") {
				pieces.push({ node: unit.node, chain: unit.chain })
			}
		}
	}

	return pieces
}

// What an untracked edit makes of new content: each unit of it standing for one of the content it took out (the
// characters and objects it moved, with the wrappers they had), the rest plain.
function carrying(
	live: readonly Unit[],
	fresh: readonly Unit[],
	pairs: readonly (readonly [number, number])[],
	recording: Recording,
	spelled: ReadonlyMap<Unit, XElement>
): { readonly pieces: ReadonlyMap<Unit, Piece>; dead(unit: Unit): Piece[] } {
	const kept = new Set(pairs.map(([at]) => at))
	const placed = new Set(pairs.map(([, at]) => at))
	const pool: Unit[] = []

	live.forEach((unit, at) => {
		if (kept.has(at)) return

		pool.push(unit)

		if (unit.kind === "object") appendAll(pool, unitsInside(unit, recording.author))
	})

	// Units of the pool taken, and objects of it something inside was taken from (not taken whole).
	const used = new Set<Unit>()
	const moved = new Set<XElement>()
	const touched = new Set<Unit>()
	const free = (unit: Unit): boolean => {
		if (used.has(unit) || (unit.kind === "object" && touched.has(unit))) return false

		for (let up = unit.parent; up !== undefined; up = up.parent) if (used.has(up)) return false

		return true
	}
	const take = (unit: Unit): void => {
		used.add(unit)

		if (unit.kind === "object") moved.add(unit.node)

		for (let up = unit.parent; up !== undefined; up = up.parent) touched.add(up)
	}
	// New units matched to free units of the pool, in order (the longest common subsequence).
	const matched = (units: readonly Unit[]): Map<Unit, Unit> => {
		const available = pool.filter(free)
		const out = new Map<Unit, Unit>()

		if (available.length === 0) return out

		for (const [a, b] of common(available, units)) {
			const from = available[a] as Unit

			// Taken in order, a unit inside one taken before is not free any more.
			if (!free(from)) continue

			take(from)
			out.set(units[b] as Unit, from)
		}

		return out
	}
	const unmatched = fresh.filter((_, at) => !placed.has(at))
	const first = matched(unmatched)
	const piece = (unit: Unit, sources: ReadonlyMap<Unit, Unit>): Piece => {
		const source = sources.get(unit)

		if (source !== undefined) {
			if (unit.kind === "char") return { text: unit.text, run: source.node, chain: source.chain }

			return { node: diffObject(source.node, unit.node, recording), chain: source.chain }
		}

		if (unit.kind === "char") return { text: unit.text, run: spelled.get(unit) ?? unit.node, chain: [] }

		return { node: carriedObject(unit.node), chain: [] }
	}
	// A new object, its arguments' content matched to what is left of the pool.
	const carriedObject = (object: XElement): XElement => {
		const body = (cell: XElement): XElement => {
			const head = cell.children.filter(child => isElement(child) && child.name === "m:argPr")
			const tail = cell.children.filter(child => isElement(child) && child.name === "m:ctrlPr")
			const inner: Unit[] = []

			collectUnits(
				cell.children.filter(child => !isElement(child) || (child.name !== "m:argPr" && child.name !== "m:ctrlPr")),
				[],
				false,
				false,
				recording.author,
				inner
			)

			const units = inner.filter(unit => unit.kind !== "fixed")
			const sources = matched(units)

			return element(cell.name, cell.attrs, [
				...head,
				...build(
					units.map(unit => piece(unit, sources)),
					0,
					recording
				),
				...tail
			])
		}

		return element(
			object.name,
			object.attrs,
			object.children.map(arg => {
				if (!isArgument(arg)) return arg
				if (arg.name !== "m:mr") return body(arg)

				return element(
					arg.name,
					arg.attrs,
					arg.children.map(cell => (isArgument(cell) ? body(cell) : cell))
				)
			})
		)
	}

	// Made at once, in order: what each new unit takes is decided before what is left of the pool is known.
	const pieces = new Map(unmatched.map(unit => [unit, piece(unit, first)] as const))

	return {
		pieces,
		dead: unit => (moved.has(unit.node) ? [] : deadInside(unit.node, unit.chain, recording.author, moved))
	}
}

function deletedObject(object: XElement, recording: Recording): XElement {
	const [marked] = markAll([object], "del", recording.deletion, recording.stamp)

	return isElement(marked) ? marked : object
}

function insertedObject(object: XElement, recording: Recording): XElement {
	const [marked] = markAll([object], "ins", recording.insertion, recording.stamp)

	return isElement(marked) ? marked : object
}

// Objects a function's name has its limits or scripts in, the name as their base.
const NAME_SCRIPTS: ReadonlySet<string> = new Set(["m:limLow", "m:limUpp", "m:sSub", "m:sSup", "m:sSubSup"])

// The same object with each argument's content diffed (a matrix's cells, each). `name`: it is a function's name.
function diffObject(before: XElement, after: XElement, recording: Recording, name = false): XElement {
	const afterArgs = writtenArguments(after)
	// A degree given to a root goes into the empty one it shows.
	const open = before.name === "m:rad" && afterArgs.some(arg => arg.name === "m:deg")
	let k = 0

	return element(
		before.name,
		before.attrs,
		before.children.map(child => {
			if (!isArgument(child) || hidden(before, child, open)) return child

			const other = afterArgs[k++]

			if (other === undefined) return child

			if (child.name === "m:mr") {
				const cells = other.children.filter(isArgument)
				let c = 0

				return element(
					child.name,
					child.attrs,
					child.children.map(cell => (isArgument(cell) ? diffArg(cell, cells[c++], recording) : cell))
				)
			}

			return diffArg(
				child,
				other,
				recording,
				child.name === "m:fName" || (name && child.name === "m:e" && NAME_SCRIPTS.has(before.name))
			)
		})
	)
}

function diffArg(before: XElement, after: XElement | undefined, recording: Recording, name = false, aligned = false): XElement {
	if (after === undefined) return before

	const head = before.children.filter(child => isElement(child) && child.name === "m:argPr")
	const tail = before.children.filter(child => isElement(child) && child.name === "m:ctrlPr")
	const body = before.children.filter(child => !isElement(child) || (child.name !== "m:argPr" && child.name !== "m:ctrlPr"))
	const fresh = after.children.filter(child => !isElement(child) || (child.name !== "m:argPr" && child.name !== "m:ctrlPr"))

	return element(before.name, before.attrs, [...head, ...diffArgument(body, fresh, recording, name, aligned), ...tail])
}

// Whether an edited line holds nothing but range markers and breaks, inserted ones too.
function lineEmpty(line: XElement): boolean {
	return line.children.every(
		child => !isElement(child) || isRangeMarker(child) || isBreak(child) || (WRAPPERS[child.name] === "ins" && lineEmpty(child))
	)
}

// Whether a run holds nothing but breaks.
function isBreak(node: XElement): boolean {
	return (
		(node.name === "m:r" || node.name === "w:r") &&
		node.children.every(part => isElement(part) && (part.name === "w:br" || part.name === "w:cr" || part.name.endsWith("rPr")))
	)
}

// The range markers of an empty line.
function markersOf(line: XElement): XElement[] {
	return line.children.filter(isElement).flatMap(child => (isRangeMarker(child) ? [child] : markersOf(child)))
}

// A line without the break at its end, which parted it from a line taken out. `free`: the break goes without a record.
function withoutLastBreak(line: XElement, free: boolean, author: string): XElement {
	const at = line.children.findLastIndex(child => !isRangeMarker(child))
	const last = line.children[at]

	if (!isElement(last)) return line

	let left: XElement[]

	if (isBreak(last)) {
		if (!free) return line

		left = []
	} else {
		const wrapper = revisionOf(last)

		if (wrapper?.kind !== "ins") return line

		const inner = withoutLastBreak(last, free || wrapper.author === author, author)

		if (inner === last) return line

		left = inner.children.length === 0 ? [] : [inner]
	}

	return element(line.name, line.attrs, [...line.children.slice(0, at), ...left, ...line.children.slice(at + 1)])
}

function isRangeMarker(node: XChild): boolean {
	return isElement(node) && node.name.startsWith("w:") && RANGE_MARKERS.has(node.name.slice(2))
}

// The equation `before` changed into `after` (the new equation), the change recorded (`track`) as Word records an
// edit of an equation with changes tracked: characters retyped as deleted and inserted runs, objects that changed shape
// deleted and inserted whole (their characters marked in m:ctrlPr). Untracked, what goes goes and what is new is
// plain. Either way the formatting and the changes `before` had stay.
// `insertion`, `deletion`: the ids of the two changes.
export function diffTrees(
	before: XElement,
	after: XElement,
	stamp: OmmlStamp,
	insertion: string,
	deletion: string,
	track = true
): XElement {
	const recording: Recording = { track, author: stamp.author, stamp, insertion, deletion }
	const old = lines(before)
	const fresh = lines(after)
	const isBroken = (equation: readonly XElement[]): boolean => equation.some(line => brokenLines(line.children))
	const aligned = isBroken(old)
	const edited = diffLines(old, fresh, recording, aligned)
	// Without a line break left it has no alignment points either.
	const changed = aligned && !isBroken(edited) ? diffLines(old, fresh, recording, false) : edited

	if (before.name !== "m:oMathPara") return changed[0] ?? before

	const kept = before.children.filter(child => !isElement(child) || child.name !== "m:oMath")

	return element(before.name, before.attrs, [...kept, ...changed])
}

// The lines `old` of an equation changed into `fresh`. `aligned`: they keep the alignment points the LaTeX leaves out.
function diffLines(old: readonly XElement[], fresh: readonly XElement[], recording: Recording, aligned: boolean): XElement[] {
	const { track, stamp } = recording
	const changed: XElement[] = []
	let gone = false

	for (let k = 0; k < Math.max(old.length, fresh.length); k++) {
		const line = old[k]
		const other = fresh[k]

		if (line === undefined) {
			if (other !== undefined) changed.push(track ? insertedTree(other, recording.insertion, stamp) : other)

			continue
		}

		const edited = diffArg(line, other ?? element("m:oMath", [], []), recording, false, aligned && other !== undefined)
		const last = changed[changed.length - 1]

		gone = other === undefined && last !== undefined && lineEmpty(edited)

		// A line taken out goes, its range markers to the end of the one before.
		if (gone && last !== undefined)
			changed[changed.length - 1] = element(last.name, last.attrs, [...last.children, ...markersOf(edited)])
		else changed.push(edited)
	}

	const end = changed[changed.length - 1]

	// The break before the last line goes with it.
	if (gone && end !== undefined) changed[changed.length - 1] = withoutLastBreak(end, !track, stamp.author)

	return changed
}

// ---- run properties ----------------------------------------------------------------------------------------

// The run properties (by default w:rPr) of an equation's first run that has them.
export function firstRunProperties(
	root: XElement,
	isRunProperties: (name: string) => boolean = name => name === "w:rPr"
): XElement | undefined {
	const stack: XElement[] = [root]

	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		if (next.name === "m:r") {
			const rPr = next.children.find((child): child is XElement => isElement(child) && isRunProperties(child.name))

			if (rPr !== undefined) return rPr
		}

		for (let k = next.children.length - 1; k >= 0; k--) {
			const child = next.children[k]

			if (isElement(child)) stack.push(child)
		}
	}

	return undefined
}

// The equation with `rPr` as the run properties of every run and object character (m:r's w:rPr, m:ctrlPr), as
// Word gives a new equation the formatting where it is typed.
export function withRunProperties(node: XElement, rPr: XElement): XElement {
	if (node.name === "m:r") {
		const kept = node.children.filter(child => !isElement(child) || child.name !== "w:rPr")
		const at = kept.findIndex(child => isElement(child) && child.name === "m:rPr") + 1

		return element(node.name, node.attrs, [...kept.slice(0, at), rPr, ...kept.slice(at)])
	}

	const children = node.children.map(child => (isElement(child) ? withRunProperties(child, rPr) : child))
	const changed = element(node.name, node.attrs, children)

	return OBJECTS.has(node.name) && controlOf(changed) === undefined ? withControl(changed, rPr) : changed
}
