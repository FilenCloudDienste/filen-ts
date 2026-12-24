// @vitest-environment jsdom

import { useEffect, useRef, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfViewport } from "@filen/office/dom/pdf"
import type { PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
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

const signing = fakeInstance<PdfCertificateSigning>({
	signer: fakeInstance<PdfCertificateSigning["signer"]>({ terminate: vi.fn() }),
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

vi.mock("@/features/pdf/signing/certificateSigningDialog", () => ({
	CertificateSigningDialog: ({ onPlace }: Parameters<typeof CertificateSigningDialog>[0]) => (
		<button
			onClick={() => {
				onPlace(signing)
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
	convertToViewportPoint: (x: number, y: number) => [x, 842 - y]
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
	const sign = (): Promise<boolean> =>
		new Promise<boolean>(resolve => {
			settle = resolve
		})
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
