// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ReactElement } from "react"
import { Dialog } from "@base-ui/react/dialog"
import { strToU8, zipSync } from "fflate"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { TextSelection } from "prosemirror-state"
import { docxComments, type PagedEditor } from "@filen/office/core/docx/paged"
import { reviewView } from "@/features/preview/components/docxReview.logic"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import { isMacPlatform } from "@filen/shared/keymap"
import { setOfficeViewSettings } from "@/features/office/lib/officeViewSettings"
import { registerAllActions } from "@/lib/keymap/actions"

// Comments and tracked changes in the DOCX editor on a real document: margin balloons composed and edited in
// place, the popover where the margin has no room, and the ribbon's Review tab. Text is measured by a stand-in.

interface OfficeView {
	authorName: string | null
	autosave: boolean
	loaded: boolean
}

// Ahead of UTC, set before the date formats are made: a time read as UTC shows as another day.
const previousZone = vi.hoisted(() => {
	const zone = process.env["TZ"]

	process.env["TZ"] = "Asia/Tokyo"

	return zone
})

const hooks = vi.hoisted(() => ({
	hosts: [] as DocxEditingHost[],
	settings: ((): OfficeView => ({ authorName: "Ann Lee", autosave: false, loaded: true }))(),
	// The width the pages' scroll area reports (happy-dom lays nothing out).
	viewport: 1600,
	// Set: the layout goes on once it is settled.
	layoutHeld: null as Promise<void> | null
}))

const measurer: TextMeasurer = {
	kerningControl: true,
	measure(font, _kerning, texts, count, widths) {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		for (let i = 0; i < count; i++) widths[i] = (texts[i] ?? "").length * size * 0.5
	},
	fontExtents(font): FontExtents {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		return { ascent: size * 0.8, descent: size * 0.2 }
	}
}

vi.mock("@/features/preview/lib/docxEngine", () => ({ DOCX_FONT_URLS: {} }))
vi.mock("@/features/preview/lib/docxEditing", async () => {
	const actual = await vi.importActual<typeof import("@/features/preview/lib/docxEditing")>("@/features/preview/lib/docxEditing")
	const { inThreadEditingHost } = await vi.importActual<typeof import("@filen/office/dom/docx/editing")>("@filen/office/dom/docx/editing")
	const { prepareDocxSave, writerProof } =
		await vi.importActual<typeof import("@filen/office/core/docx/write")>("@filen/office/core/docx/write")

	return {
		...actual,
		docxEditingHost: () => {
			const host = inThreadEditingHost(
				() => ({
					fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
					replayFonts: false,
					fontAssets: { read: () => Promise.resolve(new Uint8Array(4)) },
					measurer,
					yield: () => hooks.layoutHeld ?? new Promise<void>(resolve => setTimeout(resolve, 0)),
					sliceMs: 8
				}),
				{ proof: writerProof, writer: { prepare: prepareDocxSave } }
			)

			hooks.hosts.push(host)

			return host
		}
	}
})
vi.mock("@/features/spellcheck/lib/spellcheck", () => ({
	defaultSpellingLanguage: () => "en-US",
	documentSpellingChecker: {
		dictionaryFor: () => undefined,
		known: () => undefined,
		check: () => Promise.resolve(),
		suggest: () => Promise.resolve([]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	saveOfficeAutosave: () => Promise.resolve(),
	useOfficeSettings: () => hooks.settings,
	// Asked through the gate's dialog until the user gave a name.
	ensureAuthorName: (ask: () => Promise<string | null>) =>
		hooks.settings.authorName === null ? ask() : Promise.resolve(hooks.settings.authorName)
}))
vi.mock("sonner", () => ({
	toast: { warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { DocxEditView } = await import("@/features/preview/components/docxEditor")
const { DocxCommentPopover } = await import("@/features/preview/components/docxCommentPopover")

registerAllActions()

const BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/04-comments-tracked.docx")))
const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth")
const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")

beforeAll(() => {
	Object.defineProperty(HTMLElement.prototype, "clientWidth", {
		configurable: true,
		get(this: HTMLElement) {
			return this.classList.contains("fo-docx-pages") ? hooks.viewport : 0
		}
	})
	Object.defineProperty(HTMLElement.prototype, "clientHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.classList.contains("fo-docx-pages") ? 1200 : 0
		}
	})
})

afterAll(() => {
	if (previousZone === undefined) {
		delete process.env["TZ"]
	} else {
		process.env["TZ"] = previousZone
	}

	if (clientWidth !== undefined) {
		Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth)
	}

	if (clientHeight !== undefined) {
		Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight)
	}
})

afterEach(() => {
	cleanup()
	hooks.hosts.length = 0
	hooks.settings = { authorName: "Ann Lee", autosave: false, loaded: true }
	hooks.viewport = 1600
	hooks.layoutHeld = null
	setOfficeViewSettings({ docxView: "pages" })
	vi.clearAllMocks()
})

// A document whose body is `body` (WordprocessingML), which has `comments` comments ("Comment 0" on) and `header` in its
// pages' header, in the least package that opens. `commentDate`: the comments' w:date.
function docxOf(body: string, comments = 0, header?: string, commentDate?: string): Uint8Array<ArrayBuffer> {
	const rels = (inner: string): Uint8Array =>
		strToU8(
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
				`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${inner}</Relationships>`
		)

	const zipped = zipSync({
		"[Content_Types].xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="xml" ContentType="application/xml"/>' +
				'<Override PartName="/word/comments.xml" ' +
				'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' +
				'<Override PartName="/word/header1.xml" ' +
				'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
				'<Override PartName="/word/document.xml" ' +
				'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
		),
		"_rels/.rels": rels(
			'<Relationship Id="rId1" Target="word/document.xml" ' +
				'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/>'
		),
		"word/_rels/document.xml.rels": rels(
			'<Relationship Id="rId1" Target="comments.xml" ' +
				'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"/>' +
				'<Relationship Id="rId2" Target="header1.xml" ' +
				'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/>'
		),
		"word/header1.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
				'<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
				`${header ?? paragraph("")}</w:hdr>`
		),
		"word/comments.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
				'<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
				Array.from(
					{ length: comments },
					(_, k) =>
						`<w:comment w:id="${String(k)}" w:author="Bob" w:initials="B"${commentDate === undefined ? "" : ` w:date="${commentDate}"`}>${paragraph(`Comment ${String(k)}`)}</w:comment>`
				).join("") +
				"</w:comments>"
		),
		"word/document.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
				'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
				'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
				`<w:body>${body}${header === undefined ? "" : HEADER_SECTION}</w:body></w:document>`
		)
	})

	return new Uint8Array(zipped)
}

