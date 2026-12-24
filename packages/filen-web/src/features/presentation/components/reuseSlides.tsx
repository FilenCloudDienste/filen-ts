import { useEffect, useState, useSyncExternalStore, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import * as Comlink from "comlink"
import { driveItemName } from "@filen/shared"
import { importSlidesOp, type Format, type SlideRef } from "@filen/office/core/presentation"
import type { PresentationEvent, SourceSpec } from "@filen/office/dom/presentation"
import { PageRailThumb } from "@filen/office/react/shared/pageRail"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import type { DriveItem } from "@/features/drive/lib/item"
import { extensionOf, itemTypeExtension } from "@/features/drive/lib/preview.logic"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { presentationFileKind, sniffPresentationKind } from "@/features/presentation/lib/fileKind"
import { openSlideSource, sourceSlides, type SlideSourceDeck, type SlideSourceRefusal } from "@/features/presentation/lib/foreignSlides"
import { presentationPool } from "@/features/presentation/lib/presentationEngine"
import type { SlideTargetFormat } from "@/features/presentation/lib/presentationClipboard"
import { SlideThumbs } from "@/features/presentation/lib/reuseThumbs"
import { CardObserver } from "@/features/videos/lib/cardObserver"
import { exposeRangePort } from "@/lib/media/rangePort"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import type { PreviewKey } from "@/lib/i18n"

// Reuse Slides (PowerPoint's New Slide ▸ Reuse Slides, Impress's Insert ▸ Page from File): another presentation, from
// this device or the drive, opened view-only beside the deck; the slides chosen of it go in after the slide in view,
// each on this deck's matching layout (Use Destination Theme), or into a PresentationML deck with Keep Source
// Formatting on their own master, layouts and theme. A presentation of another format than this deck's goes in through
// its copy in this deck's format. Its thumbnails are drawn by its own worker as their tiles come near, and closed with
// the dialog.

export type ReuseSource = { readonly kind: "file"; readonly file: File } | { readonly kind: "drive"; readonly item: DriveItem }

const THUMB_WIDTH = 160
// How far ahead of the list's view a tile asks for its thumbnail.
const THUMB_AHEAD = "200px"
// Bytes read of a device file to tell a 97–2003 deck from another `.pot`.
const SNIFF_BYTES = 128

const REFUSAL_KEYS: Partial<Record<SlideSourceRefusal, PreviewKey>> = {
	password: "previewPptxReuseProtected",
	encrypted: "previewPptxReuseProtected",
	tooLarge: "previewPptxClipboardTooLarge"
}

function nameOf(source: ReuseSource): string {
	return source.kind === "file" ? source.file.name : driveItemName(source.item)
}

// The source's bytes as the worker reads them: a device file served in ranges from its Blob, a drive file's range port.
async function sourceSpec(
	source: ReuseSource,
	lifetime: AbortController
): Promise<{ readonly spec: SourceSpec; readonly format: Format } | undefined> {
	if (source.kind === "file") {
		const file = source.file
		const named = presentationFileKind(extensionOf(file.name))?.format
		const format =
			named === "ppt" || named === undefined
				? sniffPresentationKind(new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer()))
				: named

		if (format === null) return undefined

		const { port1, port2 } = new MessageChannel()

		exposeRangePort(port1, async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()), lifetime)

		return { spec: { kind: "range", port: port2, size: file.size, checked: false }, format }
	}

	const format = presentationFileKind(itemTypeExtension(source.item))?.format

	if (format === undefined) return undefined

	const file = narrowToAnyFile(source.item)
	const { port1, port2 } = new MessageChannel()

	await sdkApi.openRangePort(Comlink.transfer(port1, [port1]), file, crypto.randomUUID())

	return { spec: { kind: "range", port: port2, size: Number(file.size), checked: true }, format }
}

// Tells each tile when it comes near the list's view.
type NearList = Pick<CardObserver, "observe">

type Phase =
	| { readonly kind: "opening" }
	| { readonly kind: "open"; readonly deck: SlideSourceDeck; readonly thumbs: SlideThumbs; readonly near: NearList | undefined }
	| { readonly kind: "failed"; readonly key: PreviewKey }

