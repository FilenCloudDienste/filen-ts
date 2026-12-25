import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useRef, useState, type ComponentType, type DragEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { CheckIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react"
import { cn } from "@filen/shared"
import { newSheetName, type SheetCommand, type SheetId, type SheetSummary } from "@filen/office/core/sheet"
import { nextShown, type SheetGridModel } from "@filen/office/react/sheet"
import { toast } from "sonner"
import { useGridFields, type GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger
} from "@/components/ui/context-menu"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { useEscapeClosesMenu } from "@/features/spreadsheet/components/menuEscape"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { FormDialog } from "@/components/dialogs/formDialog"
import { InputDialog } from "@/components/dialogs/inputDialog"
import {
	TAB_COLORS,
	addSheetAndShow,
	clickedGroup,
	cssColor,
	dropCommand,
	dropPoint,
	moveTarget,
	sameDrop,
	type TabDrop
} from "@/features/spreadsheet/tabs/sheetTabs.logic"
import { useProtection } from "@/features/spreadsheet/tabs/useProtection"
import { useTabInView } from "@/features/spreadsheet/tabs/useTabInView"
import { useSheetTabRequests } from "@/features/spreadsheet/tabs/tabRequests"
import { workbookStructureLocks } from "@/features/spreadsheet/lib/modelStore"

// One menu's parts: the tab's context menu (right click, long press) and its ⋯ button share the items.
interface MenuParts {
	readonly Item: ComponentType<{ disabled?: boolean; title?: string; onClick?: () => void; children?: ReactNode }>
	readonly Separator: ComponentType
	readonly Sub: ComponentType<{ children?: ReactNode }>
	readonly SubTrigger: ComponentType<{ disabled?: boolean; children?: ReactNode }>
	readonly SubContent: ComponentType<{ children?: ReactNode }>
}

const CONTEXT_PARTS: MenuParts = {
	Item: ContextMenuItem,
	Separator: ContextMenuSeparator,
	Sub: ContextMenuSub,
	SubTrigger: ContextMenuSubTrigger,
	SubContent: ContextMenuSubContent
}

const DROPDOWN_PARTS: MenuParts = {
	Item: DropdownMenuItem,
	Separator: DropdownMenuSeparator,
	Sub: DropdownMenuSub,
	SubTrigger: DropdownMenuSubTrigger,
	SubContent: DropdownMenuSubContent
}

// Whether the workbook's structure is protected now: asked of the session after every change (one small query, here
// only; the ribbon reads the answer).
function useStructureLocked(grid: GridFields<"sheet" | "state">, wanted: boolean): boolean {
	const { model, sheet, state } = grid
	const locked = workbookStructureLocks.useValue(model)

	useEffect(() => {
		if (!wanted) {
			return undefined
		}

		let live = true

		model.session.query("commandState", { sheet, ranges: [], types: ["sheet.add"] }).then(
			result => {
				if (live) {
					workbookStructureLocks.set(model, result.reasons[0] === "protectedWorkbook")
				}
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [model, sheet, state.version, wanted])

	return wanted && locked
}

// The workbook's sheets as tabs along the bottom edge (hidden ones left out), each with its colour. Arrow keys move
// between them (roving tabindex); F2 or a double click renames. A tab dragged along the bar moves its sheet there, a
// copy of it with Ctrl (Option on a Mac) held; Shift- and Ctrl-click (Command-click) group sheets with the one shown,
// so its cell edits are made on all of them. Each tab's menu (right click, long press, or the
// active tab's ⋯ button) inserts, duplicates, renames, deletes, moves, hides, colours and protects; the workbook's
// structure protection turns the sheet changes off.
// What the tabs show (the layout for its protection, which the tab menu reads through the model): a selection move
// or an entry's keystroke changes none of it.
const TAB_FIELDS = ["sheets", "sheet", "state", "layout", "group"] as const

export function SheetTabs({ model, canEdit, run }: { model: SheetGridModel; canEdit: boolean; run: (command: SheetCommand) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const grid = useGridFields(model, TAB_FIELDS)
	const { sheets } = grid
	const shown = sheets.filter(sheet => sheet.state === "visible")
	const hidden = sheets.filter(sheet => sheet.state === "hidden")
	const activeIndex = Math.max(
		0,
		shown.findIndex(sheet => sheet.id === grid.sheet)
	)
	const tabListRef = useRef<HTMLDivElement | null>(null)
	const tabClicked = useTabInView(tabListRef, shown, grid.sheet)
	const locked = useStructureLocked(grid, canEdit)
	const structure = canEdit && !locked
	const protection = useProtection(model)
	const [renaming, setRenaming] = useState<SheetId | null>(null)
	const [deleting, setDeleting] = useState<SheetId | null>(null)
	const [unhiding, setUnhiding] = useState(false)
	const [unhideChoice, setUnhideChoice] = useState<SheetId | null>(null)
	// The tab whose menu is open.
	const [menuSheet, setMenuSheet] = useState<SheetId | null>(null)
	// The tab being dragged, and where it would land.
	const [dragged, setDragged] = useState<SheetId | null>(null)
	const [dropAt, setDropAt] = useState<TabDrop | null>(null)
	const grouped = grid.group.length > 1

	useEscapeClosesMenu(menuSheet !== null, () => {
		setMenuSheet(null)
	})
	const lockedTitle = locked ? t("previewSheetStructureProtected") : undefined

	// A formula being typed stays open on its sheet to point at the chosen one's cells; any other entry is committed.
	function select(sheet: SheetId): void {
		if (sheet !== grid.sheet) {
			void model.showSheet(sheet)
		}
	}

	// A tab clicked: with Shift or Ctrl (Command) held it groups sheets with the one shown, else shows its sheet.
	function clickTab(sheet: SheetId, event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): void {
		const mode = event.shiftKey ? "range" : event.ctrlKey || event.metaKey ? "toggle" : null

		if (mode === null || model.formulaOpen()) {
			select(sheet)

			return
		}

		model.setGroup(clickedGroup(shown, grid.group, grid.sheet, sheet, mode))
	}

	function endDrag(): void {
		setDragged(null)
		setDropAt(null)
	}

	// Where a drag over the bar would drop: before or after the tab under the pointer, by its half.
	function dropTarget(event: DragEvent<HTMLElement>): TabDrop | null {
		const tab = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-sheet-id]") : null
		const id = tab === null ? Number.NaN : Number(tab.dataset["sheetId"])

		if (tab === null || !Number.isInteger(id)) {
			return null
		}

		const rect = tab.getBoundingClientRect()

		return { sheet: id, after: event.clientX > rect.left + rect.width / 2 }
	}

	function addAndShow(command: SheetCommand): void {
		void addSheetAndShow(model, command)
	}

	function insertAfter(sheet: SheetId): void {
		const index = sheets.findIndex(entry => entry.id === sheet)

		addAndShow({
			type: "sheet.add",
			name: newSheetName(
				sheets.map(entry => entry.name),
				number => t("previewSpreadsheetNewSheetName", { number })
			),
			index: index + 1
		})
	}

	function duplicate(sheet: SheetId): void {
		addAndShow({ type: "sheet.duplicate", sheet })
	}

	// One place left or right among the tabs; nothing at either end.
	function moveBy(sheet: SheetId, direction: -1 | 1): void {
		const to = moveTarget(sheets, sheet, direction)

		if (to !== null) {
			run({ type: "sheet.move", sheet, to })
		}
	}

	function startUnhide(): void {
		setUnhideChoice(hidden[0]?.id ?? null)
		setUnhiding(true)
	}

	// The sheet on show is left first: an entry that cannot be committed keeps it, and it is not hidden from under it.
	async function hide(sheet: SheetId): Promise<void> {
		const next = nextShown(sheets, sheet)

		if (next === null) {
			return
		}

		if (sheet === grid.sheet) {
			await model.showSheet(next)

			if (model.getSnapshot().sheet === sheet) {
				return
			}
		}

		run({ type: "sheet.state", sheet, state: "hidden" })
	}

	// A sheet change the tab's menu would show disabled: said, as the session says a refusal, not dropped silently.
	function structureAllowed(): boolean {
		if (locked) toast.error(t("previewSheetProtectedWorkbook"), { id: "protectedWorkbook" })

		return structure
	}

	function moreThanOneShown(): boolean {
		if (shown.length < 2) toast.error(t("previewSheetLastSheet"), { id: "lastSheet" })

		return shown.length > 1
	}

	// The ribbon's and the keyboard's sheet commands, for the sheet on show, as its tab's menu runs them and behind its gating.
	useSheetTabRequests(model, request => {
		const sheetProtected = (model.layout(grid.sheet)?.protection ?? null) !== null

		switch (request) {
			case "rename":
				if (structureAllowed()) setRenaming(grid.sheet)
				break
			case "delete":
				if (structureAllowed() && moreThanOneShown()) setDeleting(grid.sheet)
				break
			case "duplicate":
				if (structureAllowed()) duplicate(grid.sheet)
				break
			case "moveLeft":
				if (structureAllowed()) moveBy(grid.sheet, -1)
				break
			case "moveRight":
				if (structureAllowed()) moveBy(grid.sheet, 1)
				break
			case "hide":
				if (structureAllowed() && moreThanOneShown()) void hide(grid.sheet)
				break
			case "unhide":
				if (structureAllowed() && hidden.length > 0) startUnhide()
				break
			case "protectSheet":
				if (!canEdit) break
				if (sheetProtected) protection.unprotect({ sheet: grid.sheet })
				else protection.protect({ sheet: grid.sheet })
				break
			case "protectWorkbook":
				if (!canEdit) break
				if (locked) protection.unprotect("workbook")
				else protection.protect("workbook")
				break
		}
	})

	function items(summary: SheetSummary, parts: MenuParts): ReactNode {
		const { Item, Separator, Sub, SubTrigger, SubContent } = parts
		const sheet = summary.id
		const left = moveTarget(sheets, sheet, -1)
		const right = moveTarget(sheets, sheet, 1)
		const sheetProtected = (model.layout(sheet)?.protection ?? null) !== null

		return (
			<>
				<Item
					disabled={!structure}
					{...(lockedTitle !== undefined && { title: lockedTitle })}
					onClick={() => {
						insertAfter(sheet)
					}}
				>
					{t("previewSheetInsertSheet")}
				</Item>
				<Item
					disabled={!structure}
					{...(lockedTitle !== undefined && { title: lockedTitle })}
					onClick={() => {
						duplicate(sheet)
					}}
				>
					{t("previewSheetDuplicate")}
				</Item>
				<Item
					disabled={!structure}
					{...(lockedTitle !== undefined && { title: lockedTitle })}
					onClick={() => {
						setRenaming(sheet)
					}}
				>
					{t("previewSheetRename")}
				</Item>
				<Item
					disabled={!structure || shown.length < 2}
					{...(lockedTitle !== undefined && { title: lockedTitle })}
					onClick={() => {
						setDeleting(sheet)
					}}
				>
					{t("previewSheetDelete")}
				</Item>
				<Separator />
				<Item
					disabled={!structure || left === null}
					onClick={() => {
						moveBy(sheet, -1)
					}}
				>
					{t("previewSheetMoveLeft")}
				</Item>
				<Item
					disabled={!structure || right === null}
					onClick={() => {
						moveBy(sheet, 1)
					}}
				>
					{t("previewSheetMoveRight")}
				</Item>
				<Item
					disabled={!structure || shown.length < 2}
					onClick={() => {
						void hide(sheet)
					}}
				>
					{t("previewSheetHide")}
				</Item>
				<Item
					disabled={!structure || hidden.length === 0}
					onClick={startUnhide}
				>
					{t("previewSheetUnhide")}
				</Item>
				<Item
					disabled={!canEdit || shown.length < 2 || grid.group.length === shown.length}
					onClick={() => {
						model.setGroup(shown.map(entry => entry.id))
					}}
				>
					{t("previewSheetSelectAllSheets")}
				</Item>
				<Item
					disabled={!grouped}
					onClick={() => {
						model.setGroup([])
					}}
				>
					{t("previewSheetUngroup")}
				</Item>
				<Sub>
					<SubTrigger disabled={!structure}>{t("previewSheetTabColor")}</SubTrigger>
					<SubContent>
						{TAB_COLORS.map(color => (
							<Item
								key={color.rgb}
								onClick={() => {
									run({ type: "sheet.tabColor", sheet, color: color.rgb })
								}}
							>
								<span
									aria-hidden
									className="size-3.5 rounded-sm ring-1 ring-border"
									style={{ backgroundColor: cssColor(color.rgb) }}
								/>
								{t(color.key)}
								{summary.tabColor === color.rgb ? <CheckIcon className="ml-auto" /> : null}
							</Item>
						))}
						<Separator />
						<Item
							disabled={summary.tabColor === undefined}
							onClick={() => {
								run({ type: "sheet.tabColor", sheet, color: null })
							}}
						>
							{t("previewSheetTabColorNone")}
						</Item>
					</SubContent>
				</Sub>
				<Separator />
				<Item
					disabled={!canEdit}
					onClick={() => {
						if (sheetProtected) {
							protection.unprotect({ sheet })
						} else {
							protection.protect({ sheet })
						}
					}}
				>
					{t(sheetProtected ? "previewSheetUnprotect" : "previewSheetProtect")}
				</Item>
				<Item
					disabled={!canEdit}
					onClick={() => {
						if (locked) {
							protection.unprotect("workbook")
						} else {
							protection.protect("workbook")
						}
					}}
				>
					{t(locked ? "previewSheetUnprotectWorkbook" : "previewSheetProtectWorkbook")}
				</Item>
			</>
		)
	}

	const deletingName = sheets.find(sheet => sheet.id === deleting)?.name ?? ""

	return (
		<div
			data-office-pane
			className="flex h-9 shrink-0 items-center gap-1 border-t border-border bg-muted/40 px-2"
		>
			{canEdit ? (
				<TooltipIconButton
					label={t("previewSpreadsheetAddSheet")}
					disabled={!structure}
					onClick={() => {
						insertAfter(sheets.at(-1)?.id ?? grid.sheet)
					}}
				>
					<PlusIcon />
				</TooltipIconButton>
			) : null}
			<div
				ref={tabListRef}
				role="tablist"
				aria-label={t("previewSpreadsheetSheets")}
				className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
				onDragOver={event => {
					if (dragged === null) {
						return
					}

					const target = dropTarget(event)

					event.preventDefault()
					event.dataTransfer.dropEffect = event.ctrlKey || event.altKey ? "copy" : "move"

					if (!sameDrop(target, dropAt)) {
						setDropAt(target)
					}
				}}
				onDrop={event => {
					if (dragged === null) {
						return
					}

					event.preventDefault()

					const target = dropTarget(event) ?? dropAt
					const point = target === null ? null : dropPoint(sheets, target.sheet, target.after)
					const command = point === null ? null : dropCommand(sheets, dragged, point, event.ctrlKey || event.altKey)

					endDrag()

					if (command === null || !structureAllowed()) {
						return
					}

					if (command.type === "sheet.duplicate") {
						addAndShow(command)
					} else {
						run(command)
					}
				}}
				onKeyDown={event => {
					// Only keys pressed on a tab: the menu button and the tab menus (portaled, but bubbling through React) keep theirs.
					if (
						!(event.target instanceof Element) ||
						event.target.closest("[role=tab]") === null ||
						!event.currentTarget.contains(event.target)
					) {
						return
					}

					// Keys still being composed by an input method are not navigation.
					if (isImeKeydown(event.nativeEvent)) {
						return
					}

					if (event.key === "F2" && structure) {
						event.preventDefault()
						setRenaming(shown[activeIndex]?.id ?? null)

						return
					}

					if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
						return
					}

					event.preventDefault()

					const next = (activeIndex + (event.key === "ArrowRight" ? 1 : -1) + shown.length) % shown.length
					const target = shown[next]

					if (target !== undefined) {
						select(target.id)
					}

					event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus()
				}}
			>
				{shown.map((sheet, index) => {
					const active = index === activeIndex
					const inGroup = grouped && grid.group.includes(sheet.id)
					const dropHere = dragged !== null && dropAt?.sheet === sheet.id ? (dropAt.after ? "after" : "before") : null

					return (
						<div
							key={sheet.id}
							className="relative flex shrink-0 items-center"
						>
							{dropHere === null ? null : (
								<span
									aria-hidden
									data-tab-drop={dropHere}
									className={cn(
										"pointer-events-none absolute inset-y-1 w-0.5 rounded-full bg-primary",
										dropHere === "before" ? "-left-0.5" : "-right-0.5"
									)}
								/>
							)}
							<ContextMenu
								open={menuSheet === sheet.id}
								onOpenChange={open => {
									setMenuSheet(current => (open ? sheet.id : current === sheet.id ? null : current))
								}}
							>
								<ContextMenuTrigger
									render={
										<button
											type="button"
											role="tab"
											aria-selected={active}
											data-sheet-id={sheet.id}
											{...(inGroup && { "data-grouped": true })}
											draggable={structure}
											tabIndex={active ? 0 : -1}
											className={cn(
												"relative h-7 shrink-0 rounded-md px-3 text-xs whitespace-nowrap focus-ring transition-colors",
												active
													? "bg-background font-medium text-foreground shadow-sm ring-1 ring-border"
													: inGroup
														? "bg-background/70 text-foreground ring-1 ring-border/70"
														: "text-muted-foreground hover:bg-accent/60",
												dragged === sheet.id && "opacity-50"
											)}
											onDragStart={event => {
												event.dataTransfer.effectAllowed = "copyMove"
												event.dataTransfer.setData("text/plain", sheet.name)
												setDragged(sheet.id)
											}}
											onDragEnd={endDrag}
											onMouseDown={event => {
												// The formula's editor keeps focus (its blur would commit the entry).
												if (event.button === 0 && model.formulaOpen()) {
													event.preventDefault()
												}
											}}
											onClick={event => {
												// A key's press counts no clicks.
												if (event.detail > 0) {
													tabClicked(sheet.id)
												}

												clickTab(sheet.id, event)
											}}
											onDoubleClick={() => {
												if (structure) {
													setRenaming(sheet.id)
												}
											}}
										>
											{sheet.name}
											{sheet.tabColor === undefined ? null : (
												<span
													aria-hidden
													data-tab-color
													className="absolute inset-x-2 bottom-0.5 h-0.5 rounded-full"
													style={{ backgroundColor: cssColor(sheet.tabColor) }}
												/>
											)}
										</button>
									}
								/>
								<ContextMenuContent aria-label={t("previewSheetTabMenu")}>{items(sheet, CONTEXT_PARTS)}</ContextMenuContent>
							</ContextMenu>
							{active ? (
								<DropdownMenu>
									<Tooltip>
										<TooltipTrigger
											render={
												<DropdownMenuTrigger
													render={
														<Button
															variant="ghost"
															size="icon-xs"
															aria-label={t("previewSheetTabMenu")}
															className="shrink-0"
														>
															<MoreHorizontalIcon />
														</Button>
													}
												/>
											}
										/>
										<TooltipContent>{t("previewSheetTabMenu")}</TooltipContent>
									</Tooltip>
									<DropdownMenuContent data-preview-surface>{items(sheet, DROPDOWN_PARTS)}</DropdownMenuContent>
								</DropdownMenu>
							) : null}
						</div>
					)
				})}
			</div>
			{grouped ? (
				<span
					data-sheet-group
					className="shrink-0 rounded-sm bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary"
				>
					{t("previewSheetGroupLabel", { count: grid.group.length })}
				</span>
			) : null}
			<InputDialog
				open={structure && renaming !== null}
				pending={false}
				title={t("previewSpreadsheetRenameSheet")}
				body={t("previewSpreadsheetRenameSheetBody")}
				label={t("previewSpreadsheetSheetName")}
				initialValue={sheets.find(sheet => sheet.id === renaming)?.name ?? ""}
				submitLabel={t("previewSpreadsheetRenameSheet")}
				validate={value => value.trim().length > 0}
				onOpenChange={open => {
					if (!open) {
						setRenaming(null)
					}
				}}
				onSubmit={value => {
					if (renaming !== null) {
						run({ type: "sheet.rename", sheet: renaming, name: value })
					}

					setRenaming(null)
				}}
			/>
			<ConfirmDialog
				open={deleting !== null}
				pending={false}
				destructive
				title={t("previewSheetDeleteTitle")}
				body={t("previewSheetDeleteBody", { name: deletingName })}
				confirmLabel={t("previewSheetDelete")}
				cancelLabel={t("common:cancel")}
				onOpenChange={open => {
					if (!open) {
						setDeleting(null)
					}
				}}
				onConfirm={() => {
					if (deleting !== null) {
						if (deleting === grid.sheet) {
							const next = nextShown(sheets, deleting)

							if (next !== null) {
								select(next)
							}
						}

						run({ type: "sheet.delete", sheet: deleting })
					}

					setDeleting(null)
				}}
			/>
			<FormDialog
				open={unhiding}
				pending={false}
				title={t("previewSheetUnhideTitle")}
				description={t("previewSheetUnhideBody")}
				submitLabel={t("previewSheetUnhideAction")}
				cancelLabel={t("common:cancel")}
				canSubmit={unhideChoice !== null}
				onOpenChange={setUnhiding}
				onSubmit={event => {
					event.preventDefault()

					if (unhideChoice !== null) {
						const sheet = unhideChoice

						void model.intent()
						void model.command({ type: "sheet.state", sheet, state: "visible" }).then(
							result => {
								if (result.ok) {
									model.setSheet(sheet)
								}
							},
							() => undefined
						)
					}

					setUnhiding(false)
				}}
			>
				<div
					role="radiogroup"
					aria-label={t("previewSheetUnhideTitle")}
					className="flex max-h-64 flex-col gap-1 overflow-y-auto"
				>
					{hidden.map(sheet => (
						<label
							key={sheet.id}
							className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent/60"
						>
							<input
								type="radio"
								name="sheet-unhide"
								className="size-4 accent-primary"
								checked={unhideChoice === sheet.id}
								onChange={() => {
									setUnhideChoice(sheet.id)
								}}
							/>
							{sheet.name}
						</label>
					))}
				</div>
			</FormDialog>
			{protection.dialogs}
		</div>
	)
}
