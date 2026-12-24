// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"

type HeaderButton = { props: { accessibilityLabel: string; onPress: () => Promise<void> } }
type GroupButton = { title: string; subTitle?: string; rightItem?: { type: string; value: React.ReactNode; onValueChange?: () => Promise<void> } }
type Password = { tag: string; inner?: string[] }

const { password, PasswordState } = vi.hoisted(() => {
	const password = (tag: string, ...inner: string[]): Password => ({ tag, inner })

	return {
		password,
		PasswordState: { Known: { new: (value: string) => password("Known", value) }, None: { new: () => password("None") } }
	}
})

const h = vi.hoisted(() => ({
	rightItems: undefined as HeaderButton[] | undefined,
	leavePrevented: false,
	onLeave: null as null | ((event: { repeat: () => void }) => void),
	online: true,
	subscribed: true,
	link: null as null | { type: "file"; status: Record<string, unknown> },
	inputPrompt: vi.fn(async (): Promise<string | null> => null),
	choose: vi.fn(async (_options: { choices: { value: string }[] }): Promise<string | null> => null),
	updatePublicLink: vi.fn(async (_args: { edits: Record<string, unknown> }): Promise<string> => "updated"),
	disablePublicLink: vi.fn(async () => {})
}))

const passthrough = vi.hoisted(
	() =>
		({ children }: { children?: unknown }) =>
			children
)

vi.mock("@filen/sdk-rs", () => ({
	PasswordState,
	PasswordState_Tags: { Known: "Known", Hashed: "Hashed", None: "None" },
	PublicLinkExpiration: {
		Never: 0,
		OneHour: 1,
		SixHours: 2,
		OneDay: 3,
		ThreeDays: 4,
		OneWeek: 5,
		TwoWeeks: 6,
		ThirtyDays: 7
	}
}))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/i18n", () => ({ default: { t: (key: string) => key } }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/router", () => ({ goBackIfPossible: vi.fn() }))
vi.mock("@/lib/share", () => ({ shareUrl: vi.fn() }))
vi.mock("@/lib/cache", () => ({ default: { uuidToAnyDriveItem: new Map() } }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "a.txt" }))
vi.mock("@/lib/serializer", () => ({
	deserializeRouteParam: () => ({ type: "file", data: { uuid: "file", undecryptable: false } })
}))
vi.mock("@/lib/prompts", () => ({ default: { choose: h.choose } }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: h.inputPrompt }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => h.online }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/queries/useAccount.query", () => ({
	default: () => ({ status: "success", refetch: vi.fn() }),
	isAccountSubscribed: () => h.subscribed
}))
vi.mock("@/features/drive/queries/useDriveItemPublicLinkStatus.query", () => ({
	default: () => ({ status: "success", fetchStatus: "idle", data: h.link, dataUpdatedAt: Date.now(), refetch: vi.fn() }),
	publicLinkUrlFromStatus: () => "url"
}))
vi.mock("@/features/drive/drive", () => ({
	default: { updatePublicLink: h.updatePublicLink, disablePublicLink: h.disablePublicLink, enablePublicLink: vi.fn() }
}))
vi.mock("@/features/drive/components/item/thumbnail", () => ({ default: () => null }))
vi.mock("@/components/itemIcons", () => ({ DirectoryIcon: () => null }))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/cannotDecryptScreen", () => ({ default: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: passthrough }))
vi.mock("@/components/ui/loadingView", () => ({ LoadingView: () => null }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null, LoadErrorEmpty: () => null }))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/menu", () => ({
	default: ({ buttons }: { buttons: { title: string; onPress: () => void }[] }) =>
		buttons.map(({ title, onPress }) => (
			<button
				key={title}
				type="button"
				onClick={onPress}
			>
				{title}
			</button>
		))
}))
vi.mock("@/components/ui/text", () => ({ default: passthrough }))
vi.mock("@/components/ui/view", () => ({
	View: passthrough,
	GestureHandlerScrollView: passthrough,
	CrossGlassContainerView: passthrough
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableOpacity: ({ children, onPress }: { children: React.ReactNode; onPress: () => void }) => (
		<button
			type="button"
			onClick={onPress}
		>
			{children}
		</button>
	)
}))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) =>
		buttons.map(({ title, subTitle, rightItem }) =>
			rightItem?.type === "switch" ? (
				<button
					key={title}
					type="button"
					onClick={() => void rightItem.onValueChange?.()}
				>
					{title}
				</button>
			) : (
				<div key={title}>
					<span>{subTitle}</span>
					{rightItem?.value}
				</div>
			)
		)
}))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: ({ rightItems }: { rightItems?: HeaderButton[] }) => {
		h.rightItems = rightItems

		return null
	}
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("expo-router", () => ({
	useLocalSearchParams: () => ({ item: "item" }),
	usePreventRemove: (prevented: boolean, onLeave: (event: { repeat: () => void }) => void) => {
		h.leavePrevented = prevented
		h.onLeave = onLeave
	}
}))

import PublicLink from "@/features/publicLink/screen"
import alerts from "@/lib/alerts"

const MASK = "********"

function headerLabels(): string[] {
	return (h.rightItems ?? []).map(item => item.props.accessibilityLabel)
}

async function press(name: string): Promise<void> {
	await act(async () => {
		screen.getByRole("button", { name }).click()
	})
}

async function stagePassword(value: string): Promise<void> {
	h.inputPrompt.mockResolvedValueOnce(value)
	await press("edit")
}

