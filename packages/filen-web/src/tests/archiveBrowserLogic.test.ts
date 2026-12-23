import { describe, expect, it } from "vitest"
import { preview } from "@/locales/en/preview"
import { ENTRY_FLAG, ENTRY_KIND, SKIP_REASONS } from "@/lib/sdk/archiveListing"
import type { ErrorDTO } from "@/lib/sdk/errors"
import type { ListingPhase, ListingSnapshot, ListSummary } from "@/features/archive/lib/listingSession"
import { EMPTY_SELECTION, rowCheck, selectAll, setMany } from "@/features/archive/lib/selection"
import { childRows, dirRef } from "@/features/archive/lib/sortedChildren"
import {
	browserKeyAction,
	canExtractSelection,
	crumbTrail,
	cursorTarget,
	entryRowKind,
	failureLabelKey,
	findRow,
	hasFlag,
	headerCheck,
	holdsSlot,
	marqueeSelection,
	positionIndex,
	rangeSelection,
	readingRowOf,
	readsWholeArchive,
	refsView,
	rowElementId,
	rowFlags,
	rowMenuOf,
	rowMenuSelection,
	rowRange,
	SKIP_LABEL_KEYS,
	splitCrumbs,
	summaryOf,
	type KeyInput
} from "@/features/archive/lib/archiveBrowser.logic"
import { storeOf, TEST_ARCHIVE } from "@/tests/support/archiveEntries"
import { ARCHIVE_ACTIONS } from "@/features/archive/lib/keymap"
import { PREVIEW_ACTIONS } from "@/features/preview/lib/keymap"
import { DRIVE_ACTIONS } from "@/features/drive/lib/keymap"

// The KeyboardEvent.code of a US key, by its key.
const CODES: Readonly<Record<string, string>> = { " ": "Space", "/": "Slash", a: "KeyA", f: "KeyF", s: "KeyS", "[": "BracketLeft" }

function key(name: string, mods: Partial<Omit<KeyInput, "key" | "code">> = {}): KeyInput {
	return { key: name, code: CODES[name] ?? name, shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, ...mods }
}

// The shipped bindings the browser reads, on a Mac or elsewhere: its own and the app's find and select all.
function defaults(mac: boolean): Record<string, string> {
	const combos: Record<string, string> = {}

	for (const def of [...ARCHIVE_ACTIONS, ...PREVIEW_ACTIONS, ...DRIVE_ACTIONS]) {
		const variant = def.platformDefaults?.find(({ on }) => (on.mac === undefined || on.mac === mac) && on.desktop !== true)

		combos[def.id] = variant?.combo ?? def.defaultCombo
	}

	return combos
}

function act(event: KeyInput, hasSelection: boolean, mac = false, combos: Readonly<Record<string, string>> = defaults(mac)) {
	return browserKeyAction(event, hasSelection, combos, mac)
}

function error(kind: string): ErrorDTO {
	return { species: "sdk", kind, label: kind, message: kind }
}

const SUMMARY: ListSummary = {
	format: { type: "zip" },
	password: "notNeeded",
	totals: { entries: 0, dirs: 0, files: 0, bytes: 0, skipped: 0, bytesSkipped: 0 },
	undelivered: 0,
	duplicates: null,
	unaccountedBytes: 0,
	verifying: false,
	verifyWaiting: false,
	verifyError: null
}

