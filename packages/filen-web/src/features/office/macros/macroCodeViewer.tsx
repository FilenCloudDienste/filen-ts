import { useState } from "react"
import type { Extension } from "@codemirror/state"
import { EditorView, highlightSpecialChars } from "@codemirror/view"
import { codeEditorSetup, codeFillParent, codeLanguageSupport, codeReadOnly, codeTheme } from "@filen/office/dom/code"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import type {
	MacroModule,
	MacroModuleKind,
	MacroProjectReadable,
	MacroSignature,
	MacroSignatureDetails,
	MacroSignatureFormat,
	MacroXlmSheet
} from "@filen/office/core/macros/types"
import { CodeEditor } from "@filen/office/react/code"
import { cn } from "@filen/shared"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { formatDateTime } from "@/lib/formatDate"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import { MACRO_SIGNATURE_LABELS, MACRO_STOMPING_WARNING, macroProjectDescriptor } from "@/features/office/macros/macroUi.logic"
import { MACRO_REFUSAL_LABELS } from "@/features/office/macros/macroUi.logic"

// View code: a read-only listing of everything the inspection
// found. Nothing here runs or evaluates anything; the source is shown in a read-only CodeMirror, which renders it as
// text and marks every bidi control and control character (highlightSpecialChars plus BIDI_SPECIALS), so the code
// reads in the order it runs (Trojan Source).
//
// - Every module is listed, document, class, form and hidden ones included, with its kind, attributes and badges.
// - A project locked for viewing in Office (PROJECT DPB=) is shown anyway, with a badge: it is a UI lock, not
//   encryption, and the user must be able to review what they enable.
// - The signature panel shows each signature's state and, labelled unverified, the names in its certificate. The
//   stomping warning is shown together with the signature state, never instead of it.
// - Excel 4.0 macro sheets list their formulas; LibreOffice Scripts/ and Dialogs/ entries, protected or linked Basic
//   libraries and references to other projects are listed as never run.
// Every attacker string is sanitized and in a <bdi> (MacroText).

// The bidi controls CodeMirror's default set leaves unmarked (LRE, RLE, PDF, FSI); with its defaults (LRO, RLO, LRI,
// RLI, PDI) every embedding, override and isolate in U+202A-U+202E and U+2066-U+2069 is shown as a marker instead of
// reordering the text around it. Merged into the editor's one special-character configuration.
const BIDI_SPECIALS: Extension = highlightSpecialChars({ addSpecialChars: /[\u202a-\u202c\u2068]/u })

// Items of one list shown at once (attributes, event bindings, scripts…); the rest are counted. The inspection bounds
// these lists only by the source size, so a module can carry hundreds of thousands of attribute lines.
export const MACRO_VIEW_LIST_CAP = 200

// Read-only, VB highlighting, wrapped. Extension values hold no state, so every viewer shares one configuration.
const SOURCE_EXTENSIONS: Extension = [
	codeFillParent,
	codeEditorSetup(),
	BIDI_SPECIALS,
	codeTheme,
	codeReadOnly(true),
	codeLanguageSupport("vb"),
	EditorView.lineWrapping
]
const PLAIN_EXTENSIONS: Extension = [
	codeFillParent,
	codeEditorSetup(),
	BIDI_SPECIALS,
	codeTheme,
	codeReadOnly(true),
	EditorView.lineWrapping
]

const MODULE_KIND_LABELS: Readonly<Record<MacroModuleKind, string>> = Object.freeze({
	standard: "Module",
	document: "Document module",
	class: "Class module",
	form: "Form (code only; the form is not shown)"
})

const SIGNATURE_FORMAT_LABELS: Readonly<Record<MacroSignatureFormat, string>> = Object.freeze({
	legacy: "Legacy signature",
	agile: "Agile signature",
	v3: "V3 signature",
	odf: "OpenDocument signature"
})

type Entry = { readonly kind: "module"; readonly index: number } | { readonly kind: "xlm"; readonly index: number }

function moduleParts(module: MacroModule): readonly string[] {
	return module.library === undefined ? [module.name] : [module.library, module.name]
}

