import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { cn } from "@filen/shared"
import type { PdfVisualSignature } from "@filen/office/core/pdfedit/visualSignature"
import type { PdfSignFieldArgs } from "@filen/office/dom/pdfedit"
import { placementPosition, useKeyboardPlacement, type PlacementRect } from "@filen/office/react/pdfedit"
import { CertificateSigningDialog } from "@/features/pdf/signing/certificateSigningDialog"
import { phaseState, SIGN_CERTIFICATE_TOOL_ID, signingIn, type SignPhase } from "@/features/pdf/signing/signPhase"
import { signatureStampLines, signerDisplayName } from "@/features/pdf/signing/signing.logic"
import { SignatureDialog } from "@/features/pdf/fillSign/signatureDialog"
import { loadSavedSignatures, savedVisualSignature, useSavedSignatures } from "@/features/pdf/fillSign/savedSignatures"
import { displayToSurface, surfaceToDisplay } from "@/features/pdf/textEdit/textEdit.logic"
import { focusPdfPages } from "@/features/pdf/lib/toolKeys"
import { withPdfSession, type PdfToolContext, type PdfToolOverlayProps, type PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { usePdfToolState } from "@/features/pdf/tools/toolState"
import { formatShortDate } from "@/lib/formatDate"
import { i18n } from "@/lib/i18n"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import { log } from "@/lib/log"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

// Protect › Sign with certificate (S): the certificate dialog (the .p12/.pfx file, its password, the signer, reason,
// location, appearance, certification while the document is unsigned), then the signature is placed: dragged on a
// page, put down with the keyboard (Enter on the page, arrows, Alt+arrows, Enter), or an empty signature field of the
// form chosen. The placed signature is signed as the last step of a save (signing/signDocument.ts); the signer worker,
// holding the key, is terminated once the signature is made or the signing is cancelled. "My signature" shows the
// visual signature saved in Fill & Sign (the newest), or one drawn for this signing.

// A signature's default size in points (a click, or the keyboard).
const DEFAULT_WIDTH = 200
const DEFAULT_HEIGHT = 60
// CSS px. A mouse drag with a side shorter than this is a click.
const DRAG_MIN = 6
// CSS px, for a finger or pen. One that moved less than TAP_MAX is a tap (it drifts); the box of a longer drag has both
// sides at least TOUCH_BOX_MIN, so a swipe across the page places nothing.
const TAP_MAX = 16
const TOUCH_BOX_MIN = 24
// Pen colour of a drawn visual signature (as Fill & Sign draws it) and its line width per unit of the drawing.
const INK: readonly [number, number, number] = [0.05, 0.1, 0.35]
const LINE_WIDTH = 0.012

interface StampWords {
	readonly signedBy: (name: string) => string
	readonly date: (date: string) => string
	readonly reason: (reason: string) => string
}

function visualInput(visual: PdfVisualSignature): PdfSignFieldArgs["visual"] {
	if (visual.kind === "image") return { kind: "image", png: visual.png }

	const strokes = visual.strokes.map(stroke => {
		const points: [number, number][] = []

		for (let index = 0; index + 1 < stroke.length; index += 2) points.push([stroke[index] ?? 0, stroke[index + 1] ?? 0])

		return points
	})

	return {
		kind: "strokes",
		width: visual.width,
		height: visual.height,
		strokes,
		lineWidth: Math.max(visual.width, visual.height) * LINE_WIDTH,
		color: INK
	}
}

// The page's placement target: it stays while the signature is written, so the focus does.
const PLACEMENT_SLOT = "pdf-sign-placement"

// Signs at `placement` on `page` and then ends the tool, also when its panel went meanwhile (another tool picked is not
// this one's to end). The signer is terminated by the signing whatever happens.
function sign(
	context: PdfToolContext,
	placing: Extract<SignPhase, { kind: "placing" }>,
	page: number,
	placement: PdfSignFieldArgs["placement"],
	words: StampWords,
	done: string
): void {
	const { signing, visual } = placing
	const { summary, options } = signing
	const running: SignPhase = { kind: "signing", swap: context.swap, page }

	phaseState.set(running)
	void context
		.sign({
			signer: signing.signer,
			summary,
			language: i18n.language,
			field: {
				placement,
				visual: options.appearance === "visual" && visual !== null ? visualInput(visual) : null,
				lines: signatureStampLines(summary, options, formatShortDate(Date.now()), words),
				name: signerDisplayName(summary.signer),
				reason: options.reason,
				location: options.location,
				certify: options.certify
			}
		})
		.then(signed => {
			if (signed) toast.success(done)

			// The placement target goes with the tool: the pages take over its focus.
			const target = document.activeElement?.closest(`[data-slot="${PLACEMENT_SLOT}"]`) ?? null
			const surface = target?.closest("[data-preview-surface]") ?? null

			if (surface !== null) focusPdfPages(surface)
			if (phaseState.get() === running) phaseState.set({ kind: "ended" })

			context.finish(SIGN_CERTIFICATE_TOOL_ID)
		})
}

function useStampWords(): StampWords {
	const { t } = useTranslation("preview")

	return {
		signedBy: name => t("previewPdfSigningStampSignedBy", { name }),
		date: date => t("previewPdfSigningStampDate", { date }),
		reason: reason => t("previewPdfSigningStampReason", { reason })
	}
}

export function SignPanel({ context }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const phase = usePdfToolState(phaseState)
	const saved = useSavedSignatures()
	const [canCertify, setCanCertify] = useState<boolean | null>(null)

	const start = useEffectEvent(() => {
		if (signingIn(phaseState.get(), context.swap)) return

		phaseState.set({ kind: "dialog" })
		loadSavedSignatures().catch((error: unknown) => {
			log.warn("pdf", "saved signatures not loaded", { error })
		})
		// The editor has the document from here (signing changes it); only an unsigned document may be certified. A read:
		// choosing the tool leaves the file unchanged.
		withPdfSession(context, session => Promise.resolve(session.getSnapshot().state.signatures.fields.length === 0), "read").then(
			setCanCertify,
			(error: unknown) => {
				log.warn("pdf", "the editor did not open for signing", { error })
				// It can come after the tool was left: another one picked meanwhile stays.
				context.finish(SIGN_CERTIFICATE_TOOL_ID)
			}
		)
	})
	const end = useEffectEvent(() => {
		const current = phaseState.get()

		if (current.kind === "signing") return

		// Cancelled before signing: the key goes now.
		if (current.kind === "drawing" || current.kind === "placing") current.signing.signer.terminate()

		phaseState.set({ kind: "dialog" })
	})

	useEffect(() => {
		start()

		return () => {
			end()
		}
	}, [])

	switch (phase.kind) {
		case "dialog":
			return canCertify === null ? null : (
				<CertificateSigningDialog
					canCertify={canCertify}
					hasVisual
					onPlace={signing => {
						const newest = saved.signatures[0]

						if (signing.options.appearance !== "visual") phaseState.set({ kind: "placing", signing, visual: null })
						else if (newest === undefined) phaseState.set({ kind: "drawing", signing })
						else phaseState.set({ kind: "placing", signing, visual: savedVisualSignature(newest) })
					}}
					onClose={() => {
						context.finish()
					}}
				/>
			)
		case "drawing":
			return (
				<SignatureDialog
					open
					role="signature"
					onOpenChange={open => {
						// Closed by Place (the phase moved on) or dismissed (the tool ends).
						if (!open && phaseState.get().kind === "drawing") context.finish()
					}}
					onPlace={visual => {
						phaseState.set({ kind: "placing", signing: phase.signing, visual })
					}}
				/>
			)
		case "placing":
			return (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
				>
					<p className="min-w-0 flex-1">{t("previewPdfSigningPlaceHint")}</p>
					<Button
						variant="outline"
						size="xs"
						onClick={() => {
							context.finish()
						}}
					>
						{t("previewPdfSigningPlaceCancel")}
					</Button>
				</div>
			)
		case "signing":
			return (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
				>
					<Spinner
						aria-hidden="true"
						className="size-3.5 shrink-0"
					/>
					<p className="min-w-0 flex-1">{t("previewPdfSigningSaving")}</p>
				</div>
			)
		case "ended":
			return null
	}
}

// A rectangle of the page box (CSS px, two corners) as the engine's display space [x0, y0, x1, y1].
function displayRect(viewport: PdfToolOverlayProps["viewport"], a: readonly [number, number], b: readonly [number, number]) {
	const [ax, ay] = surfaceToDisplay(viewport, a[0], a[1])
	const [bx, by] = surfaceToDisplay(viewport, b[0], b[1])

	return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)] as const
}

