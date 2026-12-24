// An automatic shared pass is skipped when one completed within this; a manual one always runs.
export const OFFLINE_SHARED_MIN_GAP_MS = 10 * 60_000
export const OFFLINE_DEBOUNCE_MS = 2_000
export const OFFLINE_DEBOUNCE_MAX_MS = 30_000
export const OFFLINE_SAFETY_MS = 6 * 60 * 60_000
export const OFFLINE_SHARED_MS = 60 * 60_000
// An own pass already due at start waits this long for the connect, whose own pass (the counter moved) replaces it.
export const OFFLINE_OVERDUE_DELAY_MS = 30_000
export const OFFLINE_ID_FLUSH_MS = 30_000
// A scheduled pass that threw runs again after this, not a whole interval later.
export const OFFLINE_FAILED_PASS_RETRY_MS = 15 * 60_000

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
	// Runs a parked queue again. During a run that then ends offline, that job runs once more before the queue parks.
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
	// Whether running `by` makes `job` redundant. Must be acyclic: no job may cover, directly or through others, a job
	// that covers it, or placing one would requeue the other without end. A mark covers nothing and only an unmark covers
	// one: marks are queued by the thousand, so neither is asked.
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
	// Jobs not queued because this one covers them, by key; they come back if it is dropped instead of run.
	absorbed: Map<string, OfflineJob>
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
	// The keys in `queue`, and its unmarks: queueing many jobs does not search it for each.
	const queuedKeys = new Set<string>()
	const unmarks = new Set<Queued>()
	const pending = new Map<string, Pending>()
	// The entry (queued or running) whose `absorbed` holds each key: a key is held by one entry at most, and never while
	// a job of that key is queued on its own.
	const holders = new Map<string, Queued>()
	let pendingSeq = 0
	let debounceTimer: ReturnType<typeof setTimeout> | null = null
	let debounceAt = 0
	let ownTimer: ReturnType<typeof setTimeout> | null = null
	let sharedTimer: ReturnType<typeof setTimeout> | null = null
	let running: Running | null = null
	let parked = false
	// A resume came while the running job ran: ending offline, that job may have failed before the signal.
	let resumed = false
	let stopped = false
	let lastBusy = false

	const deadlineOf = (entry: Pending): number => Math.min(entry.lastAt + OFFLINE_DEBOUNCE_MS, entry.firstAt + OFFLINE_DEBOUNCE_MAX_MS)

	const indexOfKey = (key: string): number => (queuedKeys.has(key) ? queue.findIndex(entry => entry.key === key) : -1)

	function coveringEntry(job: OfflineJob): Queued | undefined {
		for (const entry of job.t === "mark" ? unmarks : queue) {
			if (deps.covers(entry.job, job)) {
				return entry
			}
		}

		return undefined
	}

	function insertAt(index: number, entry: Queued): void {
		queue.splice(index, 0, entry)
		queuedKeys.add(entry.key)

		if (entry.job.t === "unmark") {
			unmarks.add(entry)
		}
	}

	// `entry` left `queue`.
	function forget(entry: Queued): void {
		queuedKeys.delete(entry.key)
		unmarks.delete(entry)
	}

	// The debounce runs on a monotonic clock; deps.now() (wall time) only for the arms, whose lastAt is stored.
	const clock = (): number => performance.now()

	// Remembers a job queued `entry` covers. A key another queued entry already holds stays there, merged: that entry
	// covers it too (covers reads the job's key fields only). One the running job holds moves here: that run may have
	// passed this change already.
	function absorb(entry: Queued, job: OfflineJob): void {
		const key = jobKey(job)
		const holder = holders.get(key)

		if (holder !== undefined && holder !== running?.entry) {
			const kept = holder.absorbed.get(key)

			holder.absorbed.set(key, kept === undefined ? job : mergeJobs(kept, job))

			return
		}

		entry.absorbed.set(key, unhold(key, job))
		holders.set(key, entry)
	}

	// The jobs `entry` holds, which it no longer covers (dropped, or run, or requeued with them carried).
	function release(entry: Queued): OfflineJob[] {
		for (const key of entry.absorbed.keys()) {
			if (holders.get(key) === entry) {
				holders.delete(key)
			}
		}

		const jobs = [...entry.absorbed.values()]

		entry.absorbed.clear()

		return jobs
	}

	// A job of `key` queued on its own takes over a held one of that key, so it neither runs twice nor comes back twice.
	function unhold(key: string, job: OfflineJob): OfflineJob {
		const holder = holders.get(key)

		if (holder === undefined) {
			return job
		}

		holders.delete(key)

		const kept = holder.absorbed.get(key)

		holder.absorbed.delete(key)

		return kept === undefined ? job : mergeJobs(job, kept)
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
		let merged = unhold(key, job)

		if (existing !== -1) {
			const [entry] = queue.splice(existing, 1)

			if (entry !== undefined) {
				forget(entry)
				merged = mergeJobs(entry.job, merged)
				urgent = urgent || entry.urgent
				held.push(...release(entry))
			}
		}

		for (let i = merged.t === "mark" ? -1 : queue.length - 1; i >= 0; i--) {
			const entry = queue[i]

			if (entry !== undefined && !entry.urgent && deps.covers(merged, entry.job)) {
				queue.splice(i, 1)
				forget(entry)
				held.push(entry.job, ...release(entry))

				if (i < index) {
					index -= 1
				}
			}
		}

		const placed: Queued = { job: merged, key, urgent, absorbed: new Map() }
		const orphans: OfflineJob[] = []

		for (const other of held) {
			if (jobKey(other) === key) {
				placed.job = mergeJobs(placed.job, other)
			} else if (deps.covers(merged, other)) {
				absorb(placed, other)
			} else {
				orphans.push(other)
			}
		}

		insertAt(Math.min(Math.max(index, 0), queue.length), placed)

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
		forget(next)
		resumed = false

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

		// What it held is covered by this run, or (after an abort) was carried on by first().
		const held = release(current.entry)

		// An aborted job was either requeued by first() or made redundant by it; its outcome says nothing.
		if (!stopped && !current.controller.signal.aborted && outcome === "offline") {
			place(current.entry.job, 0, false, held)

			// Resumed meanwhile, it runs once more: that signal may not come again.
			if (!resumed) {
				parked = true
			}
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
					const held = release(current.entry)

					if (redundant) {
						for (const absorbed of held) {
							queueBack(absorbed)
						}
					} else {
						place(other, 1, false, held)
					}
				}
			}

			pump()
		},
		drop(predicate) {
			// By key: a debounced job and a held one of the same key come back once.
			const dropped = new Map<string, OfflineJob>()
			const orphans: OfflineJob[] = []

			const take = (job: OfflineJob): void => {
				const key = jobKey(job)
				const kept = dropped.get(key)

				dropped.set(key, kept === undefined ? job : mergeJobs(kept, job))
			}

			let left = 0

			for (const entry of queue) {
				if (!predicate(entry.job)) {
					queue[left] = entry
					left += 1

					continue
				}

				forget(entry)
				take(entry.job)

				// What it covered no longer runs through it: dropped too when it matches, else queued on its own.
				for (const absorbed of release(entry)) {
					if (predicate(absorbed)) {
						take(absorbed)
					} else {
						orphans.push(absorbed)
					}
				}
			}

			queue.length = left

			for (const [key, entry] of pending) {
				if (predicate(entry.job)) {
					pending.delete(key)
					take(entry.job)
				}
			}

			if (dropped.size > 0) {
				scheduleDebounce()
			}

			for (const job of orphans) {
				queueBack(job)
			}

			pump()

			return [...dropped.values()]
		},
		park() {
			parked = true
		},
		resume() {
			parked = false
			resumed = running !== null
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
			queuedKeys.clear()
			unmarks.clear()
			holders.clear()

			const current = running

			if (current !== null) {
				current.controller.abort()
				await current.done
			}

			reportBusy()
		}
	}
}
