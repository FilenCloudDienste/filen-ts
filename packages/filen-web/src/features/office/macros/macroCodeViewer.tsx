import { useId, useState } from "react"
import type { TFunction } from "i18next"
import { Trans, useTranslation } from "react-i18next"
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
import {
	MACRO_REFUSAL_LABELS,
	MACRO_SIGNATURE_LABELS,
	MACRO_STOMPING_WARNING,
	macroProjectDescriptor
} from "@/features/office/macros/macroUi.logic"
import type { PreviewKey } from "@/lib/i18n"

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

const MODULE_KIND_LABELS: Readonly<Record<MacroModuleKind, PreviewKey>> = Object.freeze({
	standard: "previewOfficeMacroModuleStandard",
	document: "previewOfficeMacroModuleDocument",
	class: "previewOfficeMacroModuleClass",
	form: "previewOfficeMacroModuleForm"
})

const SIGNATURE_FORMAT_LABELS: Readonly<Record<MacroSignatureFormat, PreviewKey>> = Object.freeze({
	legacy: "previewOfficeMacroSignatureFormatLegacy",
	agile: "previewOfficeMacroSignatureFormatAgile",
	v3: "previewOfficeMacroSignatureFormatV3",
	odf: "previewOfficeMacroSignatureFormatOdf"
})

type Entry = { readonly kind: "module"; readonly index: number } | { readonly kind: "xlm"; readonly index: number }

function moduleParts(module: MacroModule): readonly string[] {
	return module.library === undefined ? [module.name] : [module.library, module.name]
}

