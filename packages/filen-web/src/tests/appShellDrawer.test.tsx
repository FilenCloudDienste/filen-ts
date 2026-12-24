// @vitest-environment jsdom

// The shell's narrow drawers over the real router: any navigation closes them, one to the location already open included,
// while a click a row keeps for its selection leaves them open.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MouseEvent } from "react"
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Link, RouterProvider } from "@tanstack/react-router"
import "@/lib/i18n"
import { isSelectionGesture, selectionAwareLinkClick } from "@/features/drive/lib/listbox"

const { NoComponent } = vi.hoisted(() => ({ NoComponent: () => null }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/lib/desktop", () => ({ isDesktopApp: () => false, desktopBridge: () => undefined }))
vi.mock("@/queries/account", () => ({ useMasterKeysNotExported: () => false }))

// Everything around the drawers, none of which takes part in closing them.
vi.mock("@/features/shell/components/iconRail", () => ({ IconRail: NoComponent }))
vi.mock("@/features/shell/components/driveSidebar", () => ({ DriveSidebar: NoComponent }))
vi.mock("@/features/notes/components/notesSidebar", () => ({ NotesSidebar: NoComponent }))
vi.mock("@/features/contacts/components/contactsSidebar", () => ({ ContactsSidebar: NoComponent }))
vi.mock("@/features/audio/components/playlistsSidebar", () => ({ PlaylistsSidebar: NoComponent }))
vi.mock("@/features/videos/components/videosSidebar", () => ({ VideosSidebar: NoComponent }))
vi.mock("@/features/sync/components/syncSidebar", () => ({ SyncSidebar: NoComponent }))
vi.mock("@/features/mounts/components/mountsSidebar", () => ({ MountsSidebar: NoComponent }))
vi.mock("@/features/shell/components/accountReminders", () => ({ AccountReminders: NoComponent }))
vi.mock("@/features/palette/components/commandPalette", () => ({ CommandPaletteHost: NoComponent }))
vi.mock("@/features/transfers/hooks/useTransfersTitleProgress", () => ({ useTransfersTitleProgress: () => undefined }))
vi.mock("@/features/shell/components/announcementStrip", () => ({ AnnouncementStrip: NoComponent }))
vi.mock("@/features/shell/components/titleStrip", () => ({ TitleStrip: NoComponent }))
vi.mock("@/features/notes/components/syncHost", () => ({ SyncHost: NoComponent }))
vi.mock("@/features/chats/components/syncHost", () => ({ ChatsSyncHost: NoComponent }))
vi.mock("@/features/shell/components/socketHost", () => ({ SocketHost: NoComponent }))
vi.mock("@/features/audio/components/audioPlayerBar", () => ({ AudioPlayerBar: NoComponent }))
vi.mock("@/features/assistant/components/assistantPanel", () => ({ AssistantDrawer: NoComponent, AssistantSidePanel: NoComponent }))
vi.mock("@/features/assistant/tools/navigationBridge", () => ({ AssistantNavigationBridge: NoComponent }))
vi.mock("@/features/assistant/components/assistantHiddenSync", () => ({ AssistantHiddenSync: NoComponent }))
vi.mock("@/features/preview/videoEdit/components/videoReopenHost", () => ({ VideoReopenHost: NoComponent }))
vi.mock("@/features/desktop/components/desktopHost", () => ({ DesktopHost: NoComponent }))
vi.mock("@/features/desktop/components/explorerCommandHost", () => ({ ExplorerCommandHost: NoComponent }))
// A row wired as the chat and note rows are.
vi.mock("@/features/chats/components/chatsSidebar", () => ({
	ChatsSidebar: () => (
		<Link
			to="/chats/$uuid"
			params={{ uuid: "one" }}
			onClick={selectionAwareLinkClick((event: MouseEvent) => isSelectionGesture(event))}
		>
			Chat one
		</Link>
	)
}))

const { AppShell } = await import("@/features/shell/components/appShell")
const { SidebarDrawerTrigger } = await import("@/features/shell/components/sidebarDrawer")
const { useAssistantStore } = await import("@/features/assistant/store/useAssistantStore")
const { registerAllActions } = await import("@/lib/keymap/actions")
const { takeSettingsHighlight } = await import("@/lib/settingsHighlight")

registerAllActions()

function settle(): Promise<void> {
	return act(() => new Promise<void>(resolve => setTimeout(resolve, 50)))
}

async function renderShell(path: string) {
	const root = createRootRoute({
		component: () => (
			<>
				<SidebarDrawerTrigger />
				<AppShell />
			</>
		)
	})
	const router = createRouter({
		history: createMemoryHistory({ initialEntries: [path] }),
		routeTree: root.addChildren(
			["/settings/appearance", "/settings/security", "/chats/$uuid"].map(to =>
				createRoute({ getParentRoute: () => root, path: to, component: () => <p>{to}</p> })
			)
		)
	})

	render(<RouterProvider router={router as never} />)
	await settle()

	return router
}

function drawer(name: string): HTMLElement | null {
	return screen.queryByRole("dialog", { name })
}

async function openDrawer(name: string): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "Open navigation" }))
	await settle()

	expect(drawer(name)).not.toBeNull()
}

