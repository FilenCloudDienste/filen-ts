import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { createNotifier, HELD_MAX, mountsAlertOpens, type NotificationOptions, syncAlertOpens } from "../main/notifications.ts"

class FakeNotification extends EventEmitter {
	show = vi.fn()
	close = vi.fn()
	readonly options: NotificationOptions

	constructor(options: NotificationOptions) {
		super()
		this.options = options
	}
}

function setup({ platform = "darwin", supported = true }: { platform?: NodeJS.Platform; supported?: boolean } = {}) {
	const created: FakeNotification[] = []
	const prefs = { sound: false }
	const notifier = createNotifier({
		platform,
		supported: () => supported,
		sound: () => prefs.sound,
		create: options => {
			const notification = new FakeNotification(options)

			created.push(notification)

			return notification
		}
	})

	return { notifier, created, prefs }
}

function at(created: FakeNotification[], index: number): FakeNotification {
	const notification = created.at(index)

	if (notification === undefined) {
		throw new Error("no notification")
	}

	return notification
}

describe("createNotifier", () => {
	it("is silent unless the notification sound is on, read as each is shown", () => {
		const { notifier, created, prefs } = setup()

		expect(notifier.notify({ title: "Filen", body: "a" })).toBe(true)
		prefs.sound = true
		notifier.notify({ title: "Filen", body: "b" })

		expect(created.map(({ options }) => options)).toEqual([
			{ title: "Filen", body: "a", silent: true },
			{ title: "Filen", body: "b", silent: false }
		])
		expect(at(created, 0).show).toHaveBeenCalledOnce()
	})

	it("shows nothing and says so where notifications are not supported", () => {
		const { notifier, created } = setup({ supported: false })

		expect(notifier.notify({ title: "Filen", body: "a" })).toBe(false)
		expect(created).toEqual([])
	})

	it("escapes the body's markup on Linux only, never the title", () => {
		const body = 'use Array<string> & <a href="x">y</a> &amp;'
		const shownOn = (platform: NodeJS.Platform) => {
			const { notifier, created } = setup({ platform })

			notifier.notify({ title: "a <b> & c", body })

			return at(created, 0).options
		}

		expect(shownOn("linux")).toMatchObject({
			title: "a <b> & c",
			body: 'use Array&lt;string&gt; &amp; &lt;a href="x"&gt;y&lt;/a&gt; &amp;amp;'
		})
		expect(shownOn("darwin")).toMatchObject({ title: "a <b> & c", body })
		expect(shownOn("win32")).toMatchObject({ title: "a <b> & c", body })
	})

	it("holds each one shown until it is clicked, which runs its own action only", () => {
		const { notifier, created } = setup()
		const first = vi.fn()
		const second = vi.fn()

		notifier.notify({ title: "Filen", body: "a", onClick: first })
		notifier.notify({ title: "Filen", body: "b", onClick: second })
		expect(notifier.held()).toBe(2)

		at(created, 1).emit("click")
		expect(second).toHaveBeenCalledOnce()
		expect(first).not.toHaveBeenCalled()
		expect(notifier.held()).toBe(1)

		at(created, 0).emit("click")
		expect(first).toHaveBeenCalledOnce()
		expect(notifier.held()).toBe(0)
	})

	// Windows keeps a toast that left the screen in its notification centre, where it can still be clicked.
	it.each([
		{ reason: "timedOut", held: 1 },
		{ reason: "applicationHidden", held: 1 },
		{ reason: "userCanceled", held: 0 },
		{ reason: undefined, held: 0 }
	])("holds $held after a close for $reason", ({ reason, held }) => {
		const { notifier, created } = setup()

		notifier.notify({ title: "Filen", body: "a" })
		at(created, 0).emit("close", { reason })

		expect(notifier.held()).toBe(held)
	})

	it("lets go of one that failed to show", () => {
		const { notifier, created } = setup()

		notifier.notify({ title: "Filen", body: "a" })
		at(created, 0).emit("failed", {}, "no")

		expect(notifier.held()).toBe(0)
	})

	// macOS reports support also where the user allows Filen no notifications: only the failure tells.
	it("tells who asked that it was not shown, once, and never for one clicked or closed", () => {
		const { notifier, created } = setup()
		const onFailed = vi.fn()
		const onClick = vi.fn()

		for (const body of ["a", "b", "c"]) {
			notifier.notify({ title: "Filen", body, onClick, onFailed })
		}

		at(created, 0).emit("click")
		at(created, 1).emit("close", { reason: "userCanceled" })
		expect(onFailed).not.toHaveBeenCalled()

		at(created, 2).emit("failed", {}, "no")
		expect(onFailed).toHaveBeenCalledExactlyOnceWith()
		expect(onClick).toHaveBeenCalledOnce()
		expect(notifier.held()).toBe(0)
	})

	it("holds a bounded number, dropping the oldest", () => {
		const { notifier } = setup()

		for (let i = 0; i < HELD_MAX + 5; i++) {
			notifier.notify({ title: "Filen", body: String(i) })
		}

		expect(notifier.held()).toBe(HELD_MAX)
	})

	it("replaces the one shown with the same tag, whose late close does not let go of the new one", () => {
		const { notifier, created } = setup()

		notifier.notify({ title: "a", body: "1", tag: "c1" })
		notifier.notify({ title: "b", body: "1", tag: "c2" })
		notifier.notify({ title: "a", body: "2", tag: "c1" })

		expect(at(created, 0).close).toHaveBeenCalledOnce()
		expect(at(created, 1).close).not.toHaveBeenCalled()
		expect(notifier.held()).toBe(2)

		at(created, 0).emit("close", {})
		expect(notifier.held()).toBe(2)
	})
})

describe("what an alert opens", () => {
	it("opens the first failed role's page", () => {
		expect(mountsAlertOpens(["webdav"])).toEqual({ kind: "mounts", role: "webdav" })
		expect(mountsAlertOpens(["drive", "s3"])).toEqual({ kind: "mounts", role: "drive" })
		expect(mountsAlertOpens([])).toBeNull()
	})

	it("opens the pair that asked last, or Sync when the host failed or no pair asked", () => {
		expect(syncAlertOpens({ state: "running" }, "p1")).toEqual({ kind: "syncPair", pairId: "p1" })
		expect(syncAlertOpens({ state: "running" }, null)).toEqual({ kind: "sync" })
		expect(syncAlertOpens({ state: "failed", reason: "crashLoop" }, "p1")).toEqual({ kind: "sync" })
	})
})
