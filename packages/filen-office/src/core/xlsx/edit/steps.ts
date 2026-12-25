import type { SheetRefusal } from "../../sheet/protocol"
import type { SheetChangeSink, SheetEditStep, SheetHandled } from "../../sheet/registry"

// Steps run one after another as one: undone last first. Refused part way, what ran is undone.
export class Steps {
	private readonly list: SheetEditStep[] = []

	async add(handled: SheetHandled, changes: SheetChangeSink): Promise<SheetRefusal | null> {
		if (handled === null) return null

		if ("refused" in handled) {
			await this.rollback(changes)

			return handled.refused
		}

		this.list.push(handled)

		return null
	}

	push(step: SheetEditStep): void {
		this.list.push(step)
	}

	async rollback(changes: SheetChangeSink): Promise<void> {
		for (let k = this.list.length - 1; k >= 0; k--) await this.list[k]?.undo(changes)

		this.list.length = 0
	}

	step(): SheetHandled {
		const list = this.list.slice()

		if (list.length === 0) return null

		return {
			bytes: list.reduce((sum, step) => sum + step.bytes, 0),
			undo: async changes => {
				for (let k = list.length - 1; k >= 0; k--) await list[k]?.undo(changes)
			},
			redo: async changes => {
				for (const step of list) await step.redo(changes)
			}
		}
	}
}
