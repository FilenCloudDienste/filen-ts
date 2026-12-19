import { OdfNs, XML_EVENTS_NS } from "../../odf/namespaces"
import { Namespaces, NodeKind, XmlError, parseXml, type XmlDocument } from "../../xml"
import { MACRO_PARSE_LIMITS, MACRO_PROJECT_LIMITS } from "../limits"
import type { MacroEventBinding, MacroModule, MacroModuleKind, MacroProject, MacroRefusedLibrary, MacroSource } from "../types"

// LibreOffice Basic in an ODF package: Basic/script-lc.xml names the libraries,
// Basic/<Lib>/script-lb.xml the modules of each, and Basic/<Lib>/<Module>.xml holds one module's source as character
// data. Event bindings (content.xml, styles.xml) are read only to list and classify them. Nothing here runs
// anything, and every byte is attacker data.
//
// - A linked library (library:link not "false") points outside the document: listed as refused, never read.
// - A password-protected library keeps encrypted p-code: listed as refused, its modules listed without source.
// - Parts are read with core/xml, which refuses internal DTD subsets (no entity expansion) and never fetches the
//   external DOCTYPE Basic parts carry.
// - Anything malformed or over a cap makes the whole project unreadable (fail closed): no partial project is
//   returned, so a crafted part can neither hide a module nor hide that the file has macros.
// - Only dom:click on a shape and form:performaction on a form button, bound to a Basic procedure of a readable
//   library of this document (location=document), are marked as possible triggers. Every other binding (dom:load,
//   dom:mouseover, form:on-focus, office:*, application or share locations, other languages) is listed and refused.
// - Dialogs/ (Basic dialogs, unsupported) and Scripts/ entries are listed and never run. A dialog definition
//   is parsed only to list the script:event bindings of its controls, which are never triggers: no dialog is shown.

const BASIC_PREFIX = "Basic/"
const SCRIPTS_PREFIX = "Scripts/"
const DIALOGS_PREFIX = "Dialogs/"
// The library list and index of Dialogs/, which name dialogs and bind nothing.
const DIALOG_INDEX_NAMES: ReadonlySet<string> = new Set(["dialog-lc.xml", "dialog-lb.xml"])
const LIBRARIES_PATH = "Basic/script-lc.xml"

// LibreOffice's own namespaces for the Basic parts (not the ODF script namespace of event listeners).
const LIBRARY_NS = "http://openoffice.org/2000/library"
const MODULE_NS = "http://openoffice.org/2000/script"
const DIALOG_NS = "http://openoffice.org/2000/dialog"

const SCRIPT_URL_SCHEME = "vnd.sun.star.script:"

// Event names listed by their usual prefix whatever prefix the file binds.
const EVENT_PREFIXES: ReadonlyMap<string, string> = new Map([
	[XML_EVENTS_NS, "dom"],
	[OdfNs.form, "form"],
	[OdfNs.office, "office"]
])

// Shapes a dom:click can be bound to (ODF 1.3 Part 3 §10.3-§10.10 drawing shapes, groups and frames).
const SHAPES: ReadonlySet<string> = new Set([
	"rect",
	"line",
	"polyline",
	"polygon",
	"regular-polygon",
	"path",
	"circle",
	"ellipse",
	"g",
	"page-thumbnail",
	"frame",
	"measure",
	"caption",
	"connector",
	"control",
	"custom-shape"
])

const MODULE_KINDS: ReadonlyMap<string, MacroModuleKind> = new Map([
	["normal", "standard"],
	["class", "class"],
	["document", "document"],
	["form", "form"]
])

// Bindings listed per document; later ones are not listed, and an unlisted binding is never a trigger.
export const BASIC_EVENT_LIMIT = 10_000
// Longer event names and script URLs are listed but never parsed or bound.
const EVENT_NAME_CHARS = 256
const SCRIPT_URL_CHARS = 4096

// A refusal: the project is present and unreadable for `reason`.
class BasicRefusal extends Error {
	constructor(reason: string) {
		super(reason)

		this.name = "BasicRefusal"
	}
}

function refuse(reason: string): never {
	throw new BasicRefusal(reason)
}

