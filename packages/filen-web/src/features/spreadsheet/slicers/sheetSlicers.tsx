import {
	useEffect,
	useRef,
	useState,
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode
} from "react"
import { useTranslation } from "react-i18next"
import { FilterXIcon, ListChecksIcon } from "lucide-react"
import {
	periodGroup,
	periodLabel,
	periodRange,
	periodSelected,
	selectionLabel,
	TIMELINE_PERIOD_WIDTH,
	timelinePeriods,
	type SheetCommand,
	type SheetDateRange,
	type SheetSlicer,
	type SheetTimeline,
	type SheetTimelineLevel,
	type TimelinePeriod,
	type TimelineText
} from "@filen/office/core/sheet"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { isScrollbarPress } from "@/features/drive/lib/clickAway.logic"
import { slicerSelection } from "@/features/spreadsheet/slicers/slicers.logic"

// A slicer and a timeline drawn in their frames over the grid, as Excel draws them: a header with the caption and the
// Multi-Select and Clear Filter buttons, then the items as buttons in the slicer's columns (selected ones filled,
// those no row holds dimmed); a timeline's header, its selection's label and level, and a strip of periods under
// their years, the selected ones marked. A click selects (Ctrl/Cmd or Multi-Select adds, Shift extends); dragging over
// a timeline's periods selects them. Each reads its state from the session again whenever the session changes. Presses,
// double-clicks and the controls' own keys do not reach the frame, which would move or open the alternative text.

export interface SheetControlProps {
	readonly handle: SheetHandle
	readonly sheet: number
	readonly name: string
	// The session's version: read again when it changes.
	readonly version: number
	readonly width: number
	readonly height: number
	readonly scale: number
	// Selections are taken (a view-only file still shows them).
	readonly usable: boolean
	readonly run: (command: SheetCommand) => Promise<boolean>
}

// Points to pixels at 100 %, and EMU to pixels.
const PT = 96 / 72
const EMU_PX = 1 / 9525

function hex(color: number): string {
	return `#${color.toString(16).padStart(6, "0")}`
}

// What the frame's own presses do: nothing to the frame (no drag, no selection change).
function keep(event: PointerEvent): void {
	event.stopPropagation()
}

// A timeline's strip of periods is a control too, though no button.
function keepDoubleClick(event: MouseEvent): void {
	if (event.target instanceof Element && event.target.closest("button, select, [data-timeline-strip]") !== null) event.stopPropagation()
}

const PICKER_KEYS: ReadonlySet<string> = new Set([
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	"Enter",
	"F4"
])

// Keeps the keys a focused control acts on (the browser's own handling still runs); shortcuts, Escape, Tab and Delete
// stay the frame's.
function keepKeys(event: KeyboardEvent): void {
	if (event.ctrlKey || event.metaKey || !(event.target instanceof Element)) return

	const own =
		event.target.closest("select") !== null
			? PICKER_KEYS.has(event.key) || (event.key.length === 1 && !event.altKey)
			: event.target.closest("button") !== null && (event.key === "Enter" || event.key === " ") && !event.altKey

	if (own) event.stopPropagation()
}

interface ControlState<T> {
	readonly version: number
	readonly value: T | null
}

