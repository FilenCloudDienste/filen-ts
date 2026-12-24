// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfOutlineItem } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { PdfOutlinePane } from "@/features/preview/components/pdfOutlinePane"
import { mockViewportHeight } from "@/tests/support/viewport"
import "@/lib/i18n"

// The outline pane over a stand-in document whose destinations are page indexes: keys, the current section, and only
// the rows near the view resolved.

const { resolveDestination } = vi.hoisted(() => ({
	resolveDestination: vi.fn((_document: unknown, dest: readonly unknown[]) =>
		Promise.resolve({ page: (dest[0] as number) + 1, left: null, top: null })
	)
}))

vi.mock("@filen/office/dom/pdf", async importOriginal => ({ ...(await importOriginal<object>()), resolveDestination }))
vi.mock("@filen/shared/dom/scheduleIdle", () => ({
	scheduleIdle: (run: () => void) => {
		queueMicrotask(run)

		return () => undefined
	}
}))

afterEach(() => {
	cleanup()
	resolveDestination.mockClear()
})

const DOCUMENT = { numPages: 1000 } as unknown as PdfDomDocument

function outline(count: number): PdfOutlineItem[] {
	return Array.from({ length: count }, (_, index) => ({
		title: `Chapter ${String(index)}`,
		depth: index % 2,
		dest: [index],
		index: index % 2 === 0 ? index / 2 : 0
	}))
}

async function settle(): Promise<void> {
	for (let round = 0; round < 50; round++) await act(() => Promise.resolve())
}

