// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ConversionReport, PortLike, PresentationSessionApi } from "@filen/office/dom/presentation"
import { savePortWriter, type SavePortEnd } from "@filen/shared/savePort"
import "@/lib/i18n"
import type { DriveItem } from "@/features/drive/lib/item"
import { common } from "@/locales/en/common"
import { linkedFileItem, ownedFileItem } from "@/tests/fixtures/sdk"

// A PowerPoint 97–2003 deck's bar: view-only, and where a copy may be saved, Save as .pptx: the worker's package read
// from its port and uploaded beside the file; the copy opened, or what it holds differently listed in a dialog that
// stays until it is closed (the copy opened from there); a failed save says so. The session's first save asks whether
// the new file is saved beside the deck or replaces it (the deck moved to the Trash only once the new file is uploaded
// and opened); the answer holds for the rest of the session, a cancel or a failed save asks again.

const { uploads, toasts, events, failing, held } = vi.hoisted(() => ({
	uploads: [] as { bytes: Uint8Array; extension: string }[],
	toasts: { success: [] as { message: string; description?: string }[], error: [] as string[] },
	events: [] as string[],
	failing: { upload: false, trash: false },
	// An upload waits for this while it is set.
	held: { upload: undefined as Promise<void> | undefined }
}))

vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("sonner", () => ({
	toast: {
		success: (message: string, options?: { description?: string }) => toasts.success.push({ message, ...options }),
		error: (message: string) => toasts.error.push(message)
	}
}))
vi.mock("@/features/drive/lib/convertedCopy", () => ({
	uploadConvertedCopy: async (item: DriveItem, bytes: Uint8Array, extension: string) => {
		await held.upload

		if (failing.upload) return { status: "error", dto: null }

		uploads.push({ bytes, extension })
		events.push("upload")

		return { status: "saved", item: { ...item, copy: true }, name: `deck.${extension}` }
	}
}))
vi.mock("@/features/drive/lib/actions", () => ({
	trashItems: (items: DriveItem[]) => {
		events.push(`trash ${items.map(entry => entry.data.uuid).join(",")}`)

		return Promise.resolve(
			failing.trash
				? { succeeded: [], failed: items.map(entry => ({ item: entry, error: new Error("no") })) }
				: { succeeded: items, failed: [] }
		)
	}
}))

// Ports in this realm: jsdom's typed arrays are not the ones a Node MessagePort hands over, which the save port's
// reader checks; messages arrive in a later task, as across a real port.
class LocalPort {
	other: LocalPort | undefined
	started = false
	private readonly listeners = new Set<(event: { readonly data: unknown }) => void>()

	postMessage(data: unknown): void {
		const other = this.other

		setTimeout(() => {
			for (const listener of other?.listeners ?? []) listener({ data })
		}, 0)
	}

	addEventListener(_type: "message", listener: (event: { readonly data: unknown }) => void): void {
		this.listeners.add(listener)
	}

	removeEventListener(_type: "message", listener: (event: { readonly data: unknown }) => void): void {
		this.listeners.delete(listener)
	}

	start(): void {
		this.started = true
	}

	close(): void {
		this.listeners.clear()
	}
}

const { LegacyPresentationBar } = await import("@/features/presentation/components/legacyView")
const { isEditable } = await import("@/features/drive/lib/previewSave.logic")

const item = linkedFileItem("deck.ppt", {
	uuid: "aaaaaaaa-0000-0000-0000-000000000011",
	mime: { Decrypted: "application/vnd.ms-powerpoint" },
	size: 12n
})

// A session whose freshParts writes `bytes` to the port in two chunks, or refuses without writing.
function session(
	bytes: Uint8Array | undefined,
	losses: ConversionReport["losses"] = [],
	extension?: ConversionReport["extension"]
): PresentationSessionApi {
	return {
		async freshParts(target: "pptx" | "odp", port: PortLike): Promise<ConversionReport> {
			// A refusal comes before the port is written to.
			if (bytes === undefined) throw new Error("refused")

			const writer = savePortWriter(port as SavePortEnd, { lingerMs: 10 })

			writer.announce()
			await writer.write(bytes.subarray(0, 3))
			await writer.write(bytes.subarray(3))
			await writer.close()
			writer.commit()

			return { target, ...(extension === undefined ? {} : { extension }), bytes: bytes.length, losses }
		}
	} as unknown as PresentationSessionApi
}