// "+N more" under a list cut at MACRO_VIEW_LIST_CAP, or nothing.
function MoreItems({ total }: { total: number }) {
	return total > MACRO_VIEW_LIST_CAP ? (
		<span
			data-slot="macro-more"
			className="text-xs text-muted-foreground"
		>
			{`+${String(total - MACRO_VIEW_LIST_CAP)} more`}
		</span>
	) : null
}

function xlmText(sheet: MacroXlmSheet): string {
	let text = ""

	for (const formula of sheet.formulas) {
		text += `${formula.ref}\t${formula.formula}\n`
	}

	return text
}

function SignatureRow({ details }: { details: MacroSignatureDetails }) {
	return (
		<li
			data-slot="macro-signature"
			className="flex flex-col gap-0.5"
		>
			<span className="font-medium">{`${SIGNATURE_FORMAT_LABELS[details.format]}: ${MACRO_SIGNATURE_LABELS[details.state]}`}</span>
			{details.subjectName !== undefined && (
				<span data-slot="macro-signature-subject">
					{"Name in certificate (unverified): "}
					<MacroText
						text={details.subjectName}
						field="certificateName"
					/>
				</span>
			)}
			{details.issuerName !== undefined && (
				<span>
					{"Issuer (unverified): "}
					<MacroText
						text={details.issuerName}
						field="certificateName"
					/>
				</span>
			)}
			{(details.notBefore !== undefined || details.notAfter !== undefined) && (
				<span className="text-muted-foreground">
					{`Valid ${details.notBefore === undefined ? "" : `from ${formatDateTime(details.notBefore)} `}${details.notAfter === undefined ? "" : `until ${formatDateTime(details.notAfter)}`}`}
				</span>
			)}
			{(details.digestAlgorithm !== undefined || details.signatureAlgorithm !== undefined) && (
				<span className="text-muted-foreground">
					{"Algorithm: "}
					<MacroText
						text={[details.digestAlgorithm, details.signatureAlgorithm].filter(part => part !== undefined).join(", ")}
						field="name"
					/>
				</span>
			)}
		</li>
	)
}

function SignaturePanel({ signature, stomped }: { signature: MacroSignature; stomped: boolean }) {
	return (
		<section
			aria-label="Signature"
			data-slot="macro-signature-panel"
			className="flex flex-col gap-1 rounded-md border p-3"
		>
			<p>
				<span className="font-medium">{`Signature: ${MACRO_SIGNATURE_LABELS[signature.state]}.`}</span>
				{stomped && <span className="font-medium text-destructive">{` ${MACRO_STOMPING_WARNING}`}</span>}
			</p>
			{signature.signatures.length > 0 && (
				<>
					<p className="text-xs text-muted-foreground">
						Anyone can make a certificate with any name, so a name here does not identify who wrote the macros.
					</p>
					<ul className="flex flex-col gap-2">
						{signature.signatures.map((details, index) => (
							<SignatureRow
								// Signatures have no identity of their own; the list never reorders.
								key={index}
								details={details}
							/>
						))}
					</ul>
				</>
			)}
		</section>
	)
}

function ModuleDetails({ module, findings }: { module: MacroModule; findings: readonly MacroFinding[] }) {
	const name = module.name.toLowerCase()
	const own = findings.filter(finding => finding.module.toLowerCase() === name)

	return (
		<div className="flex flex-wrap items-center gap-1.5 text-xs">
			<Badge variant="secondary">{MODULE_KIND_LABELS[module.kind]}</Badge>
			{module.hidden && <Badge variant="outline">Hidden in Office</Badge>}
			{module.readOnly && <Badge variant="outline">Read-only</Badge>}
			{module.stomped && <Badge variant="destructive">May not be the code Office runs</Badge>}
			{own.map(finding => (
				<Badge
					key={`${finding.kind}\u0000${finding.name}\u0000${String(finding.line)}`}
					variant="destructive"
				>
					{`Blocked: ${MACRO_REFUSAL_LABELS[finding.kind]} (`}
					<MacroText
						text={finding.name}
						field="name"
					/>
					{`, line ${String(finding.line)})`}
				</Badge>
			))}
			{module.attributes.slice(0, MACRO_VIEW_LIST_CAP).map((attribute, index) => (
				<Badge
					// Attributes are lines of the source, in order.
					key={index}
					data-macro-attribute=""
					variant="outline"
					className="font-mono"
				>
					<MacroText
						text={attribute.member === undefined ? attribute.name : `${attribute.member}.${attribute.name}`}
						field="name"
					/>
					{" = "}
					<MacroText
						text={attribute.value}
						field="name"
					/>
				</Badge>
			))}
			<MoreItems total={module.attributes.length} />
		</div>
	)
}

