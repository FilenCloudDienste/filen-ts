import { useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import type { MacroProcedureInfo } from "@filen/office/core/macros/bridge/protocol"
import type { MacroEventBinding, MacroModule, MacroModuleKind } from "@filen/office/core/macros/types"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import { isMacroEventProcedure, macroEventKeys } from "@/features/office/macros/macroUi.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Run Macro list, Excel's Alt+F8. It lists the procedures the sandbox can
// start: public, parameterless Subs of standard modules, and Module.Sub of document modules. Event procedures
// (Workbook_Open, Auto_Open, Document_Open, *_Click…) are never bound to events; they form their own group and run
// only by explicit choice, behind a confirm. Procedures of a module that did not compile are listed disabled
// with the reason.

// Rows rendered at once; a filter narrows a longer list (a project may list up to MACRO_MAX_PROCEDURES).
export const RUN_MACRO_VISIBLE_ROWS = 500

interface Row {
	readonly procedure: MacroProcedureInfo
	// What the filter matches.
	readonly label: string
	// The names shown: the Sub alone, or Module and Sub, each sanitized and capped on its own.
	readonly parts: readonly string[]
	// The names with the module always, for the confirm.
	readonly qualified: readonly string[]
	readonly event: boolean
}

function rowsOf(
	procedures: readonly MacroProcedureInfo[],
	modules: readonly MacroModule[],
	events: readonly MacroEventBinding[] | undefined
): Row[] {
	const kinds = new Map<string, MacroModuleKind>()
	const eventKeys = events === undefined || events.length === 0 ? undefined : macroEventKeys(events)

	// By library and module: a LibreOffice Basic module's name is its library's own.
	const keyOf = (library: string | undefined, module: string): string =>
		library === undefined ? module.toLowerCase() : `${library.toLowerCase()}\u0000${module.toLowerCase()}`

	for (const module of modules) {
		kinds.set(keyOf(module.library, module.name), module.kind)
	}

	// How many procedures have each name, and each Module.Sub (LibreOffice Basic libraries may repeat it). A name never
	// holds the separator.
	const counts = new Map<string, number>()
	const moduleSub = (procedure: MacroProcedureInfo): string => `${procedure.module}\u0000${procedure.name}`.toLowerCase()

	for (const procedure of procedures) {
		for (const key of [procedure.name.toLowerCase(), moduleSub(procedure)]) {
			counts.set(key, (counts.get(key) ?? 0) + 1)
		}
	}

	const repeated = (key: string): boolean => (counts.get(key) ?? 0) > 1

	return procedures.map(procedure => {
		const kind = kinds.get(keyOf(procedure.library, procedure.module))
		const qualified =
			procedure.library !== undefined && repeated(moduleSub(procedure))
				? [procedure.library, procedure.module, procedure.name]
				: [procedure.module, procedure.name]
		// Standard modules' Subs by name while it is the only one, as Excel lists them; all others as Module.Sub.
		const parts = kind === "standard" && !repeated(procedure.name.toLowerCase()) ? [procedure.name] : qualified

		return {
			procedure,
			label: parts.join("."),
			parts,
			qualified,
			event: isMacroEventProcedure(procedure, kind, eventKeys)
		}
	})
}

export interface RunMacroDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	// From the sandbox (sandboxHost procedures()); undefined while it loads the project.
	procedures: readonly MacroProcedureInfo[] | undefined
	// From the inspection, for each procedure's module kind.
	modules: readonly MacroModule[]
	// ODF event bindings: a procedure bound to a document or control event (load, hover…) is an event procedure too;
	// one bound only to a click trigger (a button's form:performaction, a shape's dom:click) is not.
	events?: readonly MacroEventBinding[]
	// Why nothing can start now (the previous run's prompt is unanswered), or undefined.
	blockedReason?: PreviewKey
	onRun: (procedure: MacroProcedureInfo) => void
}

