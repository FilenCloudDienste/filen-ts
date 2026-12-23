import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createParkedEchoes } from "@filen/shared/parkedEchoes"

type Message = { inner: { uuid: string }; chat: string; text: string }

const message = (uuid: string, chat = "chat-1"): Message => ({ inner: { uuid }, chat, text: "original" })

function setup() {
	const fired: (Message | undefined)[] = []
	const echoes = createParkedEchoes<Message>({ uuidOf: m => m.inner.uuid, chatOf: m => m.chat })

	return {
		fired,
		echoes,
		park: (m: Message) => {
			echoes.park(
				m,
				setTimeout(() => fired.push(echoes.release(m.inner.uuid)), 1000)
			)
		}
	}
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("createParkedEchoes", () => {
	it("hands the message to its own timer once", () => {
		const { fired, echoes, park } = setup()

		park(message("a"))
		vi.advanceTimersByTime(1000)

		expect(fired).toEqual([message("a")])
		expect(echoes.release("a")).toBeUndefined()
	})

	it("folds every amendment into the parked message", () => {
		const { fired, echoes, park } = setup()

		park(message("a"))

		expect(echoes.amend("a", m => ({ ...m, text: `${m.text} edited` }))).toBe(true)
		expect(echoes.amend("a", m => ({ ...m, text: `${m.text} twice` }))).toBe(true)
		expect(echoes.amend("unknown", m => m)).toBe(false)

		vi.advanceTimersByTime(1000)

		expect(fired).toEqual([{ ...message("a"), text: "original edited twice" }])
	})

	it("cancels a parked message and says whether there was one", () => {
		const { fired, echoes, park } = setup()

		park(message("a"))

		expect(echoes.cancel("a")).toBe(true)
		expect(echoes.cancel("a")).toBe(false)

		vi.advanceTimersByTime(1000)

		expect(fired).toEqual([])
	})

	it("cancels only the given chat's messages", () => {
		const { fired, echoes, park } = setup()

		park(message("a"))
		park(message("b"))
		park(message("c", "chat-2"))
		echoes.cancelForChat("chat-1")
		vi.advanceTimersByTime(1000)

		expect(fired).toEqual([message("c", "chat-2")])
	})
})
