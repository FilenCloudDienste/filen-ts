import { isHistoryTransaction, redoDepth, undoDepth } from "prosemirror-history"
import type { EditorState, Transaction } from "prosemirror-state"

// One undo order across the stories a document's editor edits. Each story's session keeps its own history;
// this records which story received each history event, in order, so undo takes back the most recent edit
// wherever it was (entering that story first, as Word moves to the header). One command editing several stories
// (group) is one step: its stories' events are taken back together. O(1) per event.

// Events remembered at most (sessions keep 100 each by default).
const MAX_EVENTS = 10_000

export class DocumentHistory<S> {
	// Each step: the stories whose events it is, in the order made (one, or several for one command).
	private readonly undos: S[][] = []
	private readonly redos: S[][] = []
	private readonly depths = new Map<S, { undo: number; redo: number }>()
	private versionValue = 0
	// The step a command editing several stories is making (group), once it has an event.
	private gathering: S[] | undefined = undefined
	// Set while the stories of a step undo or redo together: the step moves as one, not by story.
	private replaying = false

	// Changes whenever what undo or redo would do changes.
	get version(): number {
		return this.versionValue
	}

	// A story whose session's history starts as `state` has it (events it already holds count as older than
	// everything recorded so far).
	track(story: S, state: EditorState): void {
		const undo = undoDepth(state)

		this.depths.set(story, { undo, redo: redoDepth(state) })

		for (let k = 0; k < undo; k++) this.undos.unshift([story])
	}

	// A story's session applied `transactions` and is now at `state`.
	record(story: S, transactions: readonly Transaction[], state: EditorState): void {
		const depth = this.depths.get(story) ?? { undo: 0, redo: 0 }
		const undo = undoDepth(state)
		const redo = redoDepth(state)

		this.depths.set(story, { undo, redo })

		if (undo === depth.undo && redo === depth.redo) return

		// The version changes only when what undo or redo would do may change (not with every keystroke).
		let changed = false

		if (transactions.some(tr => isHistoryTransaction(tr))) {
			// The session undid or redid itself (its own keys, a menu): the event moves between the stacks.
			if (!this.replaying) {
				if (undo < depth.undo) move(this.undos, this.redos, story)
				else if (undo > depth.undo) move(this.redos, this.undos, story)
			}

			changed = true
		} else if (undo !== depth.undo) {
			// A new event (the depth also drops when the session's bounded history cut its oldest ones).
			const gathering = this.gathering
			const last = this.undos[this.undos.length - 1]

			if (gathering !== undefined) {
				if (gathering.length === 0) this.undos.push(gathering)

				gathering.push(story)
				changed = true
			} else {
				changed = last?.length !== 1 || last[0] !== story || this.redos.length > 0 || depth.undo === 0
				this.undos.push([story])
			}

			this.redos.length = 0

			if (this.undos.length > MAX_EVENTS) this.undos.splice(0, this.undos.length - MAX_EVENTS)
		} else if (this.redos.length > 0) {
			// An edit joining the last event still drops the redo stack, as the session's own does.
			this.redos.length = 0
			changed = true
		}

		if (changed) this.versionValue++
	}

	// Runs `run` as one step across the stories it edits. When it returns false (or throws), the stories take
	// back what it made them do (`undo`, the last first) and no step is left.
	group(run: () => boolean, undo: (story: S) => void): boolean {
		if (this.gathering !== undefined) return run()

		const gathered: S[] = []
		let done = false

		this.gathering = gathered

		try {
			done = run()
		} finally {
			this.gathering = undefined

			if (!done && gathered.length > 0) {
				this.replay(() => {
					for (let k = gathered.length - 1; k >= 0; k--) undo(gathered[k] as S)
				})

				const index = this.undos.lastIndexOf(gathered)

				if (index >= 0) this.undos.splice(index, 1)

				this.versionValue++
			}
		}

		return done
	}

	// The stories whose edits undo takes back next, as one step (skipping steps a session no longer holds: its
	// history is bounded), or undefined.
	nextUndo(undoable: (story: S) => boolean): readonly S[] | undefined {
		return next(this.undos, undoable, !this.replaying)
	}

	nextRedo(redoable: (story: S) => boolean): readonly S[] | undefined {
		return next(this.redos, redoable, !this.replaying)
	}

	// The top step's stories undo (or redo) in `run`: the step moves to the other stack as one.
	stepped(undo: boolean, run: () => void): void {
		const from = undo ? this.undos : this.redos
		const step = from[from.length - 1]

		this.replay(run)

		if (step === undefined || from[from.length - 1] !== step) return

		from.pop()
		;(undo ? this.redos : this.undos).push(step)
		this.versionValue++
	}

	private replay(run: () => void): void {
		const replaying = this.replaying

		this.replaying = true

		try {
			run()
		} finally {
			this.replaying = replaying
		}
	}
}

// One event of `story` moves: out of the latest step holding it (a step of several stories keeps the others).
function move<S>(from: S[][], to: S[][], story: S): void {
	for (let k = from.length - 1; k >= 0; k--) {
		const step = from[k] as S[]
		const index = step.lastIndexOf(story)

		if (index < 0) continue

		if (step.length === 1) from.splice(k, 1)
		else step.splice(index, 1)

		break
	}

	to.push([story])
}

// The top of `stack` that can still act (each of its stories). Those above it that cannot are dropped with `drop`: not
// while a step is replayed (a listener reading what undo would do), some of its stories having gone back already.
function next<S>(stack: S[][], can: (story: S) => boolean, drop: boolean): readonly S[] | undefined {
	for (let k = stack.length - 1; k >= 0; k--) {
		const top = stack[k] as S[]

		if (top.every(can)) return top
		if (drop) stack.pop()
	}

	return undefined
}
