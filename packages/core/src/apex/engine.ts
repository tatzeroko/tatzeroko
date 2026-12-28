import type { Visibility } from "../workspace/model";

/*
 * What core asks of the Apex engine, and what the engine asks of core. The
 * engine is `tatzeroko-core`, reached through `@tatzeroko/native`; core holds
 * no Apex semantics of its own. Paths are normalised, offsets count UTF-16
 * code units, and a question's text is the one last indexed for its file.
 */

/** A type or member that an Apex file of the workspace declares. */
export type ApexDeclaration = {
	readonly file: string;
	/** Offset of the name. */
	readonly offset: number;
	readonly name: string;
	/** The declaring type's name, for a member; the enclosing type's, for an inner type. */
	readonly owner?: string;
	/** Whether the declaration, or its declaring type, is an inner type. */
	readonly isInner: boolean;
	/** What a member is; absent for a type. */
	readonly member?: {
		readonly kind: ApexMemberKind;
		/** Annotation names as written. */
		readonly annotations: ReadonlyArray<string>;
	};
};

export type ApexMemberKind =
	| "method"
	| "constructor"
	| "field"
	| "property"
	| "enumValue";

/** What a name in Apex stands for. */
export type ApexName =
	| ({ readonly kind: "declared" } & ApexDeclaration)
	/**
	 * A field of an SObject, or a child relationship written as one. `file` is
	 * where `object` is named from.
	 */
	| {
			readonly kind: "field";
			readonly object: string;
			readonly file: string;
			readonly field: string;
	  }
	| { readonly kind: "object"; readonly name: string }
	| {
			readonly kind: "relationship";
			readonly parent: string;
			readonly relationship: string;
	  };

/** A place in Apex that names a custom label. */
export type ApexLabelUse = {
	readonly namespace?: string;
	readonly name: string;
	readonly offset: number;
	/** False where the syntax alone cannot tell a label from something else. */
	readonly isCertain: boolean;
};

export type ApexNamesAt = {
	/** Several when the name is ambiguous; empty when it is unresolved. */
	readonly names: ReadonlyArray<ApexName>;
	/** Whether the place is in an inline query, outside its binds. */
	readonly isSoql: boolean;
	/** The custom label named there, when nothing else is. */
	readonly label?: ApexLabelUse;
};

/** One place that spells a name. */
export type ApexOccurrence = {
	readonly offset: number;
	readonly names: ReadonlyArray<ApexName>;
	/**
	 * The constructors a `new T(`, `this(` or `super(` here may run; absent
	 * elsewhere.
	 */
	readonly constructors?: ReadonlyArray<ApexName>;
	/** Its receiver's type as the platform names it, in lower case. */
	readonly receiver?: string;
	/** Whether an unresolved one could still be a declaration of that name. */
	readonly isUndecided: boolean;
	/**
	 * Its only candidate, in `names`, is a method whose parameter list is
	 * unfinished, so the files do not decide that it is meant.
	 */
	readonly isIncomplete?: true;
	/**
	 * In a query, after a step the schema does not lead through: `names` holds
	 * what the Apex rules read there, which the files do not decide.
	 */
	readonly isUnfollowed?: true;
};

export type ApexRelations = {
	/** Declarations whose calls reach the ones asked about, or the reverse. */
	readonly related: ReadonlyArray<{
		readonly file: string;
		readonly offset: number;
		readonly relation: "mayDispatch" | "override";
	}>;
	/** Platform types, in lower case, through which they may be called. */
	readonly platformTypes: ReadonlyArray<string>;
	/** False when a type outside the workspace may declare them too. */
	readonly isComplete: boolean;
};

