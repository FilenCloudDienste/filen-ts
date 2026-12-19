import { useLayoutEffect, useState } from "react"
import type { SheetRibbonCommands } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetRibbonActions } from "@/features/spreadsheet/toolbar/sheetToolbar"

// What the ribbon shows of its commands: which are offered, the note's state, the selected object's kind and tools.
export function ribbonShape(commands: SheetRibbonCommands): string {
	const {
		newComment,
		note,
		fillSeries,
		customLists,
		dataValidation,
		removeDuplicates,
		textToColumns,
		flashFill,
		subtotal,
		consolidate,
		advancedFilter,
		formatAsTable,
		editLinks,
		conditionalFormat,
		object,
		editChart
	} = commands
	const flag = (present: boolean): string => (present ? "1" : "0")

	return [
		flag(newComment !== undefined),
		note === undefined ? "-" : flag(note.exists) + flag(note.shown),
		flag(fillSeries !== undefined),
		flag(customLists !== undefined),
		flag(dataValidation !== undefined),
		flag(removeDuplicates !== undefined),
		flag(textToColumns !== undefined),
		flag(flashFill !== undefined),
		flag(subtotal !== undefined),
		flag(consolidate !== undefined),
		flag(advancedFilter !== undefined),
		flag(formatAsTable !== undefined),
		flag(editLinks !== undefined),
		flag(conditionalFormat !== undefined),
		object === undefined ? "-" : flag(object.chart) + flag(object.altText !== undefined) + flag(object.remove !== undefined),
		flag(editChart !== undefined)
	].join("")
}

// The view's ribbon actions as one object that stays the same while their shape does: each call runs the handler of
// the latest commit. The view's handlers are new on every render (an entry's keystrokes, a selection move), and the
// ribbon would otherwise render again with each.
class RibbonRelay {
	private latest: SheetRibbonActions | null = null
	private kept: { readonly shape: string; readonly actions: SheetRibbonActions } | null = null

	set(actions: SheetRibbonActions): void {
		this.latest = actions
	}

	view(commands: SheetRibbonCommands): SheetRibbonActions {
		const shape = ribbonShape(commands)

		if (this.kept?.shape === shape) {
			return this.kept.actions
		}

		const actions = this.forwarding(commands)

		this.kept = { shape, actions }

		return actions
	}

	private commands(): SheetRibbonCommands {
		return this.latest?.commands ?? {}
	}

	private forwarding(shown: SheetRibbonCommands): SheetRibbonActions {
		const commands: { -readonly [K in keyof SheetRibbonCommands]: SheetRibbonCommands[K] } = {}

		if (shown.newComment !== undefined) {
			commands.newComment = () => {
				this.commands().newComment?.()
			}
		}

		if (shown.note !== undefined) {
			commands.note = {
				exists: shown.note.exists,
				shown: shown.note.shown,
				toggle: () => {
					this.commands().note?.toggle()
				},
				remove: () => {
					this.commands().note?.remove()
				}
			}
		}

		if (shown.fillSeries !== undefined) {
			commands.fillSeries = () => {
				this.commands().fillSeries?.()
			}
		}

		if (shown.customLists !== undefined) {
			commands.customLists = () => {
				this.commands().customLists?.()
			}
		}

		if (shown.dataValidation !== undefined) {
			commands.dataValidation = () => {
				this.commands().dataValidation?.()
			}
		}

		if (shown.removeDuplicates !== undefined) {
			commands.removeDuplicates = () => {
				this.commands().removeDuplicates?.()
			}
		}

		if (shown.textToColumns !== undefined) {
			commands.textToColumns = () => {
				this.commands().textToColumns?.()
			}
		}

		if (shown.flashFill !== undefined) {
			commands.flashFill = () => {
				this.commands().flashFill?.()
			}
		}

		if (shown.subtotal !== undefined) {
			commands.subtotal = () => {
				this.commands().subtotal?.()
			}
		}

		if (shown.consolidate !== undefined) {
			commands.consolidate = () => {
				this.commands().consolidate?.()
			}
		}

		if (shown.advancedFilter !== undefined) {
			commands.advancedFilter = () => {
				this.commands().advancedFilter?.()
			}
		}

		if (shown.formatAsTable !== undefined) {
			commands.formatAsTable = () => {
				this.commands().formatAsTable?.()
			}
		}

		if (shown.editLinks !== undefined) {
			commands.editLinks = () => {
				this.commands().editLinks?.()
			}
		}

		if (shown.conditionalFormat !== undefined) {
			commands.conditionalFormat = action => {
				this.commands().conditionalFormat?.(action)
			}
		}

		if (shown.object !== undefined) {
			commands.object = {
				chart: shown.object.chart,
				altText:
					shown.object.altText === undefined
						? undefined
						: () => {
								this.commands().object?.altText?.()
							},
				remove:
					shown.object.remove === undefined
						? undefined
						: () => {
								this.commands().object?.remove?.()
							}
			}
		}

		if (shown.editChart !== undefined) {
			commands.editChart = () => {
				this.commands().editChart?.()
			}
		}

		return {
			copy: cut => {
				this.latest?.copy(cut)
			},
			paste: values => {
				this.latest?.paste(values)
			},
			pasteSpecial: () => {
				this.latest?.pasteSpecial()
			},
			shortcut: shortcut => {
				this.latest?.shortcut(shortcut)
			},
			insertCells: () => {
				this.latest?.insertCells()
			},
			deleteCells: () => {
				this.latest?.deleteCells()
			},
			autofit: axis => {
				this.latest?.autofit(axis)
			},
			freeze: target => {
				this.latest?.freeze(target)
			},
			freezeOrigin: () => this.latest?.freezeOrigin() ?? { row: 0, col: 0 },
			commands
		}
	}
}

// `actions` as the ribbon takes them: a new object only when what it shows of them changes.
export function useRibbonRelay(actions: SheetRibbonActions): SheetRibbonActions {
	const [relay] = useState(() => new RibbonRelay())

	useLayoutEffect(() => {
		relay.set(actions)
	})

	return relay.view(actions.commands)
}