export function ReuseSlidesDialog({ source, onClose }: { source: ReuseSource; onClose: () => void }) {
	const { t } = useTranslation(["preview", "common"])
	const scope = usePresentationEditor()
	const [phase, setPhase] = useState<Phase>({ kind: "opening" })
	const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set())
	const [pending, setPending] = useState(false)
	const [keep, setKeep] = useState(false)
	const name = nameOf(source)
	// Only PresentationML slides keep their own masters here (an ODP deck takes pages with its own theme).
	const target: SlideTargetFormat = scope?.editor.document.info?.format === "odp" ? "odp" : "pptx"
	const keepSource = keep && target === "pptx"

	useEffect(() => {
		const lifetime = new AbortController()
		// Read again after each await.
		const ended = (): boolean => lifetime.signal.aborted
		let deck: SlideSourceDeck | undefined
		const thumbs = new SlideThumbs(refs => {
			return deck?.client.thumbnails(refs, THUMB_WIDTH)
		})
		// Made with the list as its root as the first tile is watched: the list scrolls by itself, so it would clip a margin
		// around the page.
		let observer: CardObserver | undefined
		const near: NearList | undefined =
			typeof IntersectionObserver === "function"
				? {
						observe: (tile, listener) => {
							observer ??= new CardObserver({ root: tile.closest("ul"), rootMargin: THUMB_AHEAD, threshold: 0 })

							return observer.observe(tile, listener)
						}
					}
				: undefined
		const onEvent = (event: PresentationEvent): void => {
			if (event.type !== "thumbs") return

			for (const item of event.items) thumbs.put(item.slide, item.bitmap)
		}

		void (async () => {
			try {
				const spec = await sourceSpec(source, lifetime)

				if (ended()) {
					// The range's reader end: its server serves the range until it is closed.
					if (spec?.spec.kind === "range") spec.spec.port.close()

					return
				}
				if (spec === undefined) {
					setPhase({ kind: "failed", key: "previewPptxReuseNotPresentation" })

					return
				}

				const opened = await openSlideSource(presentationPool, spec.spec, spec.format, name, lifetime.signal, onEvent, target)

				if (ended()) {
					if (opened.ok) opened.deck.close()

					return
				}

				if (!opened.ok) {
					setPhase({ kind: "failed", key: REFUSAL_KEYS[opened.refusal] ?? "previewPptxReuseFailed" })

					return
				}

				deck = opened.deck
				setPhase({ kind: "open", deck, thumbs, near })
				setChosen(new Set(deck.slides.keys()))
			} catch (error) {
				if (lifetime.signal.aborted) return

				log.warn("presentation", "slides to reuse did not open", { error })
				setPhase({ kind: "failed", key: "previewPptxReuseFailed" })
			}
		})()

		return () => {
			lifetime.abort()
			deck?.close()
			observer?.disconnect()
			thumbs.close()
		}
	}, [source, name, target])

	const deck = phase.kind === "open" ? phase.deck : undefined
	const editor = scope?.editor
	const count = chosen.size
	const size = deck?.size
	const height = size === undefined || size.cx === 0 ? (THUMB_WIDTH * 9) / 16 : (THUMB_WIDTH * size.cy) / size.cx

	return (
		<FormDialog
			open
			wide
			pending={pending}
			title={t("previewPptxReuseTitle")}
			description={t("previewPptxReuseBody", { name })}
			submitLabel={t("previewPptxReuseInsert", { count })}
			cancelLabel={t("common:cancel")}
			canSubmit={deck !== undefined && count > 0 && editor?.editable === true}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (deck === undefined || editor === undefined) return

				setPending(true)
				void sourceSlides(
					deck,
					[...chosen].sort((a, b) => a - b),
					keepSource
				)
					.then(async slides => {
						const order = editor.document.slides.map(slide => slide.ref)
						const op = slides.ok
							? importSlidesOp(slides.slides, order, editor.current, keepSource ? (slides.designs ?? []) : undefined)
							: slides.refusal

						if (typeof op === "string") {
							setPhase({ kind: "failed", key: REFUSAL_KEYS[op] ?? "previewPptxReuseFailed" })

							return
						}

						if (await editor.run(op, editor.current + 1)) onClose()
					})
					.catch((error: unknown) => {
						log.warn("presentation", "reused slides were not inserted", { error })
						setPhase({ kind: "failed", key: "previewPptxReuseFailed" })
					})
					.finally(() => {
						setPending(false)
					})
			}}
		>
			{phase.kind === "opening" ? (
				<div className="flex items-center gap-2 text-sm text-muted-foreground">
					<Spinner className="size-4" />
					{t("previewPptxReuseOpening")}
				</div>
			) : phase.kind === "failed" ? (
				<p
					role="alert"
					className="text-sm text-destructive"
				>
					{t(phase.key)}
				</p>
			) : (
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								setChosen(new Set(phase.deck.slides.keys()))
							}}
						>
							{t("previewPptxReuseSelectAll")}
						</Button>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								setChosen(new Set())
							}}
						>
							{t("previewPptxReuseSelectNone")}
						</Button>
						{target === "pptx" ? (
							<label className="ms-auto flex items-center gap-2 text-sm">
								{t("previewPptxReuseKeepSource")}
								<Switch
									checked={keep}
									disabled={pending}
									onCheckedChange={setKeep}
								/>
							</label>
						) : null}
					</div>
					<ul
						className="grid max-h-[50dvh] grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2 overflow-y-auto"
						aria-label={t("previewPptxReuseSlides")}
					>
						{phase.deck.slides.map((ref, index) => {
							const on = chosen.has(index)

							return (
								<li key={ref}>
									<button
										type="button"
										aria-pressed={on}
										aria-label={t("previewPptxReuseSlide", { number: index + 1 })}
										className={`flex w-full flex-col items-center gap-1 rounded-md border-2 p-1 text-xs [&_canvas]:size-full ${on ? "border-primary" : "border-transparent opacity-60"}`}
										onClick={() => {
											setChosen(previous => {
												const next = new Set(previous)

												if (next.has(index)) next.delete(index)
												else next.add(index)

												return next
											})
										}}
									>
										<ReuseThumb
											thumbs={phase.thumbs}
											near={phase.near}
											slide={ref}
											height={height}
										/>
										<span>{index + 1}</span>
									</button>
								</li>
							)
						})}
					</ul>
				</div>
			)}
		</FormDialog>
	)
}

// A slide's thumbnail, asked for as it comes near the list's view.
function ReuseThumb({
	thumbs,
	near,
	slide,
	height
}: {
	thumbs: SlideThumbs
	// Undefined: nothing can tell, every thumbnail is asked for.
	near: NearList | undefined
	slide: SlideRef
	height: number
}) {
	const bitmap = useSyncExternalStore(
		listener => thumbs.subscribe(slide, listener),
		() => thumbs.get(slide)
	)

	return (
		<span
			className="contents"
			ref={element => {
				if (element === null) return

				if (near === undefined) {
					thumbs.want(slide)

					return
				}

				return near.observe(element.firstElementChild ?? element, inView => {
					if (inView) thumbs.want(slide)
				})
			}}
		>
			<PageRailThumb
				bitmap={bitmap}
				width={THUMB_WIDTH}
				height={height}
				classPrefix="fo-reuse"
			/>
		</span>
	)
}
