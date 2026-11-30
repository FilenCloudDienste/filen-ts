// One-off generator of the update-ready tray icons: every tray icon with a dot in its top-left quarter, in the same
// sizes and formats. The offline glyph and the syncing and attention discs all sit on the right or bottom-right, so
// the dot never overlaps them. Its output in build/tray is committed; nothing runs it at build time. From
// packages/filen-desktop:
//   pnpm exec esbuild scripts/trayUpdateIcons.ts --bundle --platform=node --format=esm --external:electron --outfile=/tmp/trayUpdateIcons.mjs
//   pnpm exec electron /tmp/trayUpdateIcons.mjs
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { overlay, overlayIco, runInHiddenWindow } from "./trayIconKit.ts"

const TRAY_DIR = path.resolve("build", "tray")

// Runs in the hidden window: a disc of 40 % of the size centred on the top-left quarter, cut out of the icon with a
// 1-px transparent ring around it so it reads apart from the artwork. A template gets it in solid black (macOS reads
// its alpha only); any other icon gets an opaque green, apart from the blue syncing and red attention discs.
const OVERLAY = `async (source, size, template) => {
	const image = new Image()
	image.src = source
	await image.decode()

	const canvas = document.createElement("canvas")
	canvas.width = size
	canvas.height = size

	const context = canvas.getContext("2d", { colorSpace: "srgb" })
	context.drawImage(image, 0, 0, size, size)

	const centre = 0.25 * size
	const radius = 0.2 * size

	context.globalCompositeOperation = "destination-out"
	context.beginPath()
	context.arc(centre, centre, radius + 1, 0, 2 * Math.PI)
	context.fill()
	context.globalCompositeOperation = "source-over"

	context.fillStyle = template ? "#000000" : "#34c759"
	context.beginPath()
	context.arc(centre, centre, radius, 0, 2 * Math.PI)
	context.fill()

	return canvas.toDataURL("image/png")
}`

const STATES = ["", "syncing", "offline", "attention"] as const

function templateName(state: (typeof STATES)[number], update: boolean, scale: string): string {
	return `tray${state.charAt(0).toUpperCase()}${state.slice(1)}${update ? "Update" : ""}Template${scale}.png`
}

runInHiddenWindow(async window => {
	for (const state of STATES) {
		const plain = state === "" ? "tray" : `tray-${state}`

		writeFileSync(
			path.join(TRAY_DIR, `${plain}-update.png`),
			await overlay(window, OVERLAY, readFileSync(path.join(TRAY_DIR, `${plain}.png`)), false)
		)
		writeFileSync(
			path.join(TRAY_DIR, `${plain}-update.ico`),
			await overlayIco(window, OVERLAY, readFileSync(path.join(TRAY_DIR, `${plain}.ico`)))
		)

		for (const scale of ["", "@2x"]) {
			const png = await overlay(window, OVERLAY, readFileSync(path.join(TRAY_DIR, templateName(state, false, scale))), true)

			writeFileSync(path.join(TRAY_DIR, templateName(state, true, scale)), png)
		}
	}
})