export function RunMacroDialog({ open, onOpenChange, procedures, modules, events, blockedReason, onRun }: RunMacroDialogProps) {
	const { t } = useTranslation("preview")
	const { t: tCommon } = useTranslation("common")
	const [selected, setSelected] = useState<number | null>(null)
	const [filter, setFilter] = useState("")
	// The event procedure waiting for its confirm.
	const [confirming, setConfirming] = useState<Row | null>(null)
	const rows = procedures === undefined ? [] : rowsOf(procedures, modules, events)
	const needle = filter.trim().toLowerCase()
	const matching = needle === "" ? rows : rows.filter(row => row.label.toLowerCase().includes(needle))
	const visible = matching.slice(0, RUN_MACRO_VISIBLE_ROWS)
	const regular = visible.filter(row => !row.event)
	const eventRows = visible.filter(row => row.event)
	// Only a row that is shown runs: the filter may have hidden the selected one.
	const selectedRow = visible.find(row => row.procedure.index === selected)
	const runnable = selectedRow !== undefined && selectedRow.procedure.notRunnable === undefined && blockedReason === undefined

	const close = (): void => {
		setConfirming(null)
		onOpenChange(false)
	}

	const run = (row: Row): void => {
		setConfirming(null)
		onOpenChange(false)
		onRun(row.procedure)
	}

	const start = (): void => {
		if (!runnable) {
			return
		}

		if (selectedRow.event) {
			setConfirming(selectedRow)
		} else {
			run(selectedRow)
		}
	}

	const renderGroup = (title: string, group: readonly Row[]) => (
		<div
			role="group"
			aria-label={title}
			className="flex flex-col gap-0.5"
		>
			<p className="px-2 py-1 text-xs font-medium text-muted-foreground">{title}</p>
			{group.map(row => {
				const reason = row.procedure.notRunnable

				return (
					<button
						key={row.procedure.index}
						type="button"
						role="option"
						aria-selected={row.procedure.index === selected}
						aria-disabled={reason !== undefined}
						data-slot="run-macro-row"
						className={cn(
							"flex flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-muted aria-selected:bg-muted",
							reason !== undefined && "opacity-60"
						)}
						onClick={() => {
							setSelected(row.procedure.index)
						}}
						onDoubleClick={() => {
							setSelected(row.procedure.index)

							if (reason === undefined && blockedReason === undefined) {
								if (row.event) {
									setConfirming(row)
								} else {
									run(row)
								}
							}
						}}
					>
						<MacroQualifiedName
							parts={row.parts}
							className="font-medium"
						/>
						{reason !== undefined && (
							<span className="text-xs text-muted-foreground">
								<Trans
									t={t}
									i18nKey="previewOfficeMacroRunListCannotRun"
									components={{
										reason: (
											<MacroText
												text={reason}
												field="status"
											/>
										)
									}}
								/>
							</span>
						)}
					</button>
				)
			})}
		</div>
	)

	return (
		<Dialog
			open={open}
			onOpenChange={next => {
				if (!next) {
					close()
				}
			}}
		>
			<DialogContent className="sm:max-w-lg">
				{confirming === null ? (
					<>
						<DialogHeader>
							<DialogTitle>{t("previewOfficeMacroRunListTitle")}</DialogTitle>
							<DialogDescription>{t("previewOfficeMacroRunListBody")}</DialogDescription>
						</DialogHeader>
						<Input
							aria-label={t("previewOfficeMacroRunListFilterLabel")}
							placeholder={t("previewOfficeMacroRunListFilter")}
							value={filter}
							onChange={event => {
								setFilter(event.target.value)
							}}
						/>
						{procedures === undefined && (
							<p
								role="status"
								className="flex items-center gap-2 text-muted-foreground"
							>
								<Spinner aria-hidden />
								{tCommon("loading")}
							</p>
						)}
						<div
							role="listbox"
							aria-label={t("previewOfficeMacroBannerLabel")}
							className="flex max-h-72 flex-col gap-2 overflow-y-auto"
						>
							{regular.length > 0 && renderGroup(t("previewOfficeMacroBannerLabel"), regular)}
							{eventRows.length > 0 && renderGroup(t("previewOfficeMacroRunListEvents"), eventRows)}
							{procedures !== undefined && visible.length === 0 && (
								<p className="px-2 py-1 text-muted-foreground">{t("previewOfficeMacroRunListEmpty")}</p>
							)}
							{matching.length > visible.length && (
								<p className="px-2 py-1 text-xs text-muted-foreground">
									{t("previewOfficeMacroRunListShowing", { shown: visible.length, total: matching.length })}
								</p>
							)}
						</div>
						{blockedReason !== undefined && <p className="text-muted-foreground">{t(blockedReason)}</p>}
						<DialogFooter>
							<Button
								variant="outline"
								onClick={close}
							>
								{t("previewOfficeMacroCancel")}
							</Button>
							<Button
								disabled={!runnable}
								onClick={start}
							>
								{t("previewOfficeMacroRun")}
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>
								<Trans
									t={t}
									i18nKey="previewOfficeMacroRunConfirmTitle"
									components={{
										name: <MacroQualifiedName parts={confirming.qualified} />
									}}
								/>
							</DialogTitle>
							<DialogDescription>{t("previewOfficeMacroRunEventBody")}</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button
								variant="outline"
								autoFocus
								onClick={() => {
									setConfirming(null)
								}}
							>
								{t("previewOfficeMacroBack")}
							</Button>
							<Button
								onClick={() => {
									run(confirming)
								}}
							>
								{t("previewOfficeMacroRun")}
							</Button>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	)
}
