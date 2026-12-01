// A key picked at run time with the values built for it: t() types the key and the options as two separate unions
// and cannot pair them, though the producer of each pair type-checks it. defaultValue is what lets the pair through;
// it is the key itself, as a missing key renders without one, so a lost string still shows in QA rather than as a
// blank line (every key ships in English, the fallback language).
export function translatePair<Key extends string>(
	t: (key: Key, options: { defaultValue: string }) => string,
	key: Key,
	values?: object
): string {
	return t(key, { ...values, defaultValue: key })
}
