// Blanks between VBA/StarBasic tokens and around a line-continuation "_": space, tab, no-break space and form feed.
// One definition for the lexer and for the attribute-line split of module sources, so both agree on which lines are
// continued.
export function isBlank(c: number): boolean {
	return c === 0x20 || c === 0x09 || c === 0xa0 || c === 0x0c
}