function folded(name: string): string {
	return name.toLowerCase()
}

// "true" in an XML boolean attribute; anything but an absent value or "false" counts as true, so an odd spelling
// never turns a link or a password off.
function flag(value: string | undefined): boolean {
	return value !== undefined && value.trim() !== "false"
}

// A library or module name that becomes a path segment: non-empty, within the identifier cap, no separators, no
// "." or ".." and no control characters.
function checkName(name: string | undefined, what: string): string {
	if (name === undefined || name.length === 0) {
		refuse(`A Basic ${what} has no name`)
	}

	if (name.length > MACRO_PARSE_LIMITS.identifierChars) {
		refuse(`A Basic ${what} name is longer than the limit`)
	}

	if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
		refuse(`A Basic ${what} name is not a valid name`)
	}

	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		if (code < 0x20 || code === 0x7f) {
			refuse(`A Basic ${what} name is not a valid name`)
		}
	}

	return name
}

interface Part {
	readonly document: XmlDocument
	readonly namespaces: Namespaces
	readonly root: number
}

function parsePart(bytes: Uint8Array, uri: string, localName: string, path: string): Part {
	const document = parseXml(bytes)
	const namespaces = new Namespaces(document)
	const root = document.documentElement()

	if (root < 0 || !namespaces.is(root, uri, localName)) {
		refuse(`${path} is not a Basic ${localName} part`)
	}

	return { document, namespaces, root }
}

async function readPart(source: MacroSource, path: string): Promise<Uint8Array> {
	const bytes = await source.read(path)

	if (bytes === undefined) {
		refuse(`${path} is missing`)
	}

	return bytes
}

// Child elements {uri}localName of `node`.
function* children(part: Part, node: number, uri: string, localName: string): Generator<number> {
	for (let child = part.document.firstChildElement(node); child >= 0; child = part.document.nextSiblingElement(child)) {
		if (part.namespaces.is(child, uri, localName)) {
			yield child
		}
	}
}

interface LibraryEntry {
	readonly name: string
	readonly linked: boolean
}

// script-lc.xml: the document's libraries, in order.
function readLibraries(bytes: Uint8Array): LibraryEntry[] {
	const part = parsePart(bytes, LIBRARY_NS, "libraries", LIBRARIES_PATH)
	const libraries: LibraryEntry[] = []
	const seen = new Set<string>()

	for (const node of children(part, part.root, LIBRARY_NS, "library")) {
		if (libraries.length >= MACRO_PROJECT_LIMITS.modules) {
			refuse("The document has more Basic libraries than the limit")
		}

		const name = checkName(part.namespaces.attribute(node, LIBRARY_NS, "name"), "library")
		const key = folded(name)

		if (seen.has(key)) {
			refuse("Two Basic libraries have the same name")
		}

		seen.add(key)
		libraries.push({ name, linked: flag(part.namespaces.attribute(node, LIBRARY_NS, "link")) })
	}

	return libraries
}

interface LibraryIndex {
	readonly modules: readonly string[]
	readonly readOnly: boolean
	readonly passwordProtected: boolean
}

// script-lb.xml: the module names of one library.
function readLibraryIndex(bytes: Uint8Array, path: string, budget: { modules: number }): LibraryIndex {
	const part = parsePart(bytes, LIBRARY_NS, "library", path)
	const modules: string[] = []
	const seen = new Set<string>()

	for (const node of children(part, part.root, LIBRARY_NS, "element")) {
		if (++budget.modules > MACRO_PROJECT_LIMITS.modules) {
			refuse("The document has more Basic modules than the limit")
		}

		const name = checkName(part.namespaces.attribute(node, LIBRARY_NS, "name"), "module")
		const key = folded(name)

		if (seen.has(key)) {
			refuse("Two Basic modules of one library have the same name")
		}

		seen.add(key)
		modules.push(name)
	}

	return {
		modules,
		readOnly: flag(part.namespaces.attribute(part.root, LIBRARY_NS, "readonly")),
		passwordProtected: flag(part.namespaces.attribute(part.root, LIBRARY_NS, "passwordprotected"))
	}
}

