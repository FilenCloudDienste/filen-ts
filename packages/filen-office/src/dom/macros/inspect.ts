import { readBasicProject } from "../../core/macros/basic/odf"
import { MacroRefusal, isBadBytes, openMacroContainer, type MacroLocation } from "../../core/macros/locate"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import type { MacroCryptoDeps, MacroDer } from "../../core/macros/ovba/cmsVerify"
import { ovbaMacroProject, readOvbaProject } from "../../core/macros/ovba/modules"
import { verifyMacroSignatures } from "../../core/macros/ovba/signature"
import { stompedModules } from "../../core/macros/ovba/stomping"
import { readXlmBiff, readXlmOoxml, type XlmRead } from "../../core/macros/xlm"
import type { MacroContainer, MacroProject, MacroSignature, MacroSource } from "../../core/macros/types"
import { bytesSource, type ByteSource, type ZipArchive } from "../../core/opc"
import type { PdfSubtle } from "../../core/pdfsign"
import { createPdfDigest } from "../pdfedit/digest"

// The inspection entry: one call takes a document's bytes and returns its
// macro project (VBA or LibreOffice Basic, readable or not), the Excel 4.0 macro sheets, whether any module's p-code
// may differ from its source (stomping) and the verified signature state. It runs in the
// same-origin inspection worker, which the page kills after MACRO_INSPECTION_KILL_MS, and it only parses: nothing
// here reaches the interpreter (core/macros/lang), and no document byte is ever evaluated.
//
// Every byte is attacker data. The readers below enforce the caps of limits.ts themselves; this entry adds the cap on the
// ODF parts that carry event bindings. A container that cannot be opened, or a project that cannot be read, is
// reported as unreadable, never as "no macros": a damaged file must not hide that it has them. The result holds plain
// data only (no functions, no byte sources), so it crosses a worker boundary as is.

export type MacroInspection =
	// No VBA or Basic project. `xlm` may still list Excel 4.0 macro sheets or auto-run names.
	| { readonly kind: "none"; readonly xlm: XlmRead }
	// A project is (or may be) present but its container cannot be read; `container` is undefined when not even that
	// is known.
	| { readonly kind: "unreadable"; readonly container: MacroContainer | undefined; readonly reason: string; readonly xlm: XlmRead }
	| {
			readonly kind: "project"
			// Readable or failed closed (project.readable false: View code and Run stay disabled).
			readonly project: MacroProject
			// SHA-256, lower-case hex, of the raw project bytes, signature parts excluded: consent binds to it.
			readonly projectDigest: string
			readonly signature: MacroSignature
			// Some module's p-code may not be its source; shown together with the signature state, never instead of it.
			readonly stomped: boolean
			readonly xlm: XlmRead
	  }

export type InspectMacrosOptions = {
	// The time certificates are checked at, in milliseconds since the epoch; now when absent.
	readonly now?: number
} & (
	| {
			// The crypto and DER classes the signature check uses.
			readonly deps: MacroCryptoDeps
	  }
	| {
			// The DER classes the signature check uses, with the platform's WebCrypto. The caller passes them so that only a
			// worker bundles asn1js and pkijs.
			readonly der: MacroDer
	  }
)

// The ODF parts whose script:event-listener elements bind macros to events.
const ODF_EVENT_PARTS = ["content.xml", "styles.xml"] as const

const NO_XLM: XlmRead = Object.freeze({ kind: "none" })

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	let length = 0

	for (const part of parts) {
		length += part.length
	}

	const out = new Uint8Array(length)
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