/** A member as generated declarations need it. */
export type ApexDeclaredMember = {
	readonly kind: ApexMemberKind;
	readonly name: string;
	/** Empty for constructors and enum values. */
	readonly type: string;
	readonly params: ReadonlyArray<{
		readonly name: string;
		readonly type: string;
	}>;
	/**
	 * Set when the parameter list was recovered from unfinished text: `params`
	 * are those read so far, not the member's signature.
	 */
	readonly incomplete?: true;
	/** Lower case. */
	readonly modifiers: ReadonlyArray<string>;
	/** Where an `@AuraEnabled` member's name is, and its doc comment. */
	readonly exposed?: {
		readonly line: number;
		readonly column: number;
		readonly docText?: string;
	};
};

/** A type as generated declarations need it, as seen from the asking file. */
export type ApexDeclaredType = {
	readonly file: string;
	readonly name: string;
	/** The enclosing type's name, for an inner type. */
	readonly outer?: string;
	readonly kind: "class" | "interface" | "enum" | "trigger";
	readonly modifiers: ReadonlyArray<string>;
	readonly superTypes: ReadonlyArray<string>;
	readonly members: ReadonlyArray<ApexDeclaredMember>;
	readonly visibility: Visibility;
};

/** A method that a project's components can import. */
export type ImportableApexMethod = {
	/** `@salesforce/apex/Class.method`. */
	readonly module: string;
	readonly declared: ApexDeclaration;
	readonly method: ApexDeclaredMember;
};

/** One completion item in Apex. */
export type ApexCompletionItem = {
	readonly label: string;
	readonly kind:
		| "object"
		| "field"
		| "relationship"
		| "variable"
		| "method"
		| "type"
		| "enumValue";
	/** A field's or variable's type, a method's signature, a type's kind. */
	readonly detail?: string;
	/**
	 * The files of the types that declare what a type or member item names,
	 * one per overload's type, where the asking file's package directory
	 * neither owns nor declares that type. Absent when it owns or declares
	 * every one, and for variables, SObjects and their fields.
	 */
	readonly files?: ReadonlyArray<string>;
};

export type ApexCompletion = {
	/**
	 * Where the items apply. Salesforce's Apex server offers none of the first
	 * three (the `salesforce-coverage` suite). The others are Apex: members
	 * after a dot, names where an expression starts (`bind` in a query), types
	 * after `new`.
	 */
	readonly context:
		| "soql-object"
		| "soql-field"
		| "constructor-field"
		| "bind"
		| "apex-member"
		| "apex-name"
		| "apex-type";
	/** The word being typed, replaced by the chosen item. */
	readonly replaceOffset: number;
	readonly replaceLength: number;
	readonly items: ReadonlyArray<ApexCompletionItem>;
	/**
	 * Set when the syntax was read but metadata did not decide the items: the
	 * object, or a step of the path, is not known. `items` is then empty.
	 */
	readonly unresolved?: string;
};

/** The overloads of the call around a position. */
export type SignatureHelp = {
	readonly signatures: ReadonlyArray<{
		/** `List<Contact> search(String query)`; a constructor has no return type. */
		readonly label: string;
		/** Each parameter's `[start, end)` in `label`. */
		readonly parameters: ReadonlyArray<readonly [number, number]>;
		readonly declared: ApexDeclaration;
	}>;
	readonly activeSignature: number;
	readonly activeParameter: number;
};

/**
 * One declaration of an Apex file's outline, read from its syntax only.
 * Offsets are UTF-16 code units.
 */
export type ApexDocumentSymbol = {
	readonly kind:
		| "class"
		| "interface"
		| "enum"
		| "trigger"
		| "constructor"
		| "method"
		| "property"
		/** One declarator of a field declaration. */
		| "field"
		| "enumValue";
	readonly name: string;
	readonly nameOffset: number;
	readonly nameLength: number;
	/**
	 * From the first annotation, modifier or keyword to the end of the last
	 * token; the doc comment is outside. Several declarators of one field
	 * declaration do not overlap, and an enum value's range is its name.
	 */
	readonly start: number;
	readonly end: number;
	/** Annotation names as written, without arguments. */
	readonly annotations?: ReadonlyArray<string>;
	/**
	 * Parameter types as written, for methods and constructors; with
	 * `incomplete`, only those parsed from an unfinished list.
	 */
	readonly parameters?: ReadonlyArray<string>;
	readonly incomplete?: true;
	/** A trigger's object as written, not resolved. */
	readonly object?: string;
	/** Members and inner types, in source order. */
	readonly children?: ReadonlyArray<ApexDocumentSymbol>;
};

