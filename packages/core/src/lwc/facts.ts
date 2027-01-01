/** A module a component script imports or re-exports. */
export type LwcImport = {
	readonly module: string;
	/** Offset of the module name, without the quote. */
	readonly offset: number;
	/** Local name of the default import. */
	readonly local?: string;
};

/** A custom component used in a template. */
export type LwcTag = {
	/** Component module, e.g. `c/childItem`. */
	readonly module: string;
	/** Offset of the tag name, after `<`. */
	readonly offset: number;
	/** Length of the tag name. */
	readonly length: number;
	/** Attributes written in the start tag, in order. */
	readonly attributes: ReadonlyArray<LwcAttribute>;
};

/** An attribute name in a start tag; `offset` is where the name starts. */
export type LwcAttribute = {
	/** As written, e.g. `record-id` or `lwc:spread`. */
	readonly name: string;
	readonly offset: number;
};

/** A public property or method of a component, declared with `@api`. */
export type LwcApi = {
	readonly name: string;
	/** Offset of the name. */
	readonly offset: number;
	readonly length: number;
	/**
	 * The whole member declaration, decorator and terminator included, when
	 * the text gives its end: `@api contactId;` for `contactId`. Absent where
	 * it does not, such as a field with no semicolon.
	 */
	readonly declaration?: { readonly offset: number; readonly length: number };
};

/**
 * Static and dynamic module imports of a script. Comments are blanked first, so
 * offsets stay valid; strings are left alone because module names are strings,
 * but an `import` that is itself inside a string is none. A dynamic import of
 * anything but one string literal names no module that can be known.
 */