// "+N more" under a list cut at MACRO_VIEW_LIST_CAP, or nothing.
function MoreItems({ total }: { total: number }) {
	const { t } = useTranslation("preview")

	return total > MACRO_VIEW_LIST_CAP ? (
		<span
			data-slot="macro-more"
			className="text-xs text-muted-foreground"
		>
			{t("previewOfficeMacroViewMore", { count: total - MACRO_VIEW_LIST_CAP })}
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

// A certificate's validity, from either end or both.
function validity(t: TFunction<"preview">, details: MacroSignatureDetails): string {
	const from = details.notBefore === undefined ? undefined : formatDateTime(details.notBefore)
	const until = details.notAfter === undefined ? undefined : formatDateTime(details.notAfter)

	if (from !== undefined && until !== undefined) {
		return t("previewOfficeMacroSignatureValidRange", { from, until })
	}

	return from !== undefined
		? t("previewOfficeMacroSignatureValidFrom", { from })
		: t("previewOfficeMacroSignatureValidUntil", { until: until ?? "" })
}

function SignatureRow({ details }: { details: MacroSignatureDetails }) {
	const { t } = useTranslation("preview")

	return (
		<li
			data-slot="macro-signature"
			className="flex flex-col gap-0.5"
		>
			<span className="font-medium">
				{t("previewOfficeMacroSignatureRow", {
					format: t(SIGNATURE_FORMAT_LABELS[details.format]),
					state: t(MACRO_SIGNATURE_LABELS[details.state])
				})}
			</span>
			{details.subjectName !== undefined && (
				<span data-slot="macro-signature-subject">
					<Trans
						t={t}
						i18nKey="previewOfficeMacroSignatureSubject"
						components={{
							name: (
								<MacroText
									text={details.subjectName}
									field="certificateName"
								/>
							)
						}}
					/>
				</span>
			)}
			{details.issuerName !== undefined && (
				<span>
					<Trans
						t={t}
						i18nKey="previewOfficeMacroSignatureIssuer"
						components={{
							name: (
								<MacroText
									text={details.issuerName}
									field="certificateName"
								/>
							)
						}}
					/>
				</span>
			)}
			{(details.notBefore !== undefined || details.notAfter !== undefined) && (
				<span className="text-muted-foreground">{validity(t, details)}</span>
			)}
			{(details.digestAlgorithm !== undefined || details.signatureAlgorithm !== undefined) && (
				<span className="text-muted-foreground">
					<Trans
						t={t}
						i18nKey="previewOfficeMacroSignatureAlgorithm"
						components={{
							name: (
								<MacroText
									text={[details.digestAlgorithm, details.signatureAlgorithm]
										.filter(part => part !== undefined)
										.join(", ")}
									field="name"
								/>
							)
						}}
					/>
				</span>
			)}
		</li>
	)
}

function SignaturePanel({ signature, stomped }: { signature: MacroSignature; stomped: boolean }) {
	const { t } = useTranslation("preview")

	return (
		<section
			aria-label={t("previewOfficeMacroSignatureLabel")}
			data-slot="macro-signature-panel"
			className="flex flex-col gap-1 rounded-md border p-3"
		>
			<p>
				<span className="font-medium">
					{t("previewOfficeMacroSignatureState", { state: t(MACRO_SIGNATURE_LABELS[signature.state]) })}
				</span>
				{stomped && <span className="font-medium text-destructive">{` ${t(MACRO_STOMPING_WARNING)}`}</span>}
			</p>
			{signature.signatures.length > 0 && (
				<>
					<p className="text-xs text-muted-foreground">{t("previewOfficeMacroSignatureNamesNote")}</p>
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

// A module's badges, in their own scroll area so that any number of them leaves the code its room. index is the module's
// in the project, labelledBy the id of its name.
function ModuleDetails({
	module,
	index,
	findings,
	labelledBy
}: {
	module: MacroModule
	index: number
	findings: readonly MacroFinding[]
	labelledBy: string
}) {
	const { t } = useTranslation("preview")
	const own = findings.flatMap(finding => {
		const location = finding.locations?.find(({ module: at }) => at === index)

		return location === undefined ? [] : [{ kind: finding.kind, name: finding.name, line: location.line }]
	})

	return (
		<div
			role="group"
			aria-labelledby={labelledBy}
			tabIndex={0}
			className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto rounded-sm text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
		>
			<Badge variant="secondary">{t(MODULE_KIND_LABELS[module.kind])}</Badge>
			{module.hidden && <Badge variant="outline">{t("previewOfficeMacroViewHidden")}</Badge>}
			{module.readOnly && <Badge variant="outline">{t("previewOfficeMacroViewReadOnly")}</Badge>}
			{module.stomped && <Badge variant="destructive">{t("previewOfficeMacroViewStomped")}</Badge>}
			{own.map(finding => (
				<Badge
					key={`${finding.kind}\u0000${finding.name}\u0000${String(finding.line)}`}
					variant="destructive"
				>
					<Trans
						t={t}
						i18nKey="previewOfficeMacroViewBlocked"
						values={{ kind: t(MACRO_REFUSAL_LABELS[finding.kind]), line: finding.line }}
						components={{
							name: (
								<MacroText
									text={finding.name}
									field="name"
								/>
							)
						}}
					/>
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
	const { t } = useTranslation("preview")
	const listed: { readonly title: PreviewKey; readonly items: readonly string[] }[] = [
		{ title: "previewOfficeMacroViewRefusedLibraries", items: project.refusedLibraries.map(l => l.name) },
		{ title: "previewOfficeMacroViewProjectReferences", items: project.projectReferences },
		{ title: "previewOfficeMacroViewScripts", items: project.scripts },
		{ title: "previewOfficeMacroViewDialogs", items: project.dialogs }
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
						<p className="text-xs font-medium text-muted-foreground">{t(group.title)}</p>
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
					<p className="text-xs font-medium text-muted-foreground">{t("previewOfficeMacroViewEvents")}</p>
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
								{` ${t(binding.trigger ? "previewOfficeMacroViewEventTrigger" : "previewOfficeMacroViewEventRefused")}`}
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
	const { t } = useTranslation("preview")
	const [selected, setSelected] = useState<Entry>({ kind: "module", index: 0 })
	const nameId = useId()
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
						<Trans
							t={t}
							i18nKey="previewOfficeMacroViewTitle"
							components={{
								name: (
									<MacroText
										text={fileName}
										field="fileName"
									/>
								)
							}}
						/>
					</DialogTitle>
					<DialogDescription>
						{inspection.kind === "project"
							? t("previewOfficeMacroViewReviewOnlyProject", {
									descriptor: macroProjectDescriptor(t, inspection.project.language, inspection.signature.state)
								})
							: t("previewOfficeMacroViewReviewOnly")}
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
							<Trans
								t={t}
								i18nKey="previewOfficeMacroViewUnreadable"
								components={{
									reason: (
										<MacroText
											text={inspection.project.reason}
											field="status"
										/>
									)
								}}
							/>
						</p>
					)}
					{inspection.kind === "unreadable" && (
						<p className="text-destructive">
							<Trans
								t={t}
								i18nKey="previewOfficeMacroViewUnreadable"
								components={{
									reason: (
										<MacroText
											text={inspection.reason}
											field="status"
										/>
									)
								}}
							/>
						</p>
					)}
					{project?.lockedForViewing === true && (
						<p className="flex items-center gap-2">
							<Badge variant="outline">{t("previewOfficeMacroViewLocked")}</Badge>
							<span className="text-muted-foreground">{t("previewOfficeMacroViewLockedNote")}</span>
						</p>
					)}
					{project !== undefined && <ProjectExtras project={project} />}
					{xlm !== undefined && xlm.autoNames.length > 0 && (
						<p className="text-xs">
							{`${t("previewOfficeMacroViewXlmAutoNames")} `}
							{xlm.autoNames.slice(0, MACRO_VIEW_LIST_CAP).map((name, index) => (
								<span key={index}>
									{index > 0 ? ", " : ""}
									<MacroText
										text={name}
										field="name"
									/>
								</span>
							))}
							{xlm.autoNames.length > MACRO_VIEW_LIST_CAP &&
								` (${t("previewOfficeMacroViewMore", { count: xlm.autoNames.length - MACRO_VIEW_LIST_CAP })})`}
						</p>
					)}
					{entry !== undefined && (
						<div className="flex flex-1 flex-col gap-3 sm:min-h-80 sm:flex-row">
							<ul
								aria-label={t("previewOfficeMacroViewModules")}
								className="flex max-h-40 shrink-0 flex-col gap-0.5 overflow-y-auto sm:max-h-none sm:w-56"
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
												{...(entry.kind === "module" && entry.index === index ? { id: nameId } : {})}
												parts={moduleParts(item)}
												className="font-medium"
											/>
											<span className="text-xs text-muted-foreground">
												{t(MODULE_KIND_LABELS[item.kind])}
												{item.stomped ? ` · ${t("previewOfficeMacroViewMayDiffer")}` : ""}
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
											<span className="text-xs text-muted-foreground">{t("previewOfficeMacroViewXlmSheet")}</span>
										</button>
									</li>
								))}
							</ul>
							<div className="flex min-w-0 flex-1 flex-col gap-2">
								{module !== undefined && (
									<ModuleDetails
										// Another module's badges start at the top.
										key={entry.index}
										module={module}
										index={entry.index}
										findings={allFindings}
										labelledBy={nameId}
									/>
								)}
								<div
									data-slot="macro-source"
									className="relative min-h-48 flex-1 overflow-hidden rounded-md border"
								>
									{module !== undefined && module.source === undefined ? (
										<p className="p-3 text-muted-foreground">{t("previewOfficeMacroViewProtected")}</p>
									) : (
										<CodeEditor
											// A different module is a different document: remount.
											key={entry.kind === "module" ? `m${String(entry.index)}` : `x${String(entry.index)}`}
											// Out of flow: the code never adds to the box's height, it scrolls inside.
											className="absolute inset-0"
											doc={module !== undefined ? (module.source ?? "") : sheet === undefined ? "" : xlmText(sheet)}
											extensions={module !== undefined ? SOURCE_EXTENSIONS : PLAIN_EXTENSIONS}
											label={t("previewOfficeMacroViewCodeLabel")}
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