/** The outline of an Apex file. */
export type ApexDocumentSymbols = {
	/** The top-level types, in source order. */
	readonly items: ReadonlyArray<ApexDocumentSymbol>;
	/**
	 * False when the parser reported syntax errors: it may then have read
	 * declarations into others, so the outline can lack some. Only that:
	 * true does not make every declaration certain, and false does not say
	 * which ones are affected.
	 */
	readonly complete: boolean;
};

/**
 * What identifies a workspace symbol across requests: its type by file and
 * path of lower-case names, and a member by kind, lower-case name and
 * ordinal among those of that kind and name, with a method's or
 * constructor's parameter types as written. Two members of one kind, name
 * and parameter types, which Apex refuses to compile, cannot be told apart
 * once an overload before them moves the ordinal: the key then names none.
 */
export type ApexSymbolKey = {
	readonly file: string;
	/** Lower-case type names, the outermost first. */
	readonly path: ReadonlyArray<string>;
	readonly member?: {
		readonly kind: ApexMemberKind;
		readonly name: string;
		/** Moves when an overload is inserted before. */
		readonly ordinal: number;
		/** Parameter types as written, for methods and constructors. */
		readonly parameters?: ReadonlyArray<string>;
	};
};

/** One declaration of the workspace, read from the index alone. */
export type ApexWorkspaceSymbol = {
	readonly key: ApexSymbolKey;
	readonly kind: ApexDocumentSymbol["kind"];
	readonly name: string;
	/**
	 * The names as written of the types around it, the outermost first,
	 * joined by `.`; absent for a top-level type.
	 */
	readonly container?: string;
	/** The root of the file's project; absent outside every project. */
	readonly project?: string;
	/** Empty for none and outside every project. */
	readonly namespace: string;
	/** The root of the file's package directory, when it is in one. */
	readonly packageDirectory?: string;
	readonly file: string;
	/** Offset of the name in the text last indexed for `file`. */
	readonly nameOffset: number;
};

/** The workspace symbols matching a query, best first. */
export type ApexWorkspaceSymbols = {
	readonly items: ReadonlyArray<ApexWorkspaceSymbol>;
	/** False when the limit left matching symbols out. */
	readonly complete: boolean;
};

/**
 * A type or member as hierarchy questions name it: its key, to ask about it
 * again, and where it is in the text last indexed for `file`.
 */
export type ApexItem = {
	readonly key: ApexSymbolKey;
	readonly kind: ApexDocumentSymbol["kind"];
	readonly name: string;
	/**
	 * The names as written of the types around it, the outermost first,
	 * joined by `.`; absent for a top-level type.
	 */
	readonly container?: string;
	/** The namespace of the file's project; empty for none. */
	readonly namespace: string;
	readonly file: string;
	readonly nameOffset: number;
	/**
	 * From the first annotation, modifier or keyword, the doc comment left
	 * out, to the end of the last token.
	 */
	readonly start: number;
	readonly end: number;
	/**
	 * Parameter types as written, for methods and constructors; with
	 * `incomplete`, only those read from an unfinished list.
	 */
	readonly parameters?: ReadonlyArray<string>;
	/** Annotation names as written, without arguments. */
	readonly annotations?: ReadonlyArray<string>;
	/** Lower case, in source order. */
	readonly modifiers?: ReadonlyArray<string>;
	/**
	 * A member whose parameter list is unfinished, or a type a list of whose
	 * supertypes was cut off.
	 */
	readonly incomplete?: true;
	/** Declared `abstract`, or a method of an interface. */
	readonly isAbstract?: true;
};

/** How far the files decide that an item is the one meant. */
export type ApexItemClass =
	| "confirmed"
	| "ambiguous"
	| "incomplete"
	| "possible";