function ProjectExtras({ project }: { project: MacroProjectReadable }) {
	const listed: { readonly title: string; readonly items: readonly string[] }[] = [
		{
			title: "Basic libraries that are protected or outside the file (not shown or run)",
			items: project.refusedLibraries.map(l => l.name)
		},
		{ title: "References to other macro projects (refused)", items: project.projectReferences },
		{ title: "Scripts (Python, JavaScript or BeanShell; never run)", items: project.scripts },
		{ title: "Basic dialogs (not shown)", items: project.dialogs }
	]
	const events = project.events

	return (
		<>
			{listed.map(group =>
				group.items.length === 0 ? null : (
					<section
						key={group.title}
						className="flex flex-col gap-1"
					>
						<p className="text-xs font-medium text-muted-foreground">{group.title}</p>
						<ul className="flex flex-col text-xs">
							{group.items.slice(0, MACRO_VIEW_LIST_CAP).map((item, index) => (
								<li key={index}>
									<MacroText
										text={item}
										field="fileName"
									/>
								</li>
							))}
						</ul>
						<MoreItems total={group.items.length} />
					</section>
				)
			)}
			{events.length > 0 && (
				<section className="flex flex-col gap-1">
					<p className="text-xs font-medium text-muted-foreground">Event bindings (never run on their own)</p>
					<ul className="flex flex-col text-xs">
						{events.slice(0, MACRO_VIEW_LIST_CAP).map((binding, index) => (
							<li
								key={index}
								data-slot="macro-event-binding"
							>
								<MacroText
									text={binding.event}
									field="name"
								/>
								{" → "}
								<MacroQualifiedName parts={[binding.library, binding.module, binding.procedure]} />
								{binding.trigger ? " (runs only when clicked, after enabling)" : " (refused)"}
							</li>
						))}
					</ul>
					<MoreItems total={events.length} />
				</section>
			)}
		</>
	)
}

export interface MacroCodeViewerProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	fileName: string
	inspection: MacroInspection
	// Refused constructs found without running the code, shown as badges on their modules; undefined when not known.
	findings?: readonly MacroFinding[]
}

