import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDownIcon, ArrowUpIcon, CopyIcon, PlusIcon, Trash2Icon } from "lucide-react"
import {
	DEFAULT_FILL_LISTS,
	columnName,
	sortByProblem,
	type SheetCellLooks,
	type SheetCommand,
	type SheetSortBy
} from "@filen/office/core/sheet"
import { entryText, type SheetGridModel } from "@filen/office/react/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { setSortFilterOpen, type SortFilterOpen } from "@/features/spreadsheet/data/sortFilterState"
import { listLabel, lookValue, looksOfKind, type LookPick } from "@/features/spreadsheet/data/cellLooks.logic"
import { LookLabel } from "@/features/spreadsheet/data/cellLooks"
import { headerNames, NAMED_COLUMNS } from "@/features/spreadsheet/data/headerCells"
import { useCustomLists } from "@/features/spreadsheet/fill/customLists"

// Excel's Sort dialog: levels (sort by a column, then by the next where it ties, up to 64), each on the cells' values
// (ascending, descending, or a custom list's order either way), a cell colour, a font colour or a conditional
// formatting icon (on top or on bottom), added, copied, removed and moved; whether the first row is a header;
// case-sensitive order; and the orientation (rows top to bottom by columns, or columns left to right by rows).

const MAX_LEVELS = 64

const UNREAD_LOOKS: SheetCellLooks = { fills: [], fonts: [], icons: [], undecided: true }

interface Level {
	readonly key: number
	readonly descending: boolean
	readonly by?: SheetSortBy
	// A colour or icon level set before its key's looks were read: it holds the fallback until they arrive, then takes
	// the first one its cells show.
	readonly pending?: true
}

type SortOn = "values" | LookPick["kind"]

const SORT_ON = [
	{ value: "values", key: "previewSheetSortOnValues" },
	{ value: "cellColor", key: "previewSheetSortOnCellColor" },
	{ value: "fontColor", key: "previewSheetSortOnFontColor" },
	{ value: "icon", key: "previewSheetSortOnIcon" }
] as const

function sortOn(level: Level): SortOn {
	return level.by === undefined || level.by.kind === "list" ? "values" : level.by.kind
}

// A level on `on`, its key and direction kept: a colour or icon level takes the first look its cells show (`looks`
// null: not read yet, so it is pending until they are). With no icon shown, "no icon" of the default set a sort
// condition names.
function levelOn(level: Level, on: SortOn, looks: SheetCellLooks | null): Level {
	if (on === "values") return { key: level.key, descending: level.descending }

	const first = looksOfKind(looks, on)[0]

	return {
		key: level.key,
		descending: level.descending,
		by: first ?? (on === "icon" ? { kind: "icon", iconSet: "3Arrows", iconId: -1 } : { kind: on, color: null }),
		...(looks === null && { pending: true as const })
	}
}

type SortOpen = Extract<SortFilterOpen, { type: "sort" }>