const HEADER_SECTION =
	'<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:pgSz w:w="12240" w:h="15840"/>' +
	'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

function paragraph(text: string): string {
	return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

// A paragraph whose text comment `id` is on.
function commented(id: number): string {
	const at = `w:id="${String(id)}"`

	return (
		`<w:p><w:commentRangeStart ${at}/><w:r><w:t>Commented ${String(id)}</w:t></w:r><w:commentRangeEnd ${at}/>` +
		`<w:r><w:commentReference ${at}/></w:r></w:p>`
	)
}

// A paragraph of the inserted text of change `id`, after `before` (not a change).
function inserted(id: number, before = ""): string {
	return `<w:p><w:r><w:t xml:space="preserve">${before}</w:t></w:r><w:ins w:id="${String(id)}" w:author="Bob"><w:r><w:t>Inserted text ${String(id)}</w:t></w:r></w:ins></w:p>`
}

const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'

function plainParagraphs(count: number): string {
	return Array.from({ length: count }, (_, k) => paragraph(`Paragraph number ${String(k)}`)).join("")
}

async function wait(ms: number): Promise<void> {
	await act(() => new Promise<void>(resolve => setTimeout(resolve, ms)))
}

function pagesScroller(): HTMLElement {
	const element = document.querySelector<HTMLElement>(".fo-docx-pages")

	if (element === null) {
		throw new Error("no pages")
	}

	return element
}

// happy-dom tells no scroll of its own.
async function scrollPages(top: number): Promise<void> {
	pagesScroller().scrollTop = top
	fireEvent.scroll(pagesScroller())
	await wait(100)
}

// Selects the body's first `text` (its first `length` characters).
function selectText(editor: PagedEditor, text: string, length = text.length): void {
	const session = editor.body.session
	let from = -1

	session.state.doc.descendants((node, pos) => {
		const at = from < 0 && node.isText ? (node.text ?? "").indexOf(text) : -1

		if (at >= 0) {
			from = pos + at
		}

		return from < 0
	})

	if (from < 0) {
		throw new Error(`"${text}" not found`)
	}

	act(() => {
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, from + length)))
	})
}

async function composeComment(text: string): Promise<void> {
	fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
	fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: text } })
}

async function openEditor(
	writable = true,
	bytes = BYTES,
	shell: (view: ReactElement) => ReactElement = view => view
): Promise<PagedEditor> {
	render(
		shell(
			<DocxEditView
				bytes={bytes}
				alt="review.docx"
				writable={writable}
				renamed={false}
				onDirtyChange={() => undefined}
				saveRef={{ current: null }}
				onAutosave={() => true}
				viewer={() => <div>viewer</div>}
			/>
		)
	)

	const host = hooks.hosts.at(-1)

	if (host === undefined) {
		throw new Error("no editing host")
	}

	const editor: PagedEditor = await act(() => host.editor)

	await waitFor(() => {
		expect(screen.getByRole("textbox", { name: "review.docx" })).toBeTruthy()
	})

	return editor
}

function firstOf(elements: readonly HTMLElement[]): HTMLElement {
	const element = elements[0]

	if (element === undefined) {
		throw new Error("none found")
	}

	return element
}

function balloons(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("article[data-balloon^='c:']")]
}

function balloonOf(id: string): HTMLElement {
	const found = document.querySelector<HTMLElement>(`article[data-balloon='c:${id}']`)

	if (found === null) {
		throw new Error("no balloon")
	}

	return found
}

// What `find` finds in a thread's balloon, looked up again until it is there: an edit's balloon may be drawn anew once
// its page is laid out.
function inBalloon(id: string, find: (balloon: HTMLElement) => HTMLElement): Promise<HTMLElement> {
	return waitFor(() => find(balloonOf(id)))
}

// The ribbon's Review tab.
async function openReview(): Promise<void> {
	fireEvent.click(await screen.findByRole("tab", { name: "Review" }))
}

describe("comments in the margin", () => {
	it("shows each thread in a balloon beside the pages and composes a new comment there", async () => {
		const editor = await openEditor()
		const store = docxComments(editor)

		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
		expect(balloons()[0]?.getAttribute("aria-label")).toBe("Comments by Alice")
		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))

		const field = await screen.findByRole("textbox", { name: "Add a comment" })

		fireEvent.change(field, { target: { value: "Looks right\nSecond line" } })
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(store.threads()).toHaveLength(3)
		})
		expect(
			store.threads().some(thread => thread.comment.text === "Looks right\nSecond line" && thread.comment.author === "Ann Lee")
		).toBe(true)
		await waitFor(() => {
			expect(balloons()).toHaveLength(3)
		})
	})

	it("drops a new comment on Cancel", async () => {
		const editor = await openEditor()

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: "never" } })
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
		expect(docxComments(editor).threads()).toHaveLength(2)
	})

	it("replies, edits, resolves and deletes from a balloon", async () => {
		const editor = await openEditor()
		const store = docxComments(editor)

		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})

		const first = store.threads()[0]

		if (first === undefined) {
			throw new Error("no thread")
		}

		// The first comment's own menu (the replies have theirs).
		const openMenu = async (): Promise<void> => {
			fireEvent.click(
				await inBalloon(first.id, balloon => firstOf(within(balloon).getAllByRole("button", { name: "Comment actions" })))
			)
		}

		fireEvent.click(balloonOf(first.id))
		fireEvent.click(await inBalloon(first.id, balloon => within(balloon).getByRole("button", { name: "Reply" })))
		fireEvent.change(await inBalloon(first.id, balloon => within(balloon).getByRole("textbox", { name: "Reply" })), {
			target: { value: "Agreed" }
		})
		fireEvent.click(within(balloonOf(first.id)).getByRole("button", { name: "Reply" }))
		await waitFor(() => {
			expect(store.threads()[0]?.replies.map(reply => reply.text)).toEqual(["Agreed"])
		})

		await openMenu()
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }))

		const edit = await inBalloon(first.id, balloon => within(balloon).getByDisplayValue(first.comment.text))

		fireEvent.change(edit, { target: { value: "Changed text" } })
		fireEvent.click(within(balloonOf(first.id)).getByRole("button", { name: "Save" }))
		await waitFor(() => {
			expect(store.threads()[0]?.comment.text).toBe("Changed text")
		})

		await openMenu()
		fireEvent.click(await screen.findByRole("menuitem", { name: "Resolve" }))
		await waitFor(() => {
			expect(store.threads()[0]?.done).toBe(true)
		})

		await openMenu()
		fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen" }))
		await waitFor(() => {
			expect(store.threads()[0]?.done).toBe(false)
		})

		await openMenu()
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }))
		await waitFor(() => {
			expect(store.threads()).toHaveLength(1)
		})
		await waitFor(() => {
			expect(balloons()).toHaveLength(1)
		})
	})

	it("shows no Mini toolbar for a press in a balloon's menu, with text selected in the document", async () => {
		const editor = await openEditor()

		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
		act(() => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2, 5)))
		})
		expect(editor.selection().empty).toBe(false)

		const balloon = firstOf(balloons())

		fireEvent.click(firstOf(await within(balloon).findAllByRole("button", { name: "Comment actions" })))

		const resolve = await screen.findByRole("menuitem", { name: "Resolve" })

		fireEvent.pointerDown(resolve, { pointerType: "mouse", button: 0, isPrimary: true })
		fireEvent.pointerUp(resolve, { pointerType: "mouse", button: 0, isPrimary: true })
		fireEvent.click(resolve)
		await act(
			() =>
				new Promise<void>(resolve => {
					requestAnimationFrame(() => {
						resolve()
					})
				})
		)
		expect(screen.queryByRole("toolbar", { name: "Mini toolbar", hidden: true })).toBeNull()
	})

	it("offers no reply, edit or delete while the document is view-only", async () => {
		await openEditor(false)

		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
		fireEvent.click(firstOf(balloons()))
		expect(screen.queryByRole("button", { name: "Comment actions" })).toBeNull()
		expect(screen.queryByRole("button", { name: "Reply" })).toBeNull()
	})

	it("opens threads from markers and composes in a popover where the margin has no room", async () => {
		hooks.viewport = 860

		const editor = await openEditor()
		const store = docxComments(editor)

		const markers = await screen.findAllByRole("button", { name: /^Comment by / })

		expect(balloons()).toHaveLength(0)
		fireEvent.click(firstOf(markers))
		expect(await screen.findByText(store.threads()[0]?.comment.text ?? "?")).toBeTruthy()
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: "From the popover" } })
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(store.threads().some(thread => thread.comment.text === "From the popover")).toBe(true)
		})
	})
})

