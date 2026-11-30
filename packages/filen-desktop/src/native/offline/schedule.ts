// An automatic shared pass is skipped when one completed within this; a manual one always runs.
export const OFFLINE_SHARED_MIN_GAP_MS = 10 * 60_000
export const OFFLINE_DEBOUNCE_MS = 2_000
export const OFFLINE_DEBOUNCE_MAX_MS = 30_000
export const OFFLINE_SAFETY_MS = 6 * 60 * 60_000
export const OFFLINE_SHARED_MS = 60 * 60_000
export const OFFLINE_ID_FLUSH_MS = 30_000

export type OfflineJob =
	| { t: "mark"; rowId: string }
	| { t: "unmark"; uuids: string[] }
	| { t: "tree"; root: string; full: boolean }
	| { t: "parent"; parent: string }
	| { t: "shared"; manual: boolean }
	| { t: "own" }
	| { t: "verify" }

export interface OfflineScheduler {
	// Trailing debounce per key: runs 2 s after the last touch, at most 30 s after the first.
	touch(job: OfflineJob): void
	// Queues at the back now.
	now(job: OfflineJob): void
	// Queues at the front, runs even while parked, and aborts the running job unless that is a mark or unmark of other items.
	first(job: OfflineJob): void
	// Removes queued and debounced jobs matching the predicate and returns them; jobs a removed one covered (and so were
	// never queued) are returned too when they match, else queued on their own.
	drop(predicate: (job: OfflineJob) => boolean): OfflineJob[]
	park(): void
	resume(): void
	armOwn(lastAt: number | null): void
	armShared(lastAt: number | null): void
	// Clears both arms (no item left to check).
	disarm(): void
	busy(): boolean
	// Clears every timer and the queue, aborts the running job and resolves once it returned. Final.
	stop(): Promise<void>
}

export interface OfflineSchedulerDeps {
	// Never expected to reject; a rejection counts as done.
	run(job: OfflineJob, signal: AbortSignal): Promise<"done" | "offline">
	// Whether running `by` makes `job` redundant.
	covers(by: OfflineJob, job: OfflineJob): boolean
	onBusy(busy: boolean): void
	now(): number
}

// Each unmark job is its own key: two unmarks never merge.
const unmarkKeys = new WeakMap<OfflineJob, string>()
let unmarkCount = 0

export function jobKey(job: OfflineJob): string {
	switch (job.t) {
		case "tree":
			return `tree:${job.root}`
		case "parent":
			return `parent:${job.parent}`
		case "mark":
			return `mark:${job.rowId}`
		case "unmark": {
			let key = unmarkKeys.get(job)

			if (key === undefined) {
				unmarkCount += 1
				key = `unmark:${unmarkCount}`
				unmarkKeys.set(job, key)
			}

			return key
		}
		case "shared":
		case "own":
		case "verify":
			return job.t
	}
}

// Two jobs of one key as one: a full tree pass and a manual shared pass win.
function mergeJobs(kept: OfflineJob, added: OfflineJob): OfflineJob {
	if (kept.t === "tree" && added.t === "tree" && added.full && !kept.full) {
		return added
	}

	if (kept.t === "shared" && added.t === "shared" && added.manual && !kept.manual) {
		return added
	}

	return kept
}

interface Queued {
	job: OfflineJob
	key: string
	// Queued by first(): runs while parked.
	urgent: boolean
	// Jobs not queued because this one covers them; they come back if it is dropped instead of run.
	absorbed: OfflineJob[]
}

interface Pending {
	job: OfflineJob
	firstAt: number
	lastAt: number
	seq: number
}

interface Running {
	entry: Queued
	controller: AbortController
	done: Promise<void>
}