// The parts of WebCrypto's SubtleCrypto the inspection uses.
interface PlatformSubtle extends PdfSubtle {
	digest(algorithm: "SHA-1", data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>
}

// The platform's WebCrypto (the worker's), or an error when the realm has none: signatures cannot be checked without
// it, and the project digest needs it too.
function platformDeps(der: MacroDer): MacroCryptoDeps {
	const crypto: unknown = Reflect.get(globalThis, "crypto")
	const subtle: unknown = typeof crypto === "object" && crypto !== null ? Reflect.get(crypto, "subtle") : undefined

	if (typeof subtle !== "object" || subtle === null) {
		throw new Error("WebCrypto is not available")
	}

	const webCrypto = subtle as PlatformSubtle

	return {
		subtle: webCrypto,
		createDigest: createPdfDigest,
		sha1: async parts => new Uint8Array(await webCrypto.digest("SHA-1", concat(parts))),
		der
	}
}

// What the container holds: where its project is, its XLM listing, and (ODF) the parts carrying event bindings.
interface Opened {
	readonly location: MacroLocation
	readonly xlm: XlmRead
	readonly eventParts: readonly Uint8Array[]
}

const NOTHING: Opened = Object.freeze({ location: Object.freeze({ kind: "none" }), xlm: NO_XLM, eventParts: [] })

async function odfEventParts(zip: ZipArchive): Promise<Uint8Array[]> {
	const parts: Uint8Array[] = []

	for (const name of ODF_EVENT_PARTS) {
		const entry = zip.get(name)

		if (entry === undefined) {
			continue
		}

		if (entry.uncompressedSize > MACRO_PROJECT_LIMITS.odfEventPartBytes) {
			throw new MacroRefusal(`${name} is larger than the limit for macro event bindings`)
		}

		parts.push(await zip.read(entry))
	}

	return parts
}

// Opens the container once (openMacroContainer, the one dispatch locateMacroProject uses too) and runs every reader
// on that one open: the project location, the XLM listing of a .xls or an OOXML package, and the ODF event parts.
async function open(source: ByteSource): Promise<Opened> {
	const opened = await openMacroContainer(source)
	const { location } = opened

	// No container, or (a flat document too large to read) one whose project cannot be read.
	if (opened.kind === "none") {
		return location.kind === "none" ? NOTHING : { location, xlm: NO_XLM, eventParts: [] }
	}

	if (opened.kind === "cfb") {
		return { location, xlm: await readXlmBiff(opened.cfb), eventParts: [] }
	}

	// A flat document carries its event bindings in itself.
	if (opened.kind === "flat") {
		if (location.kind !== "located") {
			return { location, xlm: NO_XLM, eventParts: [] }
		}

		return opened.document.length > MACRO_PROJECT_LIMITS.odfEventPartBytes
			? {
					location: {
						kind: "unreadable",
						container: "odf",
						reason: "The document is larger than the limit for macro event bindings"
					},
					xlm: NO_XLM,
					eventParts: []
				}
			: { location, xlm: NO_XLM, eventParts: [opened.document] }
	}

	const xlm = opened.pkg === undefined ? NO_XLM : await readXlmOoxml(opened.pkg)

	// The bindings matter only with a Basic project to bind to; content.xml is not parsed otherwise.
	if (location.kind !== "located" || location.source.container !== "odf") {
		return { location, xlm, eventParts: [] }
	}

	try {
		return { location, xlm, eventParts: await odfEventParts(opened.zip) }
	} catch (error) {
		// The project is there: an event part that cannot be read makes it unreadable, never absent.
		if (isBadBytes(error)) {
			return { location: { kind: "unreadable", container: "odf", reason: error.message }, xlm, eventParts: [] }
		}

		throw error
	}
}

async function readProject(
	source: MacroSource,
	xlm: XlmRead,
	eventParts: readonly Uint8Array[],
	deps: MacroCryptoDeps,
	now: number | undefined
): Promise<MacroInspection> {
	const verifyOptions = now === undefined ? {} : { now }

	if (source.container === "odf") {
		const project = await readBasicProject(source, { eventParts })
		// ODF signatures are listed as present and never verified in v1; the project is not needed for that.
		const signature = await verifyMacroSignatures(source, undefined, deps, verifyOptions)

		return { kind: "project", project, projectDigest: source.projectDigest, signature, stomped: false, xlm }
	}

	const result = await readOvbaProject(source)
	const stomped = result.ok ? stompedModules(result.project) : undefined
	const project = ovbaMacroProject(source.container, result, {
		...(xlm.kind === "found" ? { xlm: xlm.xlm } : {}),
		...(stomped === undefined ? {} : { stomped })
	})
	// An unreadable project's signatures cannot be checked: verifyMacroSignatures reports them as such.
	const signature = await verifyMacroSignatures(source, result.ok ? result.project : undefined, deps, verifyOptions)

	return {
		kind: "project",
		project,
		projectDigest: source.projectDigest,
		signature,
		stomped: stomped !== undefined && stomped.size > 0,
		xlm
	}
}

// Inspects a document's macros from its bytes. Never throws for malformed or hostile bytes (they end as "unreadable"
// or as an unreadable project); it throws only for a platform without WebCrypto or a bug, which the worker reports as
// a failed inspection.
export async function inspectMacros(bytes: Uint8Array | ByteSource, options: InspectMacrosOptions): Promise<MacroInspection> {
	const deps = "deps" in options ? options.deps : platformDeps(options.der)
	const source = bytes instanceof Uint8Array ? bytesSource(bytes) : bytes
	let opened: Opened

	try {
		opened = await open(source)
	} catch (error) {
		if (isBadBytes(error)) {
			return { kind: "unreadable", container: undefined, reason: error.message, xlm: NO_XLM }
		}

		throw error
	}

	const { location, xlm, eventParts } = opened

	if (location.kind === "none") {
		return { kind: "none", xlm }
	}

	if (location.kind === "unreadable") {
		return { kind: "unreadable", container: location.container, reason: location.reason, xlm }
	}

	return readProject(location.source, xlm, eventParts, deps, options.now)
}
