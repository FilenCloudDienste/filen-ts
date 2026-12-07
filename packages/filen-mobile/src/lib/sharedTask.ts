export function createAbortError(): Error {
	const error = new Error("Aborted")

	error.name = "AbortError"

	return error
}

type Task<V> = {
	promise: Promise<V>
	controller: AbortController
	refs: number
}

/**
 * Coalesces concurrent work per key and aborts it only once no caller still wants it.
 * Each caller's own signal detaches just that caller; a caller without a signal holds its ref until settle.
 * Not @filen/shared's InFlight: that shares a bare promise with no owner to abort, and its callers rely on
 * that; this one owns an AbortController and per-caller refs, used only by the mobile disk caches.
 */
export class SharedTasks<K, V> {
	private readonly tasks = new Map<K, Task<V>>()

	public get size(): number {
		return this.tasks.size
	}

	// Attaches synchronously, so a caller can join before another caller's abort drops the last ref.
	public run(key: K, signal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<V>): Promise<V> {
		if (signal?.aborted) {
			return Promise.reject(createAbortError())
		}

		let task = this.tasks.get(key)

		if (!task) {
			const controller = new AbortController()
			const created: Task<V> = {
				controller,
				refs: 0,
				promise: (async () => await fn(controller.signal))().finally(() => {
					if (this.tasks.get(key) === created) {
						this.tasks.delete(key)
					}
				})
			}

			// Every caller may detach before it settles.
			created.promise.catch(() => {})

			this.tasks.set(key, created)

			task = created
		}

		const joined = task

		joined.refs++

		if (!signal) {
			return joined.promise
		}

		return new Promise<V>((resolve, reject) => {
			let done = false

			const onAbort = () => {
				if (done) {
					return
				}

				done = true
				joined.refs--

				if (joined.refs <= 0) {
					// Dying task: a later caller starts fresh instead of joining it.
					if (this.tasks.get(key) === joined) {
						this.tasks.delete(key)
					}

					joined.controller.abort()
				}

				reject(createAbortError())
			}

			signal.addEventListener("abort", onAbort, {
				once: true
			})

			joined.promise.then(
				value => {
					if (done) {
						return
					}

					done = true

					signal.removeEventListener("abort", onAbort)
					resolve(value)
				},
				(error: unknown) => {
					if (done) {
						return
					}

					done = true

					signal.removeEventListener("abort", onAbort)
					reject(error)
				}
			)
		})
	}
}
