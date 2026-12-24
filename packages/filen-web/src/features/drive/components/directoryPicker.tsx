import { Fragment, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { UseQueryResult } from "@tanstack/react-query"
import { useVirtualList } from "@/lib/virtualList"
import { ChevronRightIcon, FolderOpenIcon } from "lucide-react"
import type { DriveItem } from "@/features/drive/lib/item"
import { clickPointerType } from "@/features/drive/lib/listbox"
import { destinationListingError } from "@/features/drive/lib/listingError"
import { cn, driveItemName } from "@filen/shared"
import { DirectoryGlyph } from "@/features/drive/components/itemIcon"
import { EmptyState } from "@/features/drive/components/emptyState"
import { PendingState } from "@/components/pendingState"
import { EmptyMessage, NoResultsMessage } from "@/components/emptyMessage"
import { SURFACE_RING } from "@/components/ui/surface"
import { LIST_DIALOG_BODY_CLASS } from "@/components/dialogs/listDialog"

// Shared UI of the in-dialog drive pickers (move/copy, photos root, chat attach, playlist tracks); their
// state lives in hooks/useDirectoryPicker.ts, their new-directory row in hooks/usePickerNewDirectory.tsx. Row gating and
// selection stay per dialog. The list is a window over
// fixed-height rows: a directory of tens of thousands of files mounts what is in view.

export const PICKER_ROW_CLASS =
	"flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm focus-ring-row outline-none hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"

export interface PickerBreadcrumbProps {
	pathStack: string[]
	names: Record<string, string> | undefined
	onRoot: () => void
	onJump: (index: number) => void
	// Holds the picker where it is, while it works on the open directory.
	disabled?: boolean
}

export function PickerBreadcrumb({ pathStack, names, onRoot, onJump, disabled }: PickerBreadcrumbProps) {
	const { t } = useTranslation("drive")

	return (
		<nav
			aria-label={t("driveBreadcrumbLabel")}
			className="flex items-center gap-1.5 overflow-x-auto text-sm"
		>
			<button
				type="button"
				disabled={disabled === true || pathStack.length === 0}
				onClick={onRoot}
				className={cn(
					"shrink-0",
					pathStack.length === 0 ? "font-medium text-foreground" : "text-muted-foreground",
					disabled !== true && pathStack.length > 0 && "hover:text-foreground hover:underline"
				)}
			>
				{t("driveMyDrive")}
			</button>
			{pathStack.map((uuid, index) => {
				const isLast = index === pathStack.length - 1

				return (
					<Fragment key={uuid}>
						<ChevronRightIcon
							aria-hidden="true"
							className="size-3.5 shrink-0 text-muted-foreground"
						/>
						<button
							type="button"
							disabled={disabled === true || isLast}
							onClick={() => {
								onJump(index)
							}}
							className={cn(
								"min-w-0 shrink-0 truncate",
								isLast ? "font-medium text-foreground" : "text-muted-foreground",
								disabled !== true && !isLast && "hover:text-foreground hover:underline"
							)}
						>
							{names?.[uuid] ?? uuid}
						</button>
					</Fragment>
				)
			})}
		</nav>
	)
}

// A single-line PICKER_ROW_CLASS button (py-2 around a 20px line) and the 2px gap below it.
export const PICKER_ROW_HEIGHT = 38
// The list's padding, inside the scroll box.
export const PICKER_LIST_PADDING = 8
const PICKER_OVERSCAN = 8

export interface PickerListShellProps {
	// The directory listed (null for the root): each one opens at its top.
	directory: string | null
	listingQuery: UseQueryResult<DriveItem[]>
	// An active filter matched nothing: show the no-results state instead of the empty-directory one.
	noResults?: boolean
	// The directory has rows, but none of the kind this picker offers: this line instead of the empty-directory state.
	filteredOutMessage?: string | undefined
	count: number
	// A stable key for the row at `index` (the item's uuid).
	rowKey: (index: number) => string
	// The row at `index`: a single-line PICKER_ROW_CLASS button; the shell gives it its list item.
	renderRow: (index: number) => ReactNode
	// Pinned over the rows while they scroll (the new-directory row), at a fixed height that includes the list's top padding.
	leading?: PickerLeading | undefined
}

export interface PickerLeading {
	node: ReactNode
	height: number
}

export function PickerListShell({
	directory,
	listingQuery,
	noResults,
	filteredOutMessage,
	count,
	rowKey,
	renderRow,
	leading
}: PickerListShellProps) {
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const error = destinationListingError(listingQuery)

	return (
		// Keyed, so a directory that is already listed starts a new scroll box instead of taking over the last offset.
		<div
			key={directory ?? "root"}
			ref={setScrollElement}
			className={`flex scrollbar-gutter-stable flex-col overflow-y-auto rounded-xl ${SURFACE_RING} ${LIST_DIALOG_BODY_CLASS}`}
		>
			{listingQuery.status === "pending" ? (
				<PendingState
					fetchStatus={listingQuery.fetchStatus}
					size="md"
				/>
			) : error !== null ? (
				<EmptyState
					variant="error"
					error={error}
					onRetry={() => {
						void listingQuery.refetch()
					}}
				/>
			) : count === 0 && leading === undefined ? (
				noResults === true ? (
					<NoResultsMessage />
				) : filteredOutMessage !== undefined ? (
					<EmptyMessage
						icon={FolderOpenIcon}
						title={filteredOutMessage}
					/>
				) : (
					<EmptyState
						variant="empty"
						driveVariant="drive"
					/>
				)
			) : (
				<>
					{leading === undefined ? null : (
						<div
							className="sticky top-0 z-10 shrink-0 bg-popover px-2 pt-2"
							style={{ height: leading.height }}
						>
							{leading.node}
						</div>
					)}
					<PickerRows
						scrollElement={scrollElement}
						count={count}
						rowKey={rowKey}
						renderRow={renderRow}
						leadingHeight={leading?.height ?? 0}
					/>
				</>
			)}
		</div>
	)
}

// Its own component, so a scroll render reaches only this.
function PickerRows({
	scrollElement,
	count,
	rowKey,
	renderRow,
	leadingHeight
}: {
	scrollElement: HTMLDivElement | null
	count: number
	rowKey: (index: number) => string
	renderRow: (index: number) => ReactNode
	// The pinned row above the list: the rows start below it, and it holds the top padding already.
	leadingHeight: number
}) {
	const list = useVirtualList({
		count,
		getScrollElement: () => scrollElement,
		estimateSize: () => PICKER_ROW_HEIGHT,
		paddingStart: leadingHeight > 0 ? 0 : PICKER_LIST_PADDING,
		scrollMargin: leadingHeight,
		paddingEnd: PICKER_LIST_PADDING,
		overscan: PICKER_OVERSCAN,
		getItemKey: rowKey
	})

	return (
		<ul
			className="relative w-full shrink-0"
			style={{ height: list.totalSize }}
		>
			{list.virtualItems.map(row => (
				<li
					key={row.key}
					className="absolute top-0 right-2 left-2"
					style={{ height: PICKER_ROW_HEIGHT, transform: `translateY(${String(row.start - leadingHeight)}px)` }}
				>
					{renderRow(row.index)}
				</li>
			))}
		</ul>
	)
}

export interface PickerDirectoryRowProps {
	directory: Extract<DriveItem, { type: "directory" }>
	disabled: boolean
	// Why the row can't be picked, after its name.
	hint?: string | undefined
	onDescend: (uuid: string) => void
}

// A tap pressed this soon after one that descended is the second of a double tap.
const DOUBLE_TAP_MS = 350

let lastTapDescendAt = -Infinity

// Whether a tap pressed at `pressedAt` and clicking at `clickedAt` descends. The second tap of a double tap can land on
// a row of the directory the first one opened and must not open another level. Its click cannot tell: iOS reports detail
// 1 for every tap. The time is kept outside the row, which the first tap replaces.
function tapDescends(pressedAt: number, clickedAt: number): boolean {
	if (pressedAt - lastTapDescendAt < DOUBLE_TAP_MS) {
		return false
	}

	lastTapDescendAt = clickedAt

	return true
}

// Space reports detail 0. A screen reader's activation does too, except in Firefox: detail 1, no pointerdown and an
// empty pointer type.
function isPointerless(event: MouseEvent): boolean {
	return event.detail === 0 || ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "")
}

