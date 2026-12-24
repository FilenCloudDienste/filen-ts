import type { OvbaProject } from "./modules"

// VBA stomping. Office runs a module's cached p-code (its PerformanceCache)
// instead of its source when the project's _VBA_PROJECT version matches the host, so a stomped file shows a reviewer
// harmless (or no) source while Office runs something else. We run the source only; this flags modules whose
// p-code may not be that source, and the UI shows the warning next to the signature state, never instead of it.
//
// The check reads the p-code's line table and the text VBA copies into p-code, without disassembling it (opcode
// numbers differ per VBA version; the facts below hold on every module of the corpus: 2132 with a runnable cache,
// VBA 6 and 7, 32- and 64-bit, Windows and Mac). A module is flagged when any of these fails:
// 1. Shape: VBA compiles each logical source line (physical lines joined by " _" continuations; hidden `Attribute`
//    lines left out) to one p-code line; a line with any code or comment gets p-code, a blank line none. The line
//    count and the blank/non-blank pattern must match.
// 2. Comment lines: a line holding only a comment compiles to a single record that carries its text, `'` as
//    [opcode][indent column][u16 length][text][pad to even] and `Rem` as [opcode][u16 length][text][pad], after
//    one [opcode][u16 size][size bytes] record when the comment is continued. The record must fill the line's
//    p-code and hold the comment's text. A "p-code kept but no procedure in the source" rule would flag clean files
//    (64 clean corpus modules have p-code and no procedure: declarations only); this one does not, while a source
//    blanked to comments fails on every line that held code.
// 3. Code lines: every string literal of the line, and its trailing comment (after `'`, or after `Rem` at a
//    statement's start: past a ":", a leading line number, or a `Then` or `Else` keyword), appears in its p-code
//    as [u16 length][text] (23,000 comment lines, 16,000 literals and 4,000 trailing comments in the corpus), and
//    the line's p-code is at most 4 bytes per source character plus 16 (the corpus maximum is 3 bytes per
//    character). Blank runs between tokens count as one character; blanks inside a literal or comment, which
//    p-code keeps byte for byte, count each (a run there counts its blanks only, not one more for the run). A
//    bracketed name (`['My Sheet'!A1]`) compiles to an identifier, so a quote inside it opens no text. A
//    replacement that changes a literal or comment, or shrinks a long line, fails.
// 4. A table with no line has at most EMPTY_TABLE_TRAILER_MAX bytes after it (corpus maximum 400).
//
// No identifier-set check: the project-wide identifier table of _VBA_PROJECT holds identifiers of deleted code
// (recorded macros, renamed variables) and control, host and conditional compilation names, so it holds names the
// source lacks in most clean corpus files, and telling which module uses which identifier needs a per-version
// p-code disassembler. Limitation: a replacement of the same line shape whose lines keep every literal and comment,
// and stay within the length bound, is not detected. Only the source is ever run here, so such a module runs as
// shown; only Office would run the differing p-code.
//
// Text is compared byte for byte up to its first non-ASCII character or continuation; past that only the length is
// bounded (the project codepage writes 1 to 3 bytes per character). Fails toward the warning: a non-empty
// PerformanceCache of a version Office may run whose line table cannot be read (a bad pointer, magic or bound), or
// whose checks exceed a work budget linear in the input, is flagged. Never throws on any bytes.

// _VBA_PROJECT versions whose cache no current Office runs: 0xFFFF is what [MS-OVBA] writers put there to make
// Office recompile from source, and versions below 0x6B are VBA 5 and earlier (Office 97/98, Mac Office 2001/X),
// which no VBA 6 or 7 host matches, so the source is compiled instead.
export const OVBA_NO_CACHE_VERSION = 0xffff
export const OVBA_FIRST_RUNNABLE_CACHE_VERSION = 0x6b

// The PerformanceCache layout of VBA 6 and 7: a 32-bit pointer at 0x19, 0x3C bytes past which the line table
// starts with magic 0xCAFE, a 16-bit word, the 16-bit line count and one 12-byte entry per line (4 bytes, the
// 16-bit p-code length, 2 bytes, the 32-bit p-code offset); the p-code follows 10 bytes after the entries.
const DIRECTORY_POINTER = 0x19
const DIRECTORY_SKIP = 0x3c
const LINE_TABLE_MAGIC = 0xcafe
const LINE_TABLE_HEADER = 6
const LINE_ENTRY_BYTES = 12
const LINE_ENTRY_LENGTH = 4
const LINE_ENTRY_OFFSET = 8
const PCODE_GAP = 10

