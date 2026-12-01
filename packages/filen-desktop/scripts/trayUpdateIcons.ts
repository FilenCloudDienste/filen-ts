// One-off generator of the update-ready tray icons: every tray icon with a mark in its top-left quarter (a ring around a
// dot in the macOS templates, a dot elsewhere), in the same sizes and formats. The offline glyph and the syncing and attention
// discs all sit on the right or bottom-right, so the mark never overlaps them. Its output in build/tray is committed;
// nothing runs it at build time. From packages/filen-desktop:
//   pnpm exec esbuild scripts/trayUpdateIcons.ts --bundle --platform=node --format=esm --external:electron --outfile=/tmp/trayUpdateIcons.mjs
//   pnpm exec electron /tmp/trayUpdateIcons.mjs
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { overlay, overlayIco, runInHiddenWindow } from "./trayIconKit.ts"

const TRAY_DIR = path.resolve("build", "tray")

// Runs in the hidden window: a mark of 40 % of the size centred on the top-left quarter, cut out of the icon with a
// 1-px transparent ring around it so it reads apart from the artwork. A template (macOS reads its alpha only, so every
// mark there is the same colour) gets a ring with a dot in its centre, never confused with the syncing variant's plain
// ring or the attention variant's solid disc; any other icon gets an opaque green disc, apart from the blue syncing and
// red attention discs.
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

	if (template) {
		// A ring about 1.1 px wide at 16 px and 2.2 px at 32, inside the disc's outline, around a dot of a quarter of its
		// radius: the gap between them stays clear at either scale.
		const width = 0.07 * size

		context.fillStyle = "#000000"
		context.strokeStyle = "#000000"
		context.lineWidth = width
		context.beginPath()
		context.arc(centre, centre, radius - width / 2, 0, 2 * Math.PI)
		context.stroke()
		context.beginPath()
		context.arc(centre, centre, 0.25 * radius, 0, 2 * Math.PI)
		context.fill()
	} else {
		context.fillStyle = "#34c759"
		context.beginPath()
		context.arc(centre, centre, radius, 0, 2 * Math.PI)
		context.fill()
	}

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
