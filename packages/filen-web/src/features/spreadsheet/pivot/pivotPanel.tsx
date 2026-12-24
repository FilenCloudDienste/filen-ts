import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { EllipsisVerticalIcon, FilterIcon, RefreshCwIcon, XIcon } from "lucide-react"
import type { PivotFunction, SheetPivotField, SheetPivotInfo, SheetPivotLayout } from "@filen/office/core/sheet"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import {
	PIVOT_AREAS,
	PIVOT_FUNCTION_KEYS,
	addField,
	fieldAxis,
	fieldUsed,
	hiddenKeys,
	moveEntry,
	removeEntry,
	removeField,
	reorderEntry,
	setFunction,
	setHidden,
	type PivotAreaName
} from "@/features/spreadsheet/pivot/pivot.logic"

// The PivotTable Fields pane beside the grid: the source's columns as a checklist (checked: in an area), the four areas
// (Filters, Columns, Rows, Values), each entry's menu (move, reorder, remove, summarize by), an item filter for a field
// in an axis area, the report layout, the data source and Refresh. Every change is one pivot.update the grid shows at
// once and one undo step. A table holding what the pane cannot change shows read-only, still refreshable.

export type PivotPanelState =
	| { readonly status: "loading" }
	| { readonly status: "gone" }
	| { readonly status: "ready"; readonly info: SheetPivotInfo }

export interface PivotPanelProps {
	readonly state: PivotPanelState
	readonly canEdit: boolean
	// Another source was asked for and its fields are not read yet: the layout cannot be changed meanwhile.
	readonly sourceChanging: boolean
	// An edit of the layout, given the one it goes on top of.
	readonly onLayout: (edit: (layout: SheetPivotLayout) => SheetPivotLayout) => void
	readonly onSource: (source: string) => void
	readonly onRefresh: () => void
	readonly onClose: () => void
	// The pane was opened on purpose (a new table, Show Field List): it takes focus; arriving in a table by moving the
	// active cell leaves focus in the grid, as Excel's field list does.
	readonly focus: boolean
	readonly onFocused: () => void
}

function ItemFilter({
	field,
	hidden,
	disabled,
	onApply
}: {
	field: SheetPivotField
	hidden: ReadonlySet<string>
	disabled: boolean
	onApply: (hidden: ReadonlySet<string>) => void
}) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const [draft, setDraft] = useState<ReadonlySet<string>>(hidden)
	const all = draft.size === 0

	return (
		<Popover
			open={open}
			onOpenChange={next => {
				if (next) setDraft(hidden)

				setOpen(next)
			}}
		>
			<PopoverTrigger
				render={
					<Button
						variant={hidden.size > 0 ? "secondary" : "ghost"}
						size="icon-xs"
						disabled={disabled}
						aria-label={t("previewSheetPivotFilterItems", { name: field.name })}
						title={t("previewSheetPivotFilterItems", { name: field.name })}
					/>
				}
			>
				<FilterIcon />
			</PopoverTrigger>
			<PopoverContent
				data-preview-surface
				align="end"
				aria-label={t("previewSheetPivotFilterItems", { name: field.name })}
				className="flex w-64 flex-col gap-2"
			>
				<div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							className="size-4 accent-primary"
							checked={all}
							onChange={event => {
								setDraft(event.target.checked ? new Set() : new Set(field.items.map(item => item.key)))
							}}
						/>
						{t("previewSheetPivotSelectAll")}
					</label>
					{field.items.map(item => (
						<label
							key={item.key}
							className="flex items-center gap-2 text-sm"
						>
							<input
								type="checkbox"
								className="size-4 accent-primary"
								checked={!draft.has(item.key)}
								onChange={event => {
									const next = new Set(draft)

									if (event.target.checked) next.delete(item.key)
									else next.add(item.key)

									setDraft(next)
								}}
							/>
							<span className="truncate">{item.label}</span>
						</label>
					))}
				</div>
				{field.more ? (
					<p className="text-xs text-muted-foreground">{t("previewSheetPivotMoreItems", { count: field.items.length })}</p>
				) : null}
				<Button
					size="sm"
					// Every item hidden shows nothing: Excel asks for one at least. The draft may hold items the source lost.
					disabled={!field.more && field.items.every(item => draft.has(item.key))}
					onClick={() => {
						setOpen(false)
						onApply(draft)
					}}
				>
					{t("previewSheetPivotFilterApply")}
				</Button>
			</PopoverContent>
		</Popover>
	)
}

