import { createContext } from "react"

// Whether the open made on entering Videos is over (other devices' saves read, or the read failed): until then the
// watch state may still be an older one of this device.
export const WatchStateOpenedContext = createContext(false)
