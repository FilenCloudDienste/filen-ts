import type { FetchStatus } from "@tanstack/react-query"
import { type LinkAccessState } from "@/features/publicLinks/lib/password.logic"
import { PasswordGate } from "@/features/publicLinks/components/passwordGate"
import { PublicLinkLoading, PublicLinkInvalid, PublicLinkError } from "@/features/publicLinks/components/publicLinkStates"

// The surface for every not-yet-ready access state, shared by both link kinds. Kept apart from
// publicLinkStates because PasswordGate imports CenteredSurface from there.
export function LinkAccessGate({
	access,
	fetchStatus,
	onRetry,
	onSubmitPassword
}: {
	access: Exclude<LinkAccessState, "ready">
	// The link's resolving query's, for the loading state.
	fetchStatus: FetchStatus
	onRetry: () => void
	onSubmitPassword: (password: string) => void
}) {
	switch (access) {
		case "loading":
			return <PublicLinkLoading fetchStatus={fetchStatus} />
		case "invalid":
			return <PublicLinkInvalid />
		case "error":
			return <PublicLinkError onRetry={onRetry} />
		default:
			return (
				<PasswordGate
					state={access}
					onSubmit={onSubmitPassword}
				/>
			)
	}
}
