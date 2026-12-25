// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import type { DocxDocumentProtection, DocxProtectionMode, DocxProtectionSetting } from "@filen/office/core/docx/edit"
import { i18n } from "@/lib/i18n"
import { setRibbonCollapsed } from "@/features/office/lib/ribbonSettings"
import type { DocxProtectionControls } from "@/features/preview/components/docxRestrictEditing"
import { DocxEditToolbar } from "@/features/preview/components/docxEditToolbar"
import { renderRibbon } from "@/tests/docxRibbonHarness"

// Review > Protect: Restrict Editing, Stop Protection and Lock Tracking hand the editor what to set, from the group in
// full and from every popup the ribbon puts it in, which closes as the command runs.

const size = vi.hoisted(() => ({ width: 2000 }))

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: size.width, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

// The hashing itself takes a second or more: "pw" is right, and each hash is settled by its test.
const HASH = { algorithm: "SHA-512", hash: "AA==", salt: "", spinCount: 0, input: "legacy" } as const
const hashing = vi.hoisted(() => ({ finish: (): void => undefined }))

vi.mock("@filen/office/dom", async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	verifyProtectionPassword: (_hash: unknown, value: string) => Promise.resolve(value === "pw" ? "accepted" : "wrong"),
	hashDocumentProtectionPassword: () =>
		new Promise(resolve => {
			hashing.finish = () => {
				resolve(HASH)
			}
		})
}))

const t = i18n.getFixedT("en", "preview")

let area: HTMLTextAreaElement | undefined

afterEach(() => {
	cleanup()
	area?.remove()
	area = undefined
	size.width = 2000
	act(() => {
		setRibbonCollapsed(false)
	})
})

function controls(mode: DocxProtectionMode, found?: DocxDocumentProtection, onGoToClosed = vi.fn()) {
	const set = vi.fn((_setting: DocxProtectionSetting | undefined) => undefined)
	const value: DocxProtectionControls = { mode, formatting: found?.formatting === true, canStart: true, read: () => found, set }
	const ribbon = renderRibbon({ protection: value, onGoToClosed })

	fireEvent.click(screen.getByRole("tab", { name: "Review" }))

	return Object.assign(set, { value, ribbon })
}

describe("Review > Protect", () => {
	it("starts the protection chosen, without a password", async () => {
		const set = controls("none")

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxRestrictEditing") }))
		fireEvent.click(await screen.findByRole("radio", { name: t("previewDocxRestrictComments") }))
		fireEvent.click(screen.getByLabelText(t("previewDocxRestrictFormatting")))
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxRestrictAction") }))

		await waitFor(() => {
			expect(set).toHaveBeenCalledWith({ edit: "comments", formatting: true })
		})
	})

	it("locks tracking", async () => {
		const set = controls("none")

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTracking") }))
		fireEvent.click(await screen.findByRole("button", { name: t("previewDocxLockTrackingAction") }))

		await waitFor(() => {
			expect(set).toHaveBeenCalledWith({ edit: "trackedChanges", formatting: false })
		})
	})

	it("stops a protection without a password at once, and asks for one that has it", async () => {
		const set = controls("forms", { edit: "forms", formatting: false, password: undefined })

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxStopProtection") }))

		expect(set).toHaveBeenCalledWith(undefined)
		cleanup()

		const guarded = controls("trackedChanges", {
			edit: "trackedChanges",
			formatting: false,
			password: HASH
		})

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxUnlockTracking") }))

		expect(await screen.findByText(t("previewDocxUnprotectBody"))).toBeTruthy()
		expect(guarded).not.toHaveBeenCalled()
	})

	it("stops a protection that limits formatting alone with its password, starting no other over it", async () => {
		const set = controls("none", { edit: "none", formatting: true, password: HASH })

		expect(screen.queryByRole("button", { name: t("previewDocxRestrictEditing") })).toBeNull()
		expect(screen.getByRole<HTMLButtonElement>("button", { name: t("previewDocxLockTracking") }).disabled).toBe(true)
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxStopProtection") }))

		const field = await screen.findByLabelText(t("previewDocxUnprotectPassword"))

		expect(set).not.toHaveBeenCalled()
		fireEvent.change(field, { target: { value: "pw" } })
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxUnprotectAction") }))
		await waitFor(() => {
			expect(set).toHaveBeenCalledWith(undefined)
		})
	})
})

// The document's editing area, focused before the ribbon is used.
function focusDocument(): HTMLTextAreaElement {
	area = document.createElement("textarea")
	document.body.append(area)
	area.focus()

	return area
}

// Where the group's buttons are: the popup the ribbon shows them in, opened.
const LAYOUTS = [
	{
		name: "a collapsed group",
		mount: (mode: DocxProtectionMode, found?: DocxDocumentProtection, onGoToClosed = vi.fn()) => {
			size.width = 1100

			const mounted = controls(mode, found, onGoToClosed)

			fireEvent.click(screen.getByRole("button", { name: t("previewDocxRibbonProtect") }))

			return mounted
		}
	},
	{
		name: "the overflow",
		mount: (mode: DocxProtectionMode, found?: DocxDocumentProtection, onGoToClosed = vi.fn()) => {
			size.width = 100

			const mounted = controls(mode, found, onGoToClosed)

			fireEvent.click(screen.getByRole("button", { name: t("previewOfficeRibbonMore") }))

			return mounted
		}
	},
	{
		name: "the row a tab shows over the document",
		mount: (mode: DocxProtectionMode, found?: DocxDocumentProtection, onGoToClosed = vi.fn()) => {
			act(() => {
				setRibbonCollapsed(true)
			})

			return controls(mode, found, onGoToClosed)
		}
	}
]