export function SortDialog({ model, open, run }: { model: SheetGridModel; open: SortOpen; run: (command: SheetCommand) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const { range } = open
	const [header, setHeader] = useState(open.header)
	const [caseSensitive, setCaseSensitive] = useState(false)
	const [columns, setColumns] = useState(true)
	const [levels, setLevels] = useState<readonly Level[]>([{ key: open.key, descending: false }])
	const [chosen, setChosen] = useState(0)
	// The colours and icons each key's cells show, read once a level orders on them (again when the header or the
	// orientation changes what the keys' cells are).
	const [looks, setLooks] = useState<{ readonly of: string; readonly byKey: ReadonlyMap<number, SheetCellLooks> }>({
		of: "",
		byKey: new Map()
	})
	const customLists = useCustomLists(state => state.lists)
	// The lists a sort can take (one whose items a saved sort state cannot hold is left out).
	const lists = [...DEFAULT_FILL_LISTS.lists, ...customLists].filter(items => !sortByProblem({ kind: "list", items }))
	// The header row's texts at open (what a column is called while the first row is a header): those the grid holds, then
	// all of them once its tiles are read.
	const [names, setNames] = useState<ReadonlyMap<number, string>>(() => {
		const { sheet } = model.getSnapshot()
		const out = new Map<number, string>()

		for (let col = range.startCol; col <= Math.min(range.endCol, range.startCol + NAMED_COLUMNS - 1); col++) {
			const found = model.entry(sheet, range.startRow, col)
			const text = found === null ? "" : entryText(found.tile, found.entry)

			if (text !== "") out.set(col, text)
		}

		return out
	})
	const first = columns ? range.startCol : range.startRow
	const last = columns ? range.endCol : range.endRow
	const keys: number[] = []
	// The order select's options and the closed trigger's text (Base UI shows the value itself without them).
	const orders = [
		{ value: "ascending", label: t("previewSheetSortOrderAscending") },
		{ value: "descending", label: t("previewSheetSortOrderDescending") }
	]

	for (let index = first; index <= Math.min(last, first + 1023); index++) keys.push(index)

	const looksOf = `${String(columns)}|${String(columns && header)}`
	const heldLooks = looks.of === looksOf ? looks.byKey : null
	const wanted = [...new Set(levels.filter(level => sortOn(level) !== "values").map(level => level.key))]
		.filter(key => heldLooks?.has(key) !== true)
		.join(",")
	// A pending level takes the first look of its key once they are read.
	const settled = levels.map(level => {
		const held = level.pending === true ? heldLooks?.get(level.key) : undefined

		return held === undefined ? level : levelOn(level, sortOn(level), held)
	})

	if (settled.some((level, index) => level !== levels[index])) {
		setLevels(settled)
	}

	// Sorting waits for every pending level's looks, so none is sent with its fallback.
	const canSort = levels.length > 0 && !levels.some(level => level.pending === true)

	useEffect(() => {
		if (wanted === "") return undefined

		let live = true
		const { sheet } = model.getSnapshot()

		void Promise.all(
			wanted.split(",").map(async key => {
				// A key whose looks cannot be read shows none: its pending levels settle on the fallback, so the dialog
				// can still sort.
				const found = await model.session
					.query("sort.looks", {
						sheet,
						range,
						orientation: columns ? "rows" : "cols",
						header: columns && header,
						key: Number(key)
					})
					.catch(() => UNREAD_LOOKS)

				return [Number(key), found] as const
			})
		).then(
			found => {
				if (!live) return

				setLooks(current => {
					const byKey = new Map(current.of === looksOf ? current.byKey : [])

					for (const [key, value] of found) byKey.set(key, value)

					return { of: looksOf, byKey }
				})
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [wanted, looksOf, model, range, columns, header])

	useEffect(() => {
		let live = true

		void headerNames(model, model.getSnapshot().sheet, range).then(
			found => {
				if (live) setNames(held => (found.size > held.size ? found : held))
			},
			// The columns go by their letters.
			() => undefined
		)

		return () => {
			live = false
		}
	}, [model, range])

	// A values level's order: ascending, descending, or a custom list's order either way.
	const orderOptions = [
		...orders,
		...lists.flatMap((items, index) => [
			{ value: `list:${String(index)}:asc`, label: listLabel(items, false) },
			{ value: `list:${String(index)}:desc`, label: listLabel(items, true) }
		])
	]

	function orderValue(level: Level): string {
		if (level.by?.kind !== "list") return level.descending ? "descending" : "ascending"

		const items = level.by.items
		const index = lists.findIndex(list => list === items)

		return index < 0 ? (level.descending ? "descending" : "ascending") : `list:${String(index)}:${level.descending ? "desc" : "asc"}`
	}

	function withOrder(level: Level, value: string): Level {
		const match = /^list:(\d+):(asc|desc)$/.exec(value)
		const items = match === null ? undefined : lists[Number(match[1])]

		if (match === null || items === undefined) return { key: level.key, descending: value === "descending" }

		return { key: level.key, descending: match[2] === "desc", by: { kind: "list", items } }
	}

	function label(index: number): string {
		if (!columns) return t("previewSheetSortRowName", { number: index + 1 })

		const name = header ? names.get(index) : undefined

		return name ?? t("previewSheetSortColumnName", { name: columnName(index) })
	}

	function setLevel(at: number, level: Level): void {
		setLevels(levels.map((current, index) => (index === at ? level : current)))
	}

	function move(by: number): void {
		const to = chosen + by

		if (to < 0 || to >= levels.length) return

		const next = levels.slice()
		const [level] = next.splice(chosen, 1)

		if (level !== undefined) next.splice(to, 0, level)

		setLevels(next)
		setChosen(to)
	}

	function close(): void {
		setSortFilterOpen(model, null)
	}

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetSortTitle")}
			description={t(columns ? "previewSheetSortBody" : "previewSheetSortBodyColumns")}
			submitLabel={t("previewSheetSortApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={canSort}
			wide
			onOpenChange={next => {
				if (!next) {
					close()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (!canSort) return

				run({
					type: "sort.apply",
					sheet: model.getSnapshot().sheet,
					range,
					orientation: columns ? "rows" : "cols",
					header: columns && header,
					caseSensitive,
					keys: levels.map(level => ({
						index: level.key,
						descending: level.descending,
						...(level.by !== undefined && { by: level.by })
					})),
					...(open.filtered === true && { filtered: true })
				})
				close()
			}}
		>
			<div className="flex flex-col gap-4">
				<div className="flex flex-wrap items-center gap-1">
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={levels.length >= MAX_LEVELS}
						onClick={() => {
							const used = new Set(levels.map(level => level.key))

							setLevels([...levels, { key: keys.find(key => !used.has(key)) ?? first, descending: false }])
							setChosen(levels.length)
						}}
					>
						<PlusIcon />
						{t("previewSheetSortAddLevel")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={levels.length <= 1}
						onClick={() => {
							setLevels(levels.filter((_, index) => index !== chosen))
							setChosen(Math.max(0, chosen - 1))
						}}
					>
						<Trash2Icon />
						{t("previewSheetSortDeleteLevel")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={levels.length >= MAX_LEVELS}
						onClick={() => {
							const level = levels[chosen]

							if (level !== undefined) {
								setLevels([...levels.slice(0, chosen + 1), level, ...levels.slice(chosen + 1)])
								setChosen(chosen + 1)
							}
						}}
					>
						<CopyIcon />
						{t("previewSheetSortCopyLevel")}
					</Button>
					<TooltipIconButton
						label={t("previewSheetSortMoveUp")}
						disabled={chosen === 0}
						onClick={() => {
							move(-1)
						}}
					>
						<ArrowUpIcon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("previewSheetSortMoveDown")}
						disabled={chosen >= levels.length - 1}
						onClick={() => {
							move(1)
						}}
					>
						<ArrowDownIcon />
					</TooltipIconButton>
				</div>
				<div
					role="list"
					className="flex max-h-64 scrollbar-gutter-stable flex-col gap-2 overflow-y-auto"
				>
					{levels.map((level, index) => (
						<div
							// Levels repeat (a copy): their place is their identity.
							key={index}
							role="listitem"
							aria-current={index === chosen}
							className="flex flex-wrap items-center gap-2 rounded-xl p-1 aria-current:bg-muted"
							onFocus={() => {
								setChosen(index)
							}}
							onPointerDown={() => {
								setChosen(index)
							}}
						>
							<span className="w-16 shrink-0 text-sm text-muted-foreground">
								{t(index === 0 ? "previewSheetSortBy" : "previewSheetSortThenBy")}
							</span>
							<Select
								value={String(level.key)}
								onValueChange={(next: string | null) => {
									setLevel(index, { ...level, key: Number(next ?? level.key) })
								}}
							>
								<SelectTrigger
									aria-label={t(columns ? "previewSheetSortKey" : "previewSheetSortKeyRow")}
									// Room for the column's name: the fields after it move to the next line before it gives way.
									className="min-w-32 flex-1"
								>
									<SelectValue>{label(level.key)}</SelectValue>
								</SelectTrigger>
								<SelectContent
									data-preview-surface
									className="max-h-72"
								>
									<SelectGroup>
										{keys.map(key => (
											<SelectItem
												key={key}
												value={String(key)}
											>
												{label(key)}
											</SelectItem>
										))}
									</SelectGroup>
								</SelectContent>
							</Select>
							<Select
								value={sortOn(level)}
								onValueChange={(next: string | null) => {
									const on = SORT_ON.find(item => item.value === next)?.value ?? "values"

									setLevel(index, levelOn(level, on, heldLooks?.get(level.key) ?? null))
								}}
							>
								<SelectTrigger
									aria-label={t("previewSheetSortOn")}
									className="w-40 shrink-0"
								>
									<SelectValue>
										{t(SORT_ON.find(item => item.value === sortOn(level))?.key ?? "previewSheetSortOnValues")}
									</SelectValue>
								</SelectTrigger>
								<SelectContent data-preview-surface>
									<SelectGroup>
										{SORT_ON.map(item => (
											<SelectItem
												key={item.value}
												value={item.value}
											>
												{t(item.key)}
											</SelectItem>
										))}
									</SelectGroup>
								</SelectContent>
							</Select>
							{level.by === undefined || level.by.kind === "list" ? (
								<Select
									items={orderOptions}
									value={orderValue(level)}
									onValueChange={(next: string | null) => {
										setLevel(index, withOrder(level, next ?? "ascending"))
									}}
								>
									<SelectTrigger
										aria-label={t("previewSheetSortOrder")}
										className="w-44 shrink-0"
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent
										data-preview-surface
										className="max-h-72"
									>
										<SelectGroup>
											{orderOptions.map(item => (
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
							) : (
								<LookOrder
									level={level}
									by={level.by}
									looks={heldLooks?.get(level.key) ?? null}
									onChange={next => {
										setLevel(index, next)
									}}
								/>
							)}
						</div>
					))}
				</div>
				<div className="flex flex-col gap-3">
					<div className="flex items-center gap-2">
						<input
							id={`${id}-header`}
							type="checkbox"
							className="size-4 accent-primary"
							checked={columns && header}
							disabled={!columns}
							onChange={event => {
								setHeader(event.target.checked)
							}}
						/>
						<Label htmlFor={`${id}-header`}>{t("previewSheetSortHeaders")}</Label>
					</div>
					<div className="flex items-center gap-2">
						<input
							id={`${id}-case`}
							type="checkbox"
							className="size-4 accent-primary"
							checked={caseSensitive}
							onChange={event => {
								setCaseSensitive(event.target.checked)
							}}
						/>
						<Label htmlFor={`${id}-case`}>{t("previewSheetSortCaseSensitive")}</Label>
					</div>
					<RadioGroup
						aria-label={t("previewSheetSortOrientation")}
						name={`${id}-orientation`}
						value={columns ? "rows" : "cols"}
						onValueChange={next => {
							const rows = next !== "cols"

							setColumns(rows)
							setLevels([{ key: rows ? open.key : range.startRow, descending: false }])
							setChosen(0)
						}}
					>
						{(["rows", "cols"] as const).map(value => (
							<div
								key={value}
								className="flex items-center gap-2"
							>
								<RadioGroupItem
									id={`${id}-${value}`}
									value={value}
								/>
								<Label htmlFor={`${id}-${value}`}>
									{t(value === "rows" ? "previewSheetSortTopToBottom" : "previewSheetSortLeftToRight")}
								</Label>
							</div>
						))}
					</RadioGroup>
				</div>
			</div>
		</FormDialog>
	)
}

// A colour or icon level's look (of those its key's cells show) and whether it goes on top or on bottom.
function LookOrder({
	level,
	by,
	looks,
	onChange
}: {
	level: Level
	by: LookPick
	looks: SheetCellLooks | null
	onChange: (level: Level) => void
}) {
	const { t } = useTranslation("preview")
	const offered = looksOfKind(looks, by.kind)
	const options = offered.some(look => lookValue(look) === lookValue(by)) ? offered : [by, ...offered]
	const places = [
		{ value: "top", label: t("previewSheetSortOnTop") },
		{ value: "bottom", label: t("previewSheetSortOnBottom") }
	]

	return (
		<>
			<Select
				value={lookValue(by)}
				onValueChange={(next: string | null) => {
					const look = options.find(option => lookValue(option) === next)

					if (look !== undefined) onChange({ key: level.key, descending: level.descending, by: look })
				}}
			>
				<SelectTrigger
					aria-label={t("previewSheetSortLook")}
					className="w-36 shrink-0"
				>
					<SelectValue>
						<LookLabel look={by} />
					</SelectValue>
				</SelectTrigger>
				<SelectContent
					data-preview-surface
					className="max-h-72"
				>
					<SelectGroup>
						{options.map(look => (
							<SelectItem
								key={lookValue(look)}
								value={lookValue(look)}
							>
								<LookLabel look={look} />
							</SelectItem>
						))}
					</SelectGroup>
				</SelectContent>
			</Select>
			<Select
				items={places}
				value={level.descending ? "bottom" : "top"}
				onValueChange={(next: string | null) => {
					onChange({ ...level, descending: next === "bottom" })
				}}
			>
				<SelectTrigger
					aria-label={t("previewSheetSortPlace")}
					className="w-28 shrink-0"
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent data-preview-surface>
					<SelectGroup>
						{places.map(item => (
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
		</>
	)
}
