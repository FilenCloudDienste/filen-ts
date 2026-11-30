import { createFileRoute } from "@tanstack/react-router"
import { OfflineSection } from "@/features/offline/screens/offlineSection"

export interface OfflineDirectorySearch {
	name?: string
}

// `name`: the directory's, shown as the title (the store is read by uuid alone).
function validateSearch(search: Record<string, unknown>): OfflineDirectorySearch {
	const name = search["name"]

	return typeof name === "string" && name.length > 0 ? { name } : {}
}

// A stored directory's children (`$uuid` = the directory), under the offline layout's desktop guard.
export const Route = createFileRoute("/_app/offline/$uuid")({
	validateSearch,
	component: OfflineDirectoryPage
})

function OfflineDirectoryPage() {
	const { uuid } = Route.useParams()
	const { name } = Route.useSearch()

	return (
		<OfflineSection
			key={uuid}
			uuid={uuid}
			name={name}
		/>
	)
}
