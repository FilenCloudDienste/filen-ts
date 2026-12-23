import { Platform } from "react-native"
import { localName } from "@filen/shared/localName"

// The name an item gets on disk. Whoever wrote the item, a sharer included, chose its name and the server cannot check
// it: joined onto a directory, "../../x" leaves that directory and "" is the directory itself. Any name that is a single
// path component stays byte-identical, because localName would also normalize names that are already stored on disk.
export function diskName(name: string): string {
	if (name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0")) {
		return name
	}

	return localName(name, Platform.OS === "ios" ? "darwin" : "linux")
}
