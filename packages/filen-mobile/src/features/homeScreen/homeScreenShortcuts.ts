import { isSupported, pin, setLabel, setLabelsByKind } from "@/modules/filen-home-screen"
import secureStore from "@/lib/secureStore"
import { t } from "@/lib/i18n"
import logger from "@/lib/logger"
import { BIOMETRIC_SECURE_STORE_KEY, type Biometric } from "@/features/settings/biometric"
import { PRIVACY_SCREEN_ENABLED_SECURE_STORE_KEY } from "@/features/settings/privacyScreen"
import { targetId, type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"

// The launcher shows a label outside the app lock and keeps it after logout, so a shortcut carries its item's
// name only while signed in with neither the app lock nor the privacy screen on; otherwise it reads "Note",
// "Chat" or "Directory".
class HomeScreenShortcuts {
	private supported: boolean | null = null
	private signedOut = false
	// One operation at a time: each reads the settings and then writes a label, and a name read before a
	// setting was turned on must not be written after hideLabels().
	private queue: Promise<unknown> = Promise.resolve()

	// Read while menus render, so asked once per process.
	public isSupported(): boolean {
		if (this.supported === null) {
			try {
				this.supported = isSupported()
			} catch (e) {
				logger.warn("homeScreen", "Checking for shortcut support failed", { error: e })

				this.supported = false
			}
		}

		return this.supported
	}

	// False when the launcher cannot pin.
	public pin(target: HomeScreenTarget, name: string | null): Promise<boolean> {
		return this.enqueue(async () => await pin(targetId(target), await this.labelFor(target, name)))
	}

	// After a rename, or once the settings that hid the name are off again. Never rejects.
	public refreshLabel(target: HomeScreenTarget, name: string | null): Promise<void> {
		return this.quietly("Refreshing a shortcut label failed", async () => {
			return await setLabel(targetId(target), await this.labelFor(target, name))
		})
	}

	// Takes the names off every pinned shortcut. Never rejects.
	public hideLabels(): Promise<void> {
		return this.quietly("Hiding shortcut labels failed", () => setLabelsByKind(genericLabels()))
	}

	// The latch keeps an operation still queued from writing a name back; the reload after logout resets it.
	public hideLabelsForLogout(): Promise<void> {
		this.signedOut = true

		return this.hideLabels()
	}

	private async labelFor(target: HomeScreenTarget, name: string | null): Promise<string> {
		const label = name?.trim()

		return label && !(await this.hidesNames()) ? label : genericLabels()[target.kind]
	}

	private async hidesNames(): Promise<boolean> {
		if (this.signedOut) {
			return true
		}

		const [biometric, privacyScreen] = await Promise.all([
			secureStore.get<Biometric>(BIOMETRIC_SECURE_STORE_KEY),
			secureStore.get<boolean>(PRIVACY_SCREEN_ENABLED_SECURE_STORE_KEY)
		])

		return this.signedOut || biometric?.enabled === true || privacyScreen === true
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation)

		this.queue = result.catch(() => undefined)

		return result
	}

	private async quietly(failure: string, operation: () => Promise<boolean>): Promise<void> {
		// Not gated on isSupported(): that is about the current launcher pinning new ones, and another launcher
		// may hold pinned ones already.
		try {
			if (!(await this.enqueue(operation))) {
				logger.warn("homeScreen", failure, { reason: "refused by the system" })
			}
		} catch (e) {
			logger.warn("homeScreen", failure, { error: e })
		}
	}
}

function genericLabels(): Record<HomeScreenTarget["kind"], string> {
	return {
		note: t("home_screen_note"),
		chat: t("home_screen_chat"),
		directory: t("directory")
	}
}

const homeScreenShortcuts = new HomeScreenShortcuts()

export default homeScreenShortcuts
