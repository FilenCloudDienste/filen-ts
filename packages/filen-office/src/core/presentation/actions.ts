import { basicTriggerTarget } from "../macros/basic/odf"
import { isMacroIdentifier } from "../macros/lang/lexer"
import { own } from "../tables"
import type { Action, SlideRef } from "./model"

// Classification of PresentationML hyperlink actions (a:hlinkClick / a:hlinkHover on shapes and runs, ECMA-376
// Part 1 §21.1.2.3.5 and the ppaction:// verbs of §19.7 / MS-OI29500): what the show and the editor may do with
// them. Only http, https and mailto become links, opened after a click with the host shown; internal jumps and
// custom shows stay inside the deck; programs, macros, OLE verbs, files, other presentations and unknown schemes
// are refused: inert, kept in the file byte for byte, shown with their reason. Undefined means no action
// (ppaction://noaction, an empty link, a jump to a slide the deck does not have).

export interface ActionInput {
	// The action attribute ("ppaction://hlinksldjump"...), absent for a plain hyperlink.
	readonly action?: string
	// The r:id relationship's target, when the link has one.
	readonly target?: { readonly external: boolean; readonly target: string; readonly partName?: string }
}

export interface ActionContext {
	// The slide a part name is, when it is one of the deck's slides.
	slideOf(partName: string): SlideRef | undefined
}

const SHOW_JUMPS: Readonly<Record<string, Extract<Action, { kind: "internal" }>["jump"]>> = {
	nextslide: "next",
	previousslide: "previous",
	firstslide: "first",
	lastslide: "last",
	lastslideviewed: "lastViewed",
	endshow: "end"
}

const URL_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"])

// The query of a ppaction verb ("customshow?id=0&return=true"), names lower-cased.
function query(verb: string): Map<string, string> {
	const out = new Map<string, string>()
	const at = verb.indexOf("?")

	if (at < 0) return out

	for (const pair of verb.slice(at + 1).split("&")) {
		const equals = pair.indexOf("=")
		const name = (equals < 0 ? pair : pair.slice(0, equals)).trim().toLowerCase()

		if (name !== "" && !out.has(name)) out.set(name, equals < 0 ? "" : pair.slice(equals + 1).trim())
	}

	return out
}

function hasControlOrSpace(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index)

		if (code <= 0x20 || code === 0x7f) return true
	}

	return false
}