// Where a comment-only line's record keeps its indent column and text length (`'`), or its text length (`Rem`).
const COMMENT_COLUMN = 2
const COMMENT_LENGTH = 4
const REM_LENGTH = 2
// A code line's p-code is at most this many bytes per source character (blank runs between tokens count as one,
// blanks inside a literal or comment each) plus the slack.
const PCODE_PER_CHARACTER = 4
const PCODE_SLACK = 16
// Bytes a line table without lines may have after it.
const EMPTY_TABLE_TRAILER_MAX = 2048
// The text searches of one table may read this many characters and positions per byte of cache and source, plus
// the base; clean corpus modules need at most 1.2 per byte.
const BUDGET_PER_BYTE = 4
const BUDGET_BASE = 65_536

const QUOTE = 0x22
const APOSTROPHE = 0x27
const COLON = 0x3a
const LEFT_BRACKET = 0x5b
const RIGHT_BRACKET = 0x5d
const UNDERSCORE = 0x5f

interface LineTable {
	readonly view: DataView
	readonly little: boolean
	readonly entries: number
	readonly count: number
	// Where the p-code starts, and where the last line's p-code ends (the p-code start without lines).
	readonly pcode: number
	readonly end: number
}

// State of one table's check, reused for every text: the remaining work budget and the shape of the text measured
// last (its blanks, the blank runs among them that a line's length already counts as one character, its ASCII and
// wider characters, whether it spans a continuation, and where its byte-exact prefix ends).
interface Scan {
	budget: number
	blanks: number
	runs: number
	ascii: number
	wide: number
	joined: boolean
	exactTo: number
}

// The line table read in one byte order, or undefined when the bytes are not one: the pointer, the table and every
// line's p-code must lie inside the cache.
function readLineTable(cache: Uint8Array, little: boolean): LineTable | undefined {
	const view = new DataView(cache.buffer, cache.byteOffset, cache.byteLength)

	if (cache.length < DIRECTORY_POINTER + 4) {
		return undefined
	}

	const start = view.getUint32(DIRECTORY_POINTER, little) + DIRECTORY_SKIP

	if (start + LINE_TABLE_HEADER > cache.length || view.getUint16(start, little) !== LINE_TABLE_MAGIC) {
		return undefined
	}

	const count = view.getUint16(start + 4, little)
	const entries = start + LINE_TABLE_HEADER
	const pcodeStart = entries + count * LINE_ENTRY_BYTES + PCODE_GAP

	if (pcodeStart > cache.length) {
		return undefined
	}

	let end = pcodeStart

	for (let line = 0; line < count; line++) {
		const entry = entries + line * LINE_ENTRY_BYTES
		const length = view.getUint16(entry + LINE_ENTRY_LENGTH, little)

		if (length > 0) {
			const lineEnd = pcodeStart + view.getUint32(entry + LINE_ENTRY_OFFSET, little) + length

			if (lineEnd > cache.length) {
				return undefined
			}

			end = Math.max(end, lineEnd)
		}
	}

	return { view, little, entries, count, pcode: pcodeStart, end }
}

function lineHasPcode(table: LineTable, line: number): boolean {
	return table.view.getUint16(table.entries + line * LINE_ENTRY_BYTES + LINE_ENTRY_LENGTH, table.little) > 0
}

function isBlank(code: number): boolean {
	return code === 0x20 || code === 0x09
}

function isBreak(code: number): boolean {
	return code === 0x0d || code === 0x0a
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39
}

// Whether `keyword` (lower case ASCII letters) starts at `at`, in any case, followed by a blank or, unless
// `blankAfter`, by a line break or the end of the source.
function keywordAt(source: string, at: number, keyword: string, blankAfter: boolean): boolean {
	if (at + keyword.length > source.length) {
		return false
	}

	for (let index = 0; index < keyword.length; index++) {
		// Setting bit 0x20 lower-cases an ASCII letter and maps no other character onto one.
		if ((source.charCodeAt(at + index) | 0x20) !== keyword.charCodeAt(index)) {
			return false
		}
	}

	const next = at + keyword.length

	if (next === source.length) {
		return !blankAfter
	}

	const code = source.charCodeAt(next)

	return isBlank(code) || (!blankAfter && isBreak(code))
}