describe("a comment's date", () => {
	it("is the day its author wrote it, not moved to the reader's zone", async () => {
		await openEditor(true, docxOf(commented(0), 1, undefined, "2026-03-04T16:00:00Z"))
		await waitFor(() => {
			expect(balloons()).toHaveLength(1)
		})
		expect(balloons()[0]?.textContent).toContain("Mar 4, 2026")
	})
})

describe("what a keystroke costs the review layer", () => {
	it("tells nothing for an edit that moves no annotation, and gives a page that changed a new object", async () => {
		const editor = await openEditor()
		const view = reviewView(editor)

		await waitFor(() => {
			expect(view.page(0)?.threads).toHaveLength(2)
		})

		// Untracked typing (the document tracks changes).
		await act(() => editor.execute({ type: "review.track", on: false }))
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))

		const before = view.page(0)
		const threads = view.threads()
		const heard = vi.fn()
		const stop = view.subscribe(heard)
		const plain = editor.state.doc.textContent.indexOf("Plain")
		let after = -1

		editor.state.doc.descendants((node, pos) => {
			if (after < 0 && node.isText && node.text?.includes("fox jumps") === true) after = pos + (node.text.indexOf("fox jumps") + 9)

			return after < 0
		})
		expect(plain).toBeLessThan(0)
		heard.mockClear()

		// Typed at the end of a paragraph after both comments: no box moves.
		act(() => {
			editor.dispatch(editor.state.tr.insertText("!", after))
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(view.page(0)).toBe(before)
		expect(view.threads()).toBe(threads)
		expect(heard).not.toHaveBeenCalled()

		// Typed inside the first comment's text: that page's object is new, told once.
		let inside = -1

		editor.state.doc.descendants((node, pos) => {
			if (inside < 0 && node.isText && node.text?.includes("This sentence") === true)
				inside = pos + node.text.indexOf("This sentence") + 4

			return inside < 0
		})
		act(() => {
			editor.dispatch(editor.state.tr.insertText("xx", inside))
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(view.page(0)).not.toBe(before)
		expect(heard).toHaveBeenCalledTimes(1)
		stop()
	})
	it("keeps a page's frame and threads for a change typed into it, so its balloons and markers are not drawn again", async () => {
		const editor = await openEditor()
		const view = reviewView(editor)

		await waitFor(() => {
			expect(view.page(0)?.threads).toHaveLength(2)
		})
		expect(editor.snapshot().review.tracking).toBe(true)

		const before = view.page(0)
		let after = -1

		editor.state.doc.descendants((node, pos) => {
			if (after < 0 && node.isText && node.text?.includes("fox jumps") === true) after = pos + (node.text.indexOf("fox jumps") + 9)

			return after < 0
		})

		// Typed while tracking: a new insertion on the page (its revisions and bars change), no thread moves.
		act(() => {
			editor.dispatch(editor.state.tr.insertText("!", after))
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))

		const page = view.page(0)

		expect(page).not.toBe(before)
		expect(page?.revisions.length).toBeGreaterThan(before?.revisions.length ?? 0)
		expect(page?.frame).toBe(before?.frame)
		expect(page?.threads).toBe(before?.threads)
		expect(page?.changes).toBe(before?.changes)
	})
})

describe("following the pages", () => {
	it("moves the balloons with a page that moved without drawing again (the view resized at a fixed zoom)", async () => {
		const editor = await openEditor()
		const view = reviewView(editor)

		await waitFor(() => {
			expect(view.layout().frames.length).toBeGreaterThan(0)
		})

		const page = document.querySelector<HTMLElement>('[data-fo-page="0"]')

		if (page === null) {
			throw new Error("no page")
		}

		act(() => {
			page.style.left = "120px"
		})
		await waitFor(() => {
			expect(view.layout().frames[0]?.left).toBe(120)
		})
		await waitFor(() => {
			expect(balloons()[0]?.style.left).toBe(`${String(120 + (view.page(0)?.frame.width ?? 0) + 16)}px`)
		})
	})
})

describe("the input request for a new comment", () => {
	it("is held while the comment is composed and done with once it is dropped", async () => {
		const editor = await openEditor()
		const done = vi.fn()

		render(
			<DocxCommentPopover
				editor={editor}
				snapshot={undefined}
				surface="reflow"
				container={document.body as HTMLDivElement}
				zoom={1}
				readOnly={false}
				execute={() => undefined}
				withAuthor={run => {
					run("Ann Lee")
				}}
				press={null}
				onPressDone={() => undefined}
				inputRequest={{ type: "comment.add", nonce: 7 }}
				requestInput={() => undefined}
				onInputDone={done}
			/>
		)

		const field = await screen.findByRole("textbox", { name: "Add a comment" })

		expect(done).not.toHaveBeenCalled()
		fireEvent.change(field, { target: { value: "dropped" } })
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(done).toHaveBeenCalledWith(7)
	})
})

describe("composing without a name", () => {
	it("keeps the comment typed when the name is not given", async () => {
		hooks.settings = { authorName: null, autosave: false, loaded: true }

		const editor = await openEditor()

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: "Kept draft" } })
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))

		const name = await screen.findByRole("textbox", { name: "Name" })

		fireEvent.keyDown(name, { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
		})
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Kept draft")
		expect(docxComments(editor).threads()).toHaveLength(2)
	})
})