describe("browserKeyAction", () => {
	it("moves the cursor on the vertical keys, extending with shift", () => {
		expect(act(key("ArrowDown"), false)).toEqual({ type: "move", move: "down", extend: false })
		expect(act(key("ArrowUp", { shiftKey: true }), false)).toEqual({ type: "move", move: "up", extend: true })
		expect(act(key("Home"), false)).toEqual({ type: "move", move: "home", extend: false })
		expect(act(key("End", { shiftKey: true }), false)).toEqual({ type: "move", move: "end", extend: true })
		expect(act(key("PageDown"), false)).toEqual({ type: "move", move: "pageDown", extend: false })
		expect(act(key("PageUp"), false)).toEqual({ type: "move", move: "pageUp", extend: false })
		expect(act(key("ArrowDown", { ctrlKey: true }), false)).toBeNull()
	})

	it("never takes Left/Right, which page the overlay", () => {
		for (const name of ["ArrowLeft", "ArrowRight"]) {
			expect(act(key(name), true)).toBeNull()
			expect(act(key(name, { shiftKey: true }), true)).toBeNull()
			expect(act(key(name, { altKey: true }), true)).toBeNull()
		}
	})

	it("takes Escape only while something is selected", () => {
		expect(act(key("Escape"), true)).toEqual({ type: "clear" })
		expect(act(key("Escape"), false)).toBeNull()
	})

	it("leaves an archive held in another on Escape with nothing selected, clearing a selection first", () => {
		expect(browserKeyAction(key("Escape"), false, defaults(false), false, true)).toEqual({ type: "leave" })
		expect(browserKeyAction(key("Escape"), true, defaults(false), false, true)).toEqual({ type: "clear" })
	})

	it("opens, toggles, goes up, selects all and focuses the search", () => {
		expect(act(key("Enter"), false)).toEqual({ type: "open" })
		expect(act(key(" "), false)).toEqual({ type: "toggle" })
		expect(act(key("Backspace"), false)).toEqual({ type: "parent" })
		expect(act(key("ArrowUp", { altKey: true }), false)).toEqual({ type: "parent" })
		expect(act(key("a", { metaKey: true }), false, true)).toEqual({ type: "selectAll" })
		expect(act(key("a", { ctrlKey: true }), false, false)).toEqual({ type: "selectAll" })
		expect(act(key("a"), false)).toBeNull()
		expect(act(key("f", { ctrlKey: true }), false, false)).toEqual({ type: "focusSearch" })
		expect(act(key("/"), false)).toEqual({ type: "focusSearch" })
		expect(act(key("Tab"), false)).toBeNull()
	})

	it("opens and goes up with Cmd+Down and Cmd+Up on a Mac, as Finder does", () => {
		expect(act(key("ArrowDown", { metaKey: true }), false, true)).toEqual({ type: "open" })
		expect(act(key("ArrowUp", { metaKey: true }), false, true)).toEqual({ type: "parent" })
		expect(act(key("ArrowDown", { ctrlKey: true }), false, false)).toBeNull()
	})

	it("saves the cursor's file and opens its menu; extracts only once bound", () => {
		expect(act(key("s", { ctrlKey: true }), false)).toEqual({ type: "download" })
		expect(act(key("F10", { shiftKey: true }), false)).toEqual({ type: "openMenu" })
		expect(act(key("e", { ctrlKey: true }), true)).toBeNull()

		const bound = { ...defaults(false), "archive.extractSelected": "mod+e", "archive.extractAll": "mod+shift+e" }

		expect(act({ ...key("e", { ctrlKey: true }), code: "KeyE" }, true, false, bound)).toEqual({ type: "extractSelected" })
		expect(act({ ...key("E", { ctrlKey: true, shiftKey: true }), code: "KeyE" }, true, false, bound)).toEqual({ type: "extractAll" })
	})

	// The app's find and select all act on the archive, on whatever keys the user gave them; a key moved off a default
	// leaves it.
	it("follows the user's bindings, the app's find and select all included", () => {
		const combos = { ...defaults(false), "drive.selectAll": "mod+shift+a", "editor.find": "f3", "archive.parent": "alt+arrowup" }

		expect(act(key("a", { ctrlKey: true }), false, false, combos)).toBeNull()
		expect(act({ ...key("A", { ctrlKey: true, shiftKey: true }), code: "KeyA" }, false, false, combos)).toEqual({ type: "selectAll" })
		expect(act(key("F3"), false, false, combos)).toEqual({ type: "focusSearch" })
		expect(act(key("Backspace"), false, false, combos)).toBeNull()
		expect(act(key("Enter"), false, false, { ...combos, "archive.open": "none" })).toBeNull()
	})

	// Mod is the platform's own: Ctrl+A on a Mac and Cmd+A elsewhere are some other shortcut's.
	it("selects all and finds on the platform's Mod only", () => {
		expect(act(key("a", { ctrlKey: true }), false, true)).toBeNull()
		expect(act(key("a", { metaKey: true }), false, false)).toBeNull()
		expect(act(key("f", { ctrlKey: true }), false, true)).toBeNull()
		expect(act(key("a", { ctrlKey: true, shiftKey: true }), false, false)).toBeNull()
	})

	// A chord with Enter, Space, Backspace or Escape is some shortcut's, never the list's.
	it("takes Enter, Space, Backspace and Escape unmodified only", () => {
		for (const modifier of ["shiftKey", "ctrlKey", "metaKey", "altKey"] as const) {
			expect(act(key("Enter", { [modifier]: true }), false)).toBeNull()
			expect(act(key(" ", { [modifier]: true }), false)).toBeNull()
			expect(act(key("Backspace", { [modifier]: true }), false)).toBeNull()
			expect(act(key("Escape", { [modifier]: true }), true)).toBeNull()
		}

		expect(act(key("ArrowUp", { altKey: true, shiftKey: true }), false)).toBeNull()
	})
})

