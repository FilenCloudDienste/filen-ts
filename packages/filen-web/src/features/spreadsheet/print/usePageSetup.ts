import { useEffect, useState } from "react"
import type { SheetId, SheetLayout } from "@filen/office/core/sheet"
import type { SheetPageSetup } from "@filen/office/core/sheet/print"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { log } from "@/lib/log"

// The sheet's page setup, read while `enabled` and again whenever its layout changes (a page setup edit reports one):
// undefined until read, null for a sheet that has none (not a worksheet). The last one read stands while the next is
// read, so a menu does not flicker.
export function usePageSetup(
	model: Pick<SheetGridModel, "session">,
	sheet: SheetId,
	layout: SheetLayout | null,
	enabled: boolean
): SheetPageSetup | null | undefined {
	const [held, setHeld] = useState<{ readonly sheet: SheetId; readonly setup: SheetPageSetup | null } | null>(null)
	const version = layout?.version ?? -1

	useEffect(() => {
		if (!enabled || version < 0) {
			return undefined
		}

		let live = true

		void model.session.query("print.pageSetup", { sheet }).then(
			setup => {
				if (live) {
					setHeld({ sheet, setup })
				}
			},
			(error: unknown) => {
				log.warn("preview", "spreadsheet page setup failed", error)
			}
		)

		return () => {
			live = false
		}
	}, [enabled, version, model, sheet])

	return held?.sheet === sheet ? held.setup : undefined
}
