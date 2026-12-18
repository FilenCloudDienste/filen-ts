import type { SpellingIssue, SpellingMark } from "../../../../core/spelling/checker"
import type { TextEditController } from "./controller"
import type { SelectionBox } from "./layoutMap"

// The spelling of the body being edited, for its view and the host's context menu: marks drawn as paths over the
// painted text, and the actions on the word a context menu was opened on.

// A misspelling's wave and a repeated word's double line, in screen px (the drawing is in TextPage px: `unit` is one
// screen px there).
const WAVE = 3
const WAVE_LIFT = 2
const DOUBLE_GAP = 2

function round(value: number): string {
	return String(Math.round(value * 100) / 100)
}

// The `d` of each kind's path: a wave under each misspelt word's boxes, a double line under each repeated one's.
export function spellingPaths(
	marks: readonly SpellingMark[],
	boxes: (from: number, to: number) => readonly SelectionBox[],
	unit: number
): { readonly spelling: string; readonly repeated: string } {
	let spelling = ""
	let repeated = ""
	const wave = WAVE * unit
	const lift = WAVE_LIFT * unit

	for (const mark of marks) {
		for (const box of boxes(mark.from, mark.to)) {
			if (box.width <= 0) continue

			const bottom = box.top + box.height - unit

			if (mark.kind === "spelling") {
				const waves = Math.max(1, Math.round(box.width / wave))
				const step = box.width / waves

				spelling += `M${round(box.x)} ${round(bottom)}q${round(step / 2)} ${round(-lift * 2)} ${round(step)} 0${`t${round(step)} 0`.repeat(waves - 1)}`
			} else {
				repeated += `M${round(box.x)} ${round(bottom)}h${round(box.width)}M${round(box.x)} ${round(bottom - DOUBLE_GAP * unit)}h${round(box.width)}`
			}
		}
	}

	return { spelling, repeated }
}

// What a context menu offers on a marked word.
export interface TextSpellingMenu {
	readonly issue: SpellingIssue
	// False in a body that can only be read: the word cannot be replaced.
	readonly editable: boolean
	suggestions(): Promise<readonly string[]>
	// A suggestion in place of the word; "" deletes a repeated word.
	replace(word: string): void
	ignoreAll(): void
	addToDictionary(): Promise<void>
}

// The menu for the context menu `event` opened over the body being edited, when it was opened on a marked word.
export function textSpellingMenu(controller: TextEditController | undefined, event: Event): TextSpellingMenu | undefined {
	const at = controller?.menuAt
	const spelling = controller?.spelling

	if (controller === undefined || at === undefined || at.event !== event || spelling === undefined) return undefined

	const issue = spelling.spellingAt(at.pos)

	if (issue === undefined) return undefined

	return {
		issue,
		editable: !at.readOnly,
		suggestions: () => spelling.suggestions(at.pos),
		replace: word => {
			if (at.readOnly) return

			const tr = spelling.replaceWord(controller.state, at.pos, word)

			if (tr !== undefined) controller.dispatch(tr)
		},
		ignoreAll: () => {
			spelling.ignoreAll(at.pos)
		},
		addToDictionary: async () => {
			await spelling.addToDictionary(at.pos)
		}
	}
}