/** The declarations the name at a place stands for. */
export type ApexItemsAt = {
	/** Written member signature or field type, or a local variable's type and name. */
	readonly detail?: string;
	/**
	 * One when the files decide it, several when the name is ambiguous,
	 * none when it stands for no declaration.
	 */
	readonly items: ReadonlyArray<{
		readonly item: ApexItem;
		readonly class: ApexItemClass;
	}>;
};

/** How far the files decide that a call reaches a declaration. */
export type ApexCallClass = "confirmed" | "possible" | "incomplete";

/** What the code of one declaration calls. */
export type ApexCallsFrom = {
	/**
	 * Callees in the order their first call is written, one per target,
	 * class and `via`: the static target of a call is `confirmed`, also when
	 * abstract; a declaration the call may dispatch to is `possible`, `via`
	 * that target; a sole candidate whose parameter list is unfinished is
	 * `incomplete`.
	 */
	readonly items: ReadonlyArray<{
		readonly item: ApexItem;
		readonly class: ApexCallClass;
		readonly via?: ApexItem;
		/** Offsets of the called names in the caller's file, in order. */
		readonly sites: ReadonlyArray<number>;
	}>;
	/** Calls whose candidates the files do not choose between. */
	readonly ambiguous: ReadonlyArray<{
		readonly site: number;
		readonly candidates: ReadonlyArray<ApexItem>;
	}>;
	/** Calls that resolved to nothing, with the name as written. */
	readonly unresolved: ReadonlyArray<{
		readonly site: number;
		readonly written: string;
	}>;
	/** Platform types, as written, whose members unresolved calls call. */
	readonly outside: ReadonlyArray<string>;
	/**
	 * False when calls may be missing: a syntax error in the declaration, or
	 * a call that may dispatch to a type or method the files do not decide
	 * yet. Unresolved calls are listed and leave it true.
	 */
	readonly complete: boolean;
};

/** One call of a method or constructor, as `incomingCallsIn` lists it. */
export type ApexCallerSite = {
	/** Offset of the called name. */
	readonly offset: number;
	/**
	 * `confirmed`: it resolves to the callee; `possible`: it may dispatch to
	 * the callee, through `via`; `ambiguous`: it may mean the callee or
	 * another; `incomplete`: see `reason`.
	 */
	readonly class: "confirmed" | "possible" | "ambiguous" | "incomplete";
	/**
	 * For a possible call: the declaration it resolves to statically, or a
	 * platform member as written (`Database.Batchable<SObject>.execute`).
	 */
	readonly via?: ApexItem | string;
	/**
	 * For an incomplete call: the callee is its only candidate and is
	 * unfinished, or the type around it has a syntax error, so that the
	 * caller may be attributed wrongly.
	 */
	readonly reason?: "unfinished" | "unreadable";
	/**
	 * The innermost member whose range holds the call, or else the innermost
	 * type (initializer blocks, a trigger's body).
	 */
	readonly caller: ApexItem;
};

/** An item the files decide, as hierarchy answers list them. */
export type ApexConfirmedItem = {
	readonly item: ApexItem;
	readonly class: "confirmed";
};

/** The types a type directly extends or implements. */
export type ApexSupertypes = {
	/** Each supertype that resolves to one workspace type, as written in order. */
	readonly items: ReadonlyArray<ApexConfirmedItem>;
	/** Supertypes that may mean several types, with every candidate. */
	readonly ambiguous: ReadonlyArray<{
		readonly written: string;
		readonly candidates: ReadonlyArray<ApexItem>;
	}>;
	/**
	 * Supertypes that resolve to none, as written, type arguments kept:
	 * platform and managed types, and types the file cannot see.
	 */
	readonly outside: ReadonlyArray<string>;
	/** False when a supertype is ambiguous or outside, or a list was cut off. */
	readonly complete: boolean;
};

/** The types that directly extend or implement a type, in key order. */
export type ApexSubtypes = {
	readonly items: ReadonlyArray<ApexConfirmedItem>;
	/**
	 * False when a type not listed may still name this one: a supertype it
	 * writes may mean several types, or its list of supertypes was cut off.
	 */
	readonly complete: boolean;
};

