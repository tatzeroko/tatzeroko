/** Element of a list, set, iterator or array; undefined for other types. */
export function elementType(type: string): string | undefined {
	if (type.endsWith("[]")) {
		return type.slice(0, -2);
	}
	const match =
		/^(?:system\.|database\.)?(list|set|iterable|iterator)<(.+)>$/i.exec(type);
	return match?.[2];
}
