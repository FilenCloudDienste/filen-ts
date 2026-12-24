import { test, expect } from "./fixtures"
import { openArchive, openCompressDialog } from "./helpers/archive"
import { trackCspViolations } from "./helpers/csp"
import { FIXTURE_FILES, openFixtureRows } from "./helpers/fixtures"
import { boxOf } from "./helpers/geometry"
import { bootTo, LAZY_VIEWER_TIMEOUT_MS, openTransfers, waitForListingSettled } from "./helpers/listing"
import { gotoSettings, openSettingsSection } from "./helpers/settings"

// The narrow-viewport shell contract: below the layout breakpoint no module sidebar sits in the shell
// row, the rail's one drawer trigger reaches it, picking a destination closes it again, and both drive
// chrome rows stay inside the card.
//
// READ-ONLY BY CONSTRUCTION: this spec only navigates and asserts — no note/chat creates, no uploads,
// nothing to clean up, so it is net-zero against the shared account without a teardown of its own.
test.describe("narrow viewport", () => {
	test.use({ viewport: { width: 390, height: 844 } })

	test("no sidebar sits in the row, the rail's trigger opens it, and the drive chrome rows fit", async ({ page }) => {
		await bootTo(page)
		await waitForListingSettled(page)

		// <aside> is unique to the five module sidebars, so an <aside> inside the shell row means exactly
		// "a module sidebar sits in the row". Probed as raw elements scoped to the row (the <main>'s own
		// parent), NOT through getByRole("complementary"): role queries skip anything under an
		// `aria-hidden` subtree, and Base UI's markOthers stamps exactly that on the whole shell while a
		// modal is open — a startup reminder that mounts just after its dismissal window would make a
		// role-based absence check pass without ever looking at the row. The row scope is also what keeps
		// the drawer's own copy out: appShell mounts the panel in exactly one of the two slots, and on
		// narrow that slot is the drawer's portal, which hangs off <body> rather than the row.
		await expect(page.locator("main").locator("xpath=..").locator("aside")).toHaveCount(0)
		await expect(page.getByRole("navigation", { name: "Filen" })).toBeVisible()

		// Both drive chrome rows must sit fully inside the viewport, not merely intersect it — the default
		// ratio (> 0) passes on an element clipped against the content card's own overflow.
		await expect(page.getByRole("searchbox", { name: /^Search in / })).toBeInViewport({ ratio: 1 })
		await expect(page.getByRole("button", { name: "New", exact: true })).toBeInViewport({ ratio: 1 })

		await page.getByRole("button", { name: "Open navigation", exact: true }).click()

		// A sidebar-only destination, never a breadcrumb — proof the panel itself is presented.
		const recents = page.getByRole("link", { name: "Recents", exact: true })
		await expect(recents).toBeVisible()

		await page.keyboard.press("Escape")

		// toBeHidden rather than toHaveCount(0): the closed drawer keeps the panel mounted behind the HTML
		// `hidden` attribute, which satisfies both, and this still holds if that ever changes.
		await expect(recents).toBeHidden()
	})

	test("every settings section is reachable, and picking one closes the drawer", async ({ page }) => {
		await gotoSettings(page)

		const sections = ["Account", "Security", "Appearance", "Office", "Events", "Plans", "Billing", "Advanced"]

		// The positive control the hidden-loop below needs: every one of those links is equally "hidden"
		// on a settings shell that never rendered at all, so the loop would pass vacuously. This trigger
		// exists ONLY in the narrow layout, so it says both that the shell is up and that it chose the
		// layout this whole spec is about.
		const drawerTrigger = page.getByRole("button", { name: "Open navigation", exact: true })
		await expect(drawerTrigger).toBeVisible()

		for (const label of sections) {
			await expect(page.getByRole("link", { name: label, exact: true })).toBeHidden()
		}

		await drawerTrigger.click()

		for (const label of sections) {
			await expect(page.getByRole("link", { name: label, exact: true })).toBeVisible()
		}

		await openSettingsSection(page, "Security")

		// The drawer closed itself on the navigation, so neither it nor the panel it hosts is presented.
		await expect(page.getByRole("dialog")).toHaveCount(0)
		await expect(page.getByRole("complementary")).toHaveCount(0)
	})

	test("picking what is already open closes the drawer too", async ({ page }) => {
		await gotoSettings(page)

		const drawerTrigger = page.getByRole("button", { name: "Open navigation", exact: true })

		await drawerTrigger.click()
		await expect(page.getByRole("link", { name: "Account", exact: true })).toBeVisible()
		await openSettingsSection(page, "Account")
		await expect(page.getByRole("dialog")).toHaveCount(0)

		await drawerTrigger.click()
		await openSettingsSection(page, "Appearance")
		await expect(page.getByRole("dialog")).toHaveCount(0)

		// A search result on the page already open: it rings a row there, which the drawer would cover.
		await drawerTrigger.click()
		await page.getByRole("combobox", { name: "Search settings", exact: true }).fill("theme")
		await page
			.getByRole("option", { name: /^Theme/ })
			.first()
			.click()
		await expect(page.getByRole("dialog")).toHaveCount(0)
		await expect(page).toHaveURL(/\/settings\/appearance$/)
	})

	test("the drive Name column survives 390px and the secondary columns return at desktop", async ({ page }) => {
		await bootTo(page)

		const { hasItems } = await waitForListingSettled(page)

		// The Size/Modified header spans live inside the listing's own rendered content, which the empty
		// branch never reaches. Asserted rather than skipped on: the fixtures-setup project this lane
		// depends on puts its run-scoped root directory at the account root before any spec starts, so an
		// empty root is a broken run, and skipping would report it as a pass. Both strings are unique
		// while menus are closed: the sort menu's trigger renders only "Sort by" and its own items live
		// inside a closed dropdown.
		expect(hasItems).toBe(true)

		const size = page.getByText("Size", { exact: true })
		const modified = page.getByText("Modified", { exact: true })

		// toHaveCount(1) first, so a DELETED header cannot produce a false pass on the hidden assertions.
		await expect(size).toHaveCount(1)
		await expect(modified).toHaveCount(1)
		await expect(size).toBeHidden()
		await expect(modified).toBeHidden()

		// 768px is the width the shell itself makes tightest — the sidebar returns to the row there, so the
		// card is at its narrowest just above the breakpoint and Modified must still be out.
		await page.setViewportSize({ width: 768, height: 800 })
		await expect(size).toBeVisible()
		await expect(modified).toBeHidden()

		// Desktop: today's layout, both columns present.
		await page.setViewportSize({ width: 1280, height: 800 })
		await expect(size).toBeVisible()
		await expect(modified).toBeVisible()
	})

	test("the transfers toolbar is fully reachable", async ({ page }) => {
		// Entered through the rail rather than a hard goto to /transfers: the rail's own link is part of
		// what "reachable at 390px" means. No listing assertion is wanted here, so bootTo's shell barrier
		// is the right half of THE RULE (helpers/listing.ts), not waitForListingSettled.
		await bootTo(page)

		await openTransfers(page)

		// With no active transfers these are disabled but still rendered — which is what keeps this test
		// net-zero. Their accessible names come from the same i18n keys as the labels the narrow layout
		// sheds, so this is also the proof that shedding a label changed no accessible name.
		for (const name of ["Pause all", "Resume all", "Cancel all", "Clear finished"]) {
			const button = page.getByRole("button", { name, exact: true })

			await expect(button).toBeVisible()
			// Effectively ratio: 1, matching the drive chrome assertions above — the toolbar's contract is
			// "shed labels, then wrap, never scroll, never clip" (transfers.tsx), and the default ratio
			// (> 0) passes on a button clipped almost entirely off a 390px viewport. 0.99 rather than a
			// literal 1: these four buttons are sized by their own rendered text, so a sub-pixel width from
			// a font metric that differs between the local and CI Chromium builds can leave a fraction of
			// the last one's box outside a viewport it demonstrably fits.
			await expect(button).toBeInViewport({ ratio: 0.99 })
		}
	})

	// A picture among others has the fullest header: Edit, the pager, the slideshow, Download, the menu and Close, and
	// where the device can run the assistant (as here, not on a phone) its toggle, which leaves 32px to the name at 320px.
	test("the preview header's name never runs under its buttons, which all fit", async ({ page }) => {
		const [name] = FIXTURE_FILES["preview-image"]

		await bootTo(page)

		const { listbox } = await openFixtureRows(page, "preview-image")

		await listbox.getByRole("option", { name }).dblclick()

		const preview = page.getByRole("dialog", { name, exact: true })
		const edit = preview.getByRole("button", { name: "Edit", exact: true })

		await expect(edit).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })

		for (const width of [430, 390, 360, 320]) {
			await page.setViewportSize({ width, height: 844 })

			for (const label of ["Edit", "Previous file", "Next file", "Slideshow", "Download", "More actions", "Close"]) {
				await expect(preview.getByRole("button", { name: label, exact: true })).toBeInViewport({ ratio: 1 })
			}

			// In the menu instead.
			await expect(preview.getByRole("button", { name: "Favorite", exact: true })).toBeHidden()

			// The heading clips what does not fit, so its own box is what must end before the buttons.
			const heading = preview.getByRole("heading", { name, exact: true })
			const title = await boxOf(heading)
			const buttonsStart = (await boxOf(edit)).x

			expect(title.width).toBeGreaterThan(0)
			expect(title.x + title.width).toBeLessThanOrEqual(buttonsStart)

			if (width >= 360) {
				const tail = await boxOf(heading.locator('[aria-hidden="true"]').last())

				expect(tail.x + tail.width).toBeLessThanOrEqual(buttonsStart)
			}
		}
	})

	// Read-only like the rest: a fixture archive is browsed and a compress dialog opened and cancelled.
	// The job-cancel prompt needs a running job, which only the write lane may start.
	test("the archive browser's extracts and the compress dialog fit at 390px", async ({ page }) => {
		const cspViolations = trackCspViolations(page)
		const tree = FIXTURE_FILES["archive-browse"][8]

		await bootTo(page)

		// The fixture descent stretches the page for the virtualizer; back to the phone after it.
		const { listbox } = await openFixtureRows(page, "archive-browse")

		await page.setViewportSize({ width: 390, height: 844 })

		const browser = await openArchive(page, listbox, tree)

		await expect(browser.row("readme.txt")).toBeVisible()

		for (const name of ["Extract selected", "Extract all"]) {
			await expect(browser.overlay.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 })
		}

		await browser.close()

		const dialog = await openCompressDialog(page, listbox, [tree])

		// The dialog fits; its form scrolls inside it, the footer at the end of that scroll.
		await expect(dialog.dialog).toBeInViewport({ ratio: 1 })

		for (const name of ["Compress", "Cancel"]) {
			const button = dialog.dialog.getByRole("button", { name, exact: true })

			await button.scrollIntoViewIfNeeded()
			// 0.99 for the transfers toolbar's reason above: a sub-pixel text-sized box.
			await expect(button).toBeInViewport({ ratio: 0.99 })
		}

		await dialog.cancel()
		expect(cspViolations).toEqual([])
	})
})