beforeEach(() => {
	Element.prototype.scrollIntoView = vi.fn()
	window.scrollTo = vi.fn()
	window.matchMedia = vi.fn((query: string) => Object.assign(new EventTarget(), { matches: false, media: query }) as MediaQueryList)
})

afterEach(() => {
	cleanup()
	takeSettingsHighlight()
	useAssistantStore.setState({ drawerOpen: false })
})

describe("AppShell drawers", () => {
	it("closes when the section already open is picked", async () => {
		await renderShell("/settings/security")
		await openDrawer("Settings")

		fireEvent.click(screen.getByRole("link", { name: "Security" }))
		await settle()

		expect(drawer("Settings")).toBeNull()
	})

	it("closes when a settings search result is on the page already open", async () => {
		await renderShell("/settings/appearance")
		await openDrawer("Settings")

		fireEvent.change(screen.getByRole("combobox", { name: "Search settings" }), { target: { value: "theme" } })

		const [result] = screen.getAllByRole("option")

		if (result === undefined) {
			throw new Error("no search result")
		}

		expect(result.textContent).toContain("Appearance")
		fireEvent.click(result)
		await settle()

		expect(drawer("Settings")).toBeNull()
	})

	it("closes on a navigation elsewhere and on going back", async () => {
		const router = await renderShell("/settings/security")

		await openDrawer("Settings")
		fireEvent.click(screen.getByRole("link", { name: "Appearance" }))
		await settle()

		expect(router.state.location.pathname).toBe("/settings/appearance")
		expect(drawer("Settings")).toBeNull()

		await openDrawer("Settings")
		act(() => {
			router.history.back()
		})
		await settle()

		expect(router.state.location.pathname).toBe("/settings/security")
		expect(drawer("Settings")).toBeNull()
	})

	it("closes the assistant's drawer when it opens the route already open", async () => {
		const router = await renderShell("/settings/security")

		act(() => {
			useAssistantStore.setState({ drawerOpen: true })
		})
		await act(() => router.navigate({ to: "/settings/security" }))

		expect(useAssistantStore.getState().drawerOpen).toBe(false)
	})

	it("stays open for a click the row takes as a selection", async () => {
		await renderShell("/chats/one")
		await openDrawer("Chats")

		fireEvent.click(screen.getByRole("link", { name: "Chat one" }), { ctrlKey: true })
		await settle()

		expect(drawer("Chats")).not.toBeNull()

		fireEvent.click(screen.getByRole("link", { name: "Chat one" }))
		await settle()

		expect(drawer("Chats")).toBeNull()
	})
})