/**
 * The implementations of a type, in key order and all `confirmed`, or of a
 * method or property, by file and offset: `confirmed`, or `possible` for a
 * member whose unfinished parameter list begins as the member's.
 */
export type ApexImplementations = {
	readonly items: ReadonlyArray<{
		readonly item: ApexItem;
		readonly class: "confirmed" | "possible";
	}>;
	readonly complete: boolean;
	/** Names as written outside the workspace that may hold more. */
	readonly outside?: ReadonlyArray<string>;
};

/** The package layout that decides what a file sees. */
export type ApexLayout = {
	readonly projects: ReadonlyArray<{
		readonly root: string;
		readonly namespace: string;
		readonly units: ReadonlyArray<{
			readonly root: string;
			readonly packageName?: string;
			readonly dependencies: ReadonlyArray<{
				readonly name: string;
				readonly packageId?: string;
				readonly versionId?: string;
			}>;
			readonly transitiveDependencies: boolean;
			readonly packageIds: ReadonlyArray<string>;
			readonly versionIds: ReadonlyArray<string>;
		}>;
	}>;
	/**
	 * Whether a file may see types of projects its own neither is nor
	 * declares, as `tatzeroko.experimental.crossProjectApex` allows. Absent
	 * means it may not: such types do not resolve at all.
	 */
	readonly crossProjectApex?: boolean;
};

/** What one Apex text declares at its top, for describe classes. */
export type ApexFacts = {
	readonly types: ReadonlyArray<{
		readonly name: string;
		/** The enclosing type's name, for an inner type. */
		readonly outer?: string;
		readonly offset: number;
		readonly members: ReadonlyArray<{
			readonly kind: ApexMemberKind;
			readonly name: string;
			readonly type: string;
			readonly offset: number;
		}>;
	}>;
};

/**
 * What a generated SObject class declares: its first type, the object, and
 * that type's fields as `[name, declared type, offset of the name]`.
 */
export type ApexDescribed = {
	readonly name: string;
	readonly offset: number;
	readonly fields: ReadonlyArray<
		readonly [name: string, type: string, offset: number]
	>;
};

/**
 * Salesforce objects, which the engine asks for by name while it answers a
 * question. `file` is where the name is written: its project decides what is
 * visible and how names are prefixed.
 */
export type ApexSchema = {
	readonly object: (name: string, file: string) => ApexSchemaObject | undefined;
	/** The object whose records a child relationship reads. */
	readonly childRelationship: (
		parent: string,
		relationship: string,
		file: string,
	) => string | undefined;
	readonly objectNames: (file: string) => ReadonlyArray<string>;
	readonly childRelationshipNames: (
		parent: string,
		file: string,
	) => ReadonlyArray<string>;
};

export type ApexSchemaObject = {
	readonly name: string;
	readonly fields: ReadonlyArray<{
		readonly name: string;
		/** Metadata type as written; empty when not known. */
		readonly metadataType: string;
		/** The metadata type of its values: a roll-up summary's differs. */
		readonly valueType: string;
		readonly apexType?: string;
		readonly referenceTo?: string;
		/** Whether only an org's schema snapshot knows the field. */
		readonly isFromOrg: boolean;
	}>;
};

