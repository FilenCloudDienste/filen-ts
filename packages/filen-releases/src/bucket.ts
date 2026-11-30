// The subset of the Workers runtime's R2Bucket that the Worker uses, so tests can stand in a fake.

export interface StoredObject {
	key: string
	size: number
	httpEtag: string
	uploaded: Date
	writeHttpMetadata(headers: Headers): void
}

export interface StoredObjectBody extends StoredObject {
	body: ReadableStream<Uint8Array>
	text(): Promise<string>
}

export interface ReleasesBucket {
	head(key: string): Promise<StoredObject | null>
	get(
		key: string,
		options?: { range?: { offset: number; length: number }; onlyIf?: Headers }
	): Promise<StoredObjectBody | StoredObject | null>
	list(options: {
		prefix: string
		delimiter: "/"
		cursor?: string
	}): Promise<{ objects: StoredObject[]; delimitedPrefixes: string[]; truncated: boolean; cursor?: string }>
}
