import { startTagFrom } from "./facts";

/** A template's own loop declaration and references, all in one revision. */
export type TemplateLocal = {
	readonly name: string;
	readonly offset: number;
	readonly directive: string;
	readonly uses: number[];
};

/** A name a template takes from its component's class, and each use of it. */
export type TemplateMember = {
	readonly name: string;
	readonly uses: number[];
};

const VOID =
	/^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;

/**
 * What the simple expression or loop declaration at `offset` names. Nothing
 * where the template's scopes cannot be told.
 *
 * Only the root of a simple binding is lexical. In {row.name}, name belongs
 * to the value and says nothing about an enclosing loop named "name".
 * The iterable of a nested loop is evaluated in the enclosing scope.
 */
export function templateNameAt(
	text: string,
	offset: number,
): { local: TemplateLocal } | { member: TemplateMember } | undefined {
	const scan = scanTemplate(text, offset);
	if (!scan) {
		return undefined;
	}
	const { local, member, members } = scan;
	if (local) {
		return { local };
	}
	return member === undefined
		? undefined
		: { member: { name: member, uses: members.get(member) ?? [] } };
}

/**
 * Where a template reads each name it takes from its component's class. Empty
 * where its scopes cannot be told.
 */
export function templateMemberUses(
	text: string,
): ReadonlyMap<string, readonly number[]> {
	return scanTemplate(text, -1)?.members ?? new Map();
}

/** Reads a template's scopes, and what is at `offset`. */
function scanTemplate(
	text: string,
	offset: number,
):
	| {
			local: TemplateLocal | undefined;
			member: string | undefined;
			members: Map<string, number[]>;
	  }
	| undefined {
	// An element that declares a loop, and how many of the same name are open in it.
	const scopes: { tag: string; nested: number; locals: TemplateLocal[] }[] = [];
	const visible = new Map<string, TemplateLocal[]>();
	let found: TemplateLocal | undefined;
	const members = new Map<string, number[]>();
	let member: string | undefined;
	const covers = (start: number, name: string) =>
		start <= offset && offset <= start + name.length;
	const use = (name: string, start: number) => {
		const local = visible.get(name)?.at(-1);
		if (!local) {
			const uses = members.get(name) ?? [];
			uses.push(start);
			members.set(name, uses);
			if (covers(start, name)) member = name;
			return;
		}
		local.uses.push(start);
		if (covers(start, name)) found = local;
	};

	const innermost = (element: string) => {
		let i = scopes.length - 1;
		while (i >= 0 && scopes[i].tag !== element) i--;
		return i;
	};

	const tag = /<(\/?)([A-Za-z][^\s/>]*)/y;
	let at = 0;
	while (at < text.length) {
		if (text.startsWith("<!--", at)) {
			const close = text.indexOf("-->", at + 4);
			if (close < 0) break;
			at = close + 3;
			continue;
		}
		if (text[at] !== "<") {
			const next = text.indexOf("<", at);
			const end = next < 0 ? text.length : next;
			const expression = /\{([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\}/g;
			for (const match of text.slice(at, end).matchAll(expression)) {
				use(match[1], at + match.index + 1);
			}
			at = end;
			continue;
		}

		tag.lastIndex = at;
		const match = tag.exec(text);
		if (!match) return undefined;
		const element = match[2];
		const { attributes, end } = startTagFrom(text, tag.lastIndex);
		at = end;
		while (at < text.length && /\s/.test(text[at])) at++;
		// `src={name}/>`: an unquoted value is read up to the `>`, slash included.
		const slashed = text[at] === ">" && text[at - 1] === "/";
		const selfClosing = slashed || text.startsWith("/>", at);
		if (!selfClosing && text[at] !== ">") break;
		at += selfClosing && !slashed ? 2 : 1;
		if (match[1]) {
			const i = innermost(element);
			if (i < 0) continue;
			if (scopes[i].nested > 0) {
				scopes[i].nested--;
				continue;
			}
			if (i !== scopes.length - 1) return undefined;
			for (const local of scopes[i].locals) visible.get(local.name)?.pop();
			scopes.pop();
			continue;
		}

		const locals: TemplateLocal[] = [];
		// Everything but a loop's iterable is read inside the loop it declares.
		const inside: [string, number][] = [];
		let each = false;
		for (const [i, attribute] of attributes.entries()) {
			const { name, offset: start } = attribute;
			const raw = text
				.slice(start + name.length, attributes[i + 1]?.offset ?? end)
				.trimEnd()
				.replace(/\}\/$/, "}");
			const value =
				/^\s*=\s*\{([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\}$/.exec(raw);
			const read: [string, number] | undefined = value
				? [value[1], start + name.length + raw.indexOf("{") + 1]
				: undefined;
			const iterable = name === "for:each" || name.startsWith("iterator:");
			if (read) {
				if (iterable) use(...read);
				else inside.push(read);
			}
			// Unsupported binding scopes must never leak through to an outer loop.
			if (name === "lwc:slot-data") return undefined;
			if (name === "for:each") {
				if (!value || each) return undefined;
				each = true;
			}
			if (name === "for:item" || name === "for:index") {
				const binding = /^\s*=\s*(["'])([A-Za-z_$][\w$]*)\1$/.exec(raw);
				if (!binding) return undefined;
				locals.push({
					name: binding[2],
					offset: start + name.length + raw.indexOf(binding[1]) + 1,
					directive: name,
					uses: [],
				});
			}
			if (name.startsWith("iterator:")) {
				const alias = name.slice("iterator:".length);
				if (element !== "template" || !value) return undefined;
				if (!/^[a-z_$][a-z0-9_$]*$/.test(alias)) return undefined;
				locals.push({
					name: alias,
					offset: start + "iterator:".length,
					directive: "iterator",
					uses: [],
				});
			}
		}
		const directives = new Set(locals.map((local) => local.directive));
		if (
			directives.size !== locals.length ||
			new Set(locals.map((local) => local.name)).size !== locals.length ||
			each !== directives.has("for:item") ||
			(!each && directives.has("for:index")) ||
			(each && directives.has("iterator"))
		)
			return undefined;
		for (const local of locals) {
			const stack = visible.get(local.name) ?? [];
			stack.push(local);
			visible.set(local.name, stack);
			if (covers(local.offset, local.name)) found = local;
		}
		for (const read of inside) use(...read);
		// A void or self-closing element's loop ends with its own start tag.
		if (selfClosing || VOID.test(element)) {
			for (const local of locals) visible.get(local.name)?.pop();
		} else if (locals.length) {
			scopes.push({ tag: element, nested: 0, locals });
		} else {
			const open = scopes[innermost(element)];
			if (open) open.nested++;
		}
	}
	return { local: found, member, members };
}
