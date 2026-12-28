import type { ApexEngine } from "../apex/engine";
import type { LwcIndex } from "../lwc/lwc-index";
import type { LinkIndex } from "../metadata/link-index";
import type { NamedIndex } from "../metadata/named-index";
import type { SObjectIndex } from "../metadata/sobject-index";
import type { WorkspaceModel } from "../workspace/model";

/** A range of a file. */
export type Span = {
	readonly file: string;
	readonly offset: number;
	readonly length: number;
	/**
	 * The whole declaration this span is the name of, when it is wider than
	 * the name: `@api contactId;` for `contactId`.
	 */
	readonly declaration?: { readonly offset: number; readonly length: number };
};

/** How a use reaches the declaration asked about. */
export type Relation =
	/** Resolves to the declaration itself. */
	| "direct"
	/** A call through a supertype, which may run the declaration. */
	| "mayDispatch"
	/** A use of a declaration that overrides it. */
	| "override";

/** A use of a declaration and how it reaches it. */
export type Reference = Span & {
	readonly relation: Relation;
	/**
	 * False when the use also fits a declaration that is not related, or is
	 * `incomplete`.
	 */
	readonly certain: boolean;
	/**
	 * The use's only candidate is a method whose parameter list is
	 * unfinished: it is listed, but the files do not decide that it is a use.
	 */
	readonly incomplete?: true;
};

/** The answer to a references question, with what it could not decide. */
export type ReferenceReport = {
	readonly references: ReadonlyArray<Reference>;
	/** Same-named uses whose receiver has no known type. */
	readonly undecided: ReadonlyArray<Span>;
	/**
	 * False when a type outside the workspace may declare the symbol too, or
	 * a file that may hold uses could not be read or is `stale`.
	 */
	readonly complete: boolean;
	/**
	 * Files whose text read for the search was not the text indexed for them,
	 * as when they changed on disk before the change was indexed. Their uses
	 * are left out; index them again to answer for them. Absent when none.
	 */
	readonly stale?: ReadonlyArray<string>;
	/** Set when the search stopped because its signal was aborted. */
	readonly cancelled?: true;
};

/** Reads a file other than the one asked about; undefined when unreadable. */
export type ReadText = (file: string) => Promise<string | undefined>;

/**
 * What questions read: the model, the indexes built from it and the Apex
 * engine. The indexes
 * are fixed for a workspace's life, but setting a new model replaces `model`,
 * so an async question must not hold `model` across an `await`.
 */
export type WorkspaceIndexes = {
	/** Whether a template's own names resolve; see `HostWorkspaceOptions`. */
	readonly lwcTemplateNavigation: boolean;
	readonly model: WorkspaceModel;
	/** Undefined when no Apex engine could be loaded. */
	readonly apex: ApexEngine | undefined;
	readonly lwc: LwcIndex;
	readonly sobjects: SObjectIndex;
	readonly links: LinkIndex;
	readonly named: NamedIndex;
};
