// Runs `callback` once `signal` aborts, at once when it already has (an abort listener added then would
// never fire). Returns the unsubscribe; a no-op without a signal.
export function onAbort(signal: AbortSignal | undefined, callback: () => void): () => void {
	if (signal === undefined) {
		return () => undefined
	}

	if (signal.aborted) {
		callback()

		return () => undefined
	}

	signal.addEventListener("abort", callback, { once: true })

	return () => {
		signal.removeEventListener("abort", callback)
	}
}

// The abort reason of work the user called off. Its kind reads as the SDK's own cancel (asErrorDTO), so whoever settles
// on the reason before the SDK does still sees a cancel, not a failure.
export function cancelledError(message: string): Error {
	const error = new Error(message)

	error.name = "Cancelled"

	return error
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError")
}

// Settles with `promise`, or rejects with the signal's reason once `signal` aborts first. The work behind `promise` goes
// on for whoever else waits on it (a shared download, a memoised block). A rejection passes through unchanged, so an SDK
// error that is not an Error keeps its kind for the caller to label.
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) {
		return promise
	}

	if (signal.aborted) {
		return Promise.reject(abortReason(signal))
	}

	return new Promise<T>((resolve, reject) => {
		const unsubscribe = onAbort(signal, () => {
			reject(abortReason(signal))
		})

		promise.finally(unsubscribe).then(resolve, reject)
	})
}