// Whether the physical line at `start` opens with the `Attribute` keyword: a line VBA hides and never compiles.
// splitAttributes (modules.ts) removes the ones of the exact form it knows; forms it keeps (`Attribute
// Proc.VB_ProcData.VB_Invoke_Func = ...`) are just as hidden in Office.
function isAttributeLine(source: string, start: number): boolean {
	let at = start

	while (at < source.length && isBlank(source.charCodeAt(at))) {
		at++
	}

	return keywordAt(source, at, "attribute", true)
}

// Whether the blank run at `at` is the " _" of a continuation: blanks, "_", blanks, then a line break before `to`.
function joinFollows(source: string, at: number, to: number): boolean {
	let next = at

	while (next < to && isBlank(source.charCodeAt(next))) {
		next++
	}

	if (next >= to || source.charCodeAt(next) !== UNDERSCORE) {
		return false
	}

	next++

	while (next < to && isBlank(source.charCodeAt(next))) {
		next++
	}

	return next < to && isBreak(source.charCodeAt(next))
}

// Measures the text [from, to) into `scan`: a comment's, or a string literal's when `quoted` (a doubled quote is
// one character). The byte-exact prefix ends at the first character above ASCII or the first continuation. The
// character before `from` is never blank (a quote, `'` or the `m` of `Rem`), so a blank run is counted in `runs`
// when a non-blank character follows it: the next one in the text, or the closing quote at `to`.
function measure(source: string, from: number, to: number, quoted: boolean, scan: Scan): void {
	scan.blanks = 0
	scan.runs = 0
	scan.ascii = 0
	scan.wide = 0
	scan.joined = false
	scan.exactTo = to
	scan.budget -= to - from

	// Whether the characters since the last non-blank one hold a blank.
	let run = false

	for (let at = from; at < to; at++) {
		const code = source.charCodeAt(at)

		if (isBreak(code)) {
			scan.joined = true

			continue
		}

		if (isBlank(code)) {
			scan.blanks++
			run = true
		} else if (run) {
			scan.runs++
			run = false
		}

		if (
			scan.exactTo === to &&
			!quoted &&
			isBlank(code) &&
			(at === from || !isBlank(source.charCodeAt(at - 1))) &&
			joinFollows(source, at, to)
		) {
			scan.exactTo = at
		}

		if (code > 0x7f) {
			if (scan.exactTo === to) {
				scan.exactTo = at
			}

			scan.wide++

			continue
		}

		if (quoted && code === QUOTE) {
			at++
		}

		scan.ascii++
	}

	if (run && to < source.length && !isBlank(source.charCodeAt(to)) && !isBreak(source.charCodeAt(to))) {
		scan.runs++
	}
}

// Whether the line p-code [pcode, pcode + size) has, at `at`, a [u16 length][text] record of the text measured
// last (starting at `from`), filling the p-code to its end (padded to even) when `fills`.
function recordAt(
	source: string,
	from: number,
	quoted: boolean,
	scan: Scan,
	table: LineTable,
	pcode: number,
	size: number,
	at: number,
	fills: boolean
): boolean {
	if (at + 2 > size) {
		return false
	}

	const length = table.view.getUint16(pcode + at, table.little)
	const text = at + 2

	if (text + length > size || (fills && text + length + (length & 1) !== size)) {
		return false
	}

	// A continuation drops its " _" and line break from the text; otherwise every character is at least a byte.
	if (length < (scan.joined ? 0 : scan.ascii + scan.wide) || length > scan.ascii + 3 * scan.wide) {
		return false
	}

	let byte = 0
	let matches = true

	for (let index = from; index < scan.exactTo; index++) {
		const code = source.charCodeAt(index)

		if (byte >= length || table.view.getUint8(pcode + text + byte) !== code) {
			matches = false

			break
		}

		if (quoted && code === QUOTE) {
			index++
		}

		byte++
	}

	// Compared bytes count against the budget whether or not they match.
	scan.budget -= byte

	return matches
}

// Whether the text [from, to) appears anywhere in the line p-code as a [u16 length][text] record.
function textFound(
	source: string,
	from: number,
	to: number,
	quoted: boolean,
	scan: Scan,
	table: LineTable,
	pcode: number,
	size: number
): boolean {
	measure(source, from, to, quoted, scan)

	for (let at = 0; at + 2 <= size && scan.budget >= 0; at++) {
		scan.budget--

		if (recordAt(source, from, quoted, scan, table, pcode, size, at, false)) {
			return scan.budget >= 0
		}
	}

	return false
}