// <Module>.xml: the module's kind and source.
function readModule(bytes: Uint8Array, path: string): { readonly kind: MacroModuleKind; readonly source: string } {
	const part = parsePart(bytes, MODULE_NS, "module", path)
	const language = part.namespaces.attribute(part.root, MODULE_NS, "language")

	if (language !== undefined && language !== "StarBasic") {
		refuse(`${path} is not in StarBasic`)
	}

	const type = part.namespaces.attribute(part.root, MODULE_NS, "moduleType")
	const kind = type === undefined ? "standard" : MODULE_KINDS.get(type)

	if (kind === undefined) {
		refuse(`${path} has an unknown module type`)
	}

	const source = part.document.textContent(part.root)

	if (source.length > MACRO_PROJECT_LIMITS.sourcePerModule) {
		refuse(`${path} is larger than the limit`)
	}

	return { kind, source }
}

// --- Event bindings ---

export interface BasicScriptUrl {
	readonly library: string
	readonly module: string
	readonly procedure: string
	// The query's language and location, undefined when absent.
	readonly language: string | undefined
	readonly location: string | undefined
}

function decoded(text: string): string | undefined {
	try {
		return decodeURIComponent(text)
	} catch {
		return undefined
	}
}

// A `vnd.sun.star.script:Lib.Module.Proc?language=Basic&location=document` URL; undefined for anything else
// (another scheme, not exactly three non-empty name parts, a repeated or undecodable query parameter).
export function parseScriptUrl(url: string): BasicScriptUrl | undefined {
	if (url.length > SCRIPT_URL_CHARS || url.slice(0, SCRIPT_URL_SCHEME.length).toLowerCase() !== SCRIPT_URL_SCHEME) {
		return undefined
	}

	const rest = url.slice(SCRIPT_URL_SCHEME.length)
	const question = rest.indexOf("?")
	const path = decoded(question < 0 ? rest : rest.slice(0, question))
	const names = path?.split(".")

	if (names?.length !== 3 || names.some(name => name.length === 0)) {
		return undefined
	}

	let language: string | undefined
	let location: string | undefined

	if (question >= 0) {
		for (const pair of rest.slice(question + 1).split("&")) {
			const equals = pair.indexOf("=")
			const key = decoded(equals < 0 ? pair : pair.slice(0, equals))
			const value = decoded(equals < 0 ? "" : pair.slice(equals + 1))

			if (key === undefined || value === undefined) {
				return undefined
			}

			if (key === "language") {
				if (language !== undefined) {
					return undefined
				}

				language = value
			} else if (key === "location") {
				if (location !== undefined) {
					return undefined
				}

				location = value
			}
		}
	}

	const [library = "", module = "", procedure = ""] = names

	return { library, module, procedure, language, location }
}

type Owner = "shape" | "button" | "other"

// An event binding as read, before it is checked against the libraries.
interface RawBinding {
	readonly event: string
	// Resolved event name: {uri}local, undefined when the prefix is unbound.
	readonly eventUri: string | undefined
	readonly eventLocal: string
	readonly owner: Owner
	readonly url: BasicScriptUrl | undefined
	// script:macro-name's "document:" or "application:" prefix (older files).
	readonly macroLocation: string | undefined
	// script:language names Basic: required of the macro-name form, whose name carries no language.
	readonly basicLanguage: boolean
}

// The element an office:event-listeners list belongs to.
function ownerOf(part: Part, listener: number): Owner {
	const list = part.document.parent(listener)

	if (list <= 0 || !part.namespaces.is(list, OdfNs.office, "event-listeners")) {
		return "other"
	}

	const owner = part.document.parent(list)

	if (owner <= 0 || part.document.kinds[owner] !== NodeKind.Element) {
		return "other"
	}

	const uri = part.namespaces.elementUri(owner)
	const local = part.document.localName(owner)

	if (uri === OdfNs.draw && SHAPES.has(local)) {
		return "shape"
	}

	if (uri === OdfNs.dr3d && local === "scene") {
		return "shape"
	}

	return uri === OdfNs.form && local === "button" ? "button" : "other"
}