describe("what a comment composed in the margin is put on", () => {
	const threadText = (editor: PagedEditor, text: string): string | undefined => {
		const store = docxComments(editor)
		const thread = store.threads().find(candidate => candidate.comment.text === text)
		const anchor = thread === undefined ? undefined : store.anchor(thread.id)

		return anchor === undefined ? undefined : editor.body.session.state.doc.textBetween(anchor.from, anchor.to)
	}

	it("is the text it was started on, wherever the caret went and whatever was typed before it", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(10)))

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		selectText(editor, "number 7", 0)
		act(() => {
			editor.dispatch(editor.state.tr.insertText("Typed above ", 1))
		})
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("number 2")
		})
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
	})

	it("is the word at the caret it was started from, whatever was typed there after", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const session = editor.body.session

		await openReview()
		selectText(editor, "number 2")

		const end = session.state.selection.to

		act(() => {
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, end)))
		})
		await composeComment("On two")
		act(() => {
			session.dispatch(session.state.tr.insertText(" and then some words"))
		})
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("2")
		})
		// A caret again, not the word selected: typing on replaces nothing.
		expect(session.state.selection.empty).toBe(true)
	})

	it("leaves the caret where it is while that is still in the word", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const session = editor.body.session

		await openReview()
		selectText(editor, "umber 2", 0)

		const caret = session.state.selection.from

		await composeComment("On number")
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On number")).toBe("number")
		})
		// The comment's start stands before the word.
		expect(session.state.selection.empty).toBe(true)
		expect(session.state.selection.from).toBe(caret + 1)
	})

	it("is that text with a header being edited when it is posted", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(10)))

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		await act(() => editor.execute({ type: "header.edit" }))
		expect(editor.canExecute("comment.add")).toBe(false)
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("number 2")
		})
	})

	it("is where that text was once it is deleted", async () => {
		const editor = await openEditor(true, docxOf(paragraph("Alpha") + paragraph("Beta") + paragraph("Gamma")))

		await openReview()
		selectText(editor, "Beta")
		await composeComment("On beta")
		act(() => {
			editor.dispatch(editor.state.tr.deleteSelection())
		})
		selectText(editor, "Gamma", 0)
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(docxComments(editor).threads()).toHaveLength(1)
		})

		const anchor = docxComments(editor).anchor(docxComments(editor).threads()[0]?.id ?? "")

		expect(editor.body.session.state.doc.resolve(anchor?.from ?? 0).index(0)).toBe(1)
	})

	it("goes with its text from the margin to the popover once the margin has no room, and back", async () => {
		hooks.viewport = 1400

		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const zoom = (key: string, code: string): void => {
			fireEvent.keyDown(screen.getByRole("textbox", { name: "review.docx", hidden: true }), {
				key,
				code,
				...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
			})
		}
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		expect(field().closest("article")).not.toBeNull()
		selectText(editor, "number 7", 0)
		zoom("=", "Equal")
		zoom("=", "Equal")
		await waitFor(() => {
			expect(field().closest("article")).toBeNull()
		})
		expect(field()).toHaveProperty("value", "On two")
		fireEvent.change(field(), { target: { value: "On number two" } })
		zoom("-", "Minus")
		zoom("-", "Minus")
		await waitFor(() => {
			expect(field().closest("article")).not.toBeNull()
		})
		expect(field()).toHaveProperty("value", "On number two")
		zoom("=", "Equal")
		zoom("=", "Equal")
		await waitFor(() => {
			expect(field().closest("article")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On number two")).toBe("number 2")
		})
	})

	it("stays with its text in Mobile view, where the caret went elsewhere", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		selectText(editor, "number 7", 0)
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(await screen.findByRole("button", { name: "Mobile view" }))
		await waitFor(() => {
			expect(document.querySelector(".fo-docx-pages")).toBeNull()
			expect(field()).toHaveProperty("value", "On two")
		})
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("number 2")
		})
	})

	it("stays with its text in the popover for a press outside it, until it is cancelled there", async () => {
		hooks.viewport = 1400

		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })
		const press = (element: HTMLElement): void => {
			fireEvent.pointerDown(element, { pointerType: "mouse", button: 0 })
			fireEvent.mouseDown(element, { button: 0 })
			fireEvent.pointerUp(element, { pointerType: "mouse", button: 0 })
			fireEvent.mouseUp(element, { button: 0 })
			fireEvent.click(element, { button: 0, detail: 1 })
		}

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		fireEvent.click(screen.getByRole("tab", { name: "View" }))

		const zoomIn = await screen.findByRole("button", { name: "Zoom in" })

		for (let k = 0; k < 4; k++) {
			press(zoomIn)
			await wait(50)
			expect(field()).toHaveProperty("value", "On two")
		}

		expect(field().closest("article")).toBeNull()
		// Escape pressed elsewhere is not for the comment.
		fireEvent.keyDown(zoomIn, { key: "Escape" })
		await wait(50)
		expect(field()).toHaveProperty("value", "On two")
		// Emptied, it goes with a press outside.
		fireEvent.change(field(), { target: { value: " " } })
		press(zoomIn)
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
	})

	// Beside the pages, and in the popover where the margin has no room.
	it.each([1400, 860])("starts empty and focused on the new selection after one left unposted (%i px wide)", async viewport => {
		hooks.viewport = viewport

		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		expect(field().closest("article") === null).toBe(viewport === 860)
		selectText(editor, "number 7")
		act(() => {
			screen.getByRole("textbox", { name: "review.docx" }).focus()
		})
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		await waitFor(() => {
			expect(field()).toHaveProperty("value", "")
		})
		expect(document.activeElement).toBe(field())
		fireEvent.change(field(), { target: { value: "On seven" } })
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On seven")).toBe("number 7")
		})
		expect(docxComments(editor).threads()).toHaveLength(1)
	})

	it("comes from Mobile view with its text once its page is laid out", async () => {
		setOfficeViewSettings({ docxView: "reflow" })

		const editor = await openEditor(true, docxOf(plainParagraphs(4000)))

		selectText(editor, "number 3900")
		await openReview()
		await composeComment("Far down")
		fireEvent.click(screen.getByRole("tab", { name: "View" }))

		let unplaced = false
		const place = editor.ends.bind(editor)

		vi.spyOn(editor, "ends").mockImplementation(() => {
			const ends = place()

			unplaced ||= !editor.suspended && ends.end === undefined

			return ends
		})
		fireEvent.click(await screen.findByRole("button", { name: "Mobile view" }))
		// The pages scroll to the caret once its page is laid out.
		await waitFor(
			() => {
				expect(document.querySelector(".fo-docx-pages")?.scrollTop).toBeGreaterThan(0)
			},
			{ timeout: 20_000 }
		)
		await scrollPages(pagesScroller().scrollTop)
		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "Add a comment" }).closest("article")).not.toBeNull()
		})
		expect(unplaced).toBe(true)
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Far down")
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "Far down")).toBe("number 3900")
		})
	})

	it("comes back to the margin once there is room, its page laid out while there was none", async () => {
		setOfficeViewSettings({ docxView: "reflow" })
		hooks.viewport = 1400

		const editor = await openEditor(true, docxOf(plainParagraphs(4000)))
		const zoom = (key: string, code: string): void => {
			fireEvent.keyDown(screen.getByRole("textbox", { name: "review.docx", hidden: true }), {
				key,
				code,
				...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
			})
		}

		selectText(editor, "number 3900")
		await openReview()
		await composeComment("Far down")
		fireEvent.click(screen.getByRole("tab", { name: "View" }))

		let release = (): void => undefined

		hooks.layoutHeld = new Promise(resolve => {
			release = resolve
		})
		fireEvent.click(await screen.findByRole("button", { name: "Mobile view" }))
		// Waiting for its page in the margin.
		await waitFor(() => {
			expect(document.querySelector(".fo-docx-pages")).not.toBeNull()
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
		expect(editor.settled).toBe(false)
		zoom("=", "Equal")
		zoom("=", "Equal")
		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "Add a comment" }).closest("article")).toBeNull()
		})
		expect(editor.settled).toBe(false)
		hooks.layoutHeld = null
		release()
		await act(() => editor.whenSettled())
		await wait(100)
		await scrollPages(pagesScroller().scrollTop)
		zoom("-", "Minus")
		zoom("-", "Minus")
		await wait(100)
		await scrollPages(pagesScroller().scrollTop)
		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "Add a comment" }).closest("article")).not.toBeNull()
		})
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Far down")
	})

	it.each([
		["the margin", 1600],
		["the popover", 860]
	])("stays with its text in %s while another command asks for its input", async (place, viewport) => {
		hooks.viewport = viewport

		const editor = await openEditor(true, docxOf(plainParagraphs(10)))

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")
		expect(screen.getByRole("textbox", { name: "Add a comment" }).closest("article") === null).toBe(place === "the popover")
		fireEvent.click(screen.getByRole("tab", { name: "Home" }))
		fireEvent.click(await screen.findByRole("button", { name: "Paragraph…" }))

		const dialog = await screen.findByRole("dialog", { name: "Paragraph" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog", { name: "Paragraph" })).toBeNull()
		})
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "On two")
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("number 2")
		})
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
	})

	it("takes an Escape pressed beside its popover, which would close the preview", async () => {
		hooks.viewport = 860

		const close = vi.fn()
		const editor = await openEditor(true, docxOf(plainParagraphs(10)), view => (
			<Dialog.Root
				open
				onOpenChange={(_, details) => {
					// As the preview: an Escape taken already is none to close on.
					if (!details.event.defaultPrevented) {
						close(details.reason)
					}
				}}
			>
				<Dialog.Portal>
					<Dialog.Popup data-testid="preview">
						<button type="button">Outside the editor</button>
						{view}
					</Dialog.Popup>
				</Dialog.Portal>
			</Dialog.Root>
		))
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })

		await openReview()
		selectText(editor, "number 2")
		await composeComment("On two")

		for (const target of [
			screen.getByRole("textbox", { name: "review.docx", hidden: true }),
			screen.getByRole("button", { name: "Outside the editor", hidden: true }),
			screen.getByTestId("preview")
		]) {
			act(() => {
				target.focus()
			})
			fireEvent.keyDown(target, { key: "Escape" })
			await wait(50)
			expect(field()).toHaveProperty("value", "On two")
			expect(document.activeElement).toBe(field())
		}

		expect(close).not.toHaveBeenCalled()
		// In its field it drops the comment, and only then is the key the preview's again.
		fireEvent.keyDown(field(), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull()
		})
		expect(close).not.toHaveBeenCalled()
		fireEvent.keyDown(screen.getByTestId("preview"), { key: "Escape" })
		expect(close).toHaveBeenCalledWith("escape-key")
	})

	it("goes back to the margin with its text while a header is edited", async () => {
		hooks.viewport = 1400

		const editor = await openEditor(true, docxOf(plainParagraphs(10)))
		const zoom = (key: string, code: string): void => {
			fireEvent.keyDown(screen.getByRole("textbox", { name: "review.docx", hidden: true }), {
				key,
				code,
				...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
			})
		}
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Add a comment" })

		await openReview()
		selectText(editor, "number 2")
		zoom("=", "Equal")
		zoom("=", "Equal")
		await wait(100)
		await composeComment("On two")
		expect(field().closest("article")).toBeNull()
		await act(() => editor.execute({ type: "header.edit" }))
		expect(editor.canExecute("comment.add")).toBe(false)
		zoom("-", "Minus")
		zoom("-", "Minus")
		await waitFor(() => {
			expect(field().closest("article")).not.toBeNull()
		})
		expect(field()).toHaveProperty("value", "On two")
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await waitFor(() => {
			expect(threadText(editor, "On two")).toBe("number 2")
		})
	})

	it("keeps the field with its text when no comment can be added any more", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(3)))

		await openReview()
		selectText(editor, "number 1")
		await composeComment("Kept")
		vi.spyOn(editor, "canExecute").mockReturnValue(false)
		fireEvent.click(screen.getByRole("button", { name: "Comment" }))
		await wait(20)
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Kept")
		expect(docxComments(editor).threads()).toHaveLength(0)
	})
})

