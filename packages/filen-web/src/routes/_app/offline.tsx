import { createFileRoute, Outlet, redirect } from "@tanstack/react-router"
import { desktopBridge } from "@/lib/desktop"
import { routeHead } from "@/lib/head/routeHead"
import { i18n } from "@/lib/i18n"

// Offline layout parent: offline.index (/offline, the marked items) and offline.$uuid (/offline/$uuid, a stored
// directory) render into its Outlet. The offline store lives in the desktop app only, so a browser lands on Drive.
export const Route = createFileRoute("/_app/offline")({
	head: routeHead({ title: () => [i18n.t("drive:driveOffline")] }),
	beforeLoad: () => {
		if (desktopBridge() === undefined) {
			throw redirect({ to: "/drive/$", params: { _splat: "" } })
		}
	},
	component: Outlet
})
