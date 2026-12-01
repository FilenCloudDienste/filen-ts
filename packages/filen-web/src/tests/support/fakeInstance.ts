// A test double for a class instance: only the members the code under test reaches, checked against the class.
// It is not made by the class's constructor, so it suits code that passes the instance along, keys on it, or
// calls the members given here.
export function fakeInstance<T extends object>(members: Partial<T> = {}): T {
	return members as unknown as T
}