describe("cursorTarget", () => {
	it("steps, jumps and pages within the list", () => {
		expect(cursorTarget("down", 0, 5, 3)).toBe(1)
		expect(cursorTarget("up", 0, 5, 3)).toBe(0)
		expect(cursorTarget("down", 4, 5, 3)).toBe(4)
		expect(cursorTarget("end", 1, 5, 3)).toBe(4)
		expect(cursorTarget("home", 3, 5, 3)).toBe(0)
		expect(cursorTarget("pageDown", 1, 5, 3)).toBe(4)
		expect(cursorTarget("pageUp", 4, 5, 3)).toBe(1)
		expect(cursorTarget("pageDown", 0, 5, 0)).toBe(1)
	})

	it("has nowhere to go in an empty list", () => {
		expect(cursorTarget("down", 0, 0, 3)).toBeNull()
		expect(cursorTarget("down", -1, 0, 3)).toBeNull()
	})

	// Nothing shows as current on open: the first key places the cursor rather than moving it.
	it("starts on the first row without a cursor, or the last for End", () => {
		expect(cursorTarget("down", -1, 5, 3)).toBe(0)
		expect(cursorTarget("up", -1, 5, 3)).toBe(0)
		expect(cursorTarget("pageDown", -1, 5, 3)).toBe(0)
		expect(cursorTarget("home", -1, 5, 3)).toBe(0)
		expect(cursorTarget("end", -1, 5, 3)).toBe(4)
	})
})

describe("rows and positions", () => {
	const store = storeOf(["b.txt", "a/x.txt", "c.txt"])
	const rows = childRows(store, 0, { key: "name", descending: false })
	const a = store.findDir("a")

	it("finds a row where it was, or again after a merge moved it", () => {
		expect(rows.count).toBe(3)
		expect(rows.at(0)).toBe(dirRef(a))
		expect(findRow(rows, 0, 1)).toBe(1)
		expect(findRow(rows, 0, 2)).toBe(1)
		expect(findRow(rows, 99, 0)).toBeNull()
	})

	it("resolves a position: none before the first move, the nearest once its row is gone", () => {
		expect(positionIndex(rows, null)).toBe(-1)
		expect(positionIndex(rows, { ref: 2, index: 0 })).toBe(2)
		expect(positionIndex(rows, { ref: 99, index: 7 })).toBe(2)
		expect(positionIndex(refsView(new Int32Array(0)), null)).toBe(-1)
	})

	it("takes a range either way round", () => {
		expect(rowRange(rows, 2, 1)).toEqual([0, 2])
		expect(rowRange(rows, 0, 9)).toEqual([dirRef(a), 0, 2])
	})

	it("selects a range alone, the whole directory as its one rule", () => {
		expect(rangeSelection(store, rows, 0, 2, 1).rules).toEqual(
			new Map([
				[0, true],
				[2, true]
			])
		)
		expect(rangeSelection(store, rows, 0, 2, 0)).toEqual(selectAll(store, 0))
		// Search matches are no directory: each row is its own rule.
		expect(rangeSelection(store, rows, null, 0, 2).rules.size).toBe(3)
	})

	it("selects what a marquee covers, alone or added to where the drag started", () => {
		const preset = setMany(store, EMPTY_SELECTION, [dirRef(a)], true)

		expect(marqueeSelection(store, rows, 0, [1, 2], null).rules).toEqual(
			new Map([
				[0, true],
				[2, true]
			])
		)
		expect(marqueeSelection(store, rows, 0, [0, 1, 2], null)).toEqual(selectAll(store, 0))
		expect(marqueeSelection(store, rows, 0, [2], preset).rules).toEqual(
			new Map([
				[dirRef(a), true],
				[2, true]
			])
		)
		// Covering nothing: nothing, or the selection it started from.
		expect(marqueeSelection(store, rows, 0, [], null)).toBe(EMPTY_SELECTION)
		expect(marqueeSelection(store, rows, 0, [], preset)).toBe(preset)
	})

	it("names each row's element after its ref", () => {
		expect(rowElementId("l", dirRef(a))).toBe(`l-d${String(a)}`)
		expect(rowElementId("l", 2)).toBe("l-e2")
	})

	it("tells the row kinds apart", () => {
		const links = storeOf([
			"f",
			{ path: "l", kind: { type: "symlink", target: "f" }, skip: "symlink" },
			{ path: "h", kind: { type: "hardlink", target: "f", targetId: { archive: TEST_ARCHIVE, index: 0 } } },
			{ path: "dev", kind: { type: "device" }, skip: "device" },
			"d/"
		])

		expect(entryRowKind(links, 0)).toBe("file")
		expect(entryRowKind(links, 1)).toBe("link")
		expect(entryRowKind(links, 2)).toBe("file")
		expect(entryRowKind(links, 3)).toBe("other")
		expect(entryRowKind(links, dirRef(links.findDir("d")))).toBe("dir")
	})
})

