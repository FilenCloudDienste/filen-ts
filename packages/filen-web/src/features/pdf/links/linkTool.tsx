import { useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react"
import { useTranslation } from "react-i18next"
import type { PdfLinkInfo, PdfRect } from "@filen/office/core/pdfedit/annotations"
import { loadPdfOutline, type PdfOutlineItem } from "@filen/office/dom/pdf"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { rectPosition } from "@filen/office/react/pdfedit"
import {
	RECT_TOOL_IDLE,
	rectToolDraft,
	rectToolKey,
	rectToolPointer,
	TOOL_CLICK_SLOP,
	type RectToolState,
	type ToolKeyName,
	type ToolPointer
} from "@filen/office/react/pdfedit/tools"
import { typedLinkUrl } from "@filen/shared/linkPolicy"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { pageSpace, viewBox, type PageSpace } from "@/features/pdf/annotations/pageSpace.logic"
import { usePageRotate } from "@/features/pdf/annotations/usePageRotate"
import {
	LINK_KINDS,
	LINK_SIZE,
	linkBookmarkChoices,
	linkDestination,
	linkEditing,
	linkForm,
	linkPage,
	movedLinkRect,
	type LinkForm,
	type LinkKind
} from "@/features/pdf/links/linkTool.logic"
import { useToolSession } from "@/features/pdf/session/useToolSession"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import type { PdfToolOverlayProps, PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { usePdfToolState } from "@/features/pdf/tools/toolState"

// Tools › Link: the page's links shown as outlined boxes. Drag (or click, or press Enter on the page) to draw a new
// one, then choose where it goes: a web or email address, a page, or a bookmark. Click a link (or focus it and press
// Enter) to change where it goes or remove it; drag it to move it; Delete removes the focused one. Locked links are
// shown, never changed.

// Past this many bookmarks the dialog offers a filter field above the list.
const LINK_BOOKMARK_FILTER_FROM = 20

const PLACEMENT_KEYS: ReadonlySet<string> = new Set(["Enter", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"])

function isToolKey(key: string): key is ToolKeyName {
	return PLACEMENT_KEYS.has(key)
}

function noSubscription(): () => void {
	return () => undefined
}

// The document's revision while the editor holds it: a change re-reads the page's links.
function useRevision(session: PdfEditSessionModel | null): number {
	return useSyncExternalStore(session?.subscribe ?? noSubscription, () => session?.getSnapshot().state.revision ?? -1)
}

function pagePoint(event: PointerEvent<HTMLElement>, surface: HTMLElement, space: PageSpace): readonly [number, number] {
	const box = surface.getBoundingClientRect()

	return space.toPage(event.clientX - box.left, event.clientY - box.top)
}

interface Moving {
	readonly id: number
	readonly from: readonly [number, number]
	readonly rect: PdfRect
	readonly moved: boolean
}

export function LinkOverlay(props: PdfToolOverlayProps) {
	const rotate = usePageRotate(props.document, props.page)

	if (rotate === null) return null

	return (
		<LinkSurface
			{...props}
			space={pageSpace(props.viewport, rotate)}
		/>
	)
}

function LinkSurface({ space, ...props }: PdfToolOverlayProps & { readonly space: PageSpace }) {
	const { t } = useTranslation("preview")
	const { session, stale } = useToolSession(props.context)
	const revision = useRevision(session)
	const [read, setRead] = useState<{ readonly page: number; readonly links: readonly PdfLinkInfo[] } | null>(null)
	const [state, setState] = useState<RectToolState>(RECT_TOOL_IDLE)
	const [moving, setMoving] = useState<Moving | null>(null)
	const surface = useRef<HTMLDivElement | null>(null)
	// A drag that moved a link ends in a click the browser still sends: it must not open the dialog.
	const swallowClick = useRef(false)
	const hintId = useId()
	const { box } = space
	const links = read?.page === props.page ? read.links : []
	const lost = useEffectEvent(() => {
		stale()
	})

	// The page's links, read again after every change.
	useEffect(() => {
		if (session === null) return

		let live = true

		void session.engine.call("links", { pages: [props.page] }).then(
			pages => {
				if (live) setRead({ page: props.page, links: pages[0]?.links ?? [] })
			},
			() => {
				if (live) lost()
			}
		)

		return () => {
			live = false
		}
	}, [session, props.page, revision])

	const draw = (rect: PdfRect): void => {
		linkEditing.set({ kind: "new", page: props.page, rect })
	}

	const step = (event: PointerEvent<HTMLDivElement>, type: ToolPointer["type"]): void => {
		const next = rectToolPointer(
			state,
			{ type, page: props.page, box, point: pagePoint(event, event.currentTarget, space), shift: event.shiftKey },
			LINK_SIZE
		)

		setState(next.state)

		if (next.commit !== undefined) draw(next.commit.rect)
	}

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		if (event.target !== event.currentTarget || !isToolKey(event.key) || event.nativeEvent.isComposing) return
		if (state.placement === null && event.key !== "Enter") return

		event.preventDefault()
		event.stopPropagation()

		const next = rectToolKey(state, { key: event.key, shift: event.shiftKey, alt: event.altKey }, { page: props.page, box }, LINK_SIZE)

		setState(next.state)

		if (next.commit !== undefined) draw(next.commit.rect)
	}

	const remove = (link: PdfLinkInfo): void => {
		if (!props.context.editable) return

		props.context.edit(live => live.dispatch("links.delete", { page: link.page, id: link.id }))
	}

	const label = (link: PdfLinkInfo): string =>
		link.target.kind === "uri"
			? t("previewPdfLinkToUrl", { url: link.target.uri })
			: link.target.kind === "page"
				? t("previewPdfLinkToPage", { page: link.target.page + 1 })
				: t("previewPdfLinkToNone")

	const draft = rectToolDraft(state)
	const placed = state.placement?.rect ?? null
	const position = placed === null ? null : rectPosition(placed, box)

	useAnnouncement(props.context.swap, position === null ? null : t("previewPdfPlacementPosition", position))

	return (
		<div
			ref={surface}
			role="group"
			tabIndex={0}
			aria-label={t("previewPdfLinkSurface", { page: props.page + 1 })}
			aria-describedby={hintId}
			aria-busy={session === null}
			className="absolute inset-0 cursor-crosshair touch-none outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
			onPointerDown={event => {
				if (event.button !== 0 || event.target !== event.currentTarget) return

				event.currentTarget.setPointerCapture(event.pointerId)
				step(event, "down")
			}}
			onPointerMove={event => {
				if (state.drag !== null) step(event, "move")
			}}
			onPointerUp={event => {
				if (state.drag !== null) step(event, "up")
			}}
			onPointerCancel={event => {
				step(event, "cancel")
			}}
			onKeyDown={onKeyDown}
		>
			{links.map(link => {
				const shown = moving?.id === link.id ? moving.rect : link.rect

				return (
					<button
						key={link.id}
						type="button"
						data-pdf-link
						aria-label={label(link)}
						aria-disabled={link.locked}
						title={link.locked ? t("previewPdfLinkLocked") : label(link)}
						className={
							link.locked
								? "absolute cursor-not-allowed border border-dashed border-muted-foreground/60"
								: "absolute cursor-move border-2 border-dashed border-primary bg-primary/10 outline-none hover:bg-primary/20 focus-visible:ring-3 focus-visible:ring-ring/50"
						}
						style={viewBox(space, shown)}
						onPointerDown={event => {
							event.stopPropagation()

							if (event.button !== 0 || link.locked || !props.context.editable || surface.current === null) return

							event.currentTarget.setPointerCapture(event.pointerId)
							setMoving({ id: link.id, from: pagePoint(event, surface.current, space), rect: link.rect, moved: false })
						}}
						onPointerMove={event => {
							if (moving?.id !== link.id || surface.current === null) return

							const [x, y] = pagePoint(event, surface.current, space)
							const dx = x - moving.from[0]
							const dy = y - moving.from[1]

							if (!moving.moved && Math.hypot(dx, dy) <= TOOL_CLICK_SLOP) return

							setMoving({ ...moving, moved: true, rect: movedLinkRect(link.rect, dx, dy, box) })
						}}
						onPointerUp={() => {
							if (moving?.id !== link.id) return

							setMoving(null)

							if (!moving.moved) return

							swallowClick.current = true

							const rect = moving.rect

							if (props.context.editable)
								props.context.edit(live => live.dispatch("links.set", { page: link.page, id: link.id, rect }))
						}}
						onPointerCancel={() => {
							setMoving(null)
						}}
						onClick={() => {
							if (swallowClick.current) {
								swallowClick.current = false

								return
							}

							if (!link.locked) linkEditing.set({ kind: "edit", link })
						}}
						onKeyDown={event => {
							if (event.key !== "Delete" && event.key !== "Backspace") return

							event.preventDefault()
							event.stopPropagation()

							if (!link.locked) remove(link)
						}}
					/>
				)
			})}
			{draft === null ? null : (
				<div
					className="pointer-events-none absolute border-2 border-dashed border-primary bg-primary/10"
					style={viewBox(space, draft.rect)}
				/>
			)}
			<span
				id={hintId}
				hidden
			>
				{t("previewPdfLinkHint")}
			</span>
		</div>
	)
}

// The dialog of the link being made or changed, while the link tool is active.
export function LinkPanel({ context, document }: PdfToolPanelProps) {
	const editing = usePdfToolState(linkEditing)

	// The tool finished: nothing stays open for its next use.
	useEffect(
		() => () => {
			linkEditing.set(null)
		},
		[]
	)

	if (editing === null) return null

	return (
		<LinkDialog
			// A fresh form per link.
			key={editing.kind === "new" ? `new:${String(editing.page)}:${editing.rect.join(",")}` : `edit:${String(editing.link.id)}`}
			context={context}
			document={document}
			pageCount={document.numPages}
		/>
	)
}

function LinkDialog({ context, document, pageCount }: Pick<PdfToolPanelProps, "context" | "document"> & { readonly pageCount: number }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const editing = usePdfToolState(linkEditing)
	const existing = editing?.kind === "edit" ? editing.link : null
	const [form, setForm] = useState<LinkForm>(() => linkForm(existing?.target ?? null))
	const [bookmarks, setBookmarks] = useState<readonly PdfOutlineItem[] | null>(null)
	const destination = linkDestination(form, pageCount, bookmarks ?? [])
	const uriInvalid = form.kind === "uri" && form.uri.trim() !== "" && typedLinkUrl(form.uri) === null
	const pageInvalid = form.kind === "page" && form.page.trim() !== "" && linkPage(form.page, pageCount) === null
	const [bookmarkFilter, setBookmarkFilter] = useState("")
	const { choices: choosable, more: moreBookmarks, total: bookmarkCount } = linkBookmarkChoices(bookmarks ?? [], bookmarkFilter)
	const chosen = form.bookmark === null ? undefined : bookmarks?.[form.bookmark]
	// The chosen bookmark keeps its label while the filter hides it.
	const bookmarkItems = choosable.map(({ item, index }) => ({ value: String(index), label: item.title }))

	if (chosen !== undefined && form.bookmark !== null && !choosable.some(entry => entry.index === form.bookmark))
		bookmarkItems.push({ value: String(form.bookmark), label: chosen.title })

	useEffect(() => {
		let live = true

		void loadPdfOutline(document).then(items => {
			if (live) setBookmarks(items)
		})

		return () => {
			live = false
		}
	}, [document])

	const close = (): void => {
		linkEditing.set(null)
	}

	const change = (patch: Partial<LinkForm>): void => {
		setForm({ ...form, ...patch })
	}

	const kindLabel = (kind: LinkKind): string => {
		switch (kind) {
			case "uri":
				return t("previewPdfLinkKindUrl")
			case "page":
				return t("previewPdfLinkKindPage")
			case "bookmark":
				return t("previewPdfLinkKindBookmark")
		}
	}

	if (editing === null) return null

	return (
		<Dialog
			open
			onOpenChange={open => {
				if (!open) close()
			}}
		>
			<DialogContent data-preview-surface>
				<form
					className="flex flex-col gap-6"
					onSubmit={event => {
						event.preventDefault()

						if (destination === null || !context.editable) return

						if (editing.kind === "new") {
							const { page, rect } = editing

							context.edit(live => live.dispatch("links.add", { page, rect, destination }))
						} else {
							const { page, id: link } = editing.link

							context.edit(live => live.dispatch("links.set", { page, id: link, destination }))
						}

						close()
					}}
				>
					<DialogHeader>
						<DialogTitle>{existing === null ? t("previewPdfLinkAddTitle") : t("previewPdfLinkEditTitle")}</DialogTitle>
						<DialogDescription>{t("previewPdfLinkDescription")}</DialogDescription>
					</DialogHeader>
					<Field>
						<FieldLabel id={`${id}-kind-label`}>{t("previewPdfLinkKind")}</FieldLabel>
						<RadioGroup
							aria-labelledby={`${id}-kind-label`}
							name={`${id}-kind`}
							value={form.kind}
							className="flex flex-col gap-2"
							onValueChange={(next: unknown) => {
								const found = LINK_KINDS.find(kind => kind === next)

								if (found !== undefined) change({ kind: found })
							}}
						>
							{LINK_KINDS.map(kind => (
								<div
									key={kind}
									className="flex min-h-8 items-center gap-2"
								>
									<RadioGroupItem
										id={`${id}-${kind}`}
										value={kind}
										disabled={kind === "bookmark" && bookmarks !== null && bookmarkCount === 0}
									/>
									<Label htmlFor={`${id}-${kind}`}>{kindLabel(kind)}</Label>
								</div>
							))}
						</RadioGroup>
						{bookmarks !== null && bookmarkCount === 0 ? (
							<p className="text-sm text-muted-foreground">{t("previewPdfSplitNoBookmarks")}</p>
						) : null}
					</Field>
					{form.kind === "uri" ? (
						<Field>
							<FieldLabel htmlFor={`${id}-uri-field`}>{t("previewPdfLinkUrlLabel")}</FieldLabel>
							<Input
								id={`${id}-uri-field`}
								type="text"
								inputMode="url"
								autoComplete="off"
								spellCheck={false}
								autoFocus
								placeholder={t("previewPdfLinkUrlPlaceholder")}
								aria-invalid={uriInvalid}
								aria-describedby={uriInvalid ? `${id}-uri-error` : undefined}
								className="leading-5"
								value={form.uri}
								onChange={event => {
									change({ uri: event.target.value })
								}}
							/>
							{uriInvalid ? <FieldError id={`${id}-uri-error`}>{t("previewPdfLinkUrlInvalid")}</FieldError> : null}
						</Field>
					) : null}
					{form.kind === "page" ? (
						<Field>
							<FieldLabel htmlFor={`${id}-page-field`}>{t("previewPdfLinkPageLabel")}</FieldLabel>
							<Input
								id={`${id}-page-field`}
								type="number"
								inputMode="numeric"
								min={1}
								max={pageCount}
								autoComplete="off"
								autoFocus
								aria-invalid={pageInvalid}
								aria-describedby={pageInvalid ? `${id}-page-error` : undefined}
								className="w-24 leading-5"
								value={form.page}
								onChange={event => {
									change({ page: event.target.value })
								}}
							/>
							{pageInvalid ? (
								<FieldError id={`${id}-page-error`}>{t("previewPdfLinkPageInvalid", { last: pageCount })}</FieldError>
							) : null}
						</Field>
					) : null}
					{form.kind === "bookmark" ? (
						<Field>
							<FieldLabel htmlFor={`${id}-bookmark-field`}>{t("previewPdfLinkBookmarkLabel")}</FieldLabel>
							{bookmarkCount > LINK_BOOKMARK_FILTER_FROM ? (
								<Input
									type="search"
									autoComplete="off"
									spellCheck={false}
									aria-label={t("previewPdfLinkBookmarkFilter")}
									placeholder={t("previewPdfLinkBookmarkFilter")}
									className="leading-5"
									value={bookmarkFilter}
									onChange={event => {
										setBookmarkFilter(event.target.value)
									}}
								/>
							) : null}
							<Select
								items={bookmarkItems}
								value={form.bookmark === null ? null : String(form.bookmark)}
								onValueChange={next => {
									const index = Number(next)

									if (choosable.some(entry => entry.index === index)) change({ bookmark: index })
								}}
							>
								<SelectTrigger
									id={`${id}-bookmark-field`}
									className="w-full"
								>
									<SelectValue placeholder={t("previewPdfLinkBookmarkPlaceholder")} />
								</SelectTrigger>
								<SelectContent>
									<SelectGroup>
										{choosable.map(({ item, index }) => (
											<SelectItem
												key={index}
												value={String(index)}
												style={{ paddingInlineStart: `${String(0.5 + item.depth)}rem` }}
											>
												{item.title}
											</SelectItem>
										))}
										{choosable.length === 0 ? (
											<SelectItem
												value="none"
												disabled
											>
												{t("previewPdfLinkBookmarkNoMatch")}
											</SelectItem>
										) : null}
										{moreBookmarks > 0 ? (
											<SelectItem
												value="more"
												disabled
											>
												{t("previewPdfLinkBookmarkMore", { count: moreBookmarks })}
											</SelectItem>
										) : null}
									</SelectGroup>
								</SelectContent>
							</Select>
						</Field>
					) : null}
					<DialogFooter className="sm:justify-between">
						{existing === null ? (
							<span />
						) : (
							<Button
								type="button"
								variant="destructive"
								disabled={!context.editable}
								onClick={() => {
									if (context.editable)
										context.edit(live => live.dispatch("links.delete", { page: existing.page, id: existing.id }))
									close()
								}}
							>
								{t("previewPdfLinkRemove")}
							</Button>
						)}
						<div className="flex flex-col-reverse gap-2 sm:flex-row">
							<Button
								type="button"
								variant="outline"
								onClick={close}
							>
								{t("common:cancel")}
							</Button>
							<Button
								type="submit"
								disabled={destination === null || !context.editable}
							>
								{existing === null ? t("previewPdfLinkAdd") : t("previewPdfLinkSave")}
							</Button>
						</div>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