describe("a page with more balloons than fit", () => {
	it("shows a new comment's field with another balloon active", async () => {
		const editor = await openEditor(
			true,
			docxOf(Array.from({ length: 20 }, (_, k) => commented(k)).join("") + paragraph("Plain text"), 20)
		)

		await openReview()
		await waitFor(() => {
			expect(screen.getByRole("button", { name: /^\+\d+ more$/ })).toBeTruthy()
		})
		selectText(editor, "Plain text")
		fireEvent.click(firstOf(balloons()))
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		expect(document.activeElement).toBe(await screen.findByRole("textbox", { name: "Add a comment" }))
	})
})

describe("comment text not posted yet", () => {
	const balloon = (id: number): HTMLElement => balloonOf(String(id))
	const reply = (): HTMLElement | null => screen.queryByRole("textbox", { name: "Reply" })
	const composed = (): HTMLElement | null => document.querySelector("article[data-balloon='new'] textarea")

	async function openThreads(): Promise<PagedEditor> {
		const editor = await openEditor(true, docxOf(commented(0) + commented(1) + plainParagraphs(300), 2))

		await openReview()
		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
		selectText(editor, "number 5", 0)

		return editor
	}

	async function scrollAwayAndBack(): Promise<void> {
		await scrollPages(6000)
		await waitFor(() => {
			expect(balloons()).toHaveLength(0)
		})
		await scrollPages(0)
		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
	}

	async function typeReply(text: string): Promise<void> {
		fireEvent.click(balloon(0))
		fireEvent.click(await within(balloon(0)).findByRole("button", { name: "Reply" }))

		const field = await within(balloon(0)).findByRole("textbox", { name: "Reply" })

		expect(document.activeElement).toBe(field)
		fireEvent.change(field, { target: { value: text } })
	}

	it("is still in a reply after another balloon was active, without taking the focus", async () => {
		await openThreads()
		await typeReply("A long reply")
		fireEvent.click(balloon(1))
		expect(reply()).toBeNull()
		fireEvent.click(balloon(0))
		expect(reply()).toHaveProperty("value", "A long reply")
		expect(document.activeElement).not.toBe(reply())
	})

	it("is still in a reply, an edit and a new comment after their page was scrolled away", async () => {
		const editor = await openThreads()

		await typeReply("A long reply")
		fireEvent.click(firstOf(within(balloon(1)).getAllByRole("button", { name: "Comment actions" })))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }))
		// An emptied field is what was typed too.
		fireEvent.change(await within(balloon(1)).findByDisplayValue("Comment 1"), { target: { value: "" } })
		selectText(editor, "number 5")
		fireEvent.click(screen.getByRole("button", { name: "New comment" }))
		await waitFor(() => {
			expect(document.activeElement).toBe(composed())
		})
		fireEvent.change(composed() ?? document.body, { target: { value: "A new comment" } })
		await scrollAwayAndBack()
		expect(within(balloon(1)).getByRole("textbox")).toHaveProperty("value", "")
		expect(composed()).toHaveProperty("value", "A new comment")
		fireEvent.click(balloon(0))
		expect(reply()).toHaveProperty("value", "A long reply")
		expect(document.activeElement?.tagName).not.toBe("TEXTAREA")
	})

	it("is gone once the reply was cancelled or sent", async () => {
		const editor = await openThreads()

		await typeReply("Dropped")
		fireEvent.keyDown(reply() ?? document.body, { key: "Escape" })
		expect(reply()).toBeNull()
		fireEvent.click(within(balloon(0)).getByRole("button", { name: "Reply" }))
		expect(reply()).toHaveProperty("value", "")
		fireEvent.change(reply() ?? document.body, { target: { value: "Sent" } })
		fireEvent.click(within(balloon(0)).getByRole("button", { name: "Reply" }))
		await waitFor(() => {
			expect(
				docxComments(editor)
					.threads()[0]
					?.replies.map(comment => comment.text)
			).toEqual(["Sent"])
		})
		await scrollAwayAndBack()
		fireEvent.click(balloon(0))
		expect(reply()).toBeNull()
	})

	it("is gone with a comment deleted, also when that is undone", async () => {
		const editor = await openThreads()

		await typeReply("Dropped")
		act(() => {
			void editor.execute({ type: "comment.delete", id: "0" })
		})
		await waitFor(() => {
			expect(balloons()).toHaveLength(1)
		})
		act(() => {
			void editor.execute({ type: "history.undo" })
		})
		await waitFor(() => {
			expect(balloons()).toHaveLength(2)
		})
		fireEvent.click(balloon(0))
		expect(reply()).toBeNull()
	})
})

