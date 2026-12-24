import { useEffect, useEffectEvent, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { useTranslation } from "react-i18next"
import { CheckIcon, CircleAlertIcon, DatabaseIcon, EyeIcon, TableIcon } from "lucide-react"
import { cn, driveItemName, formatBytes } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import type { SheetGridHandle } from "@filen/office/react/sheet"
import type { DriveItem } from "@/features/drive/lib/item"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { sdkApi } from "@/lib/sdk/client"
import { useOwnedWorker } from "@/lib/workers/ownedWorker"
import { usePreviewAccessMode, usePreviewOrigin, usePreviewSiblings } from "@/features/preview/lib/accessMode"
import { cachedSiblings } from "@/features/preview/lib/previewSubtitles"
import { PreviewErrorState, PreviewLoading, PreviewUnsupportedState } from "@/features/preview/components/previewErrorState"
import { SqliteTableGrid } from "@/features/preview/components/sqliteTableGrid"
import type { SqliteBrowseWorkerApi } from "@/features/preview/workers/sqliteBrowse.worker"
import {
	isSqliteDamaged,
	type SqliteCellValue,
	type SqliteLabels,
	type SqliteOpenError,
	type SqliteTableInfo
} from "@/features/preview/lib/sqliteBrowser"
import {
	SQLITE_COUNT_CHUNK,
	SQLITE_GROW_CHUNK,
	SQLITE_HEX_DUMP_BYTES,
	SQLITE_INTERRUPT_SLOTS,
	countChunk,
	gridRows,
	fullValueText,
	goToRow,
	hexDump
} from "@/features/preview/lib/sqliteBrowse.logic"
import { SQLITE_WINDOW_ROWS, type SqliteTableReads } from "@/features/preview/lib/sqliteSource"
import {
	SQLITE_COUNT_IDLE_MS,
	createSqliteWorker,
	openSqliteDatabase,
	runSqliteCheck,
	type SqliteDatabase,
	type SqliteOpenOptions,
	type SqliteWorker
} from "@/features/preview/lib/sqliteDatabase"

type OpenState =
	| { status: "opening" }
	| { status: "open"; database: SqliteDatabase; options: SqliteOpenOptions }
	| { status: "failed"; reason: SqliteOpenError["reason"] }

type CheckState =
	| { status: "notChecked" }
	| { status: "checking"; read: number; cancel: () => void }
	| { status: "checked" }
	| { status: "damaged" }
	| { status: "failed" }

interface Counted {
	readonly rows: number
	readonly exact: boolean
}

// Why one table's rows, or some of them, cannot be shown.
type TableFailure = "damaged" | "unreadable"

function tableFailure(error: unknown): TableFailure {
	return isSqliteDamaged(error) ? "damaged" : "unreadable"
}

// Opens the database in the viewer's worker once it is up; the bridge and its downloads end with the viewer. `retry`
// opens it again after a failed read.
function useSqliteOpen(
	item: DriveItem,
	worker: SqliteWorker | null,
	labels: SqliteLabels
): { state: OpenState; retry: () => void; unreadable: () => void } {
	const origin = usePreviewOrigin(item)
	const access = usePreviewAccessMode()
	const [state, setState] = useState<OpenState>({ status: "opening" })
	const [attempt, setAttempt] = useState(0)
	const [interrupt] = useState(() => new Int32Array(new SharedArrayBuffer(4 * SQLITE_INTERRUPT_SLOTS)))
	const readOrigin = useRef(origin)

	useEffect(() => {
		if (worker === null) {
			return
		}

		let live = true
		let close = (): void => undefined
		const token = crypto.randomUUID()
		const options: SqliteOpenOptions = { access, token, labels, interrupt }

		openSqliteDatabase(worker, readOrigin.current, options).then(
			outcome => {
				if (!live) {
					if (outcome.ok) outcome.database.close()

					return
				}

				if (outcome.ok) {
					close = () => {
						outcome.database.close()
					}
					setState({ status: "open", database: outcome.database, options })
				} else {
					setState({ status: "failed", reason: outcome.reason })
				}
			},
			() => {
				if (live) setState({ status: "failed", reason: "unreadable" })
			}
		)

		return () => {
			live = false
			close()
			void sdkApi.cancelPreviewDownload(token)
		}
	}, [worker, access, labels, interrupt, attempt])

	return {
		state,
		retry: () => {
			setState({ status: "opening" })
			setAttempt(previous => previous + 1)
		},
		unreadable: () => {
			setState({ status: "failed", reason: "unreadable" })
		}
	}
}

interface RowCount {
	readonly counted: Counted | null
	// Why a step failed: counting ends there.
	readonly failure: TableFailure | null
	// Counting every row, as asked (Count).
	readonly counting: boolean
	// Null where counting runs by itself to the end (a database read whole), is done or failed.
	readonly count: (() => void) | null
	readonly cancel: () => void
}

// The rows of `table`, counted in chunks while the grid is idle; the first (small) chunk at once. A database read whole
// is counted to the end by itself. One read in ranges is counted only as far as the grid has read (the furthest tile it
// asked for, or the window it was sent to): its grid grows as it scrolls (gridRows), and its exact count is taken when
// asked. A step a grid read went ahead of is taken again once the grid is idle. A table shown again starts from its last
// count: the worker counts on from there. A step that meets damage is halved, so the rows before it are still counted.
function useRowCount(database: SqliteDatabase, table: number | null, base: number): RowCount {
	const [counts, setCounts] = useState<ReadonlyMap<number, Counted>>(() => {
		const last = table === null ? null : database.counted(table)

		return new Map(table === null || last === null ? [] : [[table, last]])
	})
	const [failure, setFailure] = useState<TableFailure | null>(null)
	const [all, setAll] = useState(false)
	const [reach, setReach] = useState(() => (table === null ? 0 : database.reach(table)))
	const known = table === null ? undefined : counts.get(table)
	// The rows counted so far, for the next step's size; -1 before the first.
	const countedRows = useRef(known?.rows ?? -1)
	// The most rows a step covers.
	const limit = useRef(SQLITE_COUNT_CHUNK)
	const exact = known?.exact === true
	const target = !database.ranged || all ? Number.POSITIVE_INFINITY : Math.max(reach, base > 0 ? base + 1 : 0)

	useEffect(() => {
		if (table === null) {
			return
		}

		return database.onReach((reached, row) => {
			if (reached === table) setReach(previous => Math.max(previous, row))
		})
	}, [database, table])

	useEffect(() => {
		if (table === null || exact || failure !== null) {
			return
		}

		let live = true
		let timer: ReturnType<typeof setTimeout> | undefined
		const step = (): void => {
			const first = countedRows.current < 0
			const chunk = Math.min(limit.current, countChunk(Math.max(0, countedRows.current), target))
			const idle = performance.now() - database.lastRead()

			if (!first && chunk === 0) return

			if (!first && idle < SQLITE_COUNT_IDLE_MS) {
				timer = setTimeout(step, SQLITE_COUNT_IDLE_MS - idle)

				return
			}

			database.count(table, Math.max(1, chunk)).then(
				counted => {
					if (!live) return

					if (counted === null) {
						timer = setTimeout(step, SQLITE_COUNT_IDLE_MS)

						return
					}

					countedRows.current = counted.rows
					setCounts(previous => new Map(previous).set(table, counted))

					if (!counted.exact) timer = setTimeout(step, 0)
				},
				// A failed read of the file reaches the viewer through onUnreadable too.
				(error: unknown) => {
					if (!live) return

					// The first step covers the first tile's rows whatever its chunk.
					if (first || chunk <= SQLITE_GROW_CHUNK || !isSqliteDamaged(error)) {
						// The grid still shows the rows its first tile reads before the damage.
						if (first && isSqliteDamaged(error)) setCounts(previous => new Map(previous).set(table, { rows: 0, exact: false }))

						setFailure(tableFailure(error))

						return
					}

					limit.current = Math.max(SQLITE_GROW_CHUNK, Math.floor(chunk / 2))
					timer = setTimeout(step, 0)
				}
			)
		}

		step()

		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [database, table, exact, failure, target])

	return {
		counted: known ?? null,
		failure,
		counting: all && !exact && failure === null,
		count:
			database.ranged && !exact && !all && failure === null
				? () => {
						setAll(true)
					}
				: null,
		cancel: () => {
			setAll(false)
			database.stopCount()
		}
	}
}

function CountControl({ rows }: { rows: RowCount }) {
	const { t } = useTranslation(["preview", "common"])

	if (rows.counting) {
		return (
			<span className="flex items-center gap-2 text-xs text-muted-foreground">
				<span>{t("previewSqliteCounting")}</span>
				<Button
					size="sm"
					variant="outline"
					onClick={rows.cancel}
				>
					{t("common:cancel")}
				</Button>
			</span>
		)
	}

	if (rows.count === null) return null

	return (
		<Button
			size="sm"
			variant="outline"
			title={t("previewSqliteCountTitle")}
			onClick={rows.count}
		>
			{t("previewSqliteCount")}
		</Button>
	)
}

function TableList({
	tables,
	selected,
	onSelect
}: {
	tables: readonly SqliteTableInfo[]
	selected: number | null
	onSelect: (index: number) => void
}) {
	const { t } = useTranslation("preview")
	const groups = [
		{ kind: "table", label: "previewSqliteTables", icon: TableIcon },
		{ kind: "view", label: "previewSqliteViews", icon: EyeIcon },
		{ kind: "virtual", label: "previewSqliteVirtual", icon: DatabaseIcon }
	] as const

	return (
		<nav className="flex max-h-40 min-h-0 shrink-0 flex-col gap-3 overflow-y-auto border-b border-border/50 p-2 sm:max-h-none sm:w-56 sm:border-r sm:border-b-0">
			{groups.map(group => {
				const members = tables.flatMap((table, index) => (table.kind === group.kind ? [{ table, index }] : []))

				if (members.length === 0) {
					return null
				}

				const Icon = group.icon

				return (
					<section
						key={group.kind}
						className="flex flex-col gap-0.5"
					>
						<h3 className="px-2 text-xs font-medium text-muted-foreground">{t(group.label, { count: members.length })}</h3>
						{members.map(({ table, index }) => (
							<button
								key={table.name}
								type="button"
								aria-current={index === selected ? "true" : undefined}
								className={cn(
									"flex items-center gap-2 truncate rounded-md px-2 py-1 text-start text-sm hover:bg-muted",
									index === selected && "bg-muted font-medium"
								)}
								onClick={() => {
									onSelect(index)
								}}
							>
								<Icon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="truncate">{table.name}</span>
							</button>
						))}
					</section>
				)
			})}
		</nav>
	)
}

function CheckChip({ check, onCheck }: { check: CheckState; onCheck: () => void }) {
	const { t } = useTranslation("preview")

	switch (check.status) {
		case "notChecked":
			return (
				<span className="flex items-center gap-2 text-xs text-muted-foreground">
					<CircleAlertIcon className="size-3.5" />
					<span>{t("previewSqliteNotChecked")}</span>
					<Button
						size="sm"
						variant="outline"
						onClick={onCheck}
					>
						{t("previewSqliteCheck")}
					</Button>
				</span>
			)
		case "checking":
			return null
		case "checked":
			return (
				<span className="flex items-center gap-1 text-xs text-muted-foreground">
					<CheckIcon className="size-3.5" />
					{t("previewSqliteChecked")}
				</span>
			)
		case "failed":
			return (
				<span className="flex items-center gap-2 text-xs text-muted-foreground">
					<span>{t("previewSqliteCheckFailed")}</span>
					<Button
						size="sm"
						variant="outline"
						onClick={onCheck}
					>
						{t("previewSqliteCheck")}
					</Button>
				</span>
			)
		case "damaged":
			return null
	}
}

function CheckProgress({ check, total }: { check: Extract<CheckState, { status: "checking" }>; total: number }) {
	const { t } = useTranslation(["preview", "common"])

	return (
		<span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
			{check.read > 0
				? t("previewSqliteChecking", { read: formatBytes(Math.min(check.read, total)), total: formatBytes(total) })
				: t("previewSqliteCheckingUnknown")}
			<Button
				size="sm"
				variant="outline"
				onClick={check.cancel}
			>
				{t("common:cancel")}
			</Button>
		</span>
	)
}

// `focusGrid` gives the grid the keyboard, and answers whether one was there to take it.
function GoToRow({ onGo, focusGrid }: { onGo: (row: number) => void; focusGrid: () => boolean }) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const [value, setValue] = useState("")
	const [invalid, setInvalid] = useState(false)
	const buttonRef = useRef<HTMLButtonElement | null>(null)

	if (!open) {
		return (
			<Button
				ref={buttonRef}
				size="sm"
				variant="outline"
				onClick={() => {
					setOpen(true)
				}}
			>
				{t("previewSqliteGoToRow")}
			</Button>
		)
	}

	return (
		<form
			className="flex items-center gap-1"
			onSubmit={event => {
				event.preventDefault()

				const row = Number.parseInt(value, 10)

				if (Number.isSafeInteger(row) && row >= 1) {
					// The form (with the focus in it) is gone, and the grid of a new window mounted, before the focus moves:
					// left to the overlay, the arrow keys would turn to the next file.
					flushSync(() => {
						onGo(row)
						setOpen(false)
						setInvalid(false)
					})

					if (!focusGrid()) buttonRef.current?.focus()
				} else {
					setInvalid(true)
				}
			}}
		>
			<Input
				aria-label={t("previewSqliteGoToRowLabel")}
				aria-invalid={invalid}
				inputMode="numeric"
				className="h-8 w-28 leading-5"
				value={value}
				autoFocus
				onChange={event => {
					setValue(event.target.value)
					setInvalid(false)
				}}
				onKeyDown={event => {
					// Escape cancels the field, not the preview (which closes only on an Escape nothing took).
					if (event.key !== "Escape" || isImeKeydown(event.nativeEvent)) {
						return
					}

					event.preventDefault()
					flushSync(() => {
						setOpen(false)
						setInvalid(false)
					})
					buttonRef.current?.focus()
				}}
			/>
			<Button
				size="sm"
				type="submit"
			>
				{t("previewSqliteGo")}
			</Button>
		</form>
	)
}

function CellPreview({ value }: { value: SqliteCellValue }) {
	const { t } = useTranslation("preview")

	if (value.type === "null") return t("previewSqliteNull")
	if (typeof value.value === "string") return value.value
	if (value.value !== null) return hexDump(value.value.subarray(0, 256))

	// Too large to load, or an empty BLOB.
	return t(value.type === "blob" ? "previewSqliteBlob" : "previewSqliteLargeText", { size: formatBytes(value.bytes) })
}

// Its own component: the dialog mounts its content only while open (and through its close animation), so the full
// text or hex dump is built only when it is shown.
function FullValueText({ value }: { value: SqliteCellValue | null }) {
	return (
		<pre className="min-h-0 flex-1 overflow-auto rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap select-text">
			{value === null ? "" : fullValueText(value.value)}
		</pre>
	)
}

function SelectedCell({ table, column, row, value }: { table: string; column: string; row: number; value: SqliteCellValue | null }) {
	const { t } = useTranslation("preview")
	const [full, setFull] = useState(false)

	return (
		<div className="flex min-w-0 items-center gap-3 border-t border-border/50 px-3 py-1.5 text-xs">
			<span className="shrink-0 text-muted-foreground">{t("previewSqliteSelected", { table, column, row })}</span>
			<span className="min-w-0 flex-1 truncate font-mono">{value === null ? null : <CellPreview value={value} />}</span>
			{value !== null && value.value !== null ? (
				<Button
					size="sm"
					variant="ghost"
					onClick={() => {
						setFull(true)
					}}
				>
					{t("previewSqliteFullValue")}
				</Button>
			) : null}
			<Dialog
				open={full}
				onOpenChange={setFull}
			>
				<DialogContent
					data-preview-surface
					className="flex max-h-[min(40rem,calc(100dvh-2rem))] flex-col gap-3 sm:max-w-3xl"
				>
					<DialogHeader>
						<DialogTitle>{t("previewSqliteSelected", { table, column, row })}</DialogTitle>
					</DialogHeader>
					{value !== null && value.value instanceof Uint8Array ? (
						<p className="text-xs text-muted-foreground">
							{t("previewSqliteHexDump", { size: formatBytes(Math.min(value.value.length, SQLITE_HEX_DUMP_BYTES)) })}
						</p>
					) : null}
					<FullValueText value={value} />
				</DialogContent>
			</Dialog>
		</div>
	)
}

function TableView({
	database,
	table,
	index,
	check,
	onCheck
}: {
	database: SqliteDatabase
	table: SqliteTableInfo
	index: number
	check: CheckState
	onCheck: () => void
}) {
	const { t } = useTranslation("preview")
	const [tab, setTab] = useState<"data" | "schema">(table.kind === "table" ? "data" : "schema")
	const [base, setBase] = useState(0)
	const [active, setActive] = useState<{ row: number; col: number }>({ row: 0, col: 0 })
	// Kept with its coordinates, so a cell whose read has not resolved shows no value rather than the last cell's.
	const [cell, setCell] = useState<{ base: number; row: number; col: number; value: SqliteCellValue } | null>(null)
	const gridRef = useRef<SheetGridHandle | null>(null)
	const browsable = table.kind === "table" && table.columns.length > 0
	const rowCount = useRowCount(database, browsable ? index : null, base)
	const counted = rowCount.counted
	const [tilesFailure, setTilesFailure] = useState<TableFailure | null>(null)
	const [reads] = useState<SqliteTableReads>(() => {
		const all = database.reads(index)

		return {
			// A damaged tile is held as it is, and the grid goes on asking for others; after a request that failed it
			// asks for none.
			tiles: (tilesBase, coordinates) =>
				all.tiles(tilesBase, coordinates).then(
					tiles => {
						if (tiles.some(tile => tile.damaged === true)) setTilesFailure("damaged")

						return tiles
					},
					(error: unknown) => {
						setTilesFailure(tableFailure(error))

						throw error
					}
				),
			cell: (cellBase, row, col) => all.cell(cellBase, row, col)
		}
	})
	const failure = rowCount.failure ?? tilesFailure
	const failureText = failure === null ? null : t(failure === "damaged" ? "previewSqliteDamaged" : "previewSqliteUnreadable")
	const column = table.columns[active.col]

	useEffect(() => {
		if (!browsable || active.row === 0) {
			return
		}

		let live = true

		database
			.reads(index)
			.cell(base, active.row, active.col)
			.then(
				value => {
					if (live) setCell({ base, row: active.row, col: active.col, value })
				},
				() => undefined
			)

		return () => {
			live = false
		}
	}, [browsable, database, index, base, active.row, active.col])

	const shown = cell?.base === base && cell.row === active.row && cell.col === active.col ? cell.value : null

	const goTo = (row: number): void => {
		const target = goToRow(row, base, SQLITE_WINDOW_ROWS, counted)

		if (target.kind === "reveal") gridRef.current?.goTo({ row: target.gridRow, col: 0 })
		else setBase(target.base)
	}

	const focusGrid = (): boolean => {
		gridRef.current?.focus()

		return gridRef.current !== null
	}

	return (
		<Tabs
			value={tab}
			onValueChange={(next: unknown) => {
				if (next === "data" || next === "schema") setTab(next)
			}}
			className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
				<TabsList>
					<TabsTrigger
						value="data"
						disabled={!browsable}
					>
						{t("previewSqliteTabData")}
					</TabsTrigger>
					<TabsTrigger value="schema">{t("previewSqliteTabSchema")}</TabsTrigger>
				</TabsList>
				<span className="min-w-0 truncate text-sm">
					<span className="font-medium">{table.name}</span>
					{browsable && counted !== null && (counted.exact || counted.rows > 0) ? (
						<span className="text-muted-foreground">
							{" · "}
							{counted.exact
								? t("previewSqliteRows", { count: counted.rows })
								: t("previewSqliteRowsAtLeast", { count: counted.rows })}
						</span>
					) : null}
				</span>
				{browsable && counted !== null ? <CountControl rows={rowCount} /> : null}
				{base > 0 ? <span className="text-xs text-muted-foreground">{t("previewSqliteWindow", { from: base + 1 })}</span> : null}
				<span className="ms-auto flex items-center gap-3">
					{check.status === "checking" ? (
						<CheckProgress
							check={check}
							total={database.size}
						/>
					) : (
						<CheckChip
							check={check}
							onCheck={onCheck}
						/>
					)}
					{browsable && tab === "data" && (counted !== null || failure === null) ? (
						<GoToRow
							onGo={goTo}
							focusGrid={focusGrid}
						/>
					) : null}
				</span>
			</div>
			<TabsContent
				value="data"
				className="flex min-h-0 flex-1 flex-col"
			>
				{browsable && counted !== null ? (
					<>
						{failureText !== null ? (
							<p
								role="status"
								className="border-b border-border/50 px-3 py-1.5 text-xs text-destructive"
							>
								{failureText}
							</p>
						) : null}
						<SqliteTableGrid
							key={`${String(index)}:${String(base)}`}
							name={table.name}
							columns={table.columns}
							reads={reads}
							rows={gridRows(counted)}
							base={base}
							gridRef={gridRef}
							onActive={(row, col) => {
								setActive(previous => (previous.row === row && previous.col === col ? previous : { row, col }))
							}}
						/>
						{active.row > 0 && column !== undefined ? (
							<SelectedCell
								table={table.name}
								column={column.name}
								row={base + active.row}
								value={shown}
							/>
						) : null}
					</>
				) : browsable ? (
					failureText !== null ? (
						<PreviewErrorState message={failureText} />
					) : (
						<PreviewLoading />
					)
				) : null}
			</TabsContent>
			<TabsContent
				value="schema"
				className="min-h-0 flex-1 scrollbar-gutter-stable overflow-auto px-3 pb-3"
			>
				{table.kind === "view" ? <p className="pb-2 text-sm text-muted-foreground">{t("previewSqliteViewNotRun")}</p> : null}
				{table.kind === "virtual" ? (
					<p className="pb-2 text-sm text-muted-foreground">{t("previewSqliteVirtualNotBrowsed")}</p>
				) : null}
				{table.kind === "table" && table.columns.length === 0 ? (
					<p className="pb-2 text-sm text-muted-foreground">{t("previewSqliteNoColumns")}</p>
				) : null}
				<pre className="rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap select-text">{table.sql}</pre>
			</TabsContent>
		</Tabs>
	)
}

function DatabaseView({
	item,
	worker,
	database,
	options,
	onUnreadable
}: {
	item: DriveItem
	worker: SqliteWorker
	database: SqliteDatabase
	options: SqliteOpenOptions
	// A read failed after the database opened: the viewer shows the unreadable card with Retry.
	onUnreadable: () => void
}) {
	const { t } = useTranslation("preview")
	const origin = usePreviewOrigin(item)
	const siblings = usePreviewSiblings()
	const { tables } = database.schema
	const [selected, setSelected] = useState<number | null>(() => {
		const first = tables.findIndex(table => table.kind === "table")

		return first === -1 ? (tables.length > 0 ? 0 : null) : first
	})
	const [check, setCheck] = useState<CheckState>({ status: "notChecked" })
	const [checkRun, setCheckRun] = useState(database.autoCheck ? 1 : 0)
	const readOrigin = useRef(origin)
	const name = driveItemName(item).toLowerCase()
	const walSibling = (siblings ?? cachedSiblings(item.data.uuid)).some(sibling => driveItemName(sibling).toLowerCase() === `${name}-wal`)
	const unreadable = useEffectEvent(() => {
		onUnreadable()
	})

	useEffect(() => database.onUnreadable(unreadable), [database])

	useEffect(() => {
		if (checkRun === 0) {
			return
		}

		let live = true
		const run = runSqliteCheck(worker, database, readOrigin.current, options, read => {
			if (live) setCheck(previous => (previous.status === "checking" ? { ...previous, read } : previous))
		})

		setCheck({ status: "checking", read: 0, cancel: run.cancel })
		run.result.then(
			outcome => {
				if (!live) return

				setCheck(
					outcome === "ok" ? { status: "checked" } : outcome === "damaged" ? { status: "damaged" } : { status: "notChecked" }
				)
			},
			() => {
				if (live) setCheck({ status: "failed" })
			}
		)

		return () => {
			live = false
			run.cancel()
		}
	}, [checkRun, worker, database, options])

	if (check.status === "damaged") {
		return (
			<PreviewUnsupportedState
				item={item}
				message={t("previewSqliteDamaged")}
			/>
		)
	}

	const table = selected === null ? undefined : tables[selected]

	return (
		<div className="flex size-full min-h-0 flex-col">
			{database.schema.wal || walSibling ? (
				<p className="border-b border-border/50 px-3 py-1.5 text-xs text-muted-foreground">{t("previewSqliteWal")}</p>
			) : null}
			<div className="flex min-h-0 flex-1 flex-col sm:flex-row">
				<TableList
					tables={tables}
					selected={selected}
					onSelect={setSelected}
				/>
				{table === undefined || selected === null ? (
					<p className="m-auto text-sm text-muted-foreground">{t("previewSqliteEmpty")}</p>
				) : (
					<TableView
						key={selected}
						database={database}
						table={table}
						index={selected}
						check={check}
						onCheck={() => {
							setCheckRun(previous => previous + 1)
						}}
					/>
				)}
			</div>
		</div>
	)
}

// A SQLite database, browsed read-only in its own worker: the tables, views and virtual tables on the left, a table's
// rows in the sheet grid (or its SQL) on the right. Up to 256 MiB it is read whole once (the integrity check, which runs
// by itself there, reads every byte anyway); a larger drive or link file is read in ranges, any size, and checked when
// asked. An archive entry or held bytes are always read whole, up to the cap.
export function SqliteViewer({ item }: { item: DriveItem }) {
	const { t } = useTranslation(["preview", "common"])
	const worker = useOwnedWorker<SqliteBrowseWorkerApi>(createSqliteWorker, item.data.uuid, "sqlite-browse")
	const [labels] = useState<SqliteLabels>(() => ({
		null: t("previewSqliteNull"),
		// Templates the browser fills per cell: the size placeholder is passed through as itself.
		text: t("previewSqliteLargeText", { size: "{{size}}" }),
		blob: t("previewSqliteBlob", { size: "{{size}}" })
	}))
	const owned = worker.status === "ready" ? worker.owned : null
	const { state, retry, unreadable } = useSqliteOpen(item, owned, labels)

	if (worker.status === "failed" || state.status === "failed") {
		const reason = state.status === "failed" ? state.reason : "unreadable"

		return (
			<PreviewUnsupportedState
				item={item}
				message={t(
					reason === "notSqlite"
						? "previewSqliteNotSqlite"
						: reason === "damaged"
							? "previewSqliteDamaged"
							: reason === "unsupported"
								? "previewUnsupportedType"
								: "previewSqliteUnreadable"
				)}
				secondary={
					reason === "unreadable" ? (
						<Button
							variant="outline"
							onClick={() => {
								if (worker.status === "failed") worker.restart()
								else retry()
							}}
						>
							{t("common:tryAgain")}
						</Button>
					) : undefined
				}
			/>
		)
	}

	if (state.status !== "open" || owned === null) {
		return <PreviewLoading />
	}

	return (
		<DatabaseView
			item={item}
			worker={owned}
			database={state.database}
			options={state.options}
			onUnreadable={unreadable}
		/>
	)
}
