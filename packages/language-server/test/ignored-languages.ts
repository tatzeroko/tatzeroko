/**
 * `connection.languages` for the tests that fake a connection with a proxy
 * of `on*` methods: the features registered under it, such as the type
 * hierarchy, are accepted and never called.
 */
export const IGNORED_LANGUAGES = new Proxy(
	{},
	{ get: () => new Proxy({}, { get: () => () => undefined }) },
);