describe("row context menus", () => {
	const store = storeOf([
		"f",
		"d/x",
		{ path: "l", kind: { type: "symlink", target: "f" } },
		{ path: "dev", kind: { type: "device" }, skip: "device" },
		{ path: "e/dev", kind: { type: "device" }, skip: "device" }
	])
	const d = store.findDir("d")
	const e = store.findDir("e")
	const sole = (ref: number) => setMany(store, EMPTY_SELECTION, [ref], true)

	it("takes a row outside the selection as the selection, and keeps one inside it", () => {
		expect(rowMenuSelection(store, sole(0), 2).rules).toEqual(new Map([[2, true]]))
		expect(rowMenuSelection(store, selectAll(store, 0), 2)).toEqual(selectAll(store, 0))
		// A row that can't be selected leaves nothing selected.
		expect(rowMenuSelection(store, sole(0), 3)).toBe(EMPTY_SELECTION)
	})

	it("offers a file its own items, a directory Open, anything else selectable the selection's Extract", () => {
		expect(rowMenuOf(store, sole(0), 0, 0)).toEqual({ type: "entry", slot: 0 })
		expect(rowMenuOf(store, sole(dirRef(d)), dirRef(d), 0)).toEqual({ type: "dir", dir: d, extract: true })
		expect(rowMenuOf(store, sole(2), 2, 0)).toEqual({ type: "selection" })
	})

	it("offers the selection's Extract on a row among several selected", () => {
		expect(rowMenuOf(store, selectAll(store, 0), 0, 0)).toEqual({ type: "selection" })
		expect(rowMenuOf(store, setMany(store, EMPTY_SELECTION, [0, 2], true), 0, 0)).toEqual({ type: "selection" })
	})

	it("offers Open on a directory holding all that is selected, however it was picked", () => {
		const docs = storeOf(["docs/a.pdf", "docs/b.pdf", "docs/sub/c.pdf", "f"])
		const row = dirRef(docs.findDir("docs"))
		const pieces = setMany(docs, EMPTY_SELECTION, [0, 1, 2], true)
		const open = { type: "dir", dir: docs.findDir("docs"), extract: true }

		expect(rowMenuSelection(docs, pieces, row)).toBe(pieces)
		expect(rowMenuOf(docs, pieces, row, 0)).toEqual(open)
		expect(rowMenuOf(docs, setMany(docs, pieces, [3], true), row, 0)).toEqual({ type: "selection" })
		expect(rowMenuOf(docs, pieces, dirRef(docs.findDir("docs/sub")), 0)).toEqual({ type: "selection" })
	})

	it("offers a row its own items once it is all that is left of a selected directory", () => {
		const owned = storeOf(["d/", "d/x", "d/sub/y"])
		const d = owned.findDir("d")
		const sub = owned.findDir("d/sub")
		const all = selectAll(owned, d)

		expect(rowMenuOf(owned, setMany(owned, all, [1], false), dirRef(sub), d)).toEqual({ type: "dir", dir: sub, extract: true })
		expect(rowMenuOf(owned, setMany(owned, all, [dirRef(sub)], false), 1, d)).toEqual({ type: "entry", slot: 1 })
	})

	// The directory's own entry comes with it, but is no row that can be picked besides.
	it("offers the only row of a directory its own items after select all", () => {
		const nested = storeOf(["d/", "d/e/x", "d/e/y"])
		const e = nested.findDir("d/e")
		const single = storeOf(["d/", "d/x"])
		const two = storeOf(["d/", "d/e/x", "d/y"])

		const allOf = (listed: typeof nested, ref: number) => {
			const shown = listed.findDir("d")

			return rowMenuOf(listed, selectAll(listed, shown), ref, shown)
		}

		expect(allOf(nested, dirRef(e))).toEqual({ type: "dir", dir: e, extract: true })
		expect(allOf(single, 1)).toEqual({ type: "entry", slot: 1 })
		expect(allOf(two, 2)).toEqual({ type: "selection" })
	})

	// Searched for "doc", both are rows.
	it("offers the selection's Extract on a match selected along with its directory", () => {
		const docs = storeOf(["docs/", "docs/docx.txt"])
		const both = setMany(docs, EMPTY_SELECTION, [dirRef(docs.findDir("docs")), 1], true)

		expect(rowMenuOf(docs, both, 1, null)).toEqual({ type: "selection" })
		expect(rowMenuOf(docs, both, dirRef(docs.findDir("docs")), null)).toEqual({ type: "dir", dir: docs.findDir("docs"), extract: true })
	})

	it("opens a directory holding nothing to extract but extracts nothing, and offers nothing on an entry it can't select", () => {
		expect(rowMenuOf(store, EMPTY_SELECTION, dirRef(e), 0)).toEqual({ type: "dir", dir: e, extract: false })
		expect(rowMenuOf(store, EMPTY_SELECTION, 3, 0)).toBeNull()
	})
})