// The display rectangle's box on the page (CSS px).
function surfaceBox(viewport: PdfToolOverlayProps["viewport"], rect: readonly [number, number, number, number]) {
	const [ax, ay] = displayToSurface(viewport, rect[0], rect[1])
	const [bx, by] = displayToSurface(viewport, rect[2], rect[3])

	return { left: Math.min(ax, bx), top: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) }
}

// Whether a finger can pan the pages sideways: they are wider than their scroller, or the screen is pinched larger.
function usePansSideways(surface: RefObject<HTMLElement | null>, enabled: boolean): boolean {
	const [pans, setPans] = useState(false)

	useEffect(() => {
		const scroller = enabled ? surface.current?.closest(".fo-pdf-scroller") : null

		if (scroller == null) return

		const view = window.visualViewport
		const measure = (): void => {
			setPans(scroller.scrollWidth > scroller.clientWidth || (view?.scale ?? 1) > 1)
		}
		// Reports once when it starts. The scroller's content is as wide as the widest page.
		const observer = new ResizeObserver(measure)

		for (const element of [scroller, ...scroller.children]) observer.observe(element)

		view?.addEventListener("resize", measure)

		return () => {
			observer.disconnect()
			view?.removeEventListener("resize", measure)
		}
	}, [surface, enabled])

	return pans
}