// A mouse click only focuses; a double-click or Enter descends, leaving the current directory as the pick. A tap
// descends at once, and so does a click without a pointer (Space, a screen reader).
export function PickerDirectoryRow({ directory, disabled, hint, onDescend }: PickerDirectoryRowProps) {
	// The last press on the row: a click does not report its own pointer type reliably everywhere.
	const pressRef = useRef<{ pointerType: string; at: number } | null>(null)

	function isTouch(event: MouseEvent): boolean {
		return (pressRef.current?.pointerType ?? clickPointerType(event.nativeEvent)) === "touch"
	}

	function clickDescends(event: MouseEvent): boolean {
		if (isPointerless(event)) {
			return true
		}

		return event.detail === 1 && isTouch(event) && tapDescends(pressRef.current?.at ?? event.timeStamp, event.timeStamp)
	}

	return (
		<button
			type="button"
			disabled={disabled}
			onPointerDown={event => {
				pressRef.current = { pointerType: event.pointerType, at: event.timeStamp }
			}}
			onClick={event => {
				if (!disabled && clickDescends(event)) {
					onDescend(directory.data.uuid)
				}
			}}
			// A touch double click is a double tap, whose first tap already descended.
			onDoubleClick={event => {
				if (!disabled && !isTouch(event)) {
					onDescend(directory.data.uuid)
				}
			}}
			onKeyDown={event => {
				if (event.key === "Enter" && !disabled) {
					// Or the button would click as well.
					event.preventDefault()
					onDescend(directory.data.uuid)
				}
			}}
			className={PICKER_ROW_CLASS}
		>
			<DirectoryGlyph
				color={directory.data.color}
				className="size-4 shrink-0"
			/>
			<span className="min-w-0 flex-1 truncate">{driveItemName(directory)}</span>
			{hint === undefined ? null : <span className="shrink-0 text-xs text-muted-foreground">{hint}</span>}
		</button>
	)
}