describe("rowFlags", () => {
	it("flags a directory only implied by its paths when its own name has a character the SDK flags", () => {
		const store = storeOf(["Invoice\u202Efdp.exe/readme.txt", "plain/a.txt", "zero\u200Bwidth/", "zero\u200Bwidth/b.txt"])
		const flagged = (path: string): boolean => hasFlag(rowFlags(store, dirRef(store.findDir(path))), ENTRY_FLAG.misleading)

		expect(store.dirEntrySlot(store.findDir("Invoice\u202Efdp.exe"))).toBe(-1)
		expect(flagged("Invoice\u202Efdp.exe")).toBe(true)
		expect(flagged("plain")).toBe(false)
		// A directory with its own entry has the entry's flags, as the SDK set them.
		expect(flagged("zero\u200Bwidth")).toBe(false)
	})
})

describe("headerCheck", () => {
	const store = storeOf(["a/x.txt", "a/y.txt", "b.txt", { path: "c.lnk", skip: "symlink" }])
	const snapshot: ListingSnapshot = { phase: { type: "done", summary: SUMMARY }, store, version: 0, info: null }
	const a = store.findDir("a")

	it("is on for the whole directory, mixed for part of it", () => {
		expect(headerCheck(snapshot, EMPTY_SELECTION, 0, null)).toBe("off")
		expect(headerCheck(snapshot, selectAll(store, 0), 0, null)).toBe("on")
		expect(headerCheck(snapshot, setMany(store, selectAll(store, 0), [2], false), 0, null)).toBe("mixed")
		expect(headerCheck(snapshot, setMany(store, EMPTY_SELECTION, [dirRef(a)], true), 0, null)).toBe("mixed")
	})

	it("is on once every row is, however they were selected, and off once none is", () => {
		const every = setMany(store, EMPTY_SELECTION, [dirRef(a), 2], true)
		const none = setMany(store, selectAll(store, 0), [dirRef(a), 2], false)

		expect(headerCheck(snapshot, every, 0, null)).toBe("on")
		expect(headerCheck(snapshot, none, 0, null)).toBe("off")
	})

	// Its rows' rules don't take in the directory's own entry; its own rule does.
	it("leaves the shown directory's own entry out of what its rows hold", () => {
		const owned = storeOf(["d/", "d/x.txt", "d/y.txt", "d/e/z.txt"])
		const shown: ListingSnapshot = { ...snapshot, store: owned }
		const d = owned.findDir("d")
		const rows = [dirRef(owned.findDir("d/e")), 1, 2]
		const all = selectAll(owned, d)

		expect(headerCheck(shown, all, d, null)).toBe("on")
		expect(headerCheck(shown, setMany(owned, EMPTY_SELECTION, rows, true), d, null)).toBe("on")
		expect(headerCheck(shown, setMany(owned, EMPTY_SELECTION, rows.slice(1), true), d, null)).toBe("mixed")
		expect(headerCheck(shown, setMany(owned, all, [1], false), d, null)).toBe("mixed")
		expect(headerCheck(shown, setMany(owned, all, rows, false), d, null)).toBe("off")
	})

	it("agrees with a directory's row whose contents were selected in a search", () => {
		const nested = storeOf(["p/a.jpg", "p/b.jpg"])
		const shown: ListingSnapshot = { ...snapshot, store: nested }
		const p = dirRef(nested.findDir("p"))
		const every = setMany(nested, EMPTY_SELECTION, [0, 1], true)
		const none = setMany(nested, selectAll(nested, 0), [0, 1], false)

		expect([headerCheck(shown, every, 0, null), rowCheck(nested, every, p)]).toEqual(["on", "on"])
		expect([headerCheck(shown, none, 0, null), rowCheck(nested, none, p)]).toEqual(["off", "off"])
	})

	it("counts no own entry an extract would skip", () => {
		const skipped = storeOf([{ path: "d/", skip: "pathTooLong" }, "d/x.txt", "d/y.txt"])
		const shown: ListingSnapshot = { ...snapshot, store: skipped }
		const d = skipped.findDir("d")

		expect(headerCheck(shown, setMany(skipped, EMPTY_SELECTION, [1, 2], true), d, null)).toBe("on")
		expect(headerCheck(shown, setMany(skipped, EMPTY_SELECTION, [1], true), d, null)).toBe("mixed")
		expect(headerCheck(shown, setMany(skipped, selectAll(skipped, d), [1, 2], false), d, null)).toBe("off")
	})

	it("is on for a directory holding only its own entry once that is selected", () => {
		const bare = storeOf(["d/"])
		const d = bare.findDir("d")

		expect(headerCheck({ ...snapshot, store: bare }, selectAll(bare, d), d, null)).toBe("on")
	})

	it("is on in search mode once every match is", () => {
		const refs = new Int32Array([0, 1])

		expect(headerCheck(snapshot, setMany(store, EMPTY_SELECTION, [0, 1], true), 0, refs)).toBe("on")
		expect(headerCheck(snapshot, setMany(store, EMPTY_SELECTION, [0], true), 0, refs)).toBe("mixed")
	})

	it("counts a match its directory's rule takes in, and skips one that can't be selected", () => {
		const refs = new Int32Array([0, 1, 3])
		const viaDir = setMany(store, EMPTY_SELECTION, [dirRef(a)], true)

		expect(headerCheck(snapshot, viaDir, 0, refs)).toBe("on")
		expect(headerCheck(snapshot, setMany(store, viaDir, [1], false), 0, refs)).toBe("mixed")
	})

	it("is off in search mode when no match is in, whatever else is", () => {
		expect(headerCheck(snapshot, setMany(store, EMPTY_SELECTION, [2], true), 0, new Int32Array([0, 1]))).toBe("off")
	})

	it("is mixed for a matched directory partly in", () => {
		const partly = setMany(store, EMPTY_SELECTION, [0], true)

		expect(headerCheck(snapshot, partly, 0, new Int32Array([dirRef(a)]))).toBe("mixed")
	})
})

