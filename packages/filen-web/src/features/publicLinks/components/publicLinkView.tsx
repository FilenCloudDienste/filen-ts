import { useEffect, useRef, useState } from "react"
import { useLocation } from "@tanstack/react-router"
import { inspectRouteLink, routeLinkFragment, type PublicLinkKind } from "@/features/publicLinks/lib/format.logic"
import { secretFingerprint } from "@/features/publicLinks/lib/queryKey.logic"
import { clearPreviewCache } from "@/features/preview/lib/previewCache"
import { ArchiveListingScope } from "@/features/archive/components/archiveListingScope"
import { PublicLinkShell } from "@/features/publicLinks/components/publicLinkShell"
import { PublicLinkInvalid } from "@/features/publicLinks/components/publicLinkStates"
import { FileLinkView } from "@/features/publicLinks/components/fileLinkView"
import { DirectoryLinkView } from "@/features/publicLinks/components/directoryLinkView"
import { EMPTY_REPORT_SUBJECT, ReportSubjectContext } from "@/features/publicLinks/lib/reportSubject"
import type { ReportSubject } from "@/features/publicLinks/lib/report.logic"

// The mounted link's URL fragment, following the address: entering the full link over a cut-off one changes nothing but
// the fragment, so the browser loads nothing. Read from the router, whose location never sees the address a blocked Back
// moves to for a moment. Leaving the link changes the location before this unmounts; the last fragment stays until then.
//
// Back from an entered fragment to the address without one cannot be blocked: the router did not number the browser's own
// entry, so an open preview does not see a Back. A working key stays in use then, and goes back into the address, which a
// reload and an abuse report read.
function useLinkFragment(kind: PublicLinkKind, uuid: string): string {
	const current = useLocation({ select: location => routeLinkFragment(kind, uuid, location) })
	const [last, setLast] = useState(current ?? "")
	const keyDropped = current === "" && last !== "" && inspectRouteLink(uuid, last).status === "ok"
	const fragment = current === null || keyDropped ? last : current

	if (fragment !== last) {
		setLast(fragment)
	}

	useEffect(() => {
		// The address may have moved on since the render.
		if (keyDropped && routeLinkFragment(kind, uuid, window.location) === "") {
			window.history.replaceState(window.history.state, "", `#${fragment}`)
		}
	}, [keyDropped, kind, uuid, fragment])

	return fragment
}

// The UNAUTHENTICATED public-link viewer. Rendered by both /f/ (file) and /d/ (dir), gated ONLY by the
// root BootGate (no auth redirect either way), so an anonymous visitor and a signed-in visitor both
// land here. inspectRouteLink pulls the uuid from the path param and the decryption key from the URL
// FRAGMENT — the key never leaves the fragment/memory: it is not in the route
// path, not logged, and every query below keeps it out of the query key (queries/publicLink.ts). An
// unresolvable fragment (bad uuid / bad-or-short key) short-circuits to the invalid surface with no
// round trip; the shared shell wraps every state.
export function PublicLinkView({ kind, uuid }: { kind: PublicLinkKind; uuid: string }) {
	const resolved = inspectRouteLink(uuid, useLinkFragment(kind, uuid))
	// What the views' state belongs to: another key is another link, whose password starts unasked. Never the raw key.
	const linkId = resolved.status === "ok" ? `${resolved.uuid}:${secretFingerprint(resolved.key)}` : uuid
	// What an abuse report from the shell's footer says the visitor is on, written by the views below.
	const reportSubjectRef = useRef<ReportSubject>(EMPTY_REPORT_SUBJECT)

	// The preview buffers this link loaded stay only while it is open: leaving it (Back, sign-in, Open
	// Cloud Drive, another link) drops them. Hiding a preview keeps them for a Download or a revisit.
	useEffect(() => {
		return () => {
			clearPreviewCache()
		}
	}, [linkId])

	// The archive listings a signed-in visitor browsed live as long as the link: hiding the contents or
	// stepping between a directory link's files reopens them, and another link starts without them.
	return (
		<ReportSubjectContext value={reportSubjectRef}>
			<PublicLinkShell>
				<ArchiveListingScope key={linkId}>
					{resolved.status === "invalid" ? (
						<PublicLinkInvalid />
					) : resolved.status === "incomplete" ? (
						<PublicLinkInvalid reason="incomplete" />
					) : kind === "file" ? (
						<FileLinkView
							uuid={resolved.uuid}
							linkKey={resolved.key}
						/>
					) : (
						<DirectoryLinkView
							uuid={resolved.uuid}
							linkKey={resolved.key}
						/>
					)}
				</ArchiveListingScope>
			</PublicLinkShell>
		</ReportSubjectContext>
	)
}
