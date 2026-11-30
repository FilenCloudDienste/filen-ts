// One-off generator of the offline tray icons: each idle icon with a cloud-off glyph in its bottom-right corner, in
// the same sizes and formats. Its output in build/tray is committed; nothing runs it at build time. From
// packages/filen-desktop:
//   pnpm exec esbuild scripts/trayOfflineIcons.ts --bundle --platform=node --format=esm --external:electron --outfile=/tmp/trayOfflineIcons.mjs
//   pnpm exec electron /tmp/trayOfflineIcons.mjs
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { overlay, overlayIco, runInHiddenWindow } from "./trayIconKit.ts"

const TRAY_DIR = path.resolve("build", "tray")

// lucide cloud-off (ISC), 24×24 viewBox, as lucide-react 1.61.0 ships it.
const CLOUD_OFF = [
	"M10.94 5.274A7 7 0 0 1 15.71 10h1.79a4.5 4.5 0 0 1 4.222 6.057",
	"M18.796 18.81A4.5 4.5 0 0 1 17.5 19H9A7 7 0 0 1 5.79 5.78",
	"m2 2 20 20"
]

// Runs in the hidden window: clears a disc in the bottom-right quarter and draws the glyph there. A template gets the
// glyph alone in solid black (macOS reads its alpha only). Any other icon gets an opaque badge, as its syncing and
// attention variants have: a grey disc with the glyph in white, which reads on light and dark taskbars alike.
const OVERLAY = `async (source, size, template, glyph) => {
	const image = new Image()
	image.src = source
	await image.decode()

	const canvas = document.createElement("canvas")
	canvas.width = size
	canvas.height = size

	const context = canvas.getContext("2d", { colorSpace: "srgb" })
	context.drawImage(image, 0, 0, size, size)

	context.globalCompositeOperation = "destination-out"
	context.beginPath()
	context.arc(0.75 * size, 0.75 * size, 0.3 * size, 0, 2 * Math.PI)
	context.fill()
	context.globalCompositeOperation = "source-over"

	if (!template) {
		context.fillStyle = "#6b6b6b"
		context.beginPath()
		context.arc(0.75 * size, 0.75 * size, 0.3 * size, 0, 2 * Math.PI)
		context.fill()
	}

	// The glyph centred on the disc: 0.5 × size alone, 0.4 × size inside a badge, with a heavier line to stay legible.
	const scale = template ? 0.5 : 0.4
	context.translate((0.75 - scale / 2) * size, (0.75 - scale / 2) * size)
	context.scale((scale * size) / 24, (scale * size) / 24)
	context.lineWidth = template ? 2 : 3
	context.lineCap = "round"
	context.lineJoin = "round"
	context.strokeStyle = template ? "#000000" : "#ffffff"

	for (const d of glyph) {
		context.stroke(new Path2D(d))
	}

	return canvas.toDataURL("image/png")
}`

const PNGS: readonly { from: string; to: string; template: boolean }[] = [
	{ from: "tray.png", to: "tray-offline.png", template: false },
	{ from: "trayTemplate.png", to: "trayOfflineTemplate.png", template: true },
	{ from: "trayTemplate@2x.png", to: "trayOfflineTemplate@2x.png", template: true }
]

runInHiddenWindow(async window => {
	for (const { from, to, template } of PNGS) {
		const png = await overlay(window, OVERLAY, readFileSync(path.join(TRAY_DIR, from)), template, [CLOUD_OFF])

		writeFileSync(path.join(TRAY_DIR, to), png)
	}

	writeFileSync(
		path.join(TRAY_DIR, "tray-offline.ico"),
		await overlayIco(window, OVERLAY, readFileSync(path.join(TRAY_DIR, "tray.ico")), [CLOUD_OFF])
	)
})