describe("breadcrumbs", () => {
	const store = storeOf(["a/b/c/d/e.txt"])
	const d = store.findDir("a/b/c/d")

	it("runs from the root's child down, the upper levels folded", () => {
		const trail = crumbTrail(store, d)

		expect(trail.map(id => store.dirName(id))).toEqual(["a", "b", "c", "d"])
		expect(crumbTrail(store, 0)).toEqual([])

		const { hidden, shown } = splitCrumbs(trail, 2)

		expect(hidden.map(id => store.dirName(id))).toEqual(["a", "b"])
		expect(shown.map(id => store.dirName(id))).toEqual(["c", "d"])
		expect(splitCrumbs([1], 2)).toEqual({ hidden: [], shown: [1] })
	})
})

describe("phases", () => {
	const done: ListingPhase = { type: "done", summary: SUMMARY }
	const reading: ListingPhase = {
		type: "reading",
		bytesRead: 1,
		archiveBytes: 2,
		entries: 3,
		bytesPerSecond: null,
		etaMs: null,
		member: null
	}

	it("lets a selection be extracted from what a finished, stopped or failed listing holds", () => {
		expect(canExtractSelection(done, 0)).toBe(true)
		expect(canExtractSelection({ type: "stopped", summary: SUMMARY }, 1)).toBe(true)
		expect(canExtractSelection({ type: "stopped", summary: SUMMARY }, 0)).toBe(false)
		expect(canExtractSelection({ type: "failed", error: error("ArchiveCorrupt"), summary: SUMMARY }, 4)).toBe(true)
		expect(canExtractSelection(reading, 4)).toBe(false)
		expect(canExtractSelection({ type: "gate", format: null }, 0)).toBe(false)
	})

	it("knows which phases hold the archive slot", () => {
		expect(holdsSlot(reading)).toBe(true)
		expect(holdsSlot({ type: "waiting" })).toBe(true)
		expect(holdsSlot({ type: "starting" })).toBe(true)
		expect(holdsSlot(done)).toBe(false)
		expect(holdsSlot({ type: "gate", format: null })).toBe(false)
	})

	it("reads a summary off the settled phases only", () => {
		expect(summaryOf(done)).toBe(SUMMARY)
		expect(summaryOf(reading)).toBeNull()
	})

	it("shows the member being read with its directory only where that is not the one shown", () => {
		const store = storeOf(["docs/a.txt", "top.txt"])
		const docs = store.findDir("docs")
		const at = (parentPath: string): ListingPhase => ({
			...reading,
			member: { index: 9, name: "x", parentPath, kind: ENTRY_KIND.symlink }
		})

		expect(readingRowOf(store, reading, 0, false)).toBeNull()
		expect(readingRowOf(store, done, 0, false)).toBeNull()
		expect(readingRowOf(store, at("docs"), docs, false)).toEqual({ name: "x", kind: "link", parentPath: null })
		// Any spelling of the directory is the one shown.
		expect(readingRowOf(store, at("DOCS"), docs, false)?.parentPath).toBeNull()
		expect(readingRowOf(store, at("docs"), 0, false)?.parentPath).toBe("docs")
		expect(readingRowOf(store, at(""), docs, false)?.parentPath).toBe("/")
		expect(readingRowOf(store, at(""), 0, false)?.parentPath).toBeNull()
		// Search names every match's directory but the root.
		expect(readingRowOf(store, at("docs"), docs, true)?.parentPath).toBe("docs")
		expect(readingRowOf(store, at(""), docs, true)?.parentPath).toBeNull()
		// A directory not listed yet.
		expect(readingRowOf(store, at("new/deep"), 0, false)?.parentPath).toBe("new/deep")
	})

	it("shows a byte bar only where the listing reads the whole archive", () => {
		expect(readsWholeArchive({ type: "zip" })).toBe(false)
		expect(readsWholeArchive({ type: "sevenZ" })).toBe(false)
		expect(readsWholeArchive({ type: "tar", codec: undefined })).toBe(true)
		expect(readsWholeArchive({ type: "rar", version: "rar50Plus" })).toBe(true)
		expect(readsWholeArchive(null)).toBe(true)
	})
})

describe("labels", () => {
	it("labels every skip reason from the catalog", () => {
		for (const reason of SKIP_REASONS) {
			expect(preview[SKIP_LABEL_KEYS[reason]]).toBeTruthy()
		}
	})

	it("heads a failure by its kind, else leaves it to the error's own label", () => {
		expect(failureLabelKey(error("ArchiveCorrupt"))).toBe("previewArchiveFailedCorrupt")
		expect(failureLabelKey(error("ArchiveUnsupported"))).toBe("previewArchiveFailedUnsupported")
		expect(failureLabelKey(error("ArchiveTooLarge"))).toBe("previewArchiveFailedTooLarge")
		expect(failureLabelKey(error("ArchiveWorkerDied"))).toBeNull()
		expect(failureLabelKey(error("Network"))).toBeNull()
	})
})