beforeEach(() => {
	vi.stubGlobal(
		"MessageChannel",
		class {
			readonly port1 = new LocalPort()
			readonly port2 = new LocalPort()

			constructor() {
				this.port1.other = this.port2
				this.port2.other = this.port1
			}
		}
	)
})

afterEach(() => {
	onlineManager.setOnline(true)
	cleanup()
	uploads.length = 0
	toasts.success.length = 0
	toasts.error.length = 0
	events.length = 0
	failing.upload = false
	failing.trash = false
	held.upload = undefined
})

describe("PowerPoint 97–2003 bar", () => {
	it("says the deck is view-only and offers nothing where no copy may be saved", () => {
		render(<LegacyPresentationBar format="ppt" />)

		expect(screen.getByRole("status", { name: "Legacy format" }).textContent).toContain("It can be viewed but not edited here.")
		expect(screen.queryByRole("button", { name: "Save as .pptx" })).toBeNull()
	})

	it("shows nothing for a deck in a current format", () => {
		render(<LegacyPresentationBar format="pptx" />)

		expect(screen.queryByRole("status")).toBeNull()
	})

	it("saves the worker's package beside the file and opens it", async () => {
		const opened: DriveItem[] = []
		const bytes = Uint8Array.of(0x50, 0x4b, 3, 4, 9, 8, 7)

		render(
			<LegacyPresentationBar
				format="ppt"
				saveCopy={{ item, session: session(bytes), encrypted: false, onOpenFile: copy => opened.push(copy) }}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Save as new .pptx" }))

		await waitFor(() => {
			expect(opened).toHaveLength(1)
		})
		expect(uploads).toEqual([{ bytes, extension: "pptx" }])
		expect(toasts.success).toEqual([{ message: "Saved as deck.pptx" }])
	})

	it("offers and names the copy .pptm when the deck's copy keeps its macros", async () => {
		const opened: DriveItem[] = []
		const bytes = Uint8Array.of(0x50, 0x4b, 3, 4, 1)

		render(
			<LegacyPresentationBar
				format="ppt"
				copyExtension="pptm"
				saveCopy={{ item, session: session(bytes, [], "pptm"), encrypted: false, onOpenFile: copy => opened.push(copy) }}
			/>
		)
		expect(screen.queryByRole("button", { name: "Save as .pptx" })).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptm" }))

		const dialog = await screen.findByRole("alertdialog")

		expect(within(dialog).getByText("Save in the current PowerPoint format?")).toBeTruthy()
		expect(dialog.textContent).toContain("saved as PowerPoint (.pptm)")
		expect(within(dialog).getByRole("button", { name: "Replace the .ppt with .pptm" })).toBeTruthy()
		fireEvent.click(within(dialog).getByRole("button", { name: "Save as new .pptm" }))

		await waitFor(() => {
			expect(opened).toHaveLength(1)
		})
		expect(uploads).toEqual([{ bytes, extension: "pptm" }])
		expect(toasts.success).toEqual([{ message: "Saved as deck.pptm" }])
	})

	it("lists what the copy holds differently until the list is closed, and opens the copy from there", async () => {
		const opened: DriveItem[] = []
		const bytes = Uint8Array.of(0x50, 0x4b, 3, 4, 9, 8, 7)

		render(
			<LegacyPresentationBar
				format="ppt"
				saveCopy={{
					item,
					session: session(bytes, [
						{ kind: "oleObject", count: 2 },
						{ kind: "comment", count: 1 },
						{ kind: "macros", count: 1 }
					]),
					encrypted: true,
					onOpenFile: copy => opened.push(copy)
				}}
			/>
		)

		// The button is not part of the status note.
		expect(within(screen.getByRole("status", { name: "Legacy format" })).queryByRole("button")).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog")

		expect(dialog.textContent).toContain("The new file is protected with the same password.")
		fireEvent.click(within(dialog).getByRole("button", { name: "Save as new .pptx" }))

		const list = await screen.findByRole("alertdialog", { name: "Saved as deck.pptx" })

		expect(
			within(list)
				.getAllByRole("listitem")
				.map(entry => entry.textContent)
		).toEqual([
			"2 embedded objects that can't be opened in the copy",
			"Comments on 1 slide, left out",
			"Its macros, which the copy can't hold"
		])
		expect(uploads).toEqual([{ bytes, extension: "pptx" }])
		expect(toasts.success).toEqual([])
		expect(opened).toEqual([])

		// It stays until it is acted on.
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(screen.getByRole("alertdialog", { name: "Saved as deck.pptx" })).toBeDefined()

		fireEvent.click(within(list).getByRole("button", { name: "Open the copy" }))

		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(opened).toHaveLength(1)
	})

	it("closes the list of differences without opening the copy", async () => {
		const opened: DriveItem[] = []

		render(
			<LegacyPresentationBar
				format="ppt"
				saveCopy={{
					item,
					session: session(Uint8Array.of(1, 2, 3, 4), [{ kind: "media", count: 1 }]),
					encrypted: false,
					onOpenFile: copy => opened.push(copy)
				}}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Save as new .pptx" }))

		const list = await screen.findByRole("alertdialog", { name: "Saved as deck.pptx" })

		expect(list.textContent).toContain("1 sound or movie that won't play in the copy")
		fireEvent.click(within(list).getByRole("button", { name: "Close" }))

		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(opened).toEqual([])
	})

	it("says so when the deck could not be saved, and uploads nothing", async () => {
		render(
			<LegacyPresentationBar
				format="ppt"
				saveCopy={{ item, session: session(undefined), encrypted: false }}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog")

		expect(dialog.textContent).not.toContain("password")
		fireEvent.click(within(dialog).getByRole("button", { name: "Save as new .pptx" }))

		await waitFor(() => {
			expect(toasts.error).toEqual(["This presentation could not be saved as .pptx"])
		})
		expect(uploads).toEqual([])
	})
})

describe("PowerPoint 97–2003 first save", () => {
	const bytes = Uint8Array.of(0x50, 0x4b, 3, 4, 2)

	function renderBar(
		options: { readonly losses?: ConversionReport["losses"]; readonly opened?: DriveItem[]; readonly deck?: DriveItem } = {}
	) {
		const opened = options.opened

		render(
			<LegacyPresentationBar
				format="ppt"
				saveCopy={{
					item: options.deck ?? item,
					session: session(bytes, options.losses ?? []),
					encrypted: false,
					...(opened === undefined
						? {}
						: {
								onOpenFile: (copy: DriveItem) => {
									events.push("open")
									opened.push(copy)
								}
							})
				}}
			/>
		)
	}

	async function choose(name: string): Promise<void> {
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name }))
	}

	it("says the legacy format cannot be written and names the file's own extension", async () => {
		renderBar({
			deck: linkedFileItem("show.pps", {
				uuid: "aaaaaaaa-0000-0000-0000-000000000012",
				mime: { Decrypted: "application/vnd.ms-powerpoint" },
				size: 12n
			}),
			opened: []
		})
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" })

		expect(dialog.textContent).toContain("PowerPoint 97–2003 (.pps) files can't be written here")
		expect(within(dialog).getByRole("button", { name: "Save as new .pptx" })).toBeTruthy()
		expect(within(dialog).getByRole("button", { name: "Replace the .pps with .pptx" })).toBeTruthy()
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy()
	})

	it("names the extension of the kind the deck opened as, not of its name", async () => {
		renderBar({
			deck: linkedFileItem("deck.bak", {
				uuid: "aaaaaaaa-0000-0000-0000-000000000013",
				mime: { Decrypted: "application/vnd.ms-powerpoint" },
				size: 12n
			}),
			opened: []
		})
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" })

		expect(dialog.textContent).toContain("PowerPoint 97–2003 (.ppt) files can't be written here")
		expect(dialog.textContent).not.toContain(".bak")
		expect(within(dialog).getByRole("button", { name: "Replace the .ppt with .pptx" })).toBeTruthy()
	})

	it("offers no Replace where the new file cannot open in the original's place", async () => {
		renderBar()
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" })

		expect(within(dialog).queryByRole("button", { name: /Replace/ })).toBeNull()
		expect(dialog.textContent).toContain("The .ppt file is kept, and the new file is saved next to it.")
		expect(within(dialog).getByRole("button", { name: "Save as new .pptx" })).toBeTruthy()
	})

	it("shows the running save's spinner on the button that started it", async () => {
		const gate = Promise.withResolvers<undefined>()

		held.upload = gate.promise
		renderBar({ opened: [] })
		await choose("Replace the .ppt with .pptx")

		const dialog = screen.getByRole("alertdialog", { name: "Save in the current PowerPoint format?" })
		const replace = within(dialog).getByRole("button", { name: /Replace the \.ppt with \.pptx/ })
		const keep = within(dialog).getByRole("button", { name: /Save as new \.pptx/ })

		await waitFor(() => {
			expect(replace.hasAttribute("disabled")).toBe(true)
		})
		expect(replace.querySelector('[data-slot="spinner"]')).not.toBeNull()
		expect(keep.querySelector('[data-slot="spinner"]')).toBeNull()

		gate.resolve(undefined)
		await waitFor(() => {
			expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`])
		})
	})

	it("says a save needs the network offline: before the question, once it is confirmed, and with the choice remembered", async () => {
		const offline = common.offlineActionDisabled

		renderBar()
		onlineManager.setOnline(false)

		for (const name of ["Save as .pptx", "Save as .odp"]) {
			fireEvent.click(screen.getByRole("button", { name }))
			expect(screen.queryByRole("alertdialog")).toBeNull()
		}

		expect(toasts.error).toEqual([offline, offline])

		onlineManager.setOnline(true)
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))

		const dialog = await screen.findByRole("alertdialog")

		onlineManager.setOnline(false)
		fireEvent.click(within(dialog).getByRole("button", { name: "Save as new .pptx" }))
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(toasts.error).toEqual([offline, offline, offline])
		expect(uploads).toEqual([])

		onlineManager.setOnline(true)
		await choose("Save as new .pptx")
		await waitFor(() => {
			expect(uploads).toHaveLength(1)
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
		})

		onlineManager.setOnline(false)
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(toasts.error).toEqual([offline, offline, offline, offline])
		expect(uploads).toHaveLength(1)
	})

	it("saves nothing on Cancel and asks again on the next save", async () => {
		renderBar()
		await choose("Cancel")

		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(uploads).toEqual([])
		expect(events).toEqual([])

		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" })).toBeTruthy()
	})

	it("keeps the original beside the new file and remembers the choice for the session", async () => {
		renderBar()
		await choose("Save as new .pptx")

		await waitFor(() => {
			expect(uploads).toHaveLength(1)
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
		})

		// The second save of the session asks nothing and keeps the original again.
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(screen.queryByRole("alertdialog")).toBeNull()

		await waitFor(() => {
			expect(uploads).toHaveLength(2)
		})
		expect(events).toEqual(["upload", "upload"])
	})

	it("replaces the original: the new file is uploaded and opened before the original goes to the Trash", async () => {
		const opened: DriveItem[] = []

		renderBar({ opened })
		await choose("Replace the .ppt with .pptx")

		await waitFor(() => {
			expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`])
		})
		expect(toasts.success).toEqual([{ message: "Saved as deck.pptx" }])
		expect(toasts.error).toEqual([])
	})

	it("leaves the original untouched when the upload fails, and asks again", async () => {
		failing.upload = true
		renderBar({ opened: [] })
		await choose("Replace the .ppt with .pptx")

		await waitFor(() => {
			expect(toasts.error).toEqual(["This presentation could not be saved as .pptx"])
		})
		expect(events).toEqual([])

		failing.upload = false
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
		})
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" })).toBeTruthy()
	})

	it("says so when the original could not be moved to the Trash, the new file kept", async () => {
		failing.trash = true
		renderBar({ opened: [] })
		await choose("Replace the .ppt with .pptx")

		await waitFor(() => {
			expect(toasts.error).toEqual(["The new file was saved, but the original couldn't be moved to the Trash."])
		})
		expect(uploads).toHaveLength(1)
	})

	it("with differences listed, trashes the original only once the list is closed and the new file opened", async () => {
		const opened: DriveItem[] = []

		renderBar({ opened, losses: [{ kind: "media", count: 1 }] })
		await choose("Replace the .ppt with .pptx")

		const list = await screen.findByRole("alertdialog", { name: "Saved as deck.pptx" })

		expect(within(list).queryByRole("button", { name: "Close" })).toBeNull()
		expect(list.textContent).toContain("Open the copy opens it and moves the original to the Trash.")
		expect(events).toEqual(["upload"])

		fireEvent.click(within(list).getByRole("button", { name: "Open the copy" }))

		await waitFor(() => {
			expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`])
		})
		expect(opened).toHaveLength(1)
	})

	it("keeps the original when the list of differences is closed any other way, and asks again", async () => {
		for (const how of ["Escape", "Keep the original"] as const) {
			const opened: DriveItem[] = []

			renderBar({ opened, losses: [{ kind: "media", count: 1 }] })
			await choose("Replace the .ppt with .pptx")

			const list = await screen.findByRole("alertdialog", { name: "Saved as deck.pptx" })

			if (how === "Escape") fireEvent.keyDown(list, { key: "Escape" })
			else fireEvent.click(within(list).getByRole("button", { name: "Keep the original" }))

			await waitFor(() => {
				expect(screen.queryByRole("alertdialog")).toBeNull()
			})
			// Give a stray trash move the chance to run.
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(events, how).toEqual(["upload"])
			expect(opened, how).toEqual([])

			await waitFor(() => {
				expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
			})
			fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
			expect(await screen.findByRole("alertdialog", { name: "Save in the current PowerPoint format?" }), how).toBeTruthy()

			cleanup()
			events.length = 0
			uploads.length = 0
		}
	})

	it("keeps the list's words while it fades out, and a late Open the copy does nothing", async () => {
		const never = new Promise<never>(() => undefined)
		const opened: DriveItem[] = []

		renderBar({ opened, losses: [{ kind: "media", count: 1 }] })
		await choose("Replace the .ppt with .pptx")

		const list = await screen.findByRole("alertdialog", { name: "Saved as deck.pptx" })
		const words = list.textContent

		// An exit animation that never ends holds the closing dialog on screen.
		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: never, pending: false, playState: "running" }]
		})

		try {
			fireEvent.click(within(list).getByRole("button", { name: "Keep the original" }))
			await waitFor(() => {
				expect(list.hasAttribute("data-closed")).toBe(true)
			})
			expect(list.isConnected).toBe(true)
			expect(list.textContent).toBe(words)

			fireEvent.click(within(list).getByText("Open the copy"))
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(events).toEqual(["upload"])
			expect(opened).toEqual([])
		} finally {
			Reflect.deleteProperty(Element.prototype, "getAnimations")
		}
	})

	it("tries the Trash again on the next save when the first move failed", async () => {
		failing.trash = true
		renderBar({ opened: [] })
		await choose("Replace the .ppt with .pptx")

		await waitFor(() => {
			expect(toasts.error).toHaveLength(1)
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
		})

		failing.trash = false
		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(screen.queryByRole("alertdialog")).toBeNull()

		await waitFor(() => {
			expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`, "upload", "open", `trash ${item.data.uuid}`])
		})
		expect(toasts.error).toHaveLength(1)
	})

	it("trashes the original once: a later save of the session keeps what it saves", async () => {
		renderBar({ opened: [] })
		await choose("Replace the .ppt with .pptx")

		await waitFor(() => {
			expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`])
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save as .pptx" }).hasAttribute("disabled")).toBe(false)
		})

		fireEvent.click(screen.getByRole("button", { name: "Save as .pptx" }))
		expect(screen.queryByRole("alertdialog")).toBeNull()

		await waitFor(() => {
			expect(uploads).toHaveLength(2)
		})
		expect(events).toEqual(["upload", "open", `trash ${item.data.uuid}`, "upload", "open"])
	})

	// The preview's edit gate: a file it refuses opens view-only, with no editing session and so no autosave, so
	// nothing is ever written before the user answers the first save's question.
	it("never autosaves: the user's own 97–2003 deck opens view-only", () => {
		const mime = "application/vnd.ms-powerpoint"

		for (const name of ["deck.ppt", "show.pps", "template.pot", "deck.bak"]) {
			expect(isEditable(ownedFileItem(name, mime), "drive"), name).toBe(false)
		}

		expect(
			isEditable(ownedFileItem("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"), "drive")
		).toBe(true)
	})
})