export function SignOverlay({ context, page, viewport, widgets, editing }: PdfToolOverlayProps) {
	const { t } = useTranslation("preview")
	const phase = usePdfToolState(phaseState)
	const words = useStampWords()
	const [drag, setDrag] = useState<{
		readonly pointer: number
		readonly from: readonly [number, number]
		readonly to: readonly [number, number]
	} | null>(null)
	const dragging = drag !== null
	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = viewport.viewBox
	const size = { width: x1 - x0, height: y1 - y0 }
	const done = t("previewPdfSigningSigned")
	const placing = phase.kind === "placing" && editing ? phase : null
	const busy = signingIn(phase, context.swap) && phase.page === page
	const surface = useRef<HTMLDivElement | null>(null)
	const pansSideways = usePansSideways(surface, placing !== null)

	const placeAt = (rect: readonly [number, number, number, number]): void => {
		if (placing !== null) sign(context, placing, page, { kind: "rect", page, rect: [rect[0], rect[1], rect[2], rect[3]] }, words, done)
	}
	const keyboard = useKeyboardPlacement({
		page: size,
		size: { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT },
		// Bottom-left user space, as the keyboard places: the display rectangle is its mirror.
		onCommit: (rect: PlacementRect) => {
			placeAt([rect.x, size.height - rect.y - rect.height, rect.x + rect.width, size.height - rect.y])
		}
	})

	useAnnouncement(
		context.swap,
		placing === null || keyboard.rect === null ? null : t("previewPdfPlacementPosition", placementPosition(keyboard.rect, size))
	)

	// A second finger, wherever it goes down, drops the drag: placing signs and saves at once.
	useEffect(() => {
		if (!dragging) return

		const drop = (): void => {
			setDrag(null)
		}

		window.addEventListener("pointerdown", drop, true)

		return () => {
			window.removeEventListener("pointerdown", drop, true)
		}
	}, [dragging])

	if (placing === null && !busy) return null

	const point = (event: PointerEvent<HTMLDivElement>): [number, number] => {
		const box = event.currentTarget.getBoundingClientRect()

		return [event.clientX - box.left, event.clientY - box.top]
	}

	const emptyFields =
		placing === null ? [] : (widgets ?? []).filter(widget => widget.type === "signature" && widget.value === "" && !widget.readOnly)
	const indicator =
		drag !== null
			? surfaceBox(viewport, displayRect(viewport, drag.from, drag.to))
			: placing === null || keyboard.rect === null
				? null
				: surfaceBox(viewport, [
						keyboard.rect.x,
						size.height - keyboard.rect.y - keyboard.rect.height,
						keyboard.rect.x + keyboard.rect.width,
						size.height - keyboard.rect.y
					])

	return (
		<div
			ref={surface}
			data-slot={PLACEMENT_SLOT}
			role="application"
			aria-label={t("previewPdfSigningPlaceOnPage", { page: page + 1 })}
			aria-busy={busy}
			tabIndex={0}
			// Whatever pans or zooms stays the browser's (its pointercancel drops the drag) and may not sign: vertical swipes
			// and pinches, and every swipe while there is something to pan to sideways.
			className={cn(
				"absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-primary",
				!pansSideways && "touch-pan-y touch-pinch-zoom",
				busy ? "pointer-events-none" : "pointer-events-auto cursor-crosshair"
			)}
			onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
				if (placing === null) return

				if (keyboard.rect === null && event.key === "Enter" && event.target === event.currentTarget) {
					event.preventDefault()
					keyboard.start()
				} else keyboard.onKeyDown(event)
			}}
			onPointerDown={event => {
				if (!event.isPrimary || event.button !== 0 || event.target !== event.currentTarget) return

				event.currentTarget.setPointerCapture(event.pointerId)
				setDrag({ pointer: event.pointerId, from: point(event), to: point(event) })
			}}
			onPointerMove={event => {
				if (event.pointerId === drag?.pointer) setDrag({ ...drag, to: point(event) })
			}}
			onPointerUp={event => {
				if (event.pointerId !== drag?.pointer) return

				const to = point(event)
				const width = Math.abs(to[0] - drag.from[0])
				const height = Math.abs(to[1] - drag.from[1])
				const mouse = event.pointerType === "mouse"

				setDrag(null)

				if (mouse ? Math.min(width, height) < DRAG_MIN : Math.max(width, height) < TAP_MAX) {
					// A click: the default size, centred where it was.
					const [cx, cy] = surfaceToDisplay(viewport, to[0], to[1])
					const left = Math.min(Math.max(0, cx - DEFAULT_WIDTH / 2), Math.max(0, size.width - DEFAULT_WIDTH))
					const top = Math.min(Math.max(0, cy - DEFAULT_HEIGHT / 2), Math.max(0, size.height - DEFAULT_HEIGHT))

					placeAt([left, top, left + DEFAULT_WIDTH, top + DEFAULT_HEIGHT])
				} else if (mouse || Math.min(width, height) >= TOUCH_BOX_MIN) placeAt(displayRect(viewport, drag.from, to))
			}}
			onPointerCancel={() => {
				setDrag(null)
			}}
		>
			{emptyFields.map(widget => {
				const box = surfaceBox(viewport, [
					widget.rect[0],
					size.height - widget.rect[3],
					widget.rect[2],
					size.height - widget.rect[1]
				])

				return (
					<Button
						key={widget.id}
						variant="outline"
						size="xs"
						className="absolute border-dashed border-primary bg-background/80"
						style={box}
						onPointerDown={event => {
							event.stopPropagation()
						}}
						onClick={event => {
							if (placing === null) return

							event.currentTarget.parentElement?.focus({ preventScroll: true })
							sign(context, placing, page, { kind: "field", name: widget.field }, words, done)
						}}
					>
						{t("previewPdfSigningSignHere")}
					</Button>
				)
			})}
			{indicator === null ? null : (
				<div
					aria-hidden="true"
					className="pointer-events-none absolute rounded-xs border-2 border-dashed border-primary bg-primary/10"
					style={indicator}
				/>
			)}
		</div>
	)
}