// `Lib.Module.Proc`, optionally prefixed with its location ("document:Standard.Module1.Main"), as older files write
// script:macro-name.
function macroNameBinding(name: string): { readonly url: BasicScriptUrl | undefined; readonly location: string | undefined } {
	if (name.length > SCRIPT_URL_CHARS) {
		return { url: undefined, location: undefined }
	}

	const colon = name.indexOf(":")
	const location = colon < 0 ? undefined : name.slice(0, colon)
	const names = (colon < 0 ? name : name.slice(colon + 1)).split(".")

	if (names.length !== 3 || names.some(part => part.length === 0)) {
		return { url: undefined, location }
	}

	const [library = "", module = "", procedure = ""] = names

	return { url: { library, module, procedure, language: undefined, location }, location }
}

const EVENT_LISTENER = Uint8Array.from("event-listener", char => char.charCodeAt(0))

// The Basic procedure of this document a click or button binding names.
export interface BasicTriggerTarget {
	readonly library: string
	readonly module: string
	readonly procedure: string
}

// The procedure a binding's target names when it can be a trigger: a `vnd.sun.star.script:Lib.Module.Proc` URL with
// language=Basic and location=document, or the older script:macro-name `document:Lib.Module.Proc`. undefined for
// anything else (another language, the user's own libraries, a malformed name). Readers use it to carry a shape's or
// a button's binding to the view; whether it runs is decided against the inspection (basicTriggerListed).
export function basicTriggerTarget(target: string): BasicTriggerTarget | undefined {
	const trimmed = target.trim()
	const isUrl = trimmed.slice(0, SCRIPT_URL_SCHEME.length).toLowerCase() === SCRIPT_URL_SCHEME
	const url = isUrl ? parseScriptUrl(trimmed) : macroNameBinding(trimmed).url

	if (url === undefined || url.location !== "document" || (isUrl && url.language !== "Basic")) {
		return undefined
	}

	return { library: url.library, module: url.module, procedure: url.procedure }
}

// Whether the inspection listed `target` as a trigger: a dom:click on a shape or a form:performaction on a button
// bound to a readable library of this document. Names compare without case, as Basic does.
export function basicTriggerListed(events: readonly MacroEventBinding[], target: BasicTriggerTarget): boolean {
	const library = folded(target.library)
	const module = folded(target.module)
	const procedure = folded(target.procedure)

	return events.some(
		event =>
			event.trigger && folded(event.library) === library && folded(event.module) === module && folded(event.procedure) === procedure
	)
}

// Whether `bytes` may contain "event-listener": a part without it has no binding and is never parsed. The search is on
// UTF-8 bytes; a part core/xml may read as UTF-16 (a byte-order mark or a 0x00 among its first two bytes) always
// counts as mentioning it, so a UTF-16 part's bindings are never skipped.
function mentionsListener(bytes: Uint8Array): boolean {
	const b0 = bytes[0]
	const b1 = bytes[1]

	if (b0 === 0 || b1 === 0 || b0 === 0xff || b0 === 0xfe) {
		return true
	}

	for (let at = bytes.indexOf(EVENT_LISTENER[0]!); at >= 0; at = bytes.indexOf(EVENT_LISTENER[0]!, at + 1)) {
		let k = 1

		while (k < EVENT_LISTENER.length && bytes[at + k] === EVENT_LISTENER[k]) {
			k++
		}

		if (k === EVENT_LISTENER.length) {
			return true
		}
	}

	return false
}