describe("the wheel over the review layer", () => {
	it("scrolls the pages from a balloon, and from a comment field only at its end", async () => {
		await openEditor(true, docxOf(commented(0) + plainParagraphs(3), 1))
		await openReview()
		await waitFor(() => {
			expect(balloons()).toHaveLength(1)
		})

		const scrollBy = vi.spyOn(pagesScroller(), "scrollBy").mockImplementation(() => undefined)

		fireEvent.wheel(firstOf(balloons()), { deltaY: 100 })
		expect(scrollBy).toHaveBeenCalledTimes(1)
		await composeComment("Long")
		scrollBy.mockClear()

		const field = screen.getByRole("textbox", { name: "Add a comment" })

		// A field showing all its text scrolls nothing itself.
		fireEvent.wheel(field, { deltaY: 100 })
		expect(scrollBy).toHaveBeenCalledTimes(1)
		scrollBy.mockClear()
		Object.defineProperty(field, "clientHeight", { value: 160 })
		Object.defineProperty(field, "scrollHeight", { value: 400 })
		fireEvent.wheel(field, { deltaY: 100 })
		expect(scrollBy).not.toHaveBeenCalled()
		fireEvent.wheel(field, { deltaY: -100 })
		expect(scrollBy).toHaveBeenCalledTimes(1)
		scrollBy.mockClear()
		field.scrollTop = 240
		fireEvent.wheel(field, { deltaY: 100 })
		expect(scrollBy).toHaveBeenCalledTimes(1)
	})

	it("scrolls no page from a popover", async () => {
		hooks.viewport = 860
		await openEditor(true, docxOf(commented(0) + plainParagraphs(3), 1))
		fireEvent.click(await screen.findByRole("button", { name: /^Comment by / }))

		const text = await screen.findByText("Comment 0")
		const scrollBy = vi.spyOn(pagesScroller(), "scrollBy").mockImplementation(() => undefined)

		fireEvent.wheel(text, { deltaY: 100 })
		expect(scrollBy).not.toHaveBeenCalled()
	})
})

