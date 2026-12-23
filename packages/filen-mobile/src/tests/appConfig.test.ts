import { join } from "node:path"
import { describe, it, expect, vi } from "vitest"
import type { ExpoConfig } from "expo/config"
import { withPlugins } from "expo/config-plugins"
// app.config.ts sits outside src/, so no "@/" alias
import appConfig from "../../app.config"

// Only lets the Expo CLI load TypeScript; vitest transforms the config itself
vi.mock("ts-node/register", () => ({}))

const PROJECT_ROOT = join(__dirname, "..", "..")

function evaluate(): ExpoConfig {
	return appConfig({
		config: {},
		projectRoot: PROJECT_ROOT,
		staticConfigPath: null,
		packageJsonPath: null
	})
}

function pluginEntry(config: ExpoConfig, name: string): [string, Record<string, unknown>] {
	const entry = config.plugins?.find(plugin => Array.isArray(plugin) && plugin[0] === name)

	if (!Array.isArray(entry)) {
		throw new Error(`${name} is not configured with options`)
	}

	return [name, entry[1]]
}

describe("app.config", () => {
	it("declares photo and video access but no audio access once the media library plugin ran", () => {
		const config = evaluate()
		const entry = pluginEntry(config, "expo-media-library")

		expect(config.android?.permissions).not.toContain("READ_MEDIA_AUDIO")
		expect(entry[1]["granularPermissions"]).toEqual(["photo", "video"])

		// The plugin declares permissions of its own, so the app's list alone proves nothing
		const { android } = withPlugins({ ...config, _internal: { projectRoot: PROJECT_ROOT } }, [entry])
		const permissions = (android?.permissions ?? []).map(permission => permission.replace(/^android\.permission\./, ""))

		expect(permissions).not.toContain("READ_MEDIA_AUDIO")
		expect(permissions).toEqual(
			expect.arrayContaining(["READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", "READ_MEDIA_VISUAL_USER_SELECTED", "ACCESS_MEDIA_LOCATION"])
		)
	})

	it("explains photo access, not camera access, in the photo library prompt", () => {
		const config = evaluate()
		const photosPermission = pluginEntry(config, "expo-media-library")[1]["photosPermission"]

		expect(photosPermission).toMatch(/access to your photos/)
		expect(photosPermission).not.toMatch(/camera/)
		// Both plugins write NSPhotoLibraryUsageDescription, so a difference makes the prompt depend on plugin order
		expect(pluginEntry(config, "expo-image-picker")[1]["photosPermission"]).toBe(photosPermission)
	})
})