async function save(): Promise<void> {
	await act(async () => {
		await h.rightItems?.[0]?.props.onPress()
	})
}

async function leave(answer: string | null): Promise<ReturnType<typeof vi.fn>> {
	const repeat = vi.fn()

	h.choose.mockResolvedValueOnce(answer)

	await act(async () => {
		h.onLeave?.({ repeat })
	})

	return repeat
}

function setLinkPassword(value: Password): void {
	h.link = { type: "file", status: { linkUuid: "link", password: value, expiration: 0, downloadable: true } }
}

beforeEach(() => {
	vi.clearAllMocks()
	h.online = true
	h.subscribed = true
	h.onLeave = null
	setLinkPassword(password("None"))
})

afterEach(() => {
	cleanup()
})

describe("public link password", () => {
	it("removes a set password with the next save", async () => {
		setLinkPassword(password("Hashed", "hash"))
		render(<PublicLink />)

		expect(screen.queryByText(MASK)).not.toBeNull()

		await press("remove")

		expect(screen.queryByText(MASK)).toBeNull()
		expect(screen.queryByRole("button", { name: "remove" })).toBeNull()

		await save()

		expect(h.updatePublicLink).toHaveBeenCalledWith(expect.objectContaining({ edits: { password: password("None") } }))
	})

	it("offers no removal without a password", () => {
		render(<PublicLink />)

		expect(screen.queryByRole("button", { name: "remove" })).toBeNull()
	})

	it("leaves nothing to save after removing a password that was only staged", async () => {
		render(<PublicLink />)
		await stagePassword("secret")

		expect(screen.queryByText(MASK)).not.toBeNull()
		expect(headerLabels()).toEqual(["save"])

		await press("remove")

		expect(screen.queryByText(MASK)).toBeNull()
		expect(headerLabels()).toEqual(["share"])
		expect(h.leavePrevented).toBe(false)
	})

	it("keeps the other edits after removing a password that was only staged", async () => {
		render(<PublicLink />)
		await stagePassword("secret")
		await press("downloadable")
		await press("remove")
		await save()

		expect(h.updatePublicLink).toHaveBeenCalledWith(expect.objectContaining({ edits: { downloadable: false } }))
	})
})

describe("leaving the public link screen", () => {
	it.each([
		["the expiration it already has is picked", ["never"]],
		["an expiration is changed back", ["one_day", "never"]],
		["downloads are toggled twice", ["downloadable", "downloadable"]]
	])("is free, with nothing to save, when %s", async (_, presses) => {
		render(<PublicLink />)

		for (const name of presses) {
			await press(name)
		}

		expect(h.leavePrevented).toBe(false)
		expect(headerLabels()).toEqual(["share"])
	})

	it("saves only what differs from the link", async () => {
		render(<PublicLink />)
		await press("downloadable")
		await press("downloadable")
		await press("one_day")
		await save()

		expect(h.updatePublicLink).toHaveBeenCalledWith(expect.objectContaining({ edits: { expiration: 3 } }))
	})

	it("saves the edits, then leaves", async () => {
		render(<PublicLink />)

		expect(h.leavePrevented).toBe(false)

		await stagePassword("secret")

		expect(h.leavePrevented).toBe(true)

		const repeat = await leave("save")

		expect(h.updatePublicLink).toHaveBeenCalledWith(expect.objectContaining({ edits: { password: password("Known", "secret") } }))
		expect(h.leavePrevented).toBe(false)
		expect(repeat).toHaveBeenCalledOnce()
	})

	it("stays, with the edits, when the save fails", async () => {
		h.updatePublicLink.mockRejectedValueOnce(new Error("failed"))
		render(<PublicLink />)
		await stagePassword("secret")

		const repeat = await leave("save")

		expect(repeat).not.toHaveBeenCalled()
		expect(h.leavePrevented).toBe(true)
	})

	it.each([
		["gone", "public_link_gone_elsewhere"],
		["replaced", "public_link_replaced_elsewhere"]
	])("stays and says why when the link is %s", async (outcome, message) => {
		h.updatePublicLink.mockResolvedValueOnce(outcome)
		render(<PublicLink />)
		await stagePassword("secret")

		const repeat = await leave("save")

		expect(repeat).not.toHaveBeenCalled()
		expect(alerts.error).toHaveBeenCalledWith(message)
		expect(h.leavePrevented).toBe(false)
	})

	it("is free when the link was disabled elsewhere", async () => {
		const { rerender } = render(<PublicLink />)

		await stagePassword("secret")
		h.link = null
		rerender(<PublicLink />)

		expect(h.leavePrevented).toBe(false)
	})

	it("is held while the account's plan is not known", async () => {
		const { rerender } = render(<PublicLink />)

		await stagePassword("secret")
		h.subscribed = false
		rerender(<PublicLink />)

		expect(h.leavePrevented).toBe(true)

		const repeat = await leave("discard")

		expect(repeat).toHaveBeenCalledOnce()
	})

	it("is held offline too, where neither saving nor sharing is offered", async () => {
		h.online = false
		render(<PublicLink />)
		await stagePassword("secret")

		expect(h.leavePrevented).toBe(true)
		expect(headerLabels()).toEqual([])

		const repeat = await leave("discard")

		expect(h.choose.mock.calls[0]?.[0].choices.map(choice => choice.value)).toEqual(["discard"])
		expect(h.updatePublicLink).not.toHaveBeenCalled()
		expect(repeat).toHaveBeenCalledOnce()
	})
})
