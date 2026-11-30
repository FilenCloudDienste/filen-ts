import { describe, expect, test, vi } from "vitest"
import { openLocalStream, readLocalRange } from "@/workers/localRead"

const UUID = "0123abcd-0000-4000-8000-00000000beef"

function bodyOf(chunks: number[][]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(new Uint8Array(chunk))
			}

			controller.close()
		}
	})
}

function answering(status: number, chunks: number[][] = []) {
	return vi.fn<typeof fetch>(() => Promise.resolve(new Response(status === 404 ? null : bodyOf(chunks), { status })))
}

function headersOf(fetchFn: ReturnType<typeof answering>): Headers {
	return new Headers(fetchFn.mock.calls[0]?.[1]?.headers)
}

describe("readLocalRange", () => {
	test("a range is requested inclusively and fills the window", async () => {
		const fetchFn = answering(206, [
			[1, 2],
			[3, 4, 5]
		])

		await expect(readLocalRange(fetchFn, UUID, 10, 15, new AbortController().signal)).resolves.toEqual(new Uint8Array([1, 2, 3, 4, 5]))
		expect(fetchFn.mock.calls[0]?.[0]).toBe(`/__offline/${UUID}`)
		expect(headersOf(fetchFn).get("range")).toBe("bytes=10-14")
	})

	test("progress tracks received bytes", async () => {
		const seen: number[] = []
		const progress = {
			get received() {
				return seen.at(-1) ?? 0
			},
			set received(value: number) {
				seen.push(value)
			}
		}

		await readLocalRange(
			answering(206, [
				[1, 2],
				[3, 4],
				[5, 6]
			]),
			UUID,
			0,
			6,
			new AbortController().signal,
			progress
		)

		expect(seen).toEqual([2, 4, 6])
	})

	test("an empty window reads nothing", async () => {
		const fetchFn = answering(206)

		await expect(readLocalRange(fetchFn, UUID, 7, 7, new AbortController().signal)).resolves.toEqual(new Uint8Array(0))
		expect(fetchFn).not.toHaveBeenCalled()
	})

	test("a 404 is null; a 500 throws; an overrun throws", async () => {
		const signal = new AbortController().signal

		await expect(readLocalRange(answering(404), UUID, 0, 4, signal)).resolves.toBeNull()
		await expect(readLocalRange(answering(500), UUID, 0, 4, signal)).rejects.toThrow("500")
		await expect(
			readLocalRange(
				answering(206, [
					[1, 2, 3],
					[4, 5]
				]),
				UUID,
				0,
				4,
				signal
			)
		).rejects.toThrow("overran")
	})

	test("a copy that ends short of the window throws", async () => {
		await expect(readLocalRange(answering(206, [[1, 2]]), UUID, 0, 4, new AbortController().signal)).rejects.toThrow("short")
	})

	test("abort rejects with an AbortError", async () => {
		const controller = new AbortController()
		const fetchFn = vi.fn<typeof fetch>(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(init.signal?.reason as Error)
					})
				})
		)
		const read = readLocalRange(fetchFn, UUID, 0, 4, controller.signal)

		controller.abort()

		await expect(read).rejects.toMatchObject({ name: "AbortError" })
	})
})

describe("openLocalStream", () => {
	test("streams the whole copy without a Range header, or one window with it", async () => {
		const whole = answering(200, [[1, 2, 3]])
		const stream = await openLocalStream(whole, UUID, null, new AbortController().signal)

		expect(headersOf(whole).has("range")).toBe(false)
		expect(stream === null ? null : new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))

		const window = answering(206, [[9]])

		await openLocalStream(window, UUID, { start: 4, end: 5 }, new AbortController().signal)

		expect(headersOf(window).get("range")).toBe("bytes=4-4")
	})

	test("a 404 is null and a 500 throws", async () => {
		const signal = new AbortController().signal

		await expect(openLocalStream(answering(404), UUID, null, signal)).resolves.toBeNull()
		await expect(openLocalStream(answering(500), UUID, null, signal)).rejects.toThrow("500")
	})
})