describe("the card of a tracked change", () => {
	const card = (): HTMLElement | null => screen.queryByRole("dialog", { name: /^Change by / })

	describe("reached with Next and Previous change", () => {
		const PAGES = 8

		async function openChanges(): Promise<PagedEditor> {
			const pages = Array.from({ length: PAGES }, (_, k) =>
				k === 0 || k === PAGES - 1 ? inserted(k + 1) : paragraph(`Page ${String(k)}`)
			)
			const editor = await openEditor(true, docxOf(pages.join(PAGE_BREAK)))

			await openReview()
			await waitFor(() => {
				expect(reviewView(editor).layout().frames.length).toBeGreaterThan(0)
			})

			return editor
		}

		async function step(name: string): Promise<void> {
			fireEvent.click(await screen.findByRole("button", { name }))
			await wait(50)
			// The editor scrolled to the caret.
			fireEvent.scroll(pagesScroller())
			await wait(100)
		}

		it("shows on a page that was not mounted, once", async () => {
			const editor = await openChanges()

			selectText(editor, "Page 1", 0)
			await step("Next change")
			expect(editor.caret()?.page).toBe(PAGES - 1)
			expect(card()?.textContent).toContain(`Inserted text ${String(PAGES)}`)

			fireEvent.keyDown(card() ?? document.body, { key: "Escape" })
			expect(card()).toBeNull()

			const top = pagesScroller().scrollTop

			await scrollPages(0)
			await scrollPages(top)
			expect(card()).toBeNull()

			await step("Previous change")
			expect(editor.caret()?.page).toBe(0)
			expect(card()?.textContent).toContain("Inserted text 1")
		})

		it("shows in a header, and back in the body", async () => {
			const editor = await openEditor(true, docxOf(paragraph("Plain") + inserted(1) + inserted(2), 0, inserted(3)))

			await openReview()
			selectText(editor, "Plain", 0)

			for (const change of [1, 2, 3, 1]) {
				await step("Next change")
				expect(editor.session === editor.body.session).toBe(change !== 3)
				expect(card()?.textContent).toContain(`Inserted text ${String(change)}`)
			}

			await step("Previous change")
			expect(card()?.textContent).toContain("Inserted text 3")
		})

		it("does not show for an edit undone in a header", async () => {
			const editor = await openEditor(true, docxOf(paragraph("Plain"), 0, inserted(3)))

			await openReview()
			await step("Next change")
			expect(editor.session).not.toBe(editor.body.session)
			act(() => {
				editor.dispatch(editor.state.tr.insertText("typed", editor.state.selection.to))
			})
			act(() => {
				editor.exitStory()
			})
			selectText(editor, "Plain", 0)
			await wait(50)
			expect(card()).toBeNull()
			await act(() => editor.execute({ type: "history.undo" }))
			await wait(50)
			expect(editor.session).not.toBe(editor.body.session)
			expect(editor.snapshot().review.current).not.toBeNull()
			expect(card()).toBeNull()
		})

		it("does not come back with the zoom once it was closed", async () => {
			const editor = await openChanges()

			selectText(editor, "Page 1", 0)
			await step("Previous change")
			expect(card()).not.toBeNull()
			fireEvent.keyDown(card() ?? document.body, { key: "Escape" })

			const width = reviewView(editor).layout().frames[0]?.width ?? 0

			fireEvent.keyDown(screen.getByRole("textbox", { name: "review.docx" }), {
				key: "=",
				code: "Equal",
				...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
			})
			await waitFor(() => {
				expect(reviewView(editor).layout().frames[0]?.width).toBeGreaterThan(width)
			})
			expect(card()).toBeNull()
		})

		it("does not show for a change typed", async () => {
			const editor = await openChanges()

			await act(() => editor.execute({ type: "review.track", on: true }))
			selectText(editor, "Page 1", 2)
			act(() => {
				editor.dispatch(editor.state.tr.insertText("typed"))
			})
			await waitFor(() => {
				expect(reviewView(editor).revision(editor.snapshot().review.current ?? "")?.text).toBe("typed")
			})
			expect(card()).toBeNull()
		})

		it("does not show after an edit made before its page was", async () => {
			const editor = await openChanges()

			selectText(editor, "Page 1", 0)
			act(() => {
				void editor.execute({ type: "review.next" })
			})
			expect(editor.snapshot().review.current).not.toBeNull()
			act(() => {
				editor.dispatch(editor.state.tr.insertText("!", 1))
			})
			await scrollPages(20_000)
			await wait(100)
			expect(reviewView(editor).layout().frames.at(-1)?.index).toBe(PAGES - 1)
			expect(card()).toBeNull()
		})
	})

	it("stands above a change low in the view, inside its right edge", async () => {
		const editor = await openEditor(true, docxOf(plainParagraphs(100) + inserted(1, "Text before the change ".repeat(2))))

		await openReview()
		selectText(editor, "number 60", 0)
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(90)
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(256)
		hooks.viewport = 500
		fireEvent.click(await screen.findByRole("button", { name: "Next change" }))
		await wait(50)
		fireEvent.scroll(pagesScroller())
		await wait(100)

		const caret = editor.caret()
		const frame = reviewView(editor)
			.layout()
			.frames.find(candidate => candidate.index === caret?.page)
		const zoom = (frame?.width ?? 0) / (editor.page(caret?.page ?? 0)?.width ?? 1)
		const top = Number.parseFloat(card()?.style.top ?? "")
		const left = Number.parseFloat(card()?.style.left ?? "")

		// Aligned with the caret, it would reach past the edge.
		expect((frame?.left ?? 0) + (caret?.x ?? 0) * zoom + 256).toBeGreaterThan(pagesScroller().scrollLeft + 500)
		expect(left + 256).toBeLessThanOrEqual(pagesScroller().scrollLeft + 500)
		expect(top + 90).toBeLessThanOrEqual((frame?.top ?? 0) + (caret?.top ?? 0))
		expect(top).toBeGreaterThanOrEqual(pagesScroller().scrollTop)
	})

	describe("under the pointer", () => {
		async function openHover(): Promise<{
			readonly move: (over: "change" | "plain") => void
			readonly go: (from: Element, to: Element) => void
		}> {
			const editor = await openEditor(true, docxOf(inserted(5) + paragraph("Plain") + paragraph("Plain")))
			const view = reviewView(editor)

			await waitFor(() => {
				expect(view.layout().revisions).toBe(true)
			})

			// The caret in the change the document starts with: it was not moved there.
			await wait(50)
			expect(card()).toBeNull()

			const frame = view.layout().frames[0]
			const scroller = pagesScroller()
			const pointOver = (text: string): { clientX: number; clientY: number } => {
				let at = -1

				editor.state.doc.descendants((node, pos) => {
					if (at < 0 && node.isText && node.text?.includes(text) === true) at = pos + 2
				})

				const box = editor.geometry.locate(at)
				const zoom = (frame?.width ?? 0) / (editor.page(0)?.width ?? 1)

				return {
					clientX: (frame?.left ?? 0) + (box?.x ?? 0) * zoom,
					clientY: (frame?.top ?? 0) + ((box?.top ?? 0) + (box?.height ?? 0) / 2) * zoom
				}
			}
			const points = { change: pointOver("Inserted"), plain: pointOver("Plain") }

			return {
				move: over => {
					fireEvent.pointerMove(scroller, { pointerType: "mouse", ...points[over] })
				},
				// The events of a pointer going from one element to another, in the browsers' order (React derives its
				// enter and leave from the first).
				go: (from, to) => {
					const tell = (target: Element, type: string, relatedTarget: Element, bubbles: boolean): void => {
						fireEvent(target, new PointerEvent(type, { bubbles, pointerType: "mouse", relatedTarget }))
					}

					tell(from, "pointerout", to, true)
					tell(from, "pointerleave", to, false)
					tell(to, "pointerover", from, true)
					tell(to, "pointerenter", from, false)
				}
			}
		}

		const ribbon = (): HTMLElement => screen.getByRole("tab", { name: "Review" })

		it("does not open once the pointer left the pages, and closes when it leaves them", async () => {
			const pointer = await openHover()

			pointer.move("change")
			await wait(30)
			pointer.go(pagesScroller(), ribbon())
			await wait(500)
			expect(card()).toBeNull()

			pointer.go(ribbon(), pagesScroller())
			pointer.move("change")
			await waitFor(() => {
				expect(card()).not.toBeNull()
			})
			pointer.go(pagesScroller(), ribbon())
			await waitFor(() => {
				expect(card()).toBeNull()
			})
		})

		it("stays open while the pointer is on it, and opens again on the same change after", async () => {
			const pointer = await openHover()

			pointer.move("change")

			const shown = await screen.findByRole("dialog", { name: /^Change by / })

			pointer.go(pagesScroller(), shown)
			await wait(400)
			expect(card()).not.toBeNull()
			pointer.go(shown, pagesScroller())
			expect(card()).toBeNull()
			pointer.move("change")
			await waitFor(() => {
				expect(card()).not.toBeNull()
			})
		})
	})
})