describe("PdfOutlinePane", () => {
	it("resolves only the rows near the view, marks the current section and goes with Enter", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		const onGo = vi.fn()

		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={outline(500)}
				page={4}
				onGo={onGo}
			/>
		)
		await settle()

		const asked = new Set(resolveDestination.mock.calls.map(([, dest]) => dest[0] as number))

		expect(asked.size).toBeGreaterThan(0)
		expect(Math.max(...asked)).toBeLessThan(60)
		expect(screen.getByRole("treeitem", { current: "location" }).textContent).toContain("Chapter 3")

		const tree = screen.getByRole("tree")

		act(() => {
			screen.getAllByRole("treeitem")[0]?.focus()
		})
		fireEvent.keyDown(tree, { key: "ArrowDown" })
		await settle()
		expect(document.activeElement?.textContent).toContain("Chapter 1")

		fireEvent.keyDown(tree, { key: "Enter" })
		await settle()
		expect(onGo).toHaveBeenCalledWith({ page: 2, left: null, top: null })
	})

	it("collapses with the left key, and closes from its button", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		const onClose = vi.fn()
		const items: PdfOutlineItem[] = [
			{ title: "Part", depth: 0, dest: [0], index: 0 },
			{ title: "Section", depth: 1, dest: [1], index: 0 },
			{ title: "Next", depth: 0, dest: [2], index: 1 }
		]

		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={items}
				page={1}
				onGo={vi.fn()}
				onClose={onClose}
			/>
		)
		await settle()

		const part = screen.getByRole("treeitem", { name: /Part/u })

		expect(part.getAttribute("aria-expanded")).toBe("true")
		act(() => {
			part.focus()
		})
		fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowLeft" })
		expect(screen.queryByText("Section")).toBeNull()
		expect(screen.getByRole("treeitem", { name: /Part/u }).getAttribute("aria-expanded")).toBe("false")

		fireEvent.click(screen.getByRole("button", { name: "Close outline" }))
		expect(onClose).toHaveBeenCalledOnce()
	})

	it("resolves a new document's outline again, even after the previous outline was shown against it", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		const before = outline(3)
		const relaid = { numPages: 1000 } as unknown as PdfDomDocument
		// The relaid book's outline: the same rows, other pages.
		const after = before.map(item => ({ ...item, dest: [((item.dest as number[])[0] ?? 0) + 10] }))
		const view = render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={before}
				page={1}
				onGo={vi.fn()}
			/>
		)

		await settle()
		// The host pairs the new document with the old outline until the new one is read.
		view.rerender(
			<PdfOutlinePane
				document={relaid}
				outline={before}
				page={12}
				onGo={vi.fn()}
			/>
		)
		await settle()
		view.rerender(
			<PdfOutlinePane
				document={relaid}
				outline={after}
				page={12}
				onGo={vi.fn()}
			/>
		)
		await settle()

		// Chapter 1 now starts on page 12: the current section follows the new outline.
		expect(screen.getByRole("treeitem", { current: "location" }).textContent).toContain("Chapter 1")
	})

	it("states each row's place among its siblings, and keeps the tree in the tab order when the focused row scrolls away", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)
		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={outline(500)}
				page={1}
				onGo={vi.fn()}
			/>
		)
		await settle()

		const tree = screen.getByRole("tree")
		const rows = screen.getAllByRole("treeitem")

		// Depths alternate 0, 1, 0, 1...: 250 top-level items, each with one child.
		expect([rows[0]?.getAttribute("aria-posinset"), rows[0]?.getAttribute("aria-setsize")]).toEqual(["1", "250"])
		expect([rows[1]?.getAttribute("aria-posinset"), rows[1]?.getAttribute("aria-setsize")]).toEqual(["1", "1"])
		expect([rows[2]?.getAttribute("aria-posinset"), rows[2]?.getAttribute("aria-setsize")]).toEqual(["2", "250"])
		expect(tree.tabIndex).toBe(-1)
		expect(rows[0]?.tabIndex).toBe(0)

		// Scrolled far down: the focused first row is no longer rendered.
		tree.scrollTop = 5000
		fireEvent.scroll(tree)
		await settle()
		expect(screen.queryByText("Chapter 0")).toBeNull()
		expect(tree.tabIndex).toBe(0)

		act(() => {
			tree.focus()
		})
		await settle()
		expect(document.activeElement?.getAttribute("role")).toBe("treeitem")
	})

	it("edits bookmarks in the editor: adds one going to the page shown, renames with F2, deletes with the delete key", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		const run = vi.fn()
		const items: PdfOutlineItem[] = [
			{ title: "Part", depth: 0, dest: [0], index: 0 },
			{ title: "Section", depth: 1, dest: [1], index: 0 },
			{ title: "Next", depth: 0, dest: [2], index: 2 }
		]

		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={items}
				page={7}
				onGo={vi.fn()}
				editor={{ run }}
			/>
		)
		await settle()

		const tree = screen.getByRole("tree")

		act(() => {
			screen.getByRole("treeitem", { name: /Section/u }).focus()
		})
		fireEvent.keyDown(tree, { key: "F2" })
		await settle()

		const name = screen.getByRole("textbox")

		expect((name as HTMLInputElement).value).toBe("Section")
		fireEvent.change(name, { target: { value: "Overview" } })
		fireEvent.click(screen.getByRole("button", { name: "Rename" }))
		await settle()
		expect(run).toHaveBeenLastCalledWith("outline.rename", { path: [0, 0], was: "Section", title: "Overview" })

		act(() => {
			screen.getByRole("treeitem", { name: /Next/u }).focus()
		})
		// Delete as the editor's delete is bound: Backspace too, not with a modifier.
		fireEvent.keyDown(tree, { key: "Delete", code: "Delete", ctrlKey: true })
		fireEvent.keyDown(tree, { key: "Delete", code: "Delete", altKey: true })
		expect(run).not.toHaveBeenCalledWith("outline.delete", expect.anything())
		fireEvent.keyDown(tree, { key: "Delete", code: "Delete" })
		expect(run).toHaveBeenLastCalledWith("outline.delete", { path: [2], was: "Next" })
		run.mockClear()
		fireEvent.keyDown(tree, { key: "Backspace", code: "Backspace" })
		expect(run).toHaveBeenLastCalledWith("outline.delete", { path: [2], was: "Next" })

		fireEvent.click(screen.getByRole("button", { name: "Add bookmark" }))
		await settle()
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "Appendix" } })
		fireEvent.click(screen.getByRole("button", { name: "Add" }))
		await settle()
		// After the focused item, to the page shown (0-based).
		expect(run).toHaveBeenLastCalledWith("outline.add", { parent: [], index: 3, title: "Appendix", page: 6 })
	})

	it("points a bookmark to the page shown from its menu, without going anywhere", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		const run = vi.fn()
		const onGo = vi.fn()

		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={[
					{ title: "Part", depth: 0, dest: [0], index: 0 },
					{ title: "Next", depth: 0, dest: [2], index: 1 }
				]}
				page={7}
				onGo={onGo}
				editor={{ run }}
			/>
		)
		await settle()

		fireEvent.contextMenu(screen.getByRole("treeitem", { name: /Next/u }))
		await settle()
		fireEvent.click(screen.getByRole("menuitem", { name: "Point to current page" }))
		await settle()
		expect(run).toHaveBeenCalledExactlyOnceWith("outline.setPage", { path: [1], was: "Next", page: 6 })
		expect(onGo).not.toHaveBeenCalled()
	})

	it("offers adding the first bookmark of a document without any", async () => {
		const run = vi.fn()

		render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={[]}
				page={1}
				onGo={vi.fn()}
				editor={{ run }}
			/>
		)
		await settle()
		expect(screen.getByText("No bookmarks")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Add bookmark" }))
		await settle()
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "Start" } })
		fireEvent.click(screen.getByRole("button", { name: "Add" }))
		await settle()
		expect(run).toHaveBeenLastCalledWith("outline.add", { parent: [], index: Number.MAX_SAFE_INTEGER, title: "Start", page: 0 })
	})

	it("keeps the focus on a bookmark moved, so moving it again moves it further, and keeps collapsed items collapsed", async () => {
		mockViewportHeight(element => element.getAttribute("role") === "tree", 280)

		let items: PdfOutlineItem[] = [
			{ title: "A", depth: 0, dest: [0], index: 0 },
			{ title: "B", depth: 0, dest: [1], index: 1 },
			{ title: "B1", depth: 1, dest: [2], index: 0 },
			{ title: "C", depth: 0, dest: [3], index: 2 },
			{ title: "D", depth: 0, dest: [4], index: 3 }
		]
		// The editor applies a top-level move and the outline is read again.
		const run = vi.fn((_command: string, given: object) => {
			const args = given as { readonly path: readonly number[]; readonly index: number }
			const groups: PdfOutlineItem[][] = []

			for (const entry of items) {
				if (entry.depth === 0) groups.push([entry])
				else groups.at(-1)?.push(entry)
			}

			const [moved = []] = groups.splice(args.path[0] ?? 0, 1)

			groups.splice(args.index, 0, moved)
			items = groups.flatMap((group, index) => group.map(entry => (entry.depth === 0 ? { ...entry, index } : entry)))
		})
		const view = render(
			<PdfOutlinePane
				document={DOCUMENT}
				outline={items}
				page={1}
				onGo={vi.fn()}
				editor={{ run }}
			/>
		)
		const reread = async (): Promise<void> => {
			view.rerender(
				<PdfOutlinePane
					document={DOCUMENT}
					outline={items}
					page={1}
					onGo={vi.fn()}
					editor={{ run }}
				/>
			)
			await settle()
		}

		await settle()
		act(() => {
			screen.getByRole("treeitem", { name: /^B$/u }).focus()
		})
		fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowLeft" })
		expect(screen.queryByText("B1")).toBeNull()

		const moveDown = async (): Promise<void> => {
			fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^B$/u }))
			await settle()
			fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }))
			// The menu hands the focus back to the row before the edited outline is read (the editor runs off the page).
			await act(() => new Promise(resolve => setTimeout(resolve, 10)))
			await reread()
		}

		await moveDown()
		expect(run).toHaveBeenLastCalledWith("outline.move", { path: [1], was: "B", parent: [], index: 2 })
		expect(screen.getAllByRole("treeitem").map(row => row.textContent)).toEqual(["A", "C", "B", "D"])
		expect(screen.getByRole("treeitem", { name: /^B$/u }).tabIndex).toBe(0)
		expect(document.activeElement?.textContent).toBe("B")
		expect(screen.getByRole("treeitem", { name: /^B$/u }).getAttribute("aria-expanded")).toBe("false")

		await moveDown()
		expect(run).toHaveBeenLastCalledWith("outline.move", { path: [2], was: "B", parent: [], index: 3 })
		expect(screen.getAllByRole("treeitem").map(row => row.textContent)).toEqual(["A", "C", "D", "B"])
	})
})