// Whether the comment-only logical line [first, end) (`first` at its `'` or `Rem`, `start` where its physical line
// starts) is the single comment record that fills its p-code.
function commentLineMatches(
	source: string,
	start: number,
	first: number,
	end: number,
	continued: boolean,
	scan: Scan,
	table: LineTable,
	pcode: number,
	size: number
): boolean {
	let record = 0

	if (continued) {
		if (size < 4) {
			return false
		}

		record = 4 + table.view.getUint16(pcode + 2, table.little)
	}

	if (source.charCodeAt(first) === APOSTROPHE) {
		if (record + COMMENT_LENGTH + 2 > size) {
			return false
		}

		// The indent column counts spaces; how VBA counts tabs is unknown, so an indent with a tab is not compared.
		let spaces = true

		for (let at = start; at < first && spaces; at++) {
			spaces = source.charCodeAt(at) === 0x20
		}

		if (spaces && table.view.getUint16(pcode + record + COMMENT_COLUMN, table.little) !== first - start) {
			return false
		}

		measure(source, first + 1, end, false, scan)

		return recordAt(source, first + 1, false, scan, table, pcode, size, record + COMMENT_LENGTH, true)
	}

	measure(source, first + 3, end, false, scan)

	return recordAt(source, first + 3, false, scan, table, pcode, size, record + REM_LENGTH, true)
}

// The closing "]" of the bracketed name at `open`, or -1 when a line break, another "[" or `end` comes first (as
// lexer.ts reads it), so scans never overlap and a run of "[" stays linear.
function bracketEnd(source: string, open: number, end: number): number {
	for (let at = open + 1; at < end; at++) {
		const code = source.charCodeAt(at)

		if (code === RIGHT_BRACKET) {
			return at
		}

		if (code === LEFT_BRACKET || isBreak(code)) {
			return -1
		}
	}

	return -1
}

// Whether the line p-code of `size` bytes is within the bound of a code line of `length` characters.
function withinBound(size: number, length: number): boolean {
	return size <= PCODE_PER_CHARACTER * length + PCODE_SLACK
}

// Whether every string literal and the trailing comment of the code line [first, end) appear in its p-code, and the
// p-code is within the bound of the line's `length` (blank runs as one) plus the blanks inside its literals and
// comment.
function codeLineMatches(
	source: string,
	first: number,
	end: number,
	length: number,
	scan: Scan,
	table: LineTable,
	pcode: number,
	size: number
): boolean {
	let blanks = 0
	// Whether `Rem` here would start a comment: at a statement's start, after ":", a leading line number, or a `Then`
	// or `Else` keyword (a single-line If).
	let statement = false
	let at = first

	while (at < end && isDigit(source.charCodeAt(at))) {
		at++
	}

	if (at > first && at < end && isBlank(source.charCodeAt(at))) {
		statement = true
	} else {
		at = first
	}

	for (; at < end; at++) {
		const code = source.charCodeAt(at)

		if (code === LEFT_BRACKET) {
			const close = bracketEnd(source, at, end)

			if (close !== -1) {
				at = close
				statement = false

				continue
			}
		}

		if (code === QUOTE) {
			// A literal ends at its closing quote; one left open ends at the line break.
			let close = at + 1

			while (close < end) {
				const next = source.charCodeAt(close)

				if (isBreak(next)) {
					break
				}

				if (next === QUOTE) {
					if (source.charCodeAt(close + 1) !== QUOTE) {
						break
					}

					close++
				}

				close++
			}

			if (!textFound(source, at + 1, close, true, scan, table, pcode, size)) {
				return false
			}

			blanks += scan.blanks - scan.runs
			at = close
			statement = false

			continue
		}

		if (code === APOSTROPHE) {
			return (
				textFound(source, at + 1, end, false, scan, table, pcode, size) &&
				withinBound(size, length + blanks + scan.blanks - scan.runs)
			)
		}

		if (statement && keywordAt(source, at, "rem", false)) {
			return (
				textFound(source, at + 3, end, false, scan, table, pcode, size) &&
				withinBound(size, length + blanks + scan.blanks - scan.runs)
			)
		}

		if (isBlank(code) || isBreak(code)) {
			continue
		}

		// `Then` and `Else` as whole words: after a blank, ":" or the line's start, and before a blank or the end.
		const word = at === first || isBlank(source.charCodeAt(at - 1)) || source.charCodeAt(at - 1) === COLON

		if (word && (keywordAt(source, at, "then", false) || keywordAt(source, at, "else", false))) {
			statement = true
			at += 3

			continue
		}

		statement = code === COLON
	}

	return withinBound(size, length + blanks)
}

