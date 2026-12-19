// What a workbook's save paths and autosave need to know about its macro runs, synchronously, and the save
// [Keep changes] waits for:
//
// - `running`: a run is under way (the chrome is inert): nothing is saved, not even a save the user asks for.
// - `paused`: autosave waits, from a run's start until [Keep changes] saved or [Undo run] undid (or the run changed
//   nothing). A pending autosave timer is cancelled by the view, and a save already asked for is refused when it reads
//   the workbook.
// - [Keep changes] goes through the normal save the user asks for; it resolves once that save landed (committed) and
//   rejects when the save settled without landing.

interface KeepWaiter {
	readonly resolve: () => void
	readonly reject: (error: Error) => void
	saving: boolean
}

export interface SheetMacroRunSnapshot {
	readonly paused: boolean
	readonly running: boolean
}

const IDLE: SheetMacroRunSnapshot = Object.freeze({ paused: false, running: false })

export class SheetMacroRun {
	private snapshot: SheetMacroRunSnapshot = IDLE
	private readonly listeners = new Set<() => void>()
	private keep: KeepWaiter | null = null

	public readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	public readonly getSnapshot = (): SheetMacroRunSnapshot => this.snapshot

	private set(patch: Partial<SheetMacroRunSnapshot>): void {
		const next = { ...this.snapshot, ...patch }

		if (next.paused === this.snapshot.paused && next.running === this.snapshot.running) {
			return
		}

		this.snapshot = next

		for (const listener of [...this.listeners]) {
			listener()
		}
	}

	public get paused(): boolean {
		return this.snapshot.paused
	}

	public get running(): boolean {
		return this.snapshot.running
	}

	public pause(): void {
		this.set({ paused: true })
	}

	public resume(): void {
		this.set({ paused: false })
	}

	public setRunning(running: boolean): void {
		this.set({ running })
	}

	// [Keep changes]: starts the normal save (`request`, false when it could not start) and resolves once it landed.
	// Nothing to save resolves at once.
	public save(request: () => boolean, dirty: boolean): Promise<void> {
		if (!dirty) {
			return Promise.resolve()
		}

		if (this.keep !== null) {
			return Promise.reject(new Error("a save of the macro's changes is already under way"))
		}

		return new Promise<void>((resolve, reject) => {
			this.keep = { resolve, reject, saving: false }

			if (!request()) {
				this.keep = null
				reject(new Error("the save could not start"))
			}
		})
	}

	// The save in flight started (true) or settled (false). One that settled without landing failed.
	public saving(saving: boolean): void {
		const waiter = this.keep

		if (waiter === null) {
			return
		}

		if (saving) {
			waiter.saving = true
		} else if (waiter.saving) {
			this.keep = null
			waiter.reject(new Error("the save failed"))
		}
	}

	// A save landed.
	public committed(): void {
		const waiter = this.keep

		this.keep = null
		waiter?.resolve()
	}

	// The workbook closed.
	public dispose(): void {
		this.keep?.reject(new Error("the workbook was closed"))
		this.keep = null
		this.listeners.clear()
	}
}
