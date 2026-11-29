import { ConnectionTrust } from "@filen/shared/reachability"

// The page's connection trust: marked when Filen's certificate is rejected, cleared on a verified round trip.
// Dependency-free, so infra that only reads or clears it does not pull in the SDK.
export const connectionTrust = new ConnectionTrust()