// Whether the logical line [start, end) matches line `line` of the table, which has p-code: `length` counts its
// non-blank characters and blank runs between them.
function lineMatches(
	source: string,
	start: number,
	end: number,
	continued: boolean,
	length: number,
	scan: Scan,
	table: LineTable,
	line: number
): boolean {
	const entry = table.entries + line * LINE_ENTRY_BYTES
	const size = table.view.getUint16(entry + LINE_ENTRY_LENGTH, table.little)
	const pcode = table.pcode + table.view.getUint32(entry + LINE_ENTRY_OFFSET, table.little)
	let first = start

	while (first < end && isBlank(source.charCodeAt(first))) {
		first++
	}

	if (source.charCodeAt(first) === APOSTROPHE || keywordAt(source, first, "rem", false)) {
		return commentLineMatches(source, start, first, end, continued, scan, table, pcode, size)
	}

	return codeLineMatches(source, first, end, length, scan, table, pcode, size)
}

// Whether the source's logical lines match the table: the same count, p-code exactly on the non-blank ones, and
// each line's text in its p-code. Each character is read a bounded number of times (the text searches within the
// budget), nothing is allocated per line.
function sourceMatches(source: string, table: LineTable, scan: Scan): boolean {
	if (table.count === 0 && table.view.byteLength - table.end > EMPTY_TABLE_TRAILER_MAX) {
		return false
	}

	let line = 0
	let at = 0

	while (at < source.length) {
		const start = at
		const attribute = isAttributeLine(source, start)
		// Whether the logical line has a non-blank character, spans a continuation, and its normalized length.
		let code = false
		let continued = false
		let length = 0
		let gap = false
		let end: number

		for (;;) {
			const physical = at
			let lastSolid = -1
			let solidBeforeLast = false

			while (at < source.length && !isBreak(source.charCodeAt(at))) {
				if (isBlank(source.charCodeAt(at))) {
					gap = true
				} else {
					length += gap && length > 0 ? 2 : 1
					gap = false
					solidBeforeLast = lastSolid >= 0
					lastSolid = at
				}

				at++
			}

			end = at

			if (at < source.length) {
				at += source.charCodeAt(at) === 0x0d && source.charCodeAt(at + 1) === 0x0a ? 2 : 1
			}

			// A continuation: "_" as the last non-blank character, alone or after a blank (as modules.ts reads it).
			const continues =
				lastSolid >= 0 &&
				source.charCodeAt(lastSolid) === UNDERSCORE &&
				(lastSolid === physical || isBlank(source.charCodeAt(lastSolid - 1)))

			if (lastSolid >= 0 && (!continues || solidBeforeLast)) {
				code = true
			}

			if (!continues || at >= source.length) {
				break
			}

			continued = true
			gap = true
		}

		if (attribute) {
			continue
		}

		if (line >= table.count || lineHasPcode(table, line) !== code) {
			return false
		}

		if (code && !lineMatches(source, start, end, continued, length, scan, table, line)) {
			return false
		}

		line++
	}

	return line === table.count && scan.budget >= 0
}

// Whether a module's p-code may not be its source. `version` is the _VBA_PROJECT version.
export function isModuleStomped(performanceCache: Uint8Array, source: string, version: number): boolean {
	if (performanceCache.length === 0 || version === OVBA_NO_CACHE_VERSION || version < OVBA_FIRST_RUNNABLE_CACHE_VERSION) {
		return false
	}

	// Both byte orders are tried (Office on PowerPC Macs wrote big-endian caches); every reading that is a line table
	// must match, and a cache that is no line table in either order is flagged.
	let tables = 0

	for (const little of [true, false]) {
		const table = readLineTable(performanceCache, little)

		if (table === undefined) {
			continue
		}

		tables++

		const scan: Scan = {
			budget: BUDGET_PER_BYTE * (performanceCache.length + source.length) + BUDGET_BASE,
			blanks: 0,
			runs: 0,
			ascii: 0,
			wide: 0,
			joined: false,
			exactTo: 0
		}

		if (!sourceMatches(source, table, scan)) {
			return true
		}
	}

	return tables === 0
}

// Names (as in the dir stream, for ovbaMacroProject's `stomped` extra) of the modules whose p-code may not be their
// source.
export function stompedModules(project: OvbaProject): ReadonlySet<string> {
	const stomped = new Set<string>()

	for (const module of project.modules) {
		if (isModuleStomped(module.stream.performanceCache, module.source, project.vbaProjectVersion)) {
			stomped.add(module.dir.name)
		}
	}

	return stomped
}
