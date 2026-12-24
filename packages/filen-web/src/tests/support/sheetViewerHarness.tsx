import { beforeAll, expect, vi } from "vitest"
import type { ReactElement } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import type { SheetId, SheetSessionApi, SheetWritability } from "@filen/office/core/sheet"
import type { DriveItem } from "@/features/drive/lib/item"
import { preview } from "@/locales/en/preview"

// The spreadsheet viewer over a real session on this thread (the in-thread host stands in for the workers). vi.mock is
// hoisted per file, so each test file keeps its own vi.mock calls and delegates the bodies here through an awaited
// import, composing them with the mocks only it needs:
//
//   vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
//       (await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>()))
//
// The viewer itself is imported by a hook and not here, so that every mock applies.

// The bytes the mocked preview hook hands the viewer.
export const sheetBytes: { current: Uint8Array } = { current: new Uint8Array(0) }

export function themeProviderMock(actual: object, theme: () => "light" | "dark" = () => "light"): object {
	return { ...actual, useTheme: () => ({ theme: theme(), resolvedTheme: theme() }) }
}

export function previewBytesMock(): object {
	return { usePreviewBytes: () => ({ status: "success", bytes: sheetBytes.current, refetch: () => undefined }) }
}

// What the latest opened session still has under way: calls not yet answered, sheets not yet parsed, a proof or an
// engine build started and not finished.
interface SheetActivity {
	pending: number
	readonly unready: Set<SheetId>
	intent: boolean
	// null until the session first tells it.
	writability: SheetWritability["state"] | null
	engine: "building" | "ready" | "failed" | null
}

let activity: SheetActivity | null = null

// The session as a plain object (as the worker host hands it out), counting the calls it has not answered yet.
function trackedSession(session: SheetSessionApi, tracked: SheetActivity): SheetSessionApi {
	const wrapper: Record<string, unknown> = {}
	const names = new Set<string>()

	for (let proto: object | null = session; proto !== null && proto !== Object.prototype; proto = Reflect.getPrototypeOf(proto)) {
		for (const name of Object.getOwnPropertyNames(proto)) {
			if (name !== "constructor") names.add(name)
		}
	}

	for (const name of names) {
		const member: unknown = Reflect.get(session, name)

		if (typeof member !== "function") continue

		wrapper[name] = (...args: unknown[]) => {
			if (name === "intent") tracked.intent = true

			const result: unknown = Reflect.apply(member, session, args)

			if (result instanceof Promise) {
				tracked.pending++
				void result.then(
					() => {
						tracked.pending--
					},
					() => {
						tracked.pending--
					}
				)
			}

			return result
		}
	}

	return wrapper as unknown as SheetSessionApi
}

// One in-thread host for the file, opening every workbook the viewer asks for.
export function sheetHostsMock(actual: object): object {
	const host = inThreadSheetHost()

	return {
		...actual,
		openSheet: async (source: Uint8Array, options: Parameters<typeof host.open>[1], onEvent: Parameters<typeof host.open>[2]) => {
			const tracked: SheetActivity = { pending: 0, unready: new Set(), intent: false, writability: null, engine: null }

			activity = tracked

			// A sheet parsed before the open answers is never counted as unparsed.
			const parsed = new Set<SheetId>()
			const result = await host.open(source, options, event => {
				switch (event.type) {
					case "sheetReady":
						parsed.add(event.sheet.id)
						tracked.unready.delete(event.sheet.id)
						break
					case "writability":
						tracked.writability = event.writability.state
						break
					case "engine":
						tracked.engine = event.state
						break
					default:
						break
				}

				onEvent(event)
			})

			if (result.kind !== "opened") return result

			for (const sheet of result.info.sheets) {
				if (!sheet.ready && !parsed.has(sheet.id)) tracked.unready.add(sheet.id)
			}

			// A verdict heard before the open answered is newer than the opening's info.
			tracked.writability ??= result.info.writability.state

			return { ...result, session: trackedSession(result.session, tracked) }
		}
	}
}

// What keeps the latest session from being settled; empty once it is.
function unsettled(): string[] {
	if (activity === null) return ["nothing opened"]

	const reasons: string[] = []

	if (activity.pending > 0) reasons.push(`${String(activity.pending)} calls unanswered`)
	if (activity.unready.size > 0) reasons.push(`sheets ${[...activity.unready].join(", ")} not parsed`)
	if (activity.intent && (activity.writability === null || activity.writability === "unproven" || activity.writability === "checking"))
		reasons.push("proof under way")
	if (activity.engine === "building") reasons.push("engine building")

	return reasons
}

// Resolves once the latest session has nothing under way and React has committed what it answered: no call
// unanswered, every sheet parsed, the proof and the engine finished once started.
export async function settleSheet(): Promise<void> {
	await waitFor(() => {
		expect(unsettled()).toEqual([])
	})
	await act(async () => {
		await Promise.resolve()
	})
}

// jsdom draws no canvas: the grid sees no context. For each test's beforeEach (restoreMocks undoes the spy).
export function stubSheetCanvas(): void {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
}

export function file(name: string): DriveItem {
	return { type: "file", data: { uuid: `u-${name}`, decryptedMeta: { name }, size: 1n } } as unknown as DriveItem
}

// Open the viewer, editable, over a workbook's bytes; resolves with the grid once the formula bar is up.
// Loading the whole viewer takes far longer than a test may on a busy machine, so no test's own time counts it.
beforeAll(async () => {
	await import("@/features/spreadsheet/sheetViewer")
}, 180_000)

export async function openViewer(
	source: Uint8Array,
	{
		name = "book.xlsx",
		documentKey = name,
		wrap = viewer => viewer
	}: { name?: string; documentKey?: string; wrap?: (viewer: ReactElement) => ReactElement } = {}
): Promise<HTMLElement> {
	const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")

	sheetBytes.current = source

	render(
		wrap(
			<SheetViewer
				item={file(name)}
				documentKey={documentKey}
				alt={name}
				editable
				saveRef={{ current: null }}
			/>
		)
	)

	await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })

	return await screen.findByRole("grid", {}, { timeout: 5000 })
}

export function nameBox(): string {
	return screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetNameBox }).value
}

// Go to a reference through the name box. The box then shows the active cell: a range's top left.
export async function goTo(reference: string): Promise<void> {
	const box = screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetNameBox })

	fireEvent.focus(box)
	fireEvent.change(box, { target: { value: reference } })
	fireEvent.keyDown(box, { key: "Enter" })
	await waitFor(() => {
		expect(nameBox()).toBe(reference.split(":")[0])
	})
}

// The formula bar.
export function bar(): HTMLTextAreaElement {
	return screen.getByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSpreadsheetCellContents })
}

// Type into the formula bar without committing.
export async function typeInBar(text: string): Promise<HTMLTextAreaElement> {
	const input = bar()

	await act(async () => {
		input.focus()
		await Promise.resolve()
	})
	fireEvent.input(input, { target: { value: text } })

	return input
}