function AreaEntry({
	label,
	area,
	index,
	count,
	fn,
	disabled,
	onChange
}: {
	label: string
	area: PivotAreaName
	index: number
	count: number
	fn: PivotFunction | undefined
	disabled: boolean
	onChange: (
		change:
			| { kind: "move"; to: PivotAreaName }
			| { kind: "order"; offset: -1 | 1 }
			| { kind: "remove" }
			| { kind: "fn"; fn: PivotFunction }
	) => void
}) {
	const { t } = useTranslation("preview")

	return (
		<li className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1 text-sm">
			<span className="truncate">{label}</span>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="icon-xs"
							disabled={disabled}
							aria-label={t("previewSheetPivotFieldMenu", { name: label })}
						/>
					}
				>
					<EllipsisVerticalIcon />
				</DropdownMenuTrigger>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuItem
						disabled={index === 0}
						onClick={() => {
							onChange({ kind: "order", offset: -1 })
						}}
					>
						{t("previewSheetPivotMoveUp")}
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={index >= count - 1}
						onClick={() => {
							onChange({ kind: "order", offset: 1 })
						}}
					>
						{t("previewSheetPivotMoveDown")}
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					{PIVOT_AREAS.filter(entry => entry.area !== area).map(entry => (
						<DropdownMenuItem
							key={entry.area}
							onClick={() => {
								onChange({ kind: "move", to: entry.area })
							}}
						>
							{t("previewSheetPivotMoveTo", { area: t(entry.key) })}
						</DropdownMenuItem>
					))}
					{fn === undefined ? null : (
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>{t("previewSheetPivotSummarize")}</DropdownMenuSubTrigger>
							<DropdownMenuSubContent data-preview-surface>
								<DropdownMenuRadioGroup
									value={fn}
									onValueChange={value => {
										const next = PIVOT_FUNCTION_KEYS.find(entry => entry.fn === value)?.fn

										if (next !== undefined) onChange({ kind: "fn", fn: next })
									}}
								>
									{PIVOT_FUNCTION_KEYS.map(entry => (
										<DropdownMenuRadioItem
											key={entry.fn}
											value={entry.fn}
										>
											{t(entry.key)}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuSubContent>
						</DropdownMenuSub>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							onChange({ kind: "remove" })
						}}
					>
						{t("previewSheetPivotRemove")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</li>
	)
}

function SourceField({
	source,
	disabled,
	changing,
	onSource
}: {
	source: string
	disabled: boolean
	changing: boolean
	onSource: (source: string) => void
}) {
	const { t } = useTranslation("preview")
	const [draft, setDraft] = useState(source)
	const [shown, setShown] = useState(source)

	// The table read again with another source: the field shows it.
	if (shown !== source) {
		setShown(source)
		setDraft(source)
	}

	return (
		<Field>
			<FieldLabel htmlFor="pivot-source">{t("previewSheetPivotSource")}</FieldLabel>
			<div className="flex gap-2">
				<Input
					id="pivot-source"
					className="font-mono leading-5"
					value={draft}
					disabled={disabled}
					// Not disabled: that would drop the focus of who pressed Enter here.
					readOnly={changing}
					onChange={event => {
						setDraft(event.target.value)
					}}
					onKeyDown={event => {
						if (event.key === "Enter" && !changing && draft.trim() !== "" && draft !== source) onSource(draft)
					}}
				/>
				<Button
					variant="outline"
					disabled={disabled || changing || draft.trim() === "" || draft === source}
					onClick={() => {
						onSource(draft)
					}}
				>
					{t("previewSheetPivotChangeSource")}
				</Button>
			</div>
		</Field>
	)
}

export function PivotPanel(props: PivotPanelProps) {
	const { t } = useTranslation("preview")
	const { state, onLayout } = props
	const heading = useRef<HTMLHeadingElement>(null)
	const focused = useEffectEvent(() => {
		props.onFocused()
	})
	const focus = props.focus

	useEffect(() => {
		if (!focus) return

		heading.current?.focus()
		focused()
	}, [focus])

	const body = (() => {
		if (state.status === "loading") return <p className="p-4 text-sm text-muted-foreground">{t("previewSheetPivotLoading")}</p>
		if (state.status === "gone") return <p className="p-4 text-sm text-muted-foreground">{t("previewSheetPivotGone")}</p>

		const { info } = state
		const layout = info.layout
		const readOnly = !props.canEdit || info.rewriteRefusal !== null
		const disabled = readOnly || props.sourceChanging
		const layoutItems = [
			{ value: "compact", label: t("previewSheetPivotLayoutCompact") },
			{ value: "tabular", label: t("previewSheetPivotLayoutTabular") }
		]
		const name = (field: number): string => info.fields[field]?.name ?? ""

		return (
			<div className="flex flex-col gap-4 p-4">
				{info.refreshRefusal !== null ? (
					<p className="rounded-xl bg-muted p-3 text-sm">{t("previewSheetPivotNoRefresh")}</p>
				) : info.rewriteRefusal !== null ? (
					<p className="rounded-xl bg-muted p-3 text-sm">{t("previewSheetPivotReadOnly")}</p>
				) : null}
				<Button
					variant="outline"
					disabled={!props.canEdit || info.refreshRefusal !== null}
					onClick={props.onRefresh}
				>
					<RefreshCwIcon data-icon="inline-start" />
					{t("previewSheetPivotRefresh")}
				</Button>
				<section
					className="flex flex-col gap-1"
					aria-label={t("previewSheetPivotFieldsHint")}
				>
					<h3 className="text-xs font-medium text-muted-foreground">{t("previewSheetPivotFieldsHint")}</h3>
					<ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
						{info.fields.map((field, index) => (
							<li
								// Fields are the source's columns, in order: their place is their identity.
								key={index}
								className="flex items-center justify-between gap-2"
							>
								<label className="flex min-w-0 items-center gap-2 text-sm">
									<input
										type="checkbox"
										className="size-4 accent-primary"
										checked={fieldUsed(layout, index)}
										disabled={disabled}
										onChange={event => {
											const checked = event.target.checked

											onLayout(before =>
												checked ? addField(before, index, field.numeric) : removeField(before, index)
											)
										}}
									/>
									<span className="truncate">{field.name}</span>
								</label>
								{fieldAxis(layout, index) === null ? null : (
									<ItemFilter
										field={field}
										hidden={hiddenKeys(layout, index)}
										disabled={disabled}
										onApply={hidden => {
											onLayout(before => setHidden(before, index, hidden))
										}}
									/>
								)}
							</li>
						))}
					</ul>
				</section>
				<div className="grid grid-cols-2 gap-3">
					{PIVOT_AREAS.map(({ area, key }) => {
						const entries =
							area === "values"
								? layout.values.map(value => ({ label: value.name ?? name(value.field), fn: value.fn }))
								: layout[area].map(field => ({ label: name(field), fn: undefined }))

						return (
							<section
								key={area}
								aria-label={t(key)}
								className="flex min-w-0 flex-col gap-1"
							>
								<h3 className="text-xs font-medium text-muted-foreground">{t(key)}</h3>
								{entries.length === 0 ? (
									<p className="rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground">
										{t("previewSheetPivotAreaEmpty")}
									</p>
								) : (
									<ul className="flex flex-col gap-1">
										{entries.map((entry, index) => (
											<AreaEntry
												key={`${area}-${String(index)}`}
												label={entry.label}
												area={area}
												index={index}
												count={entries.length}
												fn={entry.fn}
												disabled={disabled}
												onChange={change => {
													switch (change.kind) {
														case "move":
															onLayout(before => moveEntry(before, area, index, change.to, info.fields))
															break
														case "order":
															onLayout(before => reorderEntry(before, area, index, change.offset))
															break
														case "remove":
															onLayout(before => removeEntry(before, area, index))
															break
														case "fn":
															onLayout(before => setFunction(before, index, change.fn))
															break
													}
												}}
											/>
										))}
									</ul>
								)}
							</section>
						)
					})}
				</div>
				<Field>
					<FieldLabel htmlFor="pivot-layout">{t("previewSheetPivotLayout")}</FieldLabel>
					<Select
						items={layoutItems}
						value={layout.compact ? "compact" : "tabular"}
						disabled={disabled}
						onValueChange={value => {
							onLayout(before => ({ ...before, compact: value === "compact" }))
						}}
					>
						<SelectTrigger id="pivot-layout">
							<SelectValue />
						</SelectTrigger>
						<SelectContent data-preview-surface>
							<SelectGroup>
								{layoutItems.map(item => (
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
				<SourceField
					source={info.source}
					disabled={readOnly}
					changing={props.sourceChanging}
					onSource={props.onSource}
				/>
			</div>
		)
	})()

	return (
		<aside
			aria-label={t("previewSheetPivotPanel")}
			data-preview-surface
			className="flex h-full min-h-0 w-full flex-col bg-background"
			onKeyDown={event => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault()
					props.onClose()
				}
			}}
		>
			<header className="flex items-center justify-between border-b border-border px-4 py-2">
				<h2
					ref={heading}
					tabIndex={-1}
					className="text-sm font-semibold outline-none"
				>
					{t("previewSheetPivotPanel")}
				</h2>
				<TooltipIconButton
					label={t("previewSheetPivotPanelClose")}
					onClick={props.onClose}
				>
					<XIcon />
				</TooltipIconButton>
			</header>
			<div className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto">{body}</div>
		</aside>
	)
}