export function MacroCodeViewer({ open, onOpenChange, fileName, inspection, findings }: MacroCodeViewerProps) {
	const [selected, setSelected] = useState<Entry>({ kind: "module", index: 0 })
	const project = inspection.kind === "project" && inspection.project.readable ? inspection.project : undefined
	const xlm = inspection.xlm.kind === "found" ? inspection.xlm.xlm : (project?.xlm ?? undefined)
	const modules = project?.modules ?? []
	const sheets = xlm?.sheets ?? []
	// The first entry there is when the selection points past the lists (another document's inspection).
	const entry: Entry | undefined =
		selected.kind === "module" && selected.index < modules.length
			? selected
			: selected.kind === "xlm" && selected.index < sheets.length
				? selected
				: modules.length > 0
					? { kind: "module", index: 0 }
					: sheets.length > 0
						? { kind: "xlm", index: 0 }
						: undefined
	const module = entry?.kind === "module" ? modules[entry.index] : undefined
	const sheet = entry?.kind === "xlm" ? sheets[entry.index] : undefined
	const allFindings = findings ?? []

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
		>
			<DialogContent className="flex h-[85vh] flex-col gap-4 sm:max-w-5xl">
				<DialogHeader>
					<DialogTitle>
						{"Macros in "}
						<MacroText
							text={fileName}
							field="fileName"
						/>
					</DialogTitle>
					<DialogDescription>
						{inspection.kind === "project"
							? `${macroProjectDescriptor(inspection.project.language, inspection.signature.state)}. Shown for review only; nothing here runs.`
							: "Shown for review only; nothing here runs."}
					</DialogDescription>
				</DialogHeader>
				<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
					{inspection.kind === "project" && (
						<SignaturePanel
							signature={inspection.signature}
							stomped={inspection.stomped}
						/>
					)}
					{inspection.kind === "project" && !inspection.project.readable && (
						<p className="text-destructive">
							{"The macros can't be read: "}
							<MacroText
								text={inspection.project.reason}
								field="status"
							/>
						</p>
					)}
					{inspection.kind === "unreadable" && (
						<p className="text-destructive">
							{"The macros can't be read: "}
							<MacroText
								text={inspection.reason}
								field="status"
							/>
						</p>
					)}
					{project?.lockedForViewing === true && (
						<p className="flex items-center gap-2">
							<Badge variant="outline">Locked for viewing in Office</Badge>
							<span className="text-muted-foreground">Office hides this code; Filen shows it so you can review it.</span>
						</p>
					)}
					{project !== undefined && <ProjectExtras project={project} />}
					{xlm !== undefined && xlm.autoNames.length > 0 && (
						<p className="text-xs">
							{"Excel 4.0 names Office would run on its own (never run here): "}
							{xlm.autoNames.slice(0, MACRO_VIEW_LIST_CAP).map((name, index) => (
								<span key={index}>
									{index > 0 ? ", " : ""}
									<MacroText
										text={name}
										field="name"
									/>
								</span>
							))}
							{xlm.autoNames.length > MACRO_VIEW_LIST_CAP && ` (+${String(xlm.autoNames.length - MACRO_VIEW_LIST_CAP)} more)`}
						</p>
					)}
					{entry !== undefined && (
						<div className="flex min-h-80 flex-1 gap-3">
							<ul
								aria-label="Modules"
								className="flex w-56 shrink-0 flex-col gap-0.5 overflow-y-auto"
							>
								{modules.map((item, index) => (
									<li key={`m${String(index)}`}>
										<button
											type="button"
											aria-current={entry.kind === "module" && entry.index === index}
											data-slot="macro-module"
											className={cn(
												"flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-muted",
												entry.kind === "module" && entry.index === index && "bg-muted"
											)}
											onClick={() => {
												setSelected({ kind: "module", index })
											}}
										>
											<MacroQualifiedName
												parts={moduleParts(item)}
												className="font-medium"
											/>
											<span className="text-xs text-muted-foreground">
												{MODULE_KIND_LABELS[item.kind]}
												{item.stomped ? " · may differ" : ""}
											</span>
										</button>
									</li>
								))}
								{sheets.map((item, index) => (
									<li key={`x${String(index)}`}>
										<button
											type="button"
											aria-current={entry.kind === "xlm" && entry.index === index}
											data-slot="macro-xlm-sheet"
											className={cn(
												"flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-muted",
												entry.kind === "xlm" && entry.index === index && "bg-muted"
											)}
											onClick={() => {
												setSelected({ kind: "xlm", index })
											}}
										>
											<MacroText
												text={item.name}
												field="name"
												className="font-medium"
											/>
											<span className="text-xs text-muted-foreground">Excel 4.0 macro sheet (never run)</span>
										</button>
									</li>
								))}
							</ul>
							<div className="flex min-w-0 flex-1 flex-col gap-2">
								{module !== undefined && (
									<ModuleDetails
										module={module}
										findings={allFindings}
									/>
								)}
								<div
									data-slot="macro-source"
									className="min-h-0 flex-1 overflow-hidden rounded-md border"
								>
									{module !== undefined && module.source === undefined ? (
										<p className="p-3 text-muted-foreground">This module is protected and can&apos;t be shown.</p>
									) : (
										<CodeEditor
											// A different module is a different document: remount.
											key={entry.kind === "module" ? `m${String(entry.index)}` : `x${String(entry.index)}`}
											className="size-full"
											doc={module !== undefined ? (module.source ?? "") : sheet === undefined ? "" : xlmText(sheet)}
											extensions={module !== undefined ? SOURCE_EXTENSIONS : PLAIN_EXTENSIONS}
											label="Macro code (read-only)"
										/>
									)}
								</div>
							</div>
						</div>
					)}
				</div>
			</DialogContent>
		</Dialog>
	)
}
