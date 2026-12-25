import type { ApexDocuments, SemanticWorkspace } from "@tatzeroko/native";
import type { ApexBackend } from "../src/apex-backend";

type StartedApex = Extract<ApexBackend, { runtime: unknown }>;
type IndexedFiles = Parameters<SemanticWorkspace["indexFiles"]>[0];

/** What a test sees of one engine the service made, and how to fail it. */
export type EngineRecord = {
	disposed: number;
	/**
	 * Runs instead of the engine's next `indexFiles` call, once; it is given
	 * the engine's own call and the files.
	 */
	nextIndex?: (
		indexFiles: (files: IndexedFiles) => void,
		files: IndexedFiles,
	) => void;
	/**
	 * When set, `occurrences` and `occurrencesWindow`, which reference
	 * searches ask, throw it.
	 */
	occurrencesError?: Error;
};

/** What a test sees of one document store the service used, in order. */
export type StoreRecord = {
	disposed: number;
	/** How many documents it holds; undefined once disposed. */
	readonly size: () => number | undefined;
	/** Makes it refuse calls from now on, as a store a native panic reached. */
	readonly refuseCalls: () => void;
};

/** Forwards every property but those `override` answers. */
const wrap = <T extends object>(
	target: T,
	override: (name: string | symbol) => unknown,
): T =>
	new Proxy(target, {
		get(object, name) {
			const replaced = override(name);
			if (replaced !== undefined) {
				return replaced;
			}
			const value = Reflect.get(object, name);
			return typeof value === "function" ? value.bind(object) : value;
		},
	});

/**
 * The backend as the service uses it, with each engine and document store it
 * makes recorded in order. `prepare` sees each engine's record as it is
 * made, numbered from 1.
 */
export const recordApex = (
	apex: StartedApex,
	prepare: (engine: EngineRecord, number: number) => void = () => {},
): {
	readonly apex: StartedApex;
	readonly engines: EngineRecord[];
	readonly stores: StoreRecord[];
} => {
	const engines: EngineRecord[] = [];
	const stores: StoreRecord[] = [];

	const runtime = wrap(apex.runtime, (name) =>
		name === "createSemanticWorkspace"
			? (
					schema: Parameters<typeof apex.runtime.createSemanticWorkspace>[0],
				) => {
					const engine = apex.runtime.createSemanticWorkspace(schema);
					const record: EngineRecord = { disposed: 0 };
					prepare(record, engines.push(record));
					return wrap(engine, (method) => {
						switch (method) {
							case "dispose":
								return () => {
									record.disposed++;
									engine.dispose();
								};
							case "indexFiles":
								return (files: IndexedFiles) => {
									const { nextIndex } = record;
									record.nextIndex = undefined;
									if (nextIndex) {
										nextIndex((given) => engine.indexFiles(given), files);
									} else {
										engine.indexFiles(files);
									}
								};
							case "occurrences":
								return (
									...args: Parameters<SemanticWorkspace["occurrences"]>
								) => {
									if (record.occurrencesError) {
										throw record.occurrencesError;
									}
									return engine.occurrences(...args);
								};
							case "occurrencesWindow":
								return (
									...args: Parameters<SemanticWorkspace["occurrencesWindow"]>
								) => {
									if (record.occurrencesError) {
										throw record.occurrencesError;
									}
									return engine.occurrencesWindow(...args);
								};
							default:
								return undefined;
						}
					});
				}
			: undefined,
	);

	// The store itself, not a proxy: engines find a store's raw object by
	// its identity.
	const recordStore = (store: ApexDocuments): ApexDocuments => {
		const record: StoreRecord = {
			disposed: 0,
			size: () => (record.disposed > 0 ? undefined : store.size),
			refuseCalls: () => {
				Object.defineProperty(store, "size", {
					get: () => {
						throw new Error("the store refuses calls");
					},
				});
			},
		};
		stores.push(record);
		const dispose = store.dispose.bind(store);
		store.dispose = () => {
			record.disposed++;
			dispose();
		};
		return store;
	};
	// The backend's first store is the service's first, and made before it.
	const documents = recordStore(apex.documents);
	const createDocuments = () => recordStore(apex.createDocuments());

	return {
		apex: { ...apex, runtime, documents, createDocuments },
		engines,
		stores,
	};
};
