import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { runningAppImage } from "../main/appImage.ts"

const IMAGE = "/home/u/Filen.AppImage"

describe("runningAppImage", () => {
	let dir: string
	let mount: string

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "filen-appimage-")))
		mount = path.join(dir, ".mount_Filen")
		mkdirSync(mount)
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	it("is the image whose mount holds this executable", () => {
		expect(runningAppImage({ APPIMAGE: IMAGE, APPDIR: mount }, path.join(mount, "filen"))).toBe(IMAGE)
	})

	it.runIf(process.platform !== "win32")("resolves a mount below a linked temporary directory", () => {
		const link = path.join(dir, "tmp")

		symlinkSync(dir, link)

		expect(runningAppImage({ APPIMAGE: IMAGE, APPDIR: path.join(link, ".mount_Filen") }, path.join(mount, "filen"))).toBe(IMAGE)
	})

	it("is none when another program's AppImage passed its variables on, still mounted or not", () => {
		const env = { APPIMAGE: "/home/u/Terminal.AppImage", APPDIR: mount }

		expect(runningAppImage(env, path.join(dir, "opt", "Filen", "filen"))).toBeNull()
		expect(runningAppImage(env, `${mount}2/filen`)).toBeNull()

		rmSync(mount, { recursive: true })

		expect(runningAppImage(env, path.join(dir, "opt", "Filen", "filen"))).toBeNull()
	})

	it("is none without the variables", () => {
		expect(runningAppImage({}, "/opt/Filen/filen")).toBeNull()
		expect(runningAppImage({ APPIMAGE: "", APPDIR: "" }, "/opt/Filen/filen")).toBeNull()
	})

	it("trusts an image without a mount directory", () => {
		expect(runningAppImage({ APPIMAGE: IMAGE }, "/opt/Filen/filen")).toBe(IMAGE)
	})
})