// A slicer's or timeline's state as the session gives it, read again at each version; undefined until read.
function useControl<K extends "slicer.get" | "timeline.get">(
	handle: SheetHandle,
	query: K,
	sheet: number,
	name: string,
	version: number
): (K extends "slicer.get" ? SheetSlicer : SheetTimeline) | null | undefined {
	type Value = K extends "slicer.get" ? SheetSlicer : SheetTimeline
	const [state, setState] = useState<ControlState<Value> | undefined>(undefined)

	useEffect(() => {
		let cancelled = false

		void (handle.session.query(query, { sheet, name }) as Promise<Value | null>)
			.then(value => {
				if (!cancelled) setState({ version, value })
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
		}
	}, [handle, query, sheet, name, version])

	return state?.value
}

interface FrameProps {
	readonly width: number
	readonly height: number
	readonly scale: number
	readonly border: string
	readonly children: ReactNode
}

function Frame({ width, height, scale, border, children }: FrameProps) {
	return (
		<div
			onDoubleClick={keepDoubleClick}
			onKeyDown={keepKeys}
			style={{
				width,
				height,
				boxSizing: "border-box",
				display: "flex",
				flexDirection: "column",
				background: "#ffffff",
				color: "#000000",
				border: `${String(Math.max(1, scale))}px solid ${border}`,
				fontFamily: "Calibri, Carlito, 'Segoe UI', sans-serif",
				fontSize: 11 * PT * scale,
				overflow: "hidden"
			}}
		>
			{children}
		</div>
	)
}

interface HeaderProps {
	readonly caption: string
	readonly scale: number
	readonly dark: boolean
	readonly color: string
	readonly children?: ReactNode
}

function Header({ caption, scale, dark, color, children }: HeaderProps) {
	return (
		<div
			style={{
				display: "flex",
				alignItems: "center",
				gap: 4 * scale,
				padding: `${String(5 * scale)}px ${String(7 * scale)}px`,
				background: dark ? color : "transparent",
				color: dark ? "#ffffff" : "#000000",
				fontWeight: 600,
				flex: "none"
			}}
		>
			<span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{caption}</span>
			{children}
		</div>
	)
}

interface IconButtonProps {
	readonly label: string
	readonly scale: number
	readonly pressed?: boolean
	readonly disabled?: boolean
	readonly color: string
	readonly onClick: () => void
	readonly children: ReactNode
}

function IconButton({ label, scale, pressed, disabled, color, onClick, children }: IconButtonProps) {
	const size = 20 * scale

	return (
		<button
			type="button"
			title={label}
			aria-label={label}
			aria-pressed={pressed}
			disabled={disabled}
			onPointerDown={keep}
			onClick={onClick}
			style={{
				width: size,
				height: size,
				display: "inline-flex",
				alignItems: "center",
				justifyContent: "center",
				padding: 0,
				border: `1px solid ${pressed === true ? color : "transparent"}`,
				borderRadius: 2 * scale,
				background: pressed === true ? `color-mix(in srgb, ${color} 20%, #ffffff)` : "transparent",
				color: "inherit",
				opacity: disabled === true ? 0.4 : 1,
				cursor: disabled === true ? "default" : "pointer"
			}}
		>
			{children}
		</button>
	)
}

export function SheetSlicerView(props: SheetControlProps) {
	const { t } = useTranslation("preview")
	const { handle, sheet, name, version, width, height, scale } = props
	const slicer = useControl(handle, "slicer.get", sheet, name, version)
	const [multi, setMulti] = useState(false)
	const anchor = useRef<string | null>(null)
	const color = hex(slicer?.look.color ?? 0x4472c4)
	const dark = slicer?.look.dark === true
	const usable = props.usable && slicer?.refusal === null

	const select = (keys: readonly string[] | null): void => {
		void props.run({ type: "slicer.select", sheet, name, keys })
	}

	const header = (
		<Header
			caption={slicer?.showCaption === false ? "" : (slicer?.caption ?? name)}
			scale={scale}
			dark={dark}
			color={color}
		>
			<IconButton
				label={t("previewSheetSlicerMultiSelect")}
				scale={scale}
				pressed={multi}
				color={color}
				onClick={() => {
					setMulti(value => !value)
				}}
			>
				<ListChecksIcon size={14 * scale} />
			</IconButton>
			<IconButton
				label={t("previewSheetSlicerClear")}
				scale={scale}
				disabled={!usable || !slicer.filtered}
				color={color}
				onClick={() => {
					select(null)
				}}
			>
				<FilterXIcon size={14 * scale} />
			</IconButton>
		</Header>
	)

	if (slicer === undefined || slicer === null || (slicer.items.length === 0 && slicer.unlisted === undefined)) {
		return (
			<Frame
				width={width}
				height={height}
				scale={scale}
				border="#c8c8c8"
			>
				{header}
				<div style={{ padding: 7 * scale, color: "#7f7f7f" }}>
					{slicer === undefined ? t("previewSheetSlicerLoading") : t("previewSheetSlicerUnavailable")}
				</div>
			</Frame>
		)
	}

	const buttonHeight = Math.max(12, slicer.buttonHeight * EMU_PX) * scale
	const gap = 4 * scale
	const itemStyle = (selected: boolean, data: boolean): CSSProperties => ({
		height: buttonHeight,
		minWidth: 0,
		padding: `0 ${String(6 * scale)}px`,
		borderRadius: 2 * scale,
		border: `1px solid ${selected ? (dark ? color : `color-mix(in srgb, ${color} 55%, #ffffff)`) : "#d9d9d9"}`,
		background: selected ? (dark ? color : `color-mix(in srgb, ${color} 25%, #ffffff)`) : "#ffffff",
		color: !data ? "#a6a6a6" : selected && dark ? "#ffffff" : "#000000",
		font: "inherit",
		textAlign: "center",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
		cursor: usable ? "pointer" : "default"
	})

	return (
		<Frame
			width={width}
			height={height}
			scale={scale}
			border="#c8c8c8"
		>
			{header}
			<div
				role="group"
				aria-label={slicer.caption}
				onWheel={event => {
					event.stopPropagation()
				}}
				style={{
					flex: 1,
					minHeight: 0,
					overflowY: "auto",
					padding: `0 ${String(7 * scale)}px ${String(7 * scale)}px`,
					display: "grid",
					gridTemplateColumns: `repeat(${String(slicer.columns)}, minmax(0, 1fr))`,
					gridAutoRows: buttonHeight,
					gap
				}}
			>
				{slicer.items.map(item => (
					<button
						key={item.key}
						type="button"
						aria-pressed={item.selected}
						title={item.label}
						disabled={!usable}
						onPointerDown={keep}
						onClick={event => {
							const keys = slicerSelection(
								slicer.items,
								item.key,
								{ toggle: multi || event.ctrlKey || event.metaKey, range: event.shiftKey },
								anchor.current,
								slicer.unlisted
							)

							if (!event.shiftKey) anchor.current = item.key

							select(keys)
						}}
						style={itemStyle(item.selected, item.data)}
					>
						{item.label}
					</button>
				))}
				{slicer.more ? <div style={{ gridColumn: "1 / -1", color: "#7f7f7f" }}>{t("previewSheetSlicerMore")}</div> : null}
			</div>
		</Frame>
	)
}

export function SheetTimelineView(props: SheetControlProps) {
	const { t, i18n } = useTranslation("preview")
	const { handle, sheet, name, version, width, height, scale, run, usable: allowed } = props
	const timeline = useControl(handle, "timeline.get", sheet, name, version)
	const [chosenLevel, setLevel] = useState<SheetTimelineLevel | null>(null)
	const color = hex(timeline?.look.color ?? 0x4472c4)
	const dark = timeline?.look.dark === true
	const usable = allowed && timeline?.refusal === null
	const level = chosenLevel ?? timeline?.level ?? 2
	const monthName = new Intl.DateTimeFormat(i18n.language, { month: "short", timeZone: "UTC" })
	const text: TimelineText = {
		month: month => monthName.format(Date.UTC(2000, month, 1)),
		quarter: quarter => t("previewSheetTimelineQuarter", { quarter: quarter + 1 })
	}

	const clear = (
		<IconButton
			label={t("previewSheetSlicerClear")}
			scale={scale}
			disabled={!usable || timeline.selection === null}
			color={color}
			onClick={() => {
				void run({ type: "timeline.select", sheet, name, range: null })
			}}
		>
			<FilterXIcon size={14 * scale} />
		</IconButton>
	)

	if (timeline === undefined || timeline === null || timeline.bounds === null) {
		return (
			<Frame
				width={width}
				height={height}
				scale={scale}
				border="#c8c8c8"
			>
				<Header
					caption={timeline?.caption ?? name}
					scale={scale}
					dark={dark}
					color={color}
				>
					{clear}
				</Header>
				<div style={{ padding: 7 * scale, color: "#7f7f7f" }}>
					{timeline === undefined ? t("previewSheetSlicerLoading") : t("previewSheetTimelineUnavailable")}
				</div>
			</Frame>
		)
	}

	// Built only when the bounds, the level or the date system change: the strip's scroll and drag state live in
	// TimelineStrip, so neither rebuilds the periods (up to tens of thousands at the Days level) or the month names.
	const periods = timelinePeriods(timeline.bounds, level, timeline.date1904)
	const levels: readonly { readonly level: SheetTimelineLevel; readonly label: string }[] = [
		{ level: 0, label: t("previewSheetTimelineYears") },
		{ level: 1, label: t("previewSheetTimelineQuarters") },
		{ level: 2, label: t("previewSheetTimelineMonths") },
		{ level: 3, label: t("previewSheetTimelineDays") }
	]

	return (
		<Frame
			width={width}
			height={height}
			scale={scale}
			border="#c8c8c8"
		>
			{timeline.showHeader ? (
				<Header
					caption={timeline.caption}
					scale={scale}
					dark={dark}
					color={color}
				>
					{clear}
				</Header>
			) : null}
			<TimelineStrip
				periods={periods}
				level={level}
				text={text}
				caption={timeline.caption}
				selection={timeline.selection}
				date1904={timeline.date1904}
				showSelectionLabel={timeline.showSelectionLabel}
				allLabel={t("previewSheetTimelineAll")}
				width={width}
				scale={scale}
				color={color}
				usable={usable}
				onSelect={range => {
					void run({ type: "timeline.select", sheet, name, range })
				}}
				picker={
					timeline.showTimeLevel ? (
						<select
							aria-label={t("previewSheetTimelineLevel")}
							value={level}
							onPointerDown={keep}
							onChange={event => {
								setLevel(Number(event.target.value) as SheetTimelineLevel)
							}}
							style={{
								font: "inherit",
								fontSize: "0.9em",
								color: color,
								background: "transparent",
								border: "none",
								cursor: "pointer"
							}}
						>
							{levels.map(entry => (
								<option
									key={entry.level}
									value={entry.level}
								>
									{entry.label.toUpperCase()}
								</option>
							))}
						</select>
					) : null
				}
			/>
		</Frame>
	)
}

interface TimelineStripProps {
	readonly periods: readonly TimelinePeriod[]
	readonly level: SheetTimelineLevel
	readonly text: TimelineText
	readonly caption: string
	readonly selection: SheetDateRange | null
	readonly date1904: boolean
	readonly showSelectionLabel: boolean
	readonly allLabel: string
	readonly width: number
	readonly scale: number
	readonly color: string
	readonly usable: boolean
	readonly onSelect: (range: SheetDateRange) => void
	readonly picker: ReactNode
}

// The selection's label and the periods' strip: scrolled and dragged over, drawing only the periods in view.
function TimelineStrip({
	periods,
	level,
	text,
	caption,
	selection,
	date1904,
	showSelectionLabel,
	allLabel,
	width,
	scale,
	color,
	usable,
	onSelect,
	picker
}: TimelineStripProps) {
	const [scroll, setScroll] = useState(0)
	const [dragged, setDragged] = useState<{ readonly from: TimelinePeriod; readonly to: TimelinePeriod } | null>(null)
	const cell = TIMELINE_PERIOD_WIDTH[level] * scale
	const shownSelection = dragged === null ? selection : periodRange(dragged.from, dragged.to)
	// Only the periods in view (and one more each side) are drawn.
	const firstShown = Math.max(0, Math.floor(scroll / cell) - 1)
	const lastShown = Math.min(periods.length - 1, Math.ceil((scroll + width) / cell) + 1)
	const rowHeight = 18 * scale

	const periodAt = (event: PointerEvent<HTMLDivElement>): TimelinePeriod | undefined => {
		const box = event.currentTarget.getBoundingClientRect()

		return periods[Math.floor((event.clientX - box.left + event.currentTarget.scrollLeft) / cell)]
	}

	return (
		<>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: 6 * scale,
					padding: `0 ${String(7 * scale)}px ${String(3 * scale)}px`,
					flex: "none"
				}}
			>
				<span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
					{showSelectionLabel ? (shownSelection === null ? allLabel : selectionLabel(shownSelection, level, date1904, text)) : ""}
				</span>
				{picker}
			</div>
			<div
				data-timeline-strip=""
				role="group"
				aria-label={caption}
				onScroll={event => {
					setScroll(event.currentTarget.scrollLeft)
				}}
				onWheel={event => {
					event.stopPropagation()
				}}
				onPointerDown={event => {
					event.stopPropagation()

					const box = event.currentTarget.getBoundingClientRect()

					// A press on the strip's own scrollbar only scrolls.
					if (isScrollbarPress(event.clientX - box.left, event.clientY - box.top, event.currentTarget)) return

					const period = periodAt(event)

					if (!usable || period === undefined || event.button !== 0) return

					event.currentTarget.setPointerCapture(event.pointerId)

					const from = event.shiftKey && selection !== null ? periods.find(entry => periodSelected(entry, selection)) : undefined

					setDragged({ from: from ?? period, to: period })
				}}
				onPointerMove={event => {
					if (dragged === null) return

					const period = periodAt(event)

					if (period !== undefined && period !== dragged.to) setDragged({ from: dragged.from, to: period })
				}}
				onPointerUp={() => {
					if (dragged === null) return

					setDragged(null)
					onSelect(periodRange(dragged.from, dragged.to))
				}}
				onPointerCancel={() => {
					setDragged(null)
				}}
				style={{
					flex: 1,
					minHeight: 0,
					overflowX: "auto",
					overflowY: "hidden",
					position: "relative",
					margin: `0 ${String(7 * scale)}px ${String(7 * scale)}px`,
					cursor: usable ? "pointer" : "default",
					touchAction: "pan-x"
				}}
			>
				<div style={{ position: "relative", width: periods.length * cell, height: "100%" }}>
					{periods.slice(firstShown, lastShown + 1).map((period, k) => {
						const index = firstShown + k
						const previous = periods[index - 1]
						const group = periodGroup(period, level, text)
						const startsGroup = group !== "" && (previous === undefined || periodGroup(previous, level, text) !== group)
						const selected = periodSelected(period, shownSelection)

						return (
							<div
								key={period.start}
								style={{ position: "absolute", left: index * cell, top: 0, width: cell, height: "100%" }}
							>
								{startsGroup ? (
									<div style={{ position: "absolute", left: 2 * scale, top: 0, whiteSpace: "nowrap", color: "#595959" }}>
										{group}
									</div>
								) : null}
								<div
									style={{
										position: "absolute",
										left: 0,
										right: 0,
										top: rowHeight,
										textAlign: "center",
										color: "#595959",
										fontSize: "0.9em",
										borderLeft: startsGroup ? "1px solid #bfbfbf" : undefined
									}}
								>
									{periodLabel(period, level, text)}
								</div>
								<div
									style={{
										position: "absolute",
										left: 1,
										right: 1,
										top: rowHeight * 2 + 2 * scale,
										height: rowHeight * 0.9,
										background: selected ? color : "#d9d9d9"
									}}
								/>
							</div>
						)
					})}
				</div>
			</div>
		</>
	)
}
