// The parts of a Quill 2 editor formatQuillLink drives; a Quill instance satisfies it.
export interface QuillLinkEditor {
	getSelection(focus: boolean): { index: number; length: number } | null
	getFormat(index: number, length: number): Record<string, unknown>
	getLine(index: number): [{ length(): number } | null, number]
	getContents(index: number, length: number): { ops: { insert?: unknown; attributes?: Record<string, unknown> }[] }
	format(name: string, value: unknown, source: "user"): unknown
	formatText(index: number, length: number, name: string, value: unknown, source: "user"): unknown
}

// Sets (or with false removes) the link at the selection. For a bare caret, quill.format only prepares the next typed
// character, so with the caret in a link the whole link is formatted instead: every neighbouring piece of the line with
// the same address, since a partly bold link is several pieces. getFormat decides which link the caret belongs to: the
// one before it, or at the start of a line the one after it. At a link's start inside a line it reports none, so the link
// stays as it is.
export function formatQuillLink(quill: QuillLinkEditor, value: string | false): void {
	const range = quill.getSelection(true)

	if (range?.length === 0) {
		const href = quill.getFormat(range.index, 0)["link"]
		const run = typeof href === "string" ? linkRunAt(quill, range.index, href) : null

		if (run) {
			quill.formatText(run.start, run.length, "link", value, "user")

			return
		}
	}

	quill.format("link", value, "user")
}

function linkRunAt(quill: QuillLinkEditor, index: number, href: string): { start: number; length: number } | null {
	const [line, offset] = quill.getLine(index)

	if (!line) {
		return null
	}

	let start: number | null = null
	let position = index - offset

	for (const op of quill.getContents(position, line.length()).ops) {
		if (op.attributes?.["link"] === href) {
			start ??= position
		} else if (start !== null) {
			if (index <= position) {
				break
			}

			start = null
		}

		position += typeof op.insert === "string" ? op.insert.length : 1
	}

	return start !== null && start <= index ? { start, length: position - start } : null
}