// Every script:event-listener of one part (content.xml or styles.xml), appended to `out` up to the listing cap.
function readBindings(bytes: Uint8Array, out: RawBinding[]): void {
	if (out.length >= BASIC_EVENT_LIMIT || !mentionsListener(bytes)) {
		return
	}

	const document = parseXml(bytes)
	const namespaces = new Namespaces(document)
	const part: Part = { document, namespaces, root: document.documentElement() }

	for (let node = 1; node < document.count && out.length < BASIC_EVENT_LIMIT; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "event-listener") {
			continue
		}

		if (namespaces.elementUri(node) !== OdfNs.script) {
			continue
		}

		const event = namespaces.attribute(node, OdfNs.script, "event-name") ?? ""
		const colon = event.indexOf(":")
		const prefix = colon < 0 ? "" : event.slice(0, colon)
		const eventLocal = colon < 0 ? event : event.slice(colon + 1)
		const eventUri = event.length > EVENT_NAME_CHARS || colon <= 0 ? undefined : namespaces.uri(node, prefix)
		const canonicalPrefix = eventUri === undefined ? undefined : EVENT_PREFIXES.get(eventUri)
		const href = namespaces.attribute(node, OdfNs.xlink, "href")
		const macroName = namespaces.attribute(node, OdfNs.script, "macro-name")
		const named = href === undefined && macroName !== undefined ? macroNameBinding(macroName) : undefined
		const language = namespaces.attribute(node, OdfNs.script, "language") ?? ""
		const languageColon = language.indexOf(":")

		out.push({
			event: canonicalPrefix === undefined ? event : `${canonicalPrefix}:${eventLocal}`,
			eventUri,
			eventLocal,
			owner: ownerOf(part, node),
			url: href === undefined ? named?.url : parseScriptUrl(href),
			macroLocation: named?.location,
			basicLanguage:
				language === "StarBasic" ||
				(languageColon > 0 &&
					language.slice(languageColon + 1) === "Basic" &&
					namespaces.uri(node, language.slice(0, languageColon)) === OdfNs.ooo)
		})
	}
}

// Whether `path` is a dialog definition (Dialogs/<Lib>/<Dialog>.xml), not a library list or index.
function isDialogDefinition(path: string): boolean {
	return path.startsWith(DIALOGS_PREFIX) && path.endsWith(".xml") && !DIALOG_INDEX_NAMES.has(path.slice(path.lastIndexOf("/") + 1))
}

// Every script:event of one dialog definition's controls, appended to `out` up to the listing cap. The event name is
// the dialog's own ("on-performaction"), or listener-type.listener-method in older files; the target is a script URL
// or the older Lib.Module.Proc form. These bindings are never triggers. Dialog definitions are small and always
// parsed, so a malformed one fails closed like a module.
function readDialogBindings(bytes: Uint8Array, path: string, out: RawBinding[]): void {
	const part = parsePart(bytes, DIALOG_NS, "window", path)
	const { document, namespaces } = part

	for (let node = part.root; node < document.count && out.length < BASIC_EVENT_LIMIT; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "event") {
			continue
		}

		if (namespaces.elementUri(node) !== MODULE_NS) {
			continue
		}

		const type = namespaces.attribute(node, MODULE_NS, "listener-type")
		const method = namespaces.attribute(node, MODULE_NS, "listener-method")
		const event = namespaces.attribute(node, MODULE_NS, "event-name") ?? (type === undefined ? "" : `${type}.${method ?? ""}`)
		const macroName = namespaces.attribute(node, MODULE_NS, "macro-name") ?? ""
		const isUrl = macroName.slice(0, SCRIPT_URL_SCHEME.length).toLowerCase() === SCRIPT_URL_SCHEME
		const named = isUrl ? undefined : macroNameBinding(macroName)

		out.push({
			event,
			eventUri: undefined,
			eventLocal: event,
			owner: "other",
			url: isUrl ? parseScriptUrl(macroName) : named?.url,
			macroLocation: named?.location,
			basicLanguage: namespaces.attribute(node, MODULE_NS, "language") === "StarBasic"
		})
	}
}

// Whether a binding may become a trigger: the event and owner, a Basic procedure, location=document, and a
// library and module this document holds and can show.
function isTrigger(binding: RawBinding, location: string, modules: ReadonlyMap<string, ReadonlySet<string>>): boolean {
	const url = binding.url

	if (url === undefined || location !== "document") {
		return false
	}

	const click = binding.eventUri === XML_EVENTS_NS && binding.eventLocal === "click" && binding.owner === "shape"
	const action = binding.eventUri === OdfNs.form && binding.eventLocal === "performaction" && binding.owner === "button"

	if (!click && !action) {
		return false
	}

	// A script URL names its language; the macro-name form relies on script:language.
	if (binding.macroLocation === undefined ? url.language !== "Basic" : !binding.basicLanguage) {
		return false
	}

	return modules.get(folded(url.library))?.has(folded(url.module)) === true
}

