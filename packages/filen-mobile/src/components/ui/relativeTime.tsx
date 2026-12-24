import { useTranslation } from "react-i18next"
import useNowMinute from "@/hooks/useNowMinute"
import { formatRelativeTime } from "@/lib/time"

// The bare label, to be placed inside a <Text>. A component of its own so the minute tick re-renders the label alone,
// not the row around it.
const RelativeTime = ({ timestamp, absolute }: { timestamp: number; absolute?: (timestamp: number | Date) => string }) => {
	const { t } = useTranslation()
	const now = useNowMinute()

	return formatRelativeTime(timestamp, t, now, { absolute })
}

export default RelativeTime
