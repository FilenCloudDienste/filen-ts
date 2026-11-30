import { createFileRoute } from "@tanstack/react-router"
import { OfflineSection } from "@/features/offline/screens/offlineSection"

// The marked items, under the offline layout's desktop guard.
export const Route = createFileRoute("/_app/offline/")({
	component: OfflineIndexPage
})

function OfflineIndexPage() {
	return (
		<OfflineSection
			uuid={null}
			name={undefined}
		/>
	)
}
