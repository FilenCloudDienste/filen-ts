// @vitest-environment happy-dom

import { vi, describe, it, expect, afterEach } from "vitest"
import type { ChatParticipant } from "@filen/sdk-rs"

const mocks = vi.hoisted(() => ({
	getItems: null as ((text: string) => ChatParticipant[]) | null
}))

vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/components/ui/view", () => ({ default: () => null }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/avatar", () => ({ default: () => null }))
vi.mock("@/features/chats/components/chat/input/autocompleteSuggestions", () => ({
	default: ({ getItems }: { getItems: (text: string) => ChatParticipant[] }) => {
		mocks.getItems = getItems

		return null
	}
}))

import { cleanup, render } from "@testing-library/react"
import MentionSuggestions from "@/features/chats/components/chat/input/mentionSuggestions"
import type { Chat } from "@/types"

function person(userId: bigint, email: string, nickName: string): ChatParticipant {
	return { userId, email, nickName } as ChatParticipant
}

const chat = {
	uuid: "chat",
	participants: [
		person(1n, "me@x.io", "André Me"),
		person(2n, "a@x.io", "André A".normalize("NFC")),
		person(3n, "b@x.io", "André B".normalize("NFD")),
		person(4n, "carol@x.io", "Carol")
	]
} as unknown as Chat

function suggested(text: string): bigint[] {
	render(<MentionSuggestions chat={chat} />)

	return mocks.getItems?.(text).map(participant => participant.userId) ?? []
}

// No vitest globals, so testing-library's auto-cleanup never runs.
afterEach(() => {
	cleanup()
})

describe("mention suggestions", () => {
	it.each([
		["composed", "NFC"],
		["decomposed", "NFD"]
	])("find a display name in either Unicode form with a %s token", (_, form) => {
		expect(suggested("@andré".normalize(form))).toEqual([2n, 3n])
	})

	it("list everyone else for a bare trigger", () => {
		expect(suggested("@")).toEqual([2n, 3n, 4n])
	})

	it("match the email", () => {
		expect(suggested("@CAROL@x")).toEqual([4n])
	})

	it("stay empty for text on the line after the trigger", () => {
		expect(suggested("@\ncarol")).toEqual([])
	})
})