/** The Apex semantics of a workspace. */
export type ApexEngine = {
	readonly setLayout: (layout: ApexLayout) => void;
	readonly indexFiles: (
		files: ReadonlyArray<readonly [path: string, text: string]>,
	) => void;
	readonly updateFile: (file: string, text: string) => void;
	readonly removeFile: (file: string) => void;
	readonly extractFacts: (text: string) => ApexFacts;
	/**
	 * What each generated SObject class declares, in order; undefined for a
	 * text without a type. Reads them together, as `extractFacts` would one
	 * by one.
	 */
	readonly describeObjects: (
		texts: ReadonlyArray<string>,
	) => ReadonlyArray<ApexDescribed | undefined>;

	readonly namesAt: (file: string, text: string, offset: number) => ApexNamesAt;
	/**
	 * Every place in a file that spells a name. Undefined when `text` is not
	 * the text last indexed for the file, as when it changed on disk and is
	 * not indexed again yet.
	 */
	readonly occurrences: (
		file: string,
		text: string,
		name: string,
		isType: boolean,
	) => ReadonlyArray<ApexOccurrence> | undefined;
	/**
	 * `occurrences` over `limit` of the places from the `from`th, so that the
	 * engine's work is bounded by `limit`; `next` says where the next window
	 * starts. The windows from 0 list together what `occurrences` lists.
	 * With `isCall`, for a method or constructor, a query's own words are
	 * left out: they call nothing, and reading them parses their query.
	 */
	readonly occurrencesWindow: (
		file: string,
		text: string,
		name: string,
		isType: boolean,
		window: {
			readonly from: number;
			readonly limit: number;
			readonly isCall?: boolean;
		},
	) =>
		| {
				readonly occurrences: ReadonlyArray<ApexOccurrence>;
				/** Where the next window starts; absent after the last. */
				readonly next?: number;
		  }
		| undefined;
	/** The custom labels a file reads; undefined as for `occurrences`. */
	readonly labelUses: (
		file: string,
		text: string,
	) =>
		| {
				readonly uses: ReadonlyArray<ApexLabelUse>;
				/** Offsets of `Label.get(…)` calls whose arguments are not literals. */
				readonly dynamic: ReadonlyArray<number>;
		  }
		| undefined;
	/** Files that mention a name, in path order. */
	readonly filesMentioning: (name: string) => ReadonlyArray<string>;
	/**
	 * The first `limit` files, in path order, that mention a name and whose
	 * paths sort after `after`; `hasMore` when more follow. The engine's
	 * work grows with `limit`, not with how many files mention the name, so
	 * a host can ask in pages and let the event loop turn between them.
	 */
	readonly filesMentioningPage: (
		name: string,
		after: string | undefined,
		limit: number,
	) => { readonly files: ReadonlyArray<string>; readonly hasMore?: true };
	/** Relations of the methods declared at some places. */
	readonly relations: (
		members: ReadonlyArray<{ readonly file: string; readonly offset: number }>,
	) => ApexRelations;
	readonly typesNamed: (
		reference: string,
		fromFile: string,
	) => ReadonlyArray<ApexDeclaration>;
	/** Methods of a name that a top-level type has or inherits. */
	readonly methodsNamed: (
		owner: string,
		name: string,
		fromFile: string,
	) => ReadonlyArray<ApexDeclaration>;
	/** In module order. */
	readonly importableMethods: (
		projectRoot: string,
	) => ReadonlyArray<ImportableApexMethod>;
	readonly resolveDeclarationTypes: (
		reference: string,
		fromFile: string,
	) => ReadonlyArray<ApexDeclaredType>;
	readonly completionAt: (
		file: string,
		text: string,
		offset: number,
	) => ApexCompletion | undefined;
	readonly signatureHelpAt: (
		file: string,
		text: string,
		offset: number,
	) => SignatureHelp | undefined;
	/** The declarations of a file's text, nested; any text, indexed or not. */
	readonly documentSymbols: (file: string, text: string) => ApexDocumentSymbols;
	/**
	 * The declarations of every project whose simple name matches `query`, at
	 * most `limit`. A name matches when the query's characters, case ignored
	 * and white space dropped, occur in it in order. Exact names come first,
	 * then prefixes, then names whose matched runs each start a word, then
	 * any other; equal ranks by project root, then by file and type path,
	 * each type before its members in source order. An empty query matches
	 * every declaration.
	 *
	 * `limit` crosses as an unsigned 32-bit integer: anything else, such as
	 * a negative, fractional or non-finite number or one of 2^32 or more,
	 * fails the question, as a failure of the engine. Callers pass a small
	 * constant, as the server passes its cap of 256.
	 */
	readonly workspaceSymbols: (
		query: string,
		limit: number,
	) => ApexWorkspaceSymbols;
	/**
	 * The symbol a key names now, at its current offset; undefined when no
	 * declaration has the key any more. When the key's ordinal now names a
	 * member of other parameter types, the one member of its kind and name
	 * with the key's parameter types is meant; with none or several,
	 * undefined.
	 */
	readonly workspaceSymbol: (
		key: ApexSymbolKey,
	) => ApexWorkspaceSymbol | undefined;
	/**
	 * Whether `text` is the text last indexed for the file, by fingerprint:
	 * its length and a 64-bit hash, not the text itself. A different text of
	 * the same length and hash, vanishingly unlikely, passes.
	 */
	readonly holdsText: (file: string, text: string) => boolean;
	/**
	 * The declarations the name at an offset stands for; a declaration's own
	 * name stands for itself. Names in an inline query, variables and SObject
	 * fields stand for none.
	 */
	readonly itemsAt: (file: string, text: string, offset: number) => ApexItemsAt;
	/**
	 * The declaration a key names now, where it is now; undefined when no
	 * declaration has the key any more. A member's key is found as
	 * `workspaceSymbol` finds it.
	 */
	readonly itemOf: (key: ApexSymbolKey) => ApexItem | undefined;
	/**
	 * What the code of the declaration a key names calls, read from `text`,
	 * the caller's file; undefined when no declaration has the key or `text`
	 * is not the text indexed for that file. Implicit calls (triggers fired
	 * by DML, property accessors, constructor chaining) are never listed.
	 */
	readonly callsFrom: (
		key: ApexSymbolKey,
		text: string,
	) => ApexCallsFrom | undefined;
	/**
	 * The calls in one file, read from `text`, of the method or constructor
	 * a key names, in text order. `relations` is what `relations` answered
	 * for the callee, passed unchanged to every file. Undefined when no
	 * declaration has the key or `text` is not the text indexed for `file`.
	 *
	 * With `window`, only `limit` of the file's occurrences of the callee's
	 * name, from the `from`th, are read, so the engine's work is bounded by
	 * `limit`; `next` says where the next window starts. The windows from 0
	 * list together what one question without a window lists, and the file
	 * is incomplete when any of them says so.
	 */
	readonly incomingCallsIn: (
		file: string,
		text: string,
		callee: ApexSymbolKey,
		relations: Pick<ApexRelations, "related" | "platformTypes">,
		window?: { readonly from: number; readonly limit: number },
	) =>
		| {
				readonly sites: ReadonlyArray<ApexCallerSite>;
				/**
				 * The parser reported a syntax error outside every type, or a
				 * call of the callee's name lies outside every type: calls in
				 * code that belongs to no declaration are not listed.
				 */
				readonly incomplete?: true;
				/** With a window, where the next one starts; absent after the last. */
				readonly next?: number;
		  }
		| undefined;
	/**
	 * The types the type a key names directly extends or implements, each
	 * resolved from its file; undefined when the key names no type now. A
	 * trigger has none.
	 */
	readonly supertypes: (key: ApexSymbolKey) => ApexSupertypes | undefined;
	/**
	 * The types that directly extend or implement the type a key names;
	 * undefined when the key names no type now.
	 */
	readonly subtypes: (key: ApexSymbolKey) => ApexSubtypes | undefined;
	/**
	 * The classes that extend or implement the type the name at an offset
	 * stands for, at any depth, abstract ones included: the classes
	 * `subtypes` reaches level by level, each edge judged from the file that
	 * writes it. For a method or property, the declarations with a body that
	 * a call runs on its type or one below: itself when it has a body, its
	 * overrides below, and a member a class below inherits for it; a static
	 * or private member, a constructor, a field or an enum value has none.
	 * Undefined unless the name stands for exactly one type or member.
	 */
	readonly implementationsAt: (
		file: string,
		text: string,
		offset: number,
	) => ApexImplementations | undefined;
};
