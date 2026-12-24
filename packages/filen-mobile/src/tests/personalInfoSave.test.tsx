// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

type HeaderButton = { props: { onPress: () => Promise<void> } }
type GroupButton = { title: string; onPress: () => Promise<void> | void }

const captured = vi.hoisted(() => ({
	rightItems: null as null | (() => HeaderButton[] | null),
	buttons: [] as GroupButton[],
	params: {} as { personal?: string },
	leavePrevented: false,
	onLeave: null as null | ((event: { repeat: () => void }) => void),
	online: true
}))

const mocks = vi.hoisted(() => ({
	updatePersonalInfo: vi.fn(async () => {}),
	accountQueryPatch: vi.fn(),
	markAccountStale: vi.fn(),
	inputPrompt: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
	choose: vi.fn(async (_options: { choices: { value: string }[] }): Promise<string | null> => null),
	showActionSheet: vi.fn((_options: { buttons: GroupButton[] }) => {})
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/shared", async () => ({ ...(await import("@/tests/mocks/filenShared")), COUNTRIES: ["Austria", "Germany"] }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsScrollView", () => ({ SettingsScrollView: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) => {
		captured.buttons = buttons

		return null
	}
}))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: ({ rightItems }: { rightItems: () => HeaderButton[] | null }) => {
		captured.rightItems = rightItems

		return null
	}
}))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("expo-router", () => ({
	useLocalSearchParams: () => captured.params,
	usePreventRemove: (prevented: boolean, onLeave: (event: { repeat: () => void }) => void) => {
		captured.leavePrevented = prevented
		captured.onLeave = onLeave
	}
}))
vi.mock("@/lib/prompts", () => ({ default: { choose: mocks.choose } }))
vi.mock("@/lib/router", () => ({ goBackIfPossible: vi.fn() }))
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({ color: "blue" }) }))
vi.mock("@/queries/useAccount.query", () => ({ accountQueryPatch: mocks.accountQueryPatch, markAccountStale: mocks.markAccountStale }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: mocks.inputPrompt }))
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: { updatePersonalInfo: mocks.updatePersonalInfo } }) }
}))
vi.mock("@/lib/serializer", () => ({
	deserializeRouteParam: (serialized: string | undefined) => (serialized ? JSON.parse(serialized) : null)
}))
vi.mock("@/providers/actionSheet.provider", () => ({ actionSheet: { show: mocks.showActionSheet } }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => captured.online }))

import Personal from "@/features/settings/screens/personal"
import alerts from "@/lib/alerts"
import { hasUnsavedEdits } from "@/lib/unsavedEdits"

const seed = {
	firstName: "Ada",
	lastName: null,
	companyName: null,
	vatId: null,
	street: null,
	streetNumber: null,
	city: null,
	postalCode: null,
	country: null
}

async function edit(value = "Acme", title = "company_name"): Promise<void> {
	mocks.inputPrompt.mockResolvedValueOnce(value)

	const company = captured.buttons.find(button => button.title === title)

	await act(async () => {
		await company?.onPress()
	})
}

async function pickCountry(country: string): Promise<void> {
	await act(async () => {
		await captured.buttons.find(button => button.title === "country")?.onPress()
		await mocks.showActionSheet.mock.lastCall?.[0].buttons.find(button => button.title === country)?.onPress()
	})
}

