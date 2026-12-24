import { isBlank } from "../blank"
import { isIdentPart } from "../identifier"
import type { ModuleItem } from "./ast"
import type { TokenBudget } from "./lexer"
import { parseModule } from "./parser"

// The text side of conditional compilation for a module whose #If branches are not whole module items or statements:
// its source as directive lines and the runs of lines between them, so the resolver can blank what is not active and
// parse the rest. Works on logical lines (a line ending in " _" continues), each read once; source text is only
// compared and sliced.

// One directive line, or the lines up to the next one. end is past its last line break.
export interface SourceRun {
	readonly directive: boolean
	readonly start: number
	readonly end: number
	readonly line: number
	readonly lineBreaks: number
}

const DIRECTIVE = /#(?:elseif|else|endif|end|if|const)/iy

export function sourceRuns(source: string): SourceRun[] {
	const runs: SourceRun[] = []
	let start = 0
	let line = 1
	let runStart = 0
	let runLine = 1

	const closeRun = (): void => {
		if (start > runStart) {
			runs.push({ directive: false, start: runStart, end: start, line: runLine, lineBreaks: line - runLine })
		}
	}

	while (start < source.length) {
		const next = logicalLineEnd(source, start)
		const lineBreaks = countLineBreaks(source, start, next)

		if (isDirective(source, start)) {
			closeRun()
			runs.push({ directive: true, start, end: next, line, lineBreaks })
			runStart = next
			runLine = line + lineBreaks
		}

		start = next
		line += lineBreaks
	}

	closeRun()

	return runs
}

// The source with only the runs kept, each other one replaced by `filler` and its line breaks, so line numbers stay.
// The breaks are "\r\n", which never joins the break of the line before.
export function keepRuns(source: string, runs: readonly SourceRun[], filler: string, kept: (run: SourceRun) => boolean): string {
	return runs.map(run => (kept(run) ? source.slice(run.start, run.end) : filler + "\r\n".repeat(run.lineBreaks))).join("")
}

// The Declare statements in lines that are not parsed, which may hold anything: each statement of a logical line is
// read on its own, outside strings and comments.
export function skippedDeclares(source: string, run: SourceRun, moduleName: string, budget: TokenBudget): ModuleItem[] {
	const declares: ModuleItem[] = []

	if (!/declare/i.test(source.slice(run.start, run.end))) {
		return declares
	}

	let line = run.line
	let lineStart = run.start
	let start = run.start

	while (start < run.end) {
		const end = logicalLineEnd(source, start)
		let statementLine = line
		let statementCol = 1
		let quoted = false
		let comment = false

		for (let i = start; i <= end; i++) {
			const c = source.charCodeAt(i)

			if (i === end || (!comment && !quoted && (c === 0x3a || c === 0x27))) {
				const statement: string = comment ? "" : source.slice(start, i)

				if (/declare/i.test(statement)) {
					const parsed = parseModule(statement, moduleName, budget)
					const item = parsed.ok ? parsed.module.items[0] : undefined

					if (item?.type === "declare") {
						declares.push({
							...item,
							line: statementLine + item.line - 1,
							col: item.line === 1 ? statementCol + item.col - 1 : item.col
						})
					}
				}

				comment ||= c === 0x27 || /^\s*rem\b/i.test(statement)
				start = i + 1
				statementLine = line
				statementCol = start - lineStart + 1
			} else if (c === 0x22) {
				quoted = !quoted
			} else if (isLineBreakAt(source, i)) {
				line++
				lineStart = i + 1
			}
		}

		start = end
	}

	return declares
}

// The offset after the logical line at start, its line break included.
function logicalLineEnd(source: string, start: number): number {
	let from = start

	for (;;) {
		let end = from

		while (end < source.length && !isLineBreakChar(source.charCodeAt(end))) {
			end++
		}

		let last = end - 1

		while (last >= from && isBlank(source.charCodeAt(last))) {
			last--
		}

		const continued = source.charCodeAt(last) === 0x5f && last >= from && (last === from || isBlank(source.charCodeAt(last - 1)))

		from = Math.min(source.startsWith("\r\n", end) ? end + 2 : end + 1, source.length)

		if (!continued || from === source.length) {
			return from
		}
	}
}

function isLineBreakChar(c: number): boolean {
	return c === 0x0a || c === 0x0d
}

// Whether the character at index ends a line: "\r\n" ends it once, at the "\n".
function isLineBreakAt(source: string, index: number): boolean {
	const c = source.charCodeAt(index)

	return c === 0x0a || (c === 0x0d && source.charCodeAt(index + 1) !== 0x0a)
}

function countLineBreaks(source: string, start: number, end: number): number {
	let count = 0

	for (let i = start; i < end; i++) {
		if (isLineBreakAt(source, i)) {
			count++
		}
	}

	return count
}

function isDirective(source: string, start: number): boolean {
	let i = start

	while (isBlank(source.charCodeAt(i))) {
		i++
	}

	DIRECTIVE.lastIndex = i

	return DIRECTIVE.test(source) && !isIdentPart(source.charCodeAt(DIRECTIVE.lastIndex))
}
