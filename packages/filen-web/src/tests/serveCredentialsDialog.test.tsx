// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DesktopCredentialProtocol } from "@filen/shared/desktop"

// The rule under the secret field is the one the shell judges that protocol's credentials by.

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => undefined, desktopPlatform: () => "linux" }))

import "@/lib/i18n"
import { ServeCredentials } from "@/features/mounts/components/serveCredentials"

function open(protocol: DesktopCredentialProtocol): string {
	render(
		createElement(ServeCredentials, {
			credentials: { protocol, revealed: null, revealing: false, toggle: () => undefined, changed: () => undefined }
		})
	)
	fireEvent.click(screen.getByRole("button", { name: "Use your own credentials" }))

	const secret = document.querySelector("[id$='-secret']")
	const hint = document.getElementById(secret?.getAttribute("aria-describedby") ?? "")

	return hint?.textContent ?? ""
}

afterEach(cleanup)

describe("the hint under a custom secret", () => {
	it("states the length of an S3 secret key", () => {
		expect(open("s3")).toMatch(/16 to 128/)
	})

	it("states the length of a password", () => {
		expect(open("webdav")).toMatch(/12 characters/)
	})
})
