import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeftIcon } from "lucide-react"
import { cn } from "@filen/shared"
import {
	delocalizeFormula,
	sheetFunction,
	signatureParts,
	type FunctionCategory,
	type SheetFunction,
	type SheetLocale
} from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import {
	FUNCTION_CATEGORIES,
	argumentFields,
	entryWithCall,
	functionCall,
	listedFunctions
} from "@/features/spreadsheet/formulas/insertFunction.logic"

// What a text result shows at most.
const SHOWN_TEXT = 120

// The dialog's state while open: the function list (search, category) or one function's arguments.
// `entry`: the formula being typed when the dialog opened, which the call is added to when no entry is open by then.
export type InsertFunctionState =
	| { readonly step: "pick"; readonly chosen: string | null; readonly entry: string | null }
	| { readonly step: "arguments"; readonly name: string; readonly fromPick: boolean; readonly entry: string | null }

function Signature({ entry, separator }: { entry: SheetFunction; separator: string }) {
	const { t } = useTranslation("preview")

	return (
		<p className="font-mono text-xs break-words text-muted-foreground">
			{signatureParts(entry, separator).map((part, index) => (
				<span key={index}>
					{part.id === undefined
						? part.text
						: part.optional === true
							? `[${t(`previewSheetArg_${part.id}`)}]`
							: t(`previewSheetArg_${part.id}`)}
				</span>
			))}
		</p>
	)
}