export function lwcImports(text: string): LwcImport[] {
	const code = blankComments(text);
	// The same text with string contents blanked too, to tell code from text.
	const codeOnly = blankComments(text, true);
	const imports: LwcImport[] = [];
	// `import x from 'm'`, `import 'm'`, `import('m')` and `export ... from 'm'`;
	// group 1 is a default import's local name, group 3 the module.
	const pattern =
		/(?:^|[;}\s])(?:import\s+(?:([\w$]+)?[^'"`;()]*?\bfrom\s*)?|import\s*\(\s*|export\s+[^'"`;()]*?\bfrom\s*)(["'])([^"'\n]+)\2/g;
	for (const match of code.matchAll(pattern)) {
		const keyword = match.index + match[0].search(/import|export/);
		if (codeOnly[keyword] !== code[keyword]) {
			continue;
		}
		const end = match.index + match[0].length;
		const isDynamic = /import\s*\(\s*["']/.test(match[0]);
		if (isDynamic && !/^\s*\)/.test(code.slice(end))) {
			continue;
		}

		const module = match[3];
		const local = match[1];
		imports.push({
			module,
			offset: match.index + match[0].length - 1 - module.length,
			// `import type { X } from` captures `type`, which is no local name.
			...(local && local !== "type" ? { local } : {}),
		});
	}

	return imports;
}

/**
 * Custom component tags of a template: `<c-child-item>` is `c/childItem`.
 * Base components (`lightning-*`) and tags inside HTML comments are left out.
 *
 * Start tags are read one after another, each with its attributes, so markup
 * written inside a quoted attribute value (`title="<c-x>"`) is text, as it is
 * to an HTML parser. A value whose quote is not closed yet runs to the next
 * quote of that kind, as its attribute does.
 */
export function lwcTags(text: string): LwcTag[] {
	const tags: LwcTag[] = [];

	// Sticky, read at each `<`: a component's start tag (custom or base), or
	// any other element's, whose attributes are skipped.
	const componentTag = /<([a-z][a-z0-9]*)-([a-z][\w-]*)/y;
	const elementTag = /<[A-Za-z][^\s/>]*/y;
	for (let at = text.indexOf("<"); at >= 0; at = text.indexOf("<", at)) {
		// Met here, outside any attribute value; an unclosed one runs to the end.
		if (text.startsWith("<!--", at)) {
			const close = text.indexOf("-->", at + 4);
			at = close < 0 ? text.length : close + 3;
			continue;
		}

		componentTag.lastIndex = at;
		const component = componentTag.exec(text);
		if (component) {
			const [, namespace, name] = component;
			const { attributes, end } = startTagFrom(text, componentTag.lastIndex);
			if (namespace !== "lightning") {
				tags.push({
					module: `${namespace}/${name.replace(/-([a-z0-9])/g, (_, character: string) => character.toUpperCase())}`,
					offset: at + 1,
					length: component[0].length - 1,
					attributes,
				});
			}
			at = end;
			continue;
		}

		elementTag.lastIndex = at;
		at = elementTag.exec(text)
			? startTagFrom(text, elementTag.lastIndex).end
			: at + 1;
	}

	return tags;
}

/**
 * Attributes of a start tag, from the end of its name to `>`, and where they
 * end: at the `>` or `/>`, or at the end of a tag still being typed.
 */
export function startTagFrom(
	text: string,
	from: number,
): { attributes: LwcAttribute[]; end: number } {
	const attributes: LwcAttribute[] = [];
	// Sticky: each match must start where the last ended, so reading stops at
	// `>` or `/>`, the first thing that is not an attribute.
	const pattern =
		/\s*([^\s"'>/=]+)(?:\s*=\s*(?:"[^"]*"?|'[^']*'?|[^\s>]+))?|\s*\/(?!>)/y;
	pattern.lastIndex = from;
	let end = from;
	for (
		let match = pattern.exec(text);
		match !== null && match[0] !== "";
		match = pattern.exec(text)
	) {
		end = pattern.lastIndex;
		if (match[1]) {
			attributes.push({
				name: match[1],
				offset: match.index + match[0].indexOf(match[1]),
			});
		}
		if (pattern.lastIndex >= text.length) {
			break;
		}
	}

	return { attributes, end };
}

/**
 * The property an attribute of a component sets, as the LWC template compiler
 * maps it: `record-id` sets `recordId`, `tabindex` sets `tabIndex` and
 * `aria-describedby` sets `ariaDescribedBy`. Undefined for what stays an
 * attribute (`class`, `style`, `slot`, `key`, `exportparts`, `data-*`),
 * event handlers and directives.
 */
export const propertyOfAttribute = (name: string): string | undefined => {
	if (
		!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) ||
		NOT_A_PROPERTY.test(name)
	) {
		return undefined;
	}

	return (
		SPECIAL_PROPERTIES.get(name) ??
		name.replace(/-([a-z0-9])/g, (_, character: string) =>
			character.toUpperCase(),
		)
	);
};

/** Attributes LWC keeps as attributes on a component, and event handlers. */
const NOT_A_PROPERTY =
	/^(?:class|style|slot|key|exportparts|on[a-z]+|data-.*)$/;

/** Attributes whose property is not their camel case, after the LWC compiler. */
const SPECIAL_PROPERTIES = new Map<string, string>([
	...[
		"accessKey",
		"readOnly",
		"tabIndex",
		"bgColor",
		"colSpan",
		"rowSpan",
		"contentEditable",
		"crossOrigin",
		"dateTime",
		"formAction",
		"isMap",
		"maxLength",
		"minLength",
		"noValidate",
		"useMap",
	].map((property): [string, string] => [property.toLowerCase(), property]),
	["for", "htmlFor"],
	// ARIA reflection: `aria-x` sets `ariaX` with the spec's capitals.
	...[
		"ActiveDescendant",
		"Atomic",
		"AutoComplete",
		"Busy",
		"Checked",
		"ColCount",
		"ColIndex",
		"ColIndexText",
		"ColSpan",
		"Controls",
		"Current",
		"DescribedBy",
		"Description",
		"Details",
		"Disabled",
		"ErrorMessage",
		"Expanded",
		"FlowTo",
		"HasPopup",
		"Hidden",
		"Invalid",
		"KeyShortcuts",
		"Label",
		"LabelledBy",
		"Level",
		"Live",
		"Modal",
		"MultiLine",
		"MultiSelectable",
		"Orientation",
		"Owns",
		"Placeholder",
		"PosInSet",
		"Pressed",
		"ReadOnly",
		"Relevant",
		"Required",
		"RoleDescription",
		"RowCount",
		"RowIndex",
		"RowIndexText",
		"RowSpan",
		"Selected",
		"SetSize",
		"Sort",
		"ValueMax",
		"ValueMin",
		"ValueNow",
		"ValueText",
		"BrailleLabel",
		"BrailleRoleDescription",
	].map((name): [string, string] => [
		`aria-${name.toLowerCase()}`,
		`aria${name}`,
	]),
]);

/**
 * Whether a component bundle is exposed: `<isExposed>true</isExposed>` in its
 * `.js-meta.xml`. Anything else — the element false or absent, or an
 * incomplete bundle root — exposes nothing. This reads the flag from a
 * complete root but does not validate the full XML schema. Comments are
 * blanked first, so a commented-out element is not read.
 */
export function lwcExposed(xml: string): boolean {
	const uncommented = xml.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
	const bundle =
		/^\s*(?:<\?xml\b[\s\S]*?\?>\s*)?<LightningComponentBundle(?:\s[^>]*)?>([\s\S]*)<\/LightningComponentBundle>\s*$/.exec(
			uncommented,
		);
	return (
		bundle !== null && /<isExposed>\s*true\s*<\/isExposed>/.test(bundle[1])
	);
}

/** Properties whose attribute is not their kebab case: `htmlFor` is `for`. */
export const SPECIAL_ATTRIBUTES = new Map(
	[...SPECIAL_PROPERTIES].map(([attribute, property]) => [property, attribute]),
);

/**
 * Instance members written in the body of the default-exported class: fields,
 * methods and accessors, at the first place each name is declared. A template
 * reads the component instance, so `static` members are none. A script whose
 * brackets do not say where the body ends gives the members read so far.
 */
export function lwcMembers(text: string): Array<{
	readonly name: string;
	readonly offset: number;
}> {
	const code = blankComments(text, true);
	const body = classBody(code);
	const members = new Map<string, number>();
	if (body === undefined) {
		return [];
	}
	// An identifier, a decorator's `@`, a bracket or a `/`.
	// Where the decorators and modifiers before the next name began, and ended.
	let chain: { start: number; end: number; isStatic: boolean } | undefined;
	const token = /@?[A-Za-z_$#][\w$]*|[()[\]{}/]/g;
	token.lastIndex = body;
	let depth = 0;
	for (let match = token.exec(code); match; match = token.exec(code)) {
		const [word] = match;
		if (word === "/") {
			token.lastIndex = skipRegex(code, match.index);
		} else if ("([{".includes(word)) {
			depth++;
		} else if (")]}".includes(word)) {
			if (--depth < 0) {
				break;
			}
		} else if (depth === 0) {
			// `*` belongs to a generator's name, as whitespace does.
			if (chain && !/^[\s*]*$/.test(code.slice(chain.end, match.index))) {
				chain = undefined;
			}
			const start = chain?.start ?? match.index;
			if (
				word.startsWith("@") ||
				(MODIFIERS.has(word) && !namesMember(code, word, token.lastIndex))
			) {
				let end = token.lastIndex;
				if (word.startsWith("@")) {
					const open = end + code.slice(end).search(/\S|$/);
					const close =
						code[open] === "(" ? closing(code, open, "(", ")") : undefined;
					if (close !== undefined) {
						end = token.lastIndex = close + 1;
					}
				}
				chain = {
					start,
					end,
					isStatic: chain?.isStatic === true || word === "static",
				};
				continue;
			}
			const isStatic = chain?.isStatic === true;
			chain = undefined;
			const after = /\S|\n|$/y;
			after.lastIndex = token.lastIndex;
			while (code[after.lastIndex] === " " || code[after.lastIndex] === "\t") {
				after.lastIndex++;
			}
			const next = code[after.lastIndex] ?? "}";
			if (
				!isStatic &&
				startsMember(code, start, body) &&
				/[=;(:?!}<\r\n]/.test(next) &&
				!members.has(word)
			) {
				members.set(word, match.index);
			}
		}
	}
	return [...members].map(([name, offset]) => ({ name, offset }));
}

/**
 * Where the default exported class's body starts. An `extends` mixin or a type
 * argument may hold braces of its own, so those are stepped over.
 */
function classBody(code: string): number | undefined {
	const head = /(?<![.\w$])export\s+default\s+class\b/.exec(code);
	if (!head) {
		return undefined;
	}
	for (let at = head.index + head[0].length; at < code.length; at++) {
		if (code[at] === "{") {
			return at + 1;
		}
		if (code[at] === "(" || code[at] === "<") {
			const end = closing(code, at, code[at], code[at] === "(" ? ")" : ">");
			if (end === undefined) {
				return undefined;
			}
			at = end;
		}
	}
	return undefined;
}

/**
 * Whether a class member can begin at `at`: first in the body, after a `;` or
 * `}`, or on a new line that the one before does not continue onto. Anywhere
 * else a word belongs to a value or a type, as in `new Error`.
 */
function startsMember(code: string, at: number, body: number): boolean {
	const before = code.slice(0, at).trimEnd();
	return (
		before.length === body ||
		/[;}]$/.test(before) ||
		(code.slice(before.length, at).includes("\n") &&
			!/[=+\-*/&|?:,.<>!^%~]$/.test(before))
	);
}

/**
 * Whether a word that can be a modifier, ending at `end`, is itself the
 * member's name: `get;`, `set = 1`, `async() {}`. A line break ends the name
 * too, except after `static`, `get` and `set`, which go on to the next line
 * where a name and its parameters follow.
 */
function namesMember(code: string, word: string, end: number): boolean {
	const rest = code.slice(end);
	const sameLine = rest.slice(rest.search(/[^ \t]|$/));
	if (/^(?:[=;(}<:?!]|$)/.test(sameLine)) {
		return true;
	}
	if (!/^[\r\n]/.test(sameLine)) {
		return false;
	}
	if (word !== "static" && word !== "get" && word !== "set") {
		return true;
	}
	const next = sameLine.trimStart();
	return (
		/^(?:[=;(}@]|$)/.test(next) ||
		(word !== "static" && /^#?[A-Za-z_$][\w$]*(?![\w$])(?!\s*\()/.test(next))
	);
}

/** Words that precede a member's name. */
const MODIFIERS = new Set([
	"static",
	"async",
	"get",
	"set",
	"public",
	"private",
	"protected",
	"readonly",
	"override",
	"declare",
	"accessor",
]);

/**
 * `@api` members of a component script. Comments, strings and regular
 * expression literals are ignored; whether the class is the component is not
 * checked.
 */
export function lwcApi(text: string): LwcApi[] {
	const code = blankComments(text, true, true);
	const members: LwcApi[] = [];
	for (const match of code.matchAll(
		/@api\s+(?:(?:static|async)\s+)*(?:(?:get|set)\s+)?\*?\s*([A-Za-z_$][\w$]*)/g,
	)) {
		const name = match[1];
		const offset = match.index + match[0].length - name.length;
		const declaration = declarationAt(code, match.index, offset + name.length);
		members.push({
			name,
			offset,
			length: name.length,
			...(declaration ? { declaration } : {}),
		});
	}

	return members;
}

/**
 * The member declaration that starts at `start` and whose name ends at
 * `nameEnd`: from there to the semicolon that ends a field, or the closing
 * brace of a method's, getter's or setter's body. Undefined where the text
 * does not tell where the declaration ends, rather than a guessed range.
 */
function declarationAt(
	code: string,
	start: number,
	nameEnd: number,
): { offset: number; length: number } | undefined {
	let next = nameEnd;
	while (next < code.length && /\s/.test(code[next])) {
		next++;
	}

	const end =
		code[next] === "(" ? methodEnd(code, next) : fieldEnd(code, nameEnd);
	return end === undefined ? undefined : { offset: start, length: end - start };
}

/** The end of the body whose parameter list starts at `open`, past its `}`. */
function methodEnd(code: string, open: number): number | undefined {
	const parameters = closing(code, open, "(", ")");
	if (parameters === undefined) {
		return undefined;
	}
	let body = parameters + 1;
	while (body < code.length && /\s/.test(code[body])) {
		body++;
	}
	if (code[body] !== "{") {
		return undefined;
	}

	const close = closing(code, body, "{", "}");
	return close === undefined ? undefined : close + 1;
}

/** The end of the field whose name ends at `nameEnd`, past its `;`. */
function fieldEnd(code: string, nameEnd: number): number | undefined {
	// An initialiser may hold brackets and braces; only theirs at depth 0 end
	// the member. A line break or a `}` at depth 0 first means the field has no
	// terminator, and where it ends is not known: no guess.
	let depth = 0;
	for (let i = nameEnd; i < code.length; i++) {
		const character = code[i];
		if (character === "/" && code[i + 1] !== "/" && code[i + 1] !== "*") {
			// A literal's brackets and semicolons are not the member's.
			const end = skipRegex(code, i);
			i = end > i + 1 ? end - 1 : i;
		} else if (character === "(" || character === "[" || character === "{") {
			depth++;
		} else if (character === ")" || character === "]" || character === "}") {
			if (depth === 0) {
				return undefined;
			}
			depth--;
		} else if (character === ";" && depth === 0) {
			return i + 1;
		} else if (character === "\n" && depth === 0) {
			return undefined;
		}
	}

	return undefined;
}

/** Where the bracket opened at `open` closes, or undefined when it does not. */
function closing(
	code: string,
	open: number,
	opening: string,
	closing: string,
): number | undefined {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === opening) {
			depth++;
		} else if (code[i] === closing) {
			depth--;
			if (depth === 0) {
				return i;
			}
		}
	}

	return undefined;
}

/** What ends the text before the `(` of a condition or a loop's head. */
const CONDITION_PATTERN = /(?<![.\w$])(?:if|while|for|for\s+await|with)\s*$/;

/**
 * Replaces comments with spaces, keeping offsets and line breaks. Strings,
 * template literals and regular expression literals are stepped over, so a
 * `//` inside them is not taken for a comment; with `shouldBlankStrings`, the
 * contents of strings and templates are replaced too, their quotes kept. What
 * a template substitutes is code.
 */
export function blankComments(
	text: string,
	shouldBlankStrings = false,
	shouldBlankRegex = false,
): string {
	// What to replace with spaces, as start and end offsets in order.
	const blanks: number[] = [];
	// Open braces: whether each is a template's `${`.
	const braces: boolean[] = [];
	// Open parentheses: whether each holds a condition.
	const parentheses: boolean[] = [];
	// After the `)` of a condition a `/` starts an expression, not a division.
	let conditionEnd: number | undefined;
	// The only characters that matter here. Jumping between them keeps the loop
	// short: a loop over every character is hot enough for V8 to compile with
	// its optimising compiler while reading, which costs megabytes of memory.
	const marks = /["'`{}()/]/g;
	let i = 0;

	for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
		i = mark.index;
		const character = mark[0];
		if (character === '"' || character === "'") {
			const end = stringEnd(text, i);
			if (shouldBlankStrings) {
				blanks.push(i + 1, end);
			}
			i = end + 1;
		} else if (character === "`" || (character === "}" && braces.pop())) {
			// Template text, to its closing quote or its next `${`.
			const end = templateTextEnd(text, i + 1);
			if (shouldBlankStrings) {
				blanks.push(i + 1, end);
			}
			const isSubstitution = text.startsWith("${", end);
			if (isSubstitution) {
				braces.push(true);
			}
			i = end + (isSubstitution ? 2 : 1);
		} else if (character === "{") {
			braces.push(false);
			i++;
		} else if (character === "(") {
			parentheses.push(
				CONDITION_PATTERN.test(text.slice(Math.max(0, i - 16), i)),
			);
			i++;
		} else if (character === ")") {
			if (parentheses.pop()) {
				conditionEnd = i + 1;
			}
			i++;
		} else if (character === "/" && text[i + 1] === "/") {
			const newline = text.indexOf("\n", i);
			const end = newline < 0 ? text.length : newline;
			blanks.push(i, end);
			i = end;
		} else if (character === "/" && text[i + 1] === "*") {
			const close = text.indexOf("*/", i + 2);
			const end = close < 0 ? text.length : close + 2;
			blanks.push(i, end);
			i = end;
		} else if (character === "/") {
			const isAfterCondition =
				conditionEnd !== undefined && text.slice(conditionEnd, i).trim() === "";
			const end = skipRegex(text, i, isAfterCondition);
			if (shouldBlankRegex && end > i + 1) {
				blanks.push(i, end);
			}
			i = end;
		} else {
			i++;
		}
		marks.lastIndex = i;
	}

	return blankRanges(text, blanks);
}

/** The closing quote of a string, or the line break that ends an unclosed one. */
function stringEnd(text: string, at: number): number {
	const quote = text[at];
	let end = at + 1;
	while (end < text.length && text[end] !== quote && text[end] !== "\n") {
		end += text[end] === "\\" ? 2 : 1;
	}

	return Math.min(end, text.length);
}

/** Where template text ends: its closing quote, its next `${`, or the end. */
function templateTextEnd(text: string, from: number): number {
	let end = from;
	while (
		end < text.length &&
		text[end] !== "`" &&
		!text.startsWith("${", end)
	) {
		end += text[end] === "\\" ? 2 : 1;
	}

	return Math.min(end, text.length);
}

/** Replaces each range with spaces, keeping line breaks. */
function blankRanges(text: string, ranges: readonly number[]): string {
	let blanked = "";
	let from = 0;
	for (let at = 0; at < ranges.length; at += 2) {
		const start = ranges[at];
		const end = ranges[at + 1];
		blanked +=
			text.slice(from, start) + text.slice(start, end).replace(/[^\n]/g, " ");
		from = end;
	}

	return blanked + text.slice(from);
}

/**
 * Moves past a regular expression literal, or past a division sign. A `/` is
 * taken to start a literal after a condition's `)`, or when the code before it
 * ends in an operator, an opening bracket, `return` or `typeof`, or nothing; a
 * literal must close on its own line.
 */
function skipRegex(text: string, at: number, isAfterCondition = false): number {
	const before = text.slice(Math.max(0, at - 80), at).trimEnd();
	if (
		!isAfterCondition &&
		!/(?:[=(,:;!&|?{}[+*%~^<>-]|\breturn|\btypeof|^)$/.test(before.slice(-8))
	) {
		return at + 1;
	}

	let inClass = false;
	for (let i = at + 1; i < text.length; i++) {
		const character = text[i];
		if (character === "\n") {
			return at + 1;
		}
		if (character === "\\") {
			i++;
		} else if (character === "[") {
			inClass = true;
		} else if (character === "]") {
			inClass = false;
		} else if (character === "/" && !inClass) {
			return i + 1;
		}
	}

	return at + 1;
}