async function popupGone(): Promise<void> {
	await waitFor(() => {
		expect(document.querySelector("[data-ribbon-popup]")).toBeNull()
	})
}

// Focus goes back once the dialog is gone, on the next frame.
async function dialogGone(): Promise<void> {
	await waitFor(() => {
		expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
	})
	await new Promise(resolve => setTimeout(resolve, 50))
}

describe.each(LAYOUTS)("Review > Protect in $name", ({ mount }) => {
	it("keeps Restrict Editing open as the popup closes, and starts the protection", async () => {
		const set = mount("none")

		fireEvent.click(await screen.findByRole("button", { name: t("previewDocxRestrictEditing") }))
		await popupGone()

		fireEvent.click(screen.getByLabelText(t("previewDocxRestrictForms")))
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxRestrictAction") }))

		await waitFor(() => {
			expect(set).toHaveBeenCalledWith({ edit: "forms", formatting: false })
		})
		await dialogGone()
	})

	it("keeps the password prompt of Stop Protection open, and stops it with the password", async () => {
		const set = mount("forms", { edit: "forms", formatting: false, password: HASH })

		fireEvent.click(await screen.findByRole("button", { name: t("previewDocxStopProtection") }))
		await popupGone()

		fireEvent.change(screen.getByLabelText(t("previewDocxUnprotectPassword"), { selector: "input" }), { target: { value: "pw" } })
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxUnprotectAction") }))

		await waitFor(() => {
			expect(set).toHaveBeenCalledWith(undefined)
		})
		await dialogGone()
	})

	it("gives focus back to the document on cancel", async () => {
		const editing = focusDocument()

		mount("none")
		fireEvent.click(await screen.findByRole("button", { name: t("previewDocxLockTracking") }))
		await popupGone()
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		await dialogGone()

		expect(document.activeElement).toBe(editing)
	})
})

describe("Review > Protect's dialogs", () => {
	it("send focus to the document when what had it is gone", async () => {
		const editing = focusDocument()
		const onGoToClosed = vi.fn()

		controls("none", undefined, onGoToClosed)
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxRestrictEditing") }))

		const dialog = await screen.findByRole("dialog")

		await waitFor(() => {
			expect(dialog.contains(document.activeElement)).toBe(true)
		})
		expect(onGoToClosed).not.toHaveBeenCalled()
		editing.remove()
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(onGoToClosed).toHaveBeenCalled()
		})
	})

	it("go with the protection controls, and do not come back with them", async () => {
		const { ribbon, value } = controls("none")
		const element = (protection: DocxProtectionControls | undefined) => (
			<DocxEditToolbar
				{...ribbon.props}
				protection={protection}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxRestrictEditing") }))
		expect(await screen.findByRole("dialog")).toBeTruthy()

		ribbon.rerender(element(undefined))
		await dialogGone()
		ribbon.rerender(element(value))
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("hand a password hashed meanwhile to the controls of now", async () => {
		const set = controls("none")
		const later = vi.fn()

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTracking") }))
		fireEvent.change(await screen.findByLabelText(t("previewDocxProtectPassword")), { target: { value: "pw" } })
		fireEvent.change(screen.getByLabelText(t("previewDocxProtectConfirm")), { target: { value: "pw" } })
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTrackingAction") }))
		set.ribbon.rerender(
			<DocxEditToolbar
				{...set.ribbon.props}
				protection={{ mode: "none", formatting: false, canStart: true, read: () => undefined, set: later }}
			/>
		)
		hashing.finish()

		await waitFor(() => {
			expect(later).toHaveBeenCalledWith({ edit: "trackedChanges", formatting: false, password: HASH })
		})
		expect(set).not.toHaveBeenCalled()
		await dialogGone()
	})

	it("start nothing once the controls are gone, and open again after", async () => {
		const set = controls("none")
		const element = (protection: DocxProtectionControls | undefined) => (
			<DocxEditToolbar
				{...set.ribbon.props}
				protection={protection}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTracking") }))
		fireEvent.change(await screen.findByLabelText(t("previewDocxProtectPassword")), { target: { value: "pw" } })
		fireEvent.change(screen.getByLabelText(t("previewDocxProtectConfirm")), { target: { value: "pw" } })
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTrackingAction") }))
		set.ribbon.rerender(element(undefined))
		hashing.finish()
		await dialogGone()
		expect(set).not.toHaveBeenCalled()

		set.ribbon.rerender(element(set.value))
		fireEvent.click(screen.getByRole("button", { name: t("previewDocxLockTracking") }))
		expect(await screen.findByRole("dialog")).toBeTruthy()
		expect(screen.getByLabelText(t("previewDocxProtectPassword")).hasAttribute("disabled")).toBe(false)
	})
})
