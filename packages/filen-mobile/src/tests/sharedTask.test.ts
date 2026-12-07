import { vi, describe, it, expect } from "vitest"
import { SharedTasks } from "@/lib/sharedTask"

function deferred<T>() {
	let resolve: (value: T) => void = () => {}
	let reject: (error: unknown) => void = () => {}
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})

	return { promise, resolve, reject }
}

// A task that settles when told to, and rejects as soon as its own signal aborts.
function controllableTask() {
	const gate = deferred<string>()
	const signals: AbortSignal[] = []
	const fn = vi.fn(async (signal: AbortSignal) => {
		signals.push(signal)

		return await new Promise<string>((resolve, reject) => {
			signal.addEventListener("abort", () => {
				const error = new Error("Aborted")

				error.name = "AbortError"
				reject(error)
			})

			gate.promise.then(resolve, reject)
		})
	})

	return { fn, signals, finish: gate.resolve }
}

describe("SharedTasks", () => {
	it("runs one task per key for concurrent callers", async () => {
		const tasks = new SharedTasks<string, string>()
		const task = controllableTask()
		const first = tasks.run("k", undefined, task.fn)
		const second = tasks.run("k", new AbortController().signal, task.fn)

		expect(tasks.size).toBe(1)

		task.finish("value")

		await expect(first).resolves.toBe("value")
		await expect(second).resolves.toBe("value")
		expect(task.fn).toHaveBeenCalledTimes(1)
		expect(tasks.size).toBe(0)
	})

	it("rejects an already-aborted signal without starting or joining a task", async () => {
		const tasks = new SharedTasks<string, string>()
		const task = controllableTask()
		const controller = new AbortController()

		controller.abort()

		await expect(tasks.run("k", controller.signal, task.fn)).rejects.toMatchObject({ name: "AbortError" })
		expect(task.fn).not.toHaveBeenCalled()
		expect(tasks.size).toBe(0)
	})

	it("aborts the task only when the last caller with a signal leaves", async () => {
		const tasks = new SharedTasks<string, string>()
		const task = controllableTask()
		const a = new AbortController()
		const b = new AbortController()
		const first = tasks.run("k", a.signal, task.fn)
		const second = tasks.run("k", b.signal, task.fn)

		a.abort()

		await expect(first).rejects.toMatchObject({ name: "AbortError" })
		expect(task.signals[0]?.aborted).toBe(false)

		b.abort()

		await expect(second).rejects.toMatchObject({ name: "AbortError" })
		expect(task.signals[0]?.aborted).toBe(true)
		// A dying task is not joined: the next caller starts fresh.
		expect(tasks.size).toBe(0)

		const fresh = controllableTask()
		const third = tasks.run("k", undefined, fresh.fn)

		fresh.finish("again")

		await expect(third).resolves.toBe("again")
	})

	it("a caller without a signal pins the task", async () => {
		const tasks = new SharedTasks<string, string>()
		const task = controllableTask()
		const a = new AbortController()
		const withSignal = tasks.run("k", a.signal, task.fn)
		const pinned = tasks.run("k", undefined, task.fn)

		a.abort()

		await expect(withSignal).rejects.toMatchObject({ name: "AbortError" })
		expect(task.signals[0]?.aborted).toBe(false)

		task.finish("kept")

		await expect(pinned).resolves.toBe("kept")
	})

	it("an abort after the task settled changes nothing", async () => {
		const tasks = new SharedTasks<string, string>()
		const task = controllableTask()
		const a = new AbortController()
		const pending = tasks.run("k", a.signal, task.fn)

		task.finish("done")

		await expect(pending).resolves.toBe("done")

		a.abort()

		expect(task.signals[0]?.aborted).toBe(false)
		expect(tasks.size).toBe(0)
	})

	it("passes a task failure to every caller", async () => {
		const tasks = new SharedTasks<string, string>()
		const failing = vi.fn(async () => {
			throw new Error("boom")
		})
		const first = tasks.run("k", undefined, failing)
		const second = tasks.run("k", new AbortController().signal, failing)

		await expect(first).rejects.toThrow("boom")
		await expect(second).rejects.toThrow("boom")
		expect(failing).toHaveBeenCalledTimes(1)
	})
})
