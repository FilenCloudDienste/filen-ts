import { desktopOfflineUrl } from "@filen/shared/desktop"

// The desktop offline store's copy of a file, read through the app protocol's route (main serves it with Range support
// and answers 404 for a copy it does not hold, reporting it missing). Pure: `fetchFn` is the calling realm's fetch.

// The route's answer for [start, end) (the whole copy for null); null on 404, a throw on anything but 200 or 206.
async function openRoute(
	fetchFn: typeof fetch,
	uuid: string,
	range: { start: number; end: number } | null,
	signal: AbortSignal
): Promise<Response | null> {
	signal.throwIfAborted()

	const response = await fetchFn(
		desktopOfflineUrl(uuid),
		range === null ? { signal } : { signal, headers: { Range: `bytes=${String(range.start)}-${String(range.end - 1)}` } }
	)

	if (response.status === 200 || response.status === 206) {
		return response
	}

	await response.body?.cancel()

	if (response.status === 404) {
		return null
	}

	throw new Error(`the offline route answered ${String(response.status)}`)
}

function emptyStream(): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close()
		}
	})
}

// [start, end) of the stored copy into a buffer of the window's size; null when the route does not serve it (404).
// A copy that overruns the window or ends short of it is not the file: both throw.
export async function readLocalRange(
	fetchFn: typeof fetch,
	uuid: string,
	start: number,
	end: number,
	signal: AbortSignal,
	progress?: { received: number }
): Promise<Uint8Array | null> {
	if (end <= start) {
		return new Uint8Array(0)
	}

	const response = await openRoute(fetchFn, uuid, { start, end }, signal)

	if (response === null) {
		return null
	}

	const out = new Uint8Array(end - start)
	let offset = 0
	const reader = (response.body ?? emptyStream()).getReader()

	try {
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			if (offset + chunk.value.length > out.length) {
				throw new Error("local range read overran its window")
			}

			out.set(chunk.value, offset)
			offset += chunk.value.length

			if (progress !== undefined) {
				progress.received = offset
			}
		}
	} catch (error) {
		await reader.cancel().catch(() => undefined)

		throw error
	}

	if (offset !== out.length) {
		throw new Error("local copy ended short of the window")
	}

	return out
}

// The copy as a stream ([start, end) when given); null on 404.
export async function openLocalStream(
	fetchFn: typeof fetch,
	uuid: string,
	range: { start: number; end: number } | null,
	signal: AbortSignal
): Promise<ReadableStream<Uint8Array> | null> {
	if (range !== null && range.end <= range.start) {
		return emptyStream()
	}

	const response = await openRoute(fetchFn, uuid, range, signal)

	return response === null ? null : (response.body ?? emptyStream())
}