function bindingOf(binding: RawBinding, modules: ReadonlyMap<string, ReadonlySet<string>>): MacroEventBinding {
	const location = binding.macroLocation ?? binding.url?.location ?? ""

	return {
		event: binding.event,
		library: binding.url?.library ?? "",
		module: binding.url?.module ?? "",
		procedure: binding.url?.procedure ?? "",
		location,
		trigger: isTrigger(binding, location, modules)
	}
}

// --- The project ---

// What every project lists, readable or not: the Scripts/ and Dialogs/ entries, which never run.
function listedEntries(source: MacroSource): Pick<MacroProject, "container" | "language" | "xlm" | "scripts" | "dialogs"> {
	return {
		container: source.container,
		language: "basic",
		xlm: undefined,
		scripts: source.paths.filter(path => path.startsWith(SCRIPTS_PREFIX)),
		dialogs: source.paths.filter(path => path.startsWith(DIALOGS_PREFIX))
	}
}

export interface BasicReadOptions {
	// The package parts that can carry event bindings (content.xml, styles.xml), as stored.
	readonly eventParts?: readonly Uint8Array[]
}

async function readProject(source: MacroSource, options: BasicReadOptions): Promise<MacroProject> {
	const base = listedEntries(source)
	const modules: MacroModule[] = []
	const refusedLibraries: MacroRefusedLibrary[] = []
	// Readable (shown) modules by folded library and module name: the only targets a trigger can bind to.
	const shown = new Map<string, Set<string>>()
	const hasBasic = source.paths.some(path => path.startsWith(BASIC_PREFIX))

	if (hasBasic) {
		const libraries = readLibraries(await readPart(source, LIBRARIES_PATH))
		const budget = { modules: 0 }

		for (const library of libraries) {
			if (library.linked) {
				refusedLibraries.push({ name: library.name, reason: "linked" })

				continue
			}

			const indexPath = `${BASIC_PREFIX}${library.name}/script-lb.xml`
			const index = readLibraryIndex(await readPart(source, indexPath), indexPath, budget)

			if (index.passwordProtected) {
				refusedLibraries.push({ name: library.name, reason: "passwordProtected" })

				for (const name of index.modules) {
					modules.push({
						name,
						kind: "standard",
						library: library.name,
						source: undefined,
						attributes: [],
						hidden: false,
						readOnly: true,
						stomped: false
					})
				}

				continue
			}

			const names = new Set<string>()

			shown.set(folded(library.name), names)

			for (const name of index.modules) {
				const path = `${BASIC_PREFIX}${library.name}/${name}.xml`
				const module = readModule(await readPart(source, path), path)

				names.add(folded(name))
				modules.push({
					name,
					kind: module.kind,
					library: library.name,
					source: module.source,
					attributes: [],
					hidden: false,
					readOnly: index.readOnly,
					stomped: false
				})
			}
		}
	}

	const raw: RawBinding[] = []

	for (const part of options.eventParts ?? []) {
		readBindings(part, raw)
	}

	let dialogs = 0

	for (const path of base.dialogs) {
		if (!isDialogDefinition(path)) {
			continue
		}

		if (++dialogs > MACRO_PROJECT_LIMITS.modules) {
			refuse("The document has more Basic dialogs than the limit")
		}

		readDialogBindings(await readPart(source, path), path, raw)
	}

	return {
		...base,
		readable: true,
		name: "Basic",
		codepage: undefined,
		lockedForViewing: false,
		modules,
		refusedLibraries,
		projectReferences: [],
		events: raw.map(binding => bindingOf(binding, shown))
	}
}

// The Basic project of an ODF package's macro source (locateOdf), with its event bindings. Never throws for bad
// bytes: a malformed part or a cap makes the project unreadable with a reason.
export async function readBasicProject(source: MacroSource, options: BasicReadOptions = {}): Promise<MacroProject> {
	try {
		return await readProject(source, options)
	} catch (error) {
		if (error instanceof BasicRefusal || error instanceof XmlError) {
			return { ...listedEntries(source), readable: false, reason: error.message }
		}

		throw error
	}
}