// A link target's verdict: a url for http, https and mailto, else refused as a file (file:, UNC, a relative or
// drive path) or a scheme (javascript:, data:, anything else).
export function classifyHref(href: string): Action {
	const trimmed = href.trim()
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(trimmed)?.[1]?.toLowerCase()

	if (scheme !== undefined && URL_SCHEMES.has(scheme) && !hasControlOrSpace(trimmed)) {
		if (scheme === "mailto" || /^https?:\/\/[^/?#\s]+/iu.test(trimmed)) return { kind: "url", href: trimmed }
	}

	// A one-letter "scheme" is a drive letter (C:\...).
	if (scheme === undefined || scheme === "file" || scheme.length === 1) return { kind: "refused", what: "file", raw: href }

	return { kind: "refused", what: "scheme", raw: href }
}

export function classifyAction(input: ActionInput, context: ActionContext): Action | undefined {
	const verb = (input.action ?? "").trim()
	const target = input.target

	if (verb === "") {
		if (target === undefined || target.target === "") return undefined
		if (!target.external) {
			const slide = target.partName === undefined ? undefined : context.slideOf(target.partName)

			// A plain internal link is a slide jump when it names a slide (some writers omit the verb).
			return slide === undefined ? { kind: "refused", what: "file", raw: target.target } : { kind: "slide", slide }
		}

		return classifyHref(target.target)
	}

	const lower = verb.toLowerCase()
	const name = lower.startsWith("ppaction://") ? (lower.slice("ppaction://".length).split("?")[0] ?? "") : undefined

	if (name === undefined) {
		// Not a ppaction verb: an unknown scheme in the action attribute.
		return { kind: "refused", what: "scheme", raw: verb }
	}

	switch (name) {
		case "noaction":
			return undefined
		case "media":
			return { kind: "media" }
		case "hlinksldjump": {
			if (target === undefined || target.external || target.partName === undefined) return undefined

			const slide = context.slideOf(target.partName)

			return slide === undefined ? undefined : { kind: "slide", slide }
		}
		case "hlinkshowjump": {
			const jump = own(SHOW_JUMPS, (query(lower).get("jump") ?? "").toLowerCase())

			return jump === undefined ? undefined : { kind: "internal", jump }
		}
		case "customshow": {
			const parameters = query(verb)
			const id = Number(parameters.get("id") ?? "")

			if (!Number.isInteger(id) || id < 0) return undefined

			return { kind: "customShow", id, returnAfter: (parameters.get("return") ?? "").toLowerCase() === "true" }
		}
		case "program":
			return { kind: "refused", what: "program", raw: target?.target ?? verb }
		case "macro":
			return { kind: "refused", what: "macro", raw: verb }
		case "ole":
			return { kind: "refused", what: "ole", raw: verb }
		case "hlinkfile":
		case "hlinkpres":
			return { kind: "refused", what: "file", raw: target?.target ?? verb }
		default:
			return { kind: "refused", what: "scheme", raw: verb }
	}
}

// Whether a run with this click action is drawn in the theme's link colour (hlink) rather than its own fill: a link
// that goes somewhere, unless recoloured (color "tx"). Playing the shape's media navigates nowhere, and a refused
// action is no link.
export function inLinkColor(action: Action | undefined): boolean {
	return action !== undefined && action.kind !== "media" && action.kind !== "refused" && action.color !== "tx"
}

// What a macro action (ppaction://macro?name=Proc or name=Module.Proc) may start. The action itself stays refused
// and inert in the model; this is read only where macros are enabled for the deck. A click action is a trigger for
// the named procedure; a hover action (a:hlinkHover on a shape, a:hlinkMouseOver on a run) never runs anything; a
// name that is not a procedure of this file's project (empty, qualified by another file or project, not an
// identifier) is "notInFile". Undefined when the action is not a macro action.
//
// An OpenDocument click binding (a refused "script" action, raw its target) is the same for a LibreOffice Basic
// procedure of this document (basicTriggerTarget), with its library: it names the procedure as Lib.Module.Proc.
export type MacroActionTrigger =
	| { readonly kind: "trigger"; readonly library?: string; readonly module?: string; readonly procedure: string }
	| { readonly kind: "refused"; readonly reason: "hover" | "notInFile" }

export function macroActionTrigger(action: Action | undefined, event: "click" | "hover"): MacroActionTrigger | undefined {
	if (action?.kind !== "refused" || (action.what !== "macro" && action.what !== "script")) return undefined
	if (event === "hover") return { kind: "refused", reason: "hover" }

	if (action.what === "script") {
		const target = basicTriggerTarget(action.raw)

		return target === undefined ? { kind: "refused", reason: "notInFile" } : { kind: "trigger", ...target }
	}

	const raw = action.raw.trim()

	if (!raw.toLowerCase().startsWith("ppaction://macro")) return { kind: "refused", reason: "notInFile" }

	const parts = (query(raw).get("name") ?? "").split(".")
	const procedure = parts.at(-1) ?? ""
	const module = parts.length === 2 ? parts[0] : undefined

	// The names the macro lexer reads as identifiers, so a procedure the project has is never refused here.
	if (parts.length > 2 || !isMacroIdentifier(procedure) || (module !== undefined && !isMacroIdentifier(module))) {
		return { kind: "refused", reason: "notInFile" }
	}

	return module === undefined ? { kind: "trigger", procedure } : { kind: "trigger", module, procedure }
}

// What classifyHyperlink reads of a PresentationML part: an element's r:id and attributes, and the part's
// relationships (pptx PartReader and OPC Relationships).
export interface HyperlinkReader {
	rel(node: number, local: string): string | undefined
	attr(node: number, local: string): string | undefined
}

export interface HyperlinkRelationships {
	byId(id: string): { readonly external: boolean; readonly target: string; readonly partName?: string | undefined } | undefined
}

// An a:hlinkClick / a:hlinkHover element classified: its r:id relationship's target and its action verb. `slideOf`
// is the caller's: which part names are slides it may jump to.
export function classifyHyperlink(
	reader: HyperlinkReader,
	relationships: HyperlinkRelationships,
	node: number,
	slideOf: ActionContext["slideOf"]
): Action | undefined {
	const id = reader.rel(node, "id")
	const target = id === undefined || id === "" ? undefined : relationships.byId(id)
	const action = reader.attr(node, "action")

	return classifyAction(
		{
			...(action === undefined ? {} : { action }),
			...(target === undefined
				? {}
				: {
						target: {
							external: target.external,
							target: target.target,
							...(target.partName === undefined ? {} : { partName: `/${target.partName}` })
						}
					})
		},
		{ slideOf }
	)
}