// Excel's Insert Function and Function Arguments dialogs (Calc's Function Wizard): a function found by name or
// category, then a field per argument, the call and the result the engine gives for it shown as they are typed.
// Insert leaves the call in the active cell's entry (added to an open formula), for Enter to commit as any edit.
export function InsertFunctionDialog({
	model,
	locale,
	state,
	onStateChange
}: {
	model: SheetGridModel
	locale: SheetLocale
	state: InsertFunctionState | null
	onStateChange: (state: InsertFunctionState | null) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	// Numbers show in the regional format the formula is typed in.
	const language = useRegionalLanguage()
	const id = useId()
	const [search, setSearch] = useState("")
	const [category, setCategory] = useState<FunctionCategory | "all">("all")
	const [values, setValues] = useState<string[]>([])
	const [preview, setPreview] = useState<{ readonly text: string; readonly error: boolean } | null>(null)
	const list = useRef<HTMLDivElement>(null)
	const separator = locale.argument
	const entry = state?.step === "arguments" ? sheetFunction(state.name) : undefined
	const listed = state?.step === "pick" ? listedFunctions(category, search) : []
	const chosen = state?.step === "pick" ? (listed.find(item => item.name === state.chosen) ?? listed[0]) : undefined
	const call = entry === undefined ? "" : functionCall(entry.name, values, separator)
	const categoryItems = [
		{ value: "all", label: t("previewSheetFunctionCategoryAll") },
		...FUNCTION_CATEGORIES.map(item => ({ value: item.category, label: t(item.key) }))
	]

	// The engine's result for the call as typed, written to no cell; a newer call's answer replaces an older one.
	useEffect(() => {
		if (entry === undefined) {
			return undefined
		}

		let live = true
		const { sheet } = model.getSnapshot()

		model.session.query("formulaPreview", { sheet, formula: `=${delocalizeFormula(call, locale)}` }).then(
			result => {
				if (!live) {
					return
				}

				if ("refused" in result) {
					setPreview(null)

					return
				}

				const value = result.value
				const text =
					value === null
						? ""
						: typeof value === "boolean"
							? value
								? "TRUE"
								: "FALSE"
							: typeof value === "number"
								? new Intl.NumberFormat(language, { maximumFractionDigits: 10 }).format(value)
								: value

				setPreview({ text: text.length > SHOWN_TEXT ? `${text.slice(0, SHOWN_TEXT)}…` : text, error: result.error })
			},
			() => {
				if (live) {
					setPreview(null)
				}
			}
		)

		return () => {
			live = false
		}
	}, [model, entry, call, locale, language])

	function close(): void {
		onStateChange(null)
		setSearch("")
		setCategory("all")
		setValues([])
		setPreview(null)
	}

	function toArguments(name: string): void {
		setValues([])
		setPreview(null)
		onStateChange({ step: "arguments", name, fromPick: true, entry: state?.entry ?? null })
	}

	function focusOption(index: number): void {
		list.current?.querySelectorAll<HTMLElement>("[role=option]")[index]?.focus()
	}

	// The list is one Tab stop, the chosen option: arrows, Home and End choose, Enter goes on to the arguments.
	function listKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		if (chosen === undefined) {
			return
		}

		if (event.key === "Enter") {
			event.preventDefault()
			toArguments(chosen.name)

			return
		}

		const index = listed.indexOf(chosen)
		const last = listed.length - 1
		const next =
			event.key === "ArrowDown"
				? Math.min(index + 1, last)
				: event.key === "ArrowUp"
					? Math.max(index - 1, 0)
					: event.key === "Home"
						? 0
						: event.key === "End"
							? last
							: null
		const target = next === null ? undefined : listed[next]

		if (next === null || target === undefined) {
			return
		}

		event.preventDefault()
		focusOption(next)
		onStateChange({ step: "pick", chosen: target.name, entry: state?.entry ?? null })
	}

	function insert(): void {
		if (entry === undefined) {
			return
		}

		const editing = model.getSnapshot().editing

		if (editing !== null) {
			model.setEditText(entryWithCall(editing.text, call))
		} else {
			model.startEditing(entryWithCall(state?.entry ?? null, call), "edit")
		}

		close()
	}

	if (state?.step === "arguments" && entry !== undefined) {
		const fields = argumentFields(entry, values)

		return (
			<FormDialog
				open
				pending={false}
				wide
				title={t("previewSheetFunctionArgumentsTitle", { name: entry.name })}
				submitLabel={t("previewSheetInsertFunctionAction")}
				cancelLabel={t("common:cancel")}
				canSubmit
				onOpenChange={open => {
					if (!open) {
						close()
					}
				}}
				onSubmit={event => {
					event.preventDefault()
					insert()
				}}
			>
				<div className="flex flex-col gap-3">
					<Signature
						entry={entry}
						separator={separator}
					/>
					<div className="flex max-h-[40dvh] flex-col gap-3 overflow-y-auto">
						{fields.map((field, index) => (
							<Field key={`${field.id}-${String(index)}`}>
								<FieldLabel htmlFor={`${id}-arg-${String(index)}`}>
									{field.optional
										? t("previewSheetFunctionOptionalArgument", { name: t(`previewSheetArg_${field.id}`) })
										: t(`previewSheetArg_${field.id}`)}
								</FieldLabel>
								<Input
									id={`${id}-arg-${String(index)}`}
									className="font-mono leading-5"
									value={values[index] ?? ""}
									autoComplete="off"
									spellCheck={false}
									autoFocus={index === 0}
									onChange={event => {
										const next = [...values]

										while (next.length < index) {
											next.push("")
										}

										next[index] = event.target.value
										setValues(next)
									}}
								/>
							</Field>
						))}
					</div>
					<div className="flex flex-col gap-1 rounded-md bg-muted/50 px-3 py-2 text-sm">
						<span
							data-function-call
							className="font-mono break-all"
						>
							={call}
						</span>
						<span
							role="status"
							className={cn("text-muted-foreground", preview?.error === true && "text-destructive")}
						>
							{preview === null ? "" : t("previewSheetFunctionResult", { value: preview.text })}
						</span>
					</div>
					{state.fromPick ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="self-start"
							onClick={() => {
								onStateChange({ step: "pick", chosen: entry.name, entry: state.entry })
							}}
						>
							<ArrowLeftIcon data-icon="inline-start" />
							{t("previewSheetFunctionBack")}
						</Button>
					) : null}
				</div>
			</FormDialog>
		)
	}

	return (
		<FormDialog
			open={state?.step === "pick"}
			pending={false}
			wide
			title={t("previewSheetInsertFunctionTitle")}
			submitLabel={t("previewSheetFunctionNext")}
			cancelLabel={t("common:cancel")}
			canSubmit={chosen !== undefined}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (chosen !== undefined) {
					toArguments(chosen.name)
				}
			}}
		>
			<div className="flex flex-col gap-3">
				<div className="grid gap-3 sm:grid-cols-2">
					<Field>
						<FieldLabel htmlFor={`${id}-search`}>{t("previewSheetFunctionSearch")}</FieldLabel>
						<Input
							id={`${id}-search`}
							className="leading-5"
							value={search}
							autoComplete="off"
							spellCheck={false}
							autoFocus
							onChange={event => {
								setSearch(event.target.value)
							}}
							onKeyDown={event => {
								if (event.key === "ArrowDown" && chosen !== undefined && !event.nativeEvent.isComposing) {
									event.preventDefault()
									focusOption(listed.indexOf(chosen))
								}
							}}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor={`${id}-category`}>{t("previewSheetFunctionCategory")}</FieldLabel>
						<Select
							items={categoryItems}
							value={category}
							onValueChange={(next: string | null) => {
								const found = FUNCTION_CATEGORIES.find(item => item.category === next)

								setCategory(found === undefined ? "all" : found.category)
							}}
						>
							<SelectTrigger id={`${id}-category`}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent data-preview-surface>
								<SelectGroup>
									{categoryItems.map(item => (
										<SelectItem
											key={item.value}
											value={item.value}
										>
											{item.label}
										</SelectItem>
									))}
								</SelectGroup>
							</SelectContent>
						</Select>
					</Field>
				</div>
				<div
					ref={list}
					role="listbox"
					aria-label={t("previewSheetFunctionList")}
					className="flex h-56 flex-col overflow-y-auto rounded-md border border-border p-1"
					onKeyDown={listKeyDown}
				>
					{listed.length === 0 ? (
						<p className="px-2 py-1.5 text-sm text-muted-foreground">{t("previewSheetFunctionNone")}</p>
					) : (
						listed.map(item => (
							<button
								key={item.name}
								type="button"
								role="option"
								aria-selected={item === chosen}
								tabIndex={item === chosen ? 0 : -1}
								className="shrink-0 rounded-sm px-2 py-1 text-left font-mono text-sm focus-ring aria-selected:bg-accent aria-selected:text-accent-foreground"
								onClick={() => {
									onStateChange({ step: "pick", chosen: item.name, entry: state?.entry ?? null })
								}}
								onDoubleClick={() => {
									toArguments(item.name)
								}}
							>
								{item.name}
							</button>
						))
					)}
				</div>
				{chosen === undefined ? null : (
					<Signature
						entry={chosen}
						separator={separator}
					/>
				)}
			</div>
		</FormDialog>
	)
}
