// Shared types of the macro pipeline. Every string in these types is attacker
// data as read from the document: the UI passes it through sanitizeDisplay (display.ts) and renders it in <bdi>.

// What a format reader reports on open, before any project is parsed.
export interface MacroFacts {
	// A VBA project: an OOXML vbaProject part, a .doc Macros storage, an .xls _VBA_PROJECT_CUR storage or a .ppt
	// VBAInfoAtom with fHasMacros.
	readonly vba: boolean
	// ODF Basic/ libraries.
	readonly basic: boolean
	// ODF Scripts/ (Python, JavaScript, BeanShell): listed, never run.
	readonly scripts: boolean
	// Excel 4.0 macro sheets or Auto_Open/Auto_Close/Auto_Activate names: listed, never run.
	readonly xlm: boolean
}

export const NO_MACRO_FACTS: MacroFacts = Object.freeze({ vba: false, basic: false, scripts: false, xlm: false })

// A file whose only macros are a VBA project.
export const VBA_MACRO_FACTS: MacroFacts = Object.freeze({ ...NO_MACRO_FACTS, vba: true })

export function hasMacros(facts: MacroFacts): boolean {
	return facts.vba || facts.basic || facts.scripts || facts.xlm
}

export type MacroContainer = "ooxml" | "doc" | "xls" | "ppt" | "odf"

export type MacroSignatureFormat = "legacy" | "agile" | "v3" | "odf"

export interface MacroSignatureBlob {
	readonly format: MacroSignatureFormat
	readonly bytes: Uint8Array
}

// A located project, read lazily from the format host the document already has.
export interface MacroSource {
	readonly container: MacroContainer
	// SHA-256, lower-case hex, of the raw project bytes, signature parts excluded. Consent binds to it.
	readonly projectDigest: string
	// Stream paths relative to the project root, names separated by "/" ("PROJECT", "VBA/dir", "Basic/Lib/Mod.xml").
	readonly paths: readonly string[]
	// The stream's bytes, or undefined when there is no such stream; at most MACRO_PROJECT_LIMITS.projectBytes.
	read(path: string): Promise<Uint8Array | undefined>
	readonly signatures: readonly MacroSignatureBlob[]
}

// "notVerified" is an ODF macro signature, shown as present but never checked.
export type MacroSignatureState = "unsigned" | "valid" | "weak" | "certificateProblem" | "invalid" | "unverifiable" | "notVerified"

// One signature blob's result. The names are unverified and appear only in the details panel, labelled so, never
// in the banner.
export interface MacroSignatureDetails {
	readonly format: MacroSignatureFormat
	readonly state: MacroSignatureState
	readonly subjectName: string | undefined
	readonly issuerName: string | undefined
	// Certificate validity, in milliseconds since the epoch.
	readonly notBefore: number | undefined
	readonly notAfter: number | undefined
	// Display names of the digest and signature algorithms ("SHA-256", "RSA 2048").
	readonly digestAlgorithm: string | undefined
	readonly signatureAlgorithm: string | undefined
}

export interface MacroSignature {
	// The banner state: any invalid signature wins, otherwise the strongest.
	readonly state: MacroSignatureState
	readonly signatures: readonly MacroSignatureDetails[]
}

export type MacroLanguage = "vba" | "basic"

// VBA: dir TYPE 0x21 is standard, 0x22 with Document= is document, Class= is class, BaseClass= is form.
// Basic: script:moduleType normal/document/class/form.
export type MacroModuleKind = "standard" | "document" | "class" | "form"

// An `Attribute VB_*` line split off the source; per procedure when `member` is set.
export interface MacroAttribute {
	readonly name: string
	readonly value: string
	readonly member: string | undefined
}

export interface MacroModule {
	readonly name: string
	readonly kind: MacroModuleKind
	// The Basic library; undefined for VBA.
	readonly library: string | undefined
	// Decoded source without its attribute lines; undefined when the module cannot be read (a password-protected
	// Basic library).
	readonly source: string | undefined
	readonly attributes: readonly MacroAttribute[]
	// dir PRIVATE: hidden in Office's editor, listed here like every other module.
	readonly hidden: boolean
	readonly readOnly: boolean
	// The p-code may not match the source.
	readonly stomped: boolean
}

// A Basic library that is listed but never shown or run.
export interface MacroRefusedLibrary {
	readonly name: string
	readonly reason: "linked" | "passwordProtected"
}

// An ODF event binding. Only dom:click on a shape and form:performaction on a button bound to a
// document library can become triggers; every other binding is refused.
export interface MacroEventBinding {
	readonly event: string
	readonly library: string
	readonly module: string
	readonly procedure: string
	readonly location: string
	readonly trigger: boolean
}

export interface MacroXlmFormula {
	// A1 reference of the cell.
	readonly ref: string
	readonly formula: string
}

export interface MacroXlmSheet {
	readonly name: string
	readonly formulas: readonly MacroXlmFormula[]
}

export interface MacroXlm {
	readonly sheets: readonly MacroXlmSheet[]
	// Defined names Excel runs on its own (Auto_Open, Auto_Close, Auto_Activate, Auto_Deactivate, and names starting
	// with one of them), as written.
	readonly autoNames: readonly string[]
}

interface MacroProjectBase {
	readonly container: MacroContainer
	readonly language: MacroLanguage
	// Excel 4.0 macro sheets of the same document, when any.
	readonly xlm: MacroXlm | undefined
	// ODF Scripts/ entry paths.
	readonly scripts: readonly string[]
	// ODF Dialogs/ entry paths (Basic dialogs): listed, never shown or run.
	readonly dialogs: readonly string[]
}

export interface MacroProjectReadable extends MacroProjectBase {
	readonly readable: true
	readonly name: string
	readonly codepage: number | undefined
	// PROJECT DPB=: locked for viewing in Office, a UI lock only; the source is shown.
	readonly lockedForViewing: boolean
	readonly modules: readonly MacroModule[]
	readonly refusedLibraries: readonly MacroRefusedLibrary[]
	// Names of references to other VBA projects (REFERENCEPROJECT), which are refused.
	readonly projectReferences: readonly string[]
	readonly events: readonly MacroEventBinding[]
}

// A project that failed closed (unknown dir id, a cap, corrupt compression): View code and Run are disabled, and
// the banner still says the file contains macros.
export interface MacroProjectUnreadable extends MacroProjectBase {
	readonly readable: false
	readonly reason: string
}

export type MacroProject = MacroProjectReadable | MacroProjectUnreadable
