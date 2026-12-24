// @vitest-environment jsdom

import { useEffect, useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfViewport } from "@filen/office/dom/pdf"
import type { PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { SignatureDialog } from "@/features/pdf/fillSign/signatureDialog"
import type { CertificateSigningDialog } from "@/features/pdf/signing/certificateSigningDialog"
import type { PdfCertificateSigning } from "@/features/pdf/signing/signing.logic"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { fakeInstance } from "@/tests/support/fakeInstance"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/pdf/tools/liveRegion", () => ({ useAnnouncement: () => undefined }))

const terminate = vi.fn()
// What the certificate dialog hands over next.
let appearance: PdfCertificateSigning["options"]["appearance"] = "details"
const signing = fakeInstance<PdfCertificateSigning>({
	signer: fakeInstance<PdfCertificateSigning["signer"]>({ terminate }),
	summary: {
		signer: {
			subject: "CN=Ada Lovelace",
			issuer: "CN=Root",
			commonName: "Ada Lovelace",
			organization: null,
			serial: "01",
			notBefore: 0,
			notAfter: 1,
			selfSigned: true
		},
		chain: [],
		digest: "SHA-256",
		algorithm: "RSA 2048",
		capacity: 4000
	},
	options: { reason: "", location: "", appearance: "text", certify: null } as unknown as PdfCertificateSigning["options"]
})

// Place chooses, then closes, as the real dialog does.
vi.mock("@/features/pdf/fillSign/signatureDialog", () => ({
	SignatureDialog: ({ onPlace, onOpenChange }: Parameters<typeof SignatureDialog>[0]) => (
		<>
			<button
				onClick={() => {
					onPlace({ kind: "strokes", width: 10, height: 10, strokes: [[0, 0, 10, 10]] })
					onOpenChange(false)
				}}
			>
				place drawing
			</button>
			<button
				onClick={() => {
					onOpenChange(false)
				}}
			>
				dismiss drawing
			</button>
		</>
	)
}))

vi.mock("@/features/pdf/signing/certificateSigningDialog", () => ({
	CertificateSigningDialog: ({ onPlace }: Parameters<typeof CertificateSigningDialog>[0]) => (
		<button
			onClick={() => {
				onPlace({ ...signing, options: { ...signing.options, appearance } })
			}}
		>
			place
		</button>
	)
}))

const { pdfToolSurfaceKey } = await import("@/features/pdf/session/toolSession")
const { PDF_TOOLS } = await import("@/features/pdf/tools")
const { SIGN_CERTIFICATE_TOOL } = await import("@/features/pdf/tools/sign.tool")
const { SignOverlay, SignPanel } = await import("@/features/pdf/signing/signingTool")

const DOCUMENT = fakeInstance<PdfDomDocument>()
const VIEWPORT = fakeInstance<PdfViewport>({
	viewBox: [0, 0, 595, 842],
	rotation: 0,
	scale: 1,
	width: 595,
	height: 842,
	convertToViewportPoint: (x: number, y: number) => [x, 842 - y],
	convertToPdfPoint: (x: number, y: number) => [x, 842 - y]
})
const FIELD = fakeInstance<PdfWidgetSummary>({
	id: 1,
	type: "signature",
	value: "",
	readOnly: false,
	field: "Signature1",
	rect: [10, 10, 100, 50]
})

interface Harness {
	readonly swap: PdfToolContext["swap"]
	readonly sign: Mock<PdfToolContext["sign"]>
	// Ends the running signature.
	readonly settle: (signed: boolean) => Promise<void>
	readonly pick: (tool: string | null) => void
	// Whether the reader is mounted (a signed version shown instead, or the reader reopened, takes it down).
	readonly showReader: (shown: boolean) => void
	readonly activeTool: () => string | null
}

// The viewer as Sign with certificate sees it: the active tool lives above the reader, whose page surface (its keys
// handled as the reader handles them) holds the tool's panel and page overlay. `edit` replaces the editor's answer.
function mount(edit?: PdfToolContext["edit"]): Harness {
	let settle: (signed: boolean) => void = () => undefined
	const swap = fakeInstance<PdfToolContext["swap"]>()
	const session = fakeInstance<PdfEditSessionModel>({
		getSnapshot: () => ({ state: { signatures: { fields: [] } } }) as unknown as ReturnType<PdfEditSessionModel["getSnapshot"]>
	})
	const sign = vi.fn<PdfToolContext["sign"]>(
		() =>
			new Promise<boolean>(resolve => {
				settle = resolve
			})
	)
	let pick: (tool: string | null) => void = () => undefined
	let showReader: (shown: boolean) => void = () => undefined
	let current: string | null = null

	function Viewer() {
		const [activeTool, setActiveTool] = useState<string | null>(SIGN_CERTIFICATE_TOOL.id)
		const [shown, setShown] = useState(true)
		const surface = useRef<HTMLDivElement | null>(null)
		const context: PdfToolContext = fakeToolContext({
			activeTool,
			swap,
			sign,
			edit: edit ?? (change => void change(session)),
			finish: tool => {
				setActiveTool(active => (tool === undefined || active === tool ? null : active))
			}
		})

		useEffect(() => {
			pick = setActiveTool
			showReader = setShown
			current = activeTool
		}, [activeTool])

		if (!shown) return null

		return (
			<div
				ref={surface}
				data-preview-surface=""
				onKeyDown={event => {
					if (
						surface.current !== null &&
						pdfToolSurfaceKey(event.nativeEvent, surface.current, 0, {
							tools: PDF_TOOLS,
							combos: {},
							activeTool,
							policy: { editable: true, online: true, tools: null },
							context,
							activate: setActiveTool
						})
					)
						event.preventDefault()
				}}
			>
				{activeTool === SIGN_CERTIFICATE_TOOL.id ? (
					<SignPanel
						context={context}
						document={DOCUMENT}
						active
						phone={false}
					/>
				) : null}
				<div
					className="fo-pdf-scroller"
					data-testid="pages"
					tabIndex={-1}
				>
					<div data-page={1}>
						{activeTool === SIGN_CERTIFICATE_TOOL.id ? (
							<SignOverlay
								context={context}
								page={0}
								viewport={VIEWPORT}
								widgets={[FIELD]}
								editing
								document={DOCUMENT}
								variant={null}
							/>
						) : null}
					</div>
				</div>
			</div>
		)
	}

	render(<Viewer />)

	return {
		swap,
		sign,
		settle: signed =>
			act(async () => {
				settle(signed)
				await Promise.resolve()
			}),
		pick: tool => {
			act(() => {
				pick(tool)
			})
		},
		showReader: shown => {
			act(() => {
				showReader(shown)
			})
		},
		activeTool: () => current
	}
}

// Presses `key` where the focus is; true when something took it.
function press(key: string): boolean {
	return !fireEvent.keyDown(document.activeElement ?? document.body, { key, code: key })
}

async function chooseCertificate(): Promise<HTMLElement> {
	fireEvent.click(await screen.findByText("place"))

	return screen.getByRole("application")
}

function expectSigning(): void {
	expect(screen.getByText("previewPdfSigningSaving")).toBeTruthy()
}

// Places the signature in the page's empty signature field: it is being written until `settle`.
async function startSigning(): Promise<Harness> {
	const harness = mount()

	await chooseCertificate()
	fireEvent.click(screen.getByText("previewPdfSigningSignHere"))
	expectSigning()

	return harness
}

beforeEach(() => {
	cleanup()
	appearance = "details"
})

describe("Sign with certificate while the signature is written", () => {
	it.each(["with the keyboard", "in a signature field"])("keeps Escape once it was placed %s, then ends on the pages", async how => {
		const { settle, activeTool } = mount()
		const page = await chooseCertificate()

		if (how === "with the keyboard") {
			page.focus()
			press("Enter")
			press("Enter")
		} else fireEvent.click(screen.getByText("previewPdfSigningSignHere"))

		expectSigning()
		expect(document.activeElement).toBe(page)
		expect(press("Escape")).toBe(true)
		expect(press("Enter")).toBe(false)
		expect(activeTool()).toBe(SIGN_CERTIFICATE_TOOL.id)

		await settle(true)

		expect(activeTool()).toBeNull()
		expect(document.activeElement).toBe(screen.getByTestId("pages"))
	})

	it("leaves the page under it to the pointer, and Escape before the placement ends the tool", async () => {
		const harness = await startSigning()

		expect(screen.getByRole("application").className).toContain("pointer-events-none")
		await harness.settle(false)
		harness.pick(SIGN_CERTIFICATE_TOOL.id)
		;(await chooseCertificate()).focus()
		expect(press("Escape")).toBe(true)
		expect(harness.activeTool()).toBeNull()
	})

	it("ends no tool picked meanwhile", async () => {
		const { settle, pick, activeTool } = await startSigning()

		pick("links.edit")
		await settle(true)

		expect(activeTool()).toBe("links.edit")
	})

	it("is still shown, and ends, when the reader is mounted again or the tool is picked again", async () => {
		const { settle, pick, showReader, activeTool } = await startSigning()

		showReader(false)
		showReader(true)
		expectSigning()
		pick("links.edit")
		pick(SIGN_CERTIFICATE_TOOL.id)
		expectSigning()
		expect(screen.queryByText("place")).toBeNull()

		await settle(true)

		expect(activeTool()).toBeNull()
	})

	it("ends while the reader is away, so no certificate dialog opens after it", async () => {
		const { settle, showReader, activeTool } = await startSigning()

		showReader(false)
		await settle(true)
		showReader(true)

		expect(activeTool()).toBeNull()
		expect(screen.queryByText("place")).toBeNull()
	})

	it("does not show in another viewer", async () => {
		await startSigning()
		cleanup()
		mount()

		expect(await screen.findByText("place")).toBeTruthy()
		expect(screen.queryByText("previewPdfSigningSaving")).toBeNull()
	})
})

describe("Sign with certificate and a signature drawn for it", () => {
	async function openDrawing(): Promise<Harness> {
		const harness = mount()

		appearance = "visual"
		fireEvent.click(await screen.findByText("place"))
		terminate.mockClear()

		return harness
	}

	it("places the drawn signature, keeping the unlocked signer", async () => {
		const { activeTool } = await openDrawing()

		fireEvent.click(screen.getByText("place drawing"))

		expect(activeTool()).toBe(SIGN_CERTIFICATE_TOOL.id)
		expect(terminate).not.toHaveBeenCalled()
		expect(screen.getByText("previewPdfSigningPlaceHint")).toBeTruthy()
		expect(screen.getByRole("application")).toBeTruthy()
	})

	it("ends and drops the signer when the drawing is dismissed", async () => {
		const { activeTool } = await openDrawing()

		fireEvent.click(screen.getByText("dismiss drawing"))

		expect(activeTool()).toBeNull()
		expect(terminate).toHaveBeenCalledTimes(1)
	})
})

describe("Sign with certificate's placement", () => {
	type Point = readonly [x: number, y: number]

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	// A pointer on the placement surface; the first one down is the primary one.
	function finger(pointerId: number, pointerType = "touch") {
		const send =
			(event: typeof fireEvent.pointerDown) =>
			([clientX, clientY]: Point, target: Element = screen.getByRole("application")): void => {
				event(target, { pointerId, isPrimary: pointerId === 1, pointerType, button: 0, clientX, clientY })
			}

		return { down: send(fireEvent.pointerDown), move: send(fireEvent.pointerMove), up: send(fireEvent.pointerUp) }
	}

	async function placing(): Promise<Harness> {
		const harness = mount()
		const surface = await chooseCertificate()

		surface.setPointerCapture = () => undefined

		return harness
	}

	function drag(from: Point, to: Point, pointerType?: string): void {
		const first = finger(1, pointerType)

		first.down(from)
		first.move(to)
		first.up(to)
	}

	it("takes a finger's drag, leaving scrolling and pinching to the browser", async () => {
		await placing()

		const classes = screen.getByRole("application").className

		expect(classes).toContain("touch-pan-y")
		expect(classes).toContain("touch-pinch-zoom")
	})

	it("leaves every finger pan to the browser while the pages are wider than the view", async () => {
		const measures = new Set<() => void>()

		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(measure: () => void) {
					measures.add(measure)
				}
				observe = () => undefined
				disconnect = () => undefined
			}
		)
		await placing()

		const scroller = screen.getByTestId("pages")
		const resize = (scrollWidth: number): void => {
			Object.defineProperty(scroller, "clientWidth", { value: 412, configurable: true })
			Object.defineProperty(scroller, "scrollWidth", { value: scrollWidth, configurable: true })
			act(() => {
				for (const measure of measures) measure()
			})
		}

		resize(900)
		expect(screen.getByRole("application").className).not.toContain("touch-")
		resize(412)
		expect(screen.getByRole("application").className).toContain("touch-pan-y")
	})

	it("leaves every finger pan to the browser while the screen is pinched larger", async () => {
		const screenView = Object.assign(new EventTarget(), { scale: 1 })
		const pinch = (scale: number): void => {
			screenView.scale = scale
			act(() => {
				screenView.dispatchEvent(new Event("resize"))
			})
		}

		vi.stubGlobal("visualViewport", screenView)
		await placing()

		pinch(2)
		expect(screen.getByRole("application").className).not.toContain("touch-")
		pinch(1)
		expect(screen.getByRole("application").className).toContain("touch-pan-y")
	})

	it.each<[string, Point, Point, readonly number[]]>([
		["the dragged box", [100, 200], [220, 260], [100, 200, 220, 260]],
		["the default size where it was clicked", [300, 400], [308, 403], [208, 373, 408, 433]]
	])("signs %s", async (_what, from, to, rect) => {
		const { sign } = await placing()

		drag(from, to)

		expect(sign).toHaveBeenCalledTimes(1)
		expect(sign.mock.calls[0]?.[0].field.placement).toEqual({ kind: "rect", page: 0, rect })
	})

	it("signs the default size for a mouse drag along a line", async () => {
		const { sign } = await placing()

		drag([100, 200], [300, 204], "mouse")

		expect(sign.mock.calls[0]?.[0].field.placement).toEqual({ kind: "rect", page: 0, rect: [200, 174, 400, 234] })
	})

	it.each<[string, Point]>([
		["down", [102, 500]],
		["across", [400, 203]],
		["across that drifts", [300, 220]]
	])("signs nothing for a swipe %s", async (_way, to) => {
		const { sign } = await placing()

		drag([100, 200], to)

		expect(sign).not.toHaveBeenCalled()
		expect(screen.getByText("previewPdfSigningPlaceHint")).toBeTruthy()
	})

	it.each(["on the page", "on its signature field", "beside the page"])("signs nothing once a second finger is down %s", async where => {
		const { sign } = await placing()
		const [first, second] = [finger(1), finger(2)]
		const target =
			where === "on the page"
				? screen.getByRole("application")
				: where === "beside the page"
					? screen.getByTestId("pages")
					: screen.getByText("previewPdfSigningSignHere")

		first.down([100, 200])
		first.move([150, 220])
		second.down([300, 400], target)
		first.move([220, 260])
		second.move([350, 450])
		second.up([350, 450])
		first.up([220, 260])

		expect(sign).not.toHaveBeenCalled()

		drag([100, 200], [220, 260])

		expect(sign).toHaveBeenCalledTimes(1)
	})
})

describe("Sign with certificate when chosen", () => {
	it("only reads the document", () => {
		const edit = vi.fn<PdfToolContext["edit"]>()

		mount(edit)

		expect(edit.mock.calls.map(([, , kind]) => kind)).toEqual(["read"])
	})
})

describe("Sign with certificate when the editor does not open", () => {
	// Mounts with an editor still starting; `fail` ends the start without an editor.
	function mountStarting(): { readonly harness: Harness; readonly fail: () => Promise<void> } {
		let drop: () => void = () => undefined
		const harness = mount((_change, dropped) => {
			drop = dropped ?? drop
		})

		return {
			harness,
			fail: () =>
				act(async () => {
					drop()
					await Promise.resolve()
				})
		}
	}

	it("ends", async () => {
		const { harness, fail } = mountStarting()

		await fail()

		expect(harness.activeTool()).toBeNull()
	})

	it("ends no tool picked meanwhile", async () => {
		const { harness, fail } = mountStarting()

		harness.pick("links.edit")
		await fail()

		expect(harness.activeTool()).toBe("links.edit")
	})
})