describe("the Review tab", () => {
	it("switches tracking, steps through and resolves changes, and switches the markup", async () => {
		const editor = await openEditor()

		await openReview()

		// The document tracks changes (w:trackRevisions): the switch says so.
		const track = await screen.findByRole("button", { name: "Track changes" })

		expect(editor.snapshot().review.tracking).toBe(true)
		expect(track.getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(track)
		await waitFor(() => {
			expect(editor.snapshot().review.tracking).toBe(false)
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Track changes" }).getAttribute("aria-pressed")).toBe("false")
		})
		fireEvent.click(screen.getByRole("button", { name: "Track changes" }))
		await waitFor(() => {
			expect(editor.snapshot().review.tracking).toBe(true)
		})

		fireEvent.click(screen.getByRole("button", { name: "Next change" }))
		await waitFor(() => {
			expect(editor.snapshot().review.current).not.toBeNull()
		})

		const before = editor.snapshot().review.revisionCount

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Accept" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Accept change" }))
		await waitFor(() => {
			expect(editor.snapshot().review.revisionCount).toBe(before - 1)
		})

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Reject" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Reject all changes" }))
		await waitFor(() => {
			expect(editor.snapshot().review.revisionCount).toBe(0)
		})

		fireEvent.click(screen.getByRole("button", { name: "Markup" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "All markup" }))
		await waitFor(() => {
			expect(editor.view).toBe(0)
		})
	})

	it("filters the markup by kind, and then resolves only the changes shown", async () => {
		const editor = await openEditor()

		await openReview()
		fireEvent.click(screen.getByRole("button", { name: "Markup" }))
		fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Formatting" }))
		await waitFor(() => {
			expect(editor.revisionMarks.formatting).toBe(false)
		})
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Accept" }))
		expect(await screen.findByRole("menuitem", { name: "Accept all changes shown" })).toBeDefined()
	})

	it("accepts the change at the caret from its card", async () => {
		const editor = await openEditor()

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "Next change" }))

		const card = await screen.findByRole("dialog", { name: /^Change by / })
		const before = editor.snapshot().review.revisionCount

		fireEvent.click(within(card).getByRole("button", { name: "Accept" }))
		await waitFor(() => {
			expect(editor.snapshot().review.revisionCount).toBe(before - 1)
		})
	})
})

describe("Compare", () => {
	// A content control keeps its last paragraph: comparing with the same text less that paragraph records nothing.
	const KEPT = docxOf(paragraph("A") + "<w:sdt><w:sdtContent><w:p/></w:sdtContent></w:sdt>" + paragraph("Z"))

	async function compareWith(text: string): Promise<void> {
		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "Compare" }))

		fireEvent.change(await screen.findByLabelText("Revised document"), { target: { files: [new File([text], "revised.txt")] } })
	}

	it("records the differences as tracked changes and closes", async () => {
		const editor = await openEditor(true, KEPT)
		const before = editor.body.session.state.doc

		await compareWith("A\nNew\nZ")
		await waitFor(() => {
			expect(screen.queryByRole("dialog", { name: "Compare documents" })).toBeNull()
		})
		expect(editor.body.session.state.doc).not.toBe(before)
		expect(editor.snapshot().review.revisionCount).toBeGreaterThan(0)
	})

	it("stays open and says so when no difference can be recorded, asking for no name", async () => {
		hooks.settings = { authorName: null, autosave: false, loaded: true }

		const editor = await openEditor(true, KEPT)
		const before = editor.body.session.state.doc

		await compareWith("A\nZ")
		expect(await screen.findByText("This file can't be compared with the document.")).toBeTruthy()
		expect(screen.getByRole("dialog", { name: "Compare documents" })).toBeTruthy()
		expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
		expect(editor.body.session.state.doc).toBe(before)
	})
})
