// What a workbook's save paths and autosave need to know about its macro runs, synchronously, and the save
// [Keep changes] waits for:
//
// - `running`: a run is under way (the chrome is inert): nothing is saved, not even a save the user asks for.
// - `paused`: autosave waits, from a run's start until [Keep changes] saved or [Undo run] undid (or the run changed
//   nothing). A pending autosave timer is cancelled by the view, and a save already asked for is refused when it reads
//   the workbook.
// - [Keep changes] goes through the normal save the user asks for; it resolves once that save stored the file and
//   rejects when it could not start or failed.

export interface SheetMacroRunSnapshot {
	readonly paused: boolean
	readonly running: boolean
}

const IDLE: SheetMacroRunSnapshot = Object.freeze({ paused: false, running: false })

export class SheetMacroRun {
	private snapshot: SheetMacroRunSnapshot = IDLE
	private readonly listeners = new Set<() => void>()
	private keeping = false
	private disposed = false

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

	// [Keep changes]: the save the user asks for (`request`, true once it stored the file, false when none could start
	// or it failed). One asked for while another is in flight runs once that one ended, and only its own outcome
	// answers: a save that started before the run (without the macro's changes) never does. Nothing to save resolves at
	// once.
	public async save(request: () => Promise<boolean>, dirty: boolean): Promise<void> {
		if (!dirty) {
			return
		}

		if (this.keeping) {
			throw new Error("a save of the macro's changes is already under way")
		}

		this.keeping = true

		try {
			const stored = await request()

			if (this.disposed) {
				throw new Error("the workbook was closed")
			}

			if (!stored) {
				throw new Error("the save did not store the file")
			}
		} finally {
			this.keeping = false
		}
	}

	// The workbook closed.
	public dispose(): void {
		this.disposed = true
		this.listeners.clear()
	}
}