export function createOfflineScheduler(deps: OfflineSchedulerDeps): OfflineScheduler {
	const queue: Queued[] = []
	const pending = new Map<string, Pending>()
	let pendingSeq = 0
	let debounceTimer: ReturnType<typeof setTimeout> | null = null
	let debounceAt = 0
	let ownTimer: ReturnType<typeof setTimeout> | null = null
	let sharedTimer: ReturnType<typeof setTimeout> | null = null
	let running: Running | null = null
	let parked = false
	let stopped = false
	let lastBusy = false

	const deadlineOf = (entry: Pending): number => Math.min(entry.lastAt + OFFLINE_DEBOUNCE_MS, entry.firstAt + OFFLINE_DEBOUNCE_MAX_MS)

	const indexOfKey = (key: string): number => queue.findIndex(entry => entry.key === key)

	const coveringEntry = (job: OfflineJob): Queued | undefined => queue.find(entry => deps.covers(entry.job, job))

	// The debounce runs on a monotonic clock; deps.now() (wall time) only for the arms, whose lastAt is stored.
	const clock = (): number => performance.now()

	function absorb(entry: Queued, job: OfflineJob): void {
		const key = jobKey(job)
		const index = entry.absorbed.findIndex(other => jobKey(other) === key)
		const kept = entry.absorbed[index]

		if (kept === undefined) {
			entry.absorbed.push(job)
		} else {
			entry.absorbed[index] = mergeJobs(kept, job)
		}
	}

	function reportBusy(): void {
		const value = running !== null

		if (value !== lastBusy) {
			lastBusy = value
			deps.onBusy(value)
		}
	}

	// Places a job at `index` (clamped). A key already queued is merged into and moved there; queued jobs it covers go
	// into its `absorbed`, as do `carried` jobs it covers. Carried jobs it does not cover are queued at the back.
	function place(job: OfflineJob, index: number, urgent: boolean, carried: OfflineJob[] = []): void {
		const key = jobKey(job)
		const existing = indexOfKey(key)
		const held = [...carried]
		let merged = job

		if (existing !== -1) {
			const [entry] = queue.splice(existing, 1)

			if (entry !== undefined) {
				merged = mergeJobs(entry.job, job)
				urgent = urgent || entry.urgent
				held.push(...entry.absorbed)
			}
		}

		for (let i = queue.length - 1; i >= 0; i--) {
			const entry = queue[i]

			if (entry !== undefined && !entry.urgent && deps.covers(merged, entry.job)) {
				queue.splice(i, 1)
				held.push(entry.job, ...entry.absorbed)

				if (i < index) {
					index -= 1
				}
			}
		}

		const placed: Queued = { job: merged, key, urgent, absorbed: [] }
		const orphans: OfflineJob[] = []

		for (const other of held) {
			if (deps.covers(merged, other)) {
				absorb(placed, other)
			} else {
				orphans.push(other)
			}
		}

		queue.splice(Math.min(Math.max(index, 0), queue.length), 0, placed)

		for (const other of orphans) {
			queueBack(other)
		}
	}

	// Queues at the back without starting it; a job a queued job covers is absorbed by that one instead.
	function queueBack(job: OfflineJob): void {
		const index = indexOfKey(jobKey(job))

		if (index === -1) {
			const coverer = coveringEntry(job)

			if (coverer !== undefined) {
				absorb(coverer, job)

				return
			}
		}

		place(job, index === -1 ? queue.length : index, false)
	}

	function enqueue(job: OfflineJob): void {
		if (stopped) {
			return
		}

		queueBack(job)
		pump()
	}

	function takePending(key: string, job: OfflineJob): OfflineJob {
		const entry = pending.get(key)

		if (entry === undefined) {
			return job
		}

		pending.delete(key)
		scheduleDebounce()

		return mergeJobs(job, entry.job)
	}

	function scheduleDebounce(): void {
		let earliest = Infinity

		for (const entry of pending.values()) {
			earliest = Math.min(earliest, deadlineOf(entry))
		}

		if (earliest === Infinity) {
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer)
				debounceTimer = null
			}

			return
		}

		if (debounceTimer !== null && debounceAt === earliest) {
			return
		}

		if (debounceTimer !== null) {
			clearTimeout(debounceTimer)
		}

		debounceAt = earliest
		debounceTimer = setTimeout(fireDebounce, Math.max(0, earliest - clock()))
	}

	function fireDebounce(): void {
		debounceTimer = null

		const at = clock()
		const due: (Pending & { deadline: number })[] = []

		for (const [key, entry] of pending) {
			const deadline = deadlineOf(entry)

			if (deadline <= at) {
				pending.delete(key)
				due.push({ ...entry, deadline })
			}
		}

		due.sort((a, b) => a.deadline - b.deadline || a.seq - b.seq)

		for (const entry of due) {
			enqueue(entry.job)
		}

		scheduleDebounce()
	}

	function pump(): void {
		if (running !== null || stopped) {
			return
		}

		// Parked, only jobs queued by first() run, wherever a job that went offline put itself.
		const index = parked ? queue.findIndex(entry => entry.urgent) : 0
		const next = queue[index]

		if (next === undefined) {
			reportBusy()

			return
		}

		queue.splice(index, 1)

		const controller = new AbortController()
		const current: Running = { entry: next, controller, done: Promise.resolve() }

		running = current
		current.done = execute(current)
		reportBusy()
	}

	async function execute(current: Running): Promise<void> {
		let outcome: "done" | "offline"

		try {
			outcome = await deps.run(current.entry.job, current.controller.signal)
		} catch {
			outcome = "done"
		}

		running = null

		// An aborted job was either requeued by first() or made redundant by it; its outcome says nothing.
		if (!stopped && !current.controller.signal.aborted && outcome === "offline") {
			place(current.entry.job, 0, false, current.entry.absorbed)
			parked = true
		}

		pump()
	}

	function clearArm(timer: ReturnType<typeof setTimeout> | null): null {
		if (timer !== null) {
			clearTimeout(timer)
		}

		return null
	}

	function arm(lastAt: number | null, interval: number, job: () => OfflineJob): ReturnType<typeof setTimeout> | null {
		// Clamped: a lastAt in the future (a clock set back since) never postpones a pass beyond one interval.
		const delay = lastAt === null ? 0 : Math.min(lastAt + interval - deps.now(), interval)

		if (delay <= 0) {
			enqueue(job())

			return null
		}

		return setTimeout(() => enqueue(job()), delay)
	}

	return {
		touch(job) {
			if (stopped) {
				return
			}

			const key = jobKey(job)
			const queued = indexOfKey(key)

			// A queued job has not started: it sees this change too.
			if (queued !== -1) {
				place(job, queued, false)

				return
			}

			const coverer = coveringEntry(job)

			if (coverer !== undefined) {
				absorb(coverer, job)

				return
			}

			const at = clock()
			const entry = pending.get(key)

			if (entry === undefined) {
				pendingSeq += 1
				pending.set(key, { job, firstAt: at, lastAt: at, seq: pendingSeq })
			} else {
				entry.job = mergeJobs(entry.job, job)
				entry.lastAt = at
			}

			scheduleDebounce()
		},
		now(job) {
			if (stopped) {
				return
			}

			enqueue(takePending(jobKey(job), job))
		},
		first(job) {
			if (stopped) {
				return
			}

			const merged = takePending(jobKey(job), job)

			place(merged, 0, true)

			const current = running

			if (current !== null && !current.controller.signal.aborted) {
				const other = current.entry.job
				const redundant = deps.covers(merged, other)

				if ((other.t !== "mark" && other.t !== "unmark") || redundant) {
					current.controller.abort()

					// An interrupted pass of other items runs again right after; what it covered comes back either way.
					if (redundant) {
						for (const absorbed of current.entry.absorbed) {
							queueBack(absorbed)
						}
					} else {
						place(other, 1, false, current.entry.absorbed)
					}
				}
			}

			pump()
		},
		drop(predicate) {
			const dropped: OfflineJob[] = []
			const orphans: OfflineJob[] = []

			for (let i = 0; i < queue.length;) {
				const entry = queue[i]

				if (entry !== undefined && predicate(entry.job)) {
					queue.splice(i, 1)
					dropped.push(entry.job)

					// What it covered no longer runs through it: dropped too when it matches, else queued on its own.
					for (const absorbed of entry.absorbed) {
						if (predicate(absorbed)) {
							dropped.push(absorbed)
						} else {
							orphans.push(absorbed)
						}
					}
				} else {
					i += 1
				}
			}

			for (const [key, entry] of pending) {
				if (predicate(entry.job)) {
					pending.delete(key)
					dropped.push(entry.job)
				}
			}

			if (dropped.length > 0) {
				scheduleDebounce()
			}

			for (const job of orphans) {
				queueBack(job)
			}

			pump()

			return dropped
		},
		park() {
			parked = true
		},
		resume() {
			parked = false
			pump()
		},
		armOwn(lastAt) {
			ownTimer = clearArm(ownTimer)

			if (!stopped) {
				ownTimer = arm(lastAt, OFFLINE_SAFETY_MS, () => {
					ownTimer = null

					return { t: "own" }
				})
			}
		},
		armShared(lastAt) {
			sharedTimer = clearArm(sharedTimer)

			if (!stopped) {
				sharedTimer = arm(lastAt, OFFLINE_SHARED_MS, () => {
					sharedTimer = null

					return { t: "shared", manual: false }
				})
			}
		},
		disarm() {
			ownTimer = clearArm(ownTimer)
			sharedTimer = clearArm(sharedTimer)
		},
		busy() {
			return running !== null
		},
		async stop() {
			stopped = true
			ownTimer = clearArm(ownTimer)
			sharedTimer = clearArm(sharedTimer)
			debounceTimer = clearArm(debounceTimer)
			pending.clear()
			queue.length = 0

			const current = running

			if (current !== null) {
				current.controller.abort()
				await current.done
			}

			reportBusy()
		}
	}
}