async function editCompanyAndSave(value = "Acme", title = "company_name"): Promise<void> {
	await edit(value, title)

	const save = captured.rightItems?.()?.[0]

	await act(async () => {
		await save?.props.onPress()
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	captured.params = { personal: JSON.stringify(seed) }
	captured.rightItems = null
	captured.buttons = []
	captured.online = true
})

afterEach(() => {
	cleanup()
})

describe("Personal save", () => {
	it("patches the account cache with exactly the object the server accepted", async () => {
		render(<Personal />)

		await editCompanyAndSave()

		const saved = { ...seed, companyName: "Acme" }

		expect(mocks.updatePersonalInfo).toHaveBeenCalledWith(saved)
		expect(mocks.accountQueryPatch).toHaveBeenCalledTimes(1)
		expect(mocks.accountQueryPatch).toHaveBeenCalledWith({ personal: saved })
	})

	it("leaves the cache alone when the save fails", async () => {
		mocks.updatePersonalInfo.mockRejectedValueOnce(new Error("offline"))

		render(<Personal />)

		await editCompanyAndSave()

		expect(mocks.updatePersonalInfo).toHaveBeenCalledTimes(1)
		expect(mocks.accountQueryPatch).not.toHaveBeenCalled()
	})

	// The server rejects "" and clears a field sent as undefined.
	it("clears an emptied field, sending it as undefined", async () => {
		render(<Personal />)

		await editCompanyAndSave("", "first_name")

		const saved = { ...seed, firstName: undefined }

		expect(mocks.inputPrompt.mock.calls[0]?.[2]).toEqual({ trim: true, allowEmpty: true })
		expect(mocks.updatePersonalInfo).toHaveBeenCalledWith(saved)
		expect(mocks.accountQueryPatch).toHaveBeenCalledWith({ personal: saved })
		expect(mocks.markAccountStale).not.toHaveBeenCalled()
	})

	// The server stores its own normalized VAT ID.
	it("marks the account stale after saving a VAT ID", async () => {
		render(<Personal />)

		await editCompanyAndSave("DE123", "vat_id")

		expect(mocks.markAccountStale).toHaveBeenCalledOnce()
	})

	it("drops the save button after a save, until the next edit", async () => {
		render(<Personal />)

		await editCompanyAndSave()

		expect(captured.rightItems?.()).toBeNull()

		await edit("Main St", "street")

		expect(captured.rightItems?.()).toHaveLength(1)
	})

	it("keeps the save button after a failed save", async () => {
		mocks.updatePersonalInfo.mockRejectedValueOnce(new Error("offline"))

		render(<Personal />)

		await editCompanyAndSave()

		expect(captured.rightItems?.()).toHaveLength(1)
	})
})

describe("leaving Personal", () => {
	async function leave(answer: string | null): Promise<ReturnType<typeof vi.fn>> {
		const repeat = vi.fn()

		mocks.choose.mockResolvedValueOnce(answer)

		await act(async () => {
			captured.onLeave?.({ repeat })
		})

		return repeat
	}

	it("is held only while there are unsaved edits", async () => {
		const { unmount } = render(<Personal />)

		expect(captured.leavePrevented).toBe(false)
		expect(hasUnsavedEdits()).toBe(false)

		await edit()

		expect(captured.leavePrevented).toBe(true)
		expect(hasUnsavedEdits()).toBe(true)

		unmount()

		expect(hasUnsavedEdits()).toBe(false)
	})

	it("is free after a prompt saved with the value it already had", async () => {
		render(<Personal />)
		await edit("Ada", "first_name")
		await edit("", "street")

		expect(captured.leavePrevented).toBe(false)
		expect(captured.rightItems?.()).toBeNull()
	})

	it("is free again once an edit is undone", async () => {
		render(<Personal />)
		await edit("Grace", "first_name")

		expect(captured.leavePrevented).toBe(true)

		await edit("Ada", "first_name")

		expect(captured.leavePrevented).toBe(false)
	})

	it("is held by another country only", async () => {
		captured.params = { personal: JSON.stringify({ ...seed, country: "Germany" }) }
		render(<Personal />)
		await pickCountry("Germany")

		expect(captured.leavePrevented).toBe(false)

		await pickCountry("Austria")

		expect(captured.leavePrevented).toBe(true)
	})

	it("asks once when left twice before the answer", async () => {
		render(<Personal />)
		await edit()

		const repeat = vi.fn()
		let answer: (value: string | null) => void = () => {}

		mocks.choose.mockReturnValueOnce(new Promise(resolve => (answer = resolve)))

		await act(async () => {
			captured.onLeave?.({ repeat })
			captured.onLeave?.({ repeat })
		})

		await act(async () => {
			answer(null)
		})

		expect(mocks.choose).toHaveBeenCalledOnce()

		await leave(null)

		expect(mocks.choose).toHaveBeenCalledTimes(2)
	})

	it("is free again after a save", async () => {
		render(<Personal />)

		await editCompanyAndSave()

		expect(captured.leavePrevented).toBe(false)
		expect(hasUnsavedEdits()).toBe(false)
	})

	it("saves, then leaves", async () => {
		render(<Personal />)
		await edit()

		const repeat = await leave("save")

		expect(mocks.updatePersonalInfo).toHaveBeenCalledWith({ ...seed, companyName: "Acme" })
		expect(captured.leavePrevented).toBe(false)
		expect(repeat).toHaveBeenCalledOnce()
	})

	it("stays, with the edits, when the save fails", async () => {
		mocks.updatePersonalInfo.mockRejectedValueOnce(new Error("offline"))

		render(<Personal />)
		await edit()

		const repeat = await leave("save")

		expect(repeat).not.toHaveBeenCalled()
		expect(captured.leavePrevented).toBe(true)
	})

	it("leaves without saving on discard", async () => {
		render(<Personal />)
		await edit()

		const repeat = await leave("discard")

		expect(mocks.updatePersonalInfo).not.toHaveBeenCalled()
		expect(captured.leavePrevented).toBe(false)
		expect(repeat).toHaveBeenCalledOnce()
	})

	it("stays on cancel", async () => {
		render(<Personal />)
		await edit()

		const repeat = await leave(null)

		expect(repeat).not.toHaveBeenCalled()
		expect(captured.leavePrevented).toBe(true)
	})

	it("offers no save while offline", async () => {
		captured.online = false

		render(<Personal />)
		await edit()
		await leave(null)

		expect(mocks.choose.mock.calls[0]?.[0].choices.map(choice => choice.value)).toEqual(["discard"])
	})

	it("stays and says why when the connection was lost while the question was open", async () => {
		const { rerender } = render(<Personal />)

		await edit()

		const repeat = vi.fn()
		let answer: (value: string) => void = () => {}

		mocks.choose.mockReturnValueOnce(new Promise(resolve => (answer = resolve)))

		await act(async () => {
			captured.onLeave?.({ repeat })
		})

		captured.online = false
		rerender(<Personal />)

		await act(async () => {
			answer("save")
		})

		expect(mocks.updatePersonalInfo).not.toHaveBeenCalled()
		expect(repeat).not.toHaveBeenCalled()
		expect(alerts.error).toHaveBeenCalledExactlyOnceWith(new Error("youre_offline"))
		expect(captured.leavePrevented).toBe(true)
	})
})
