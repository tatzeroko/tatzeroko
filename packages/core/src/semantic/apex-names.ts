import type { ApexMember } from "../apex/facts";
import type { IndexedType, MemberOf } from "../index/apex-index";
import { elementType, type FileResolver, type Value } from "../index/infer";
import type { SObjectView } from "../metadata/sobject-index";
import type { ApexCompletionItem } from "./apex-completion";
import type { WorkspaceIndexes } from "./types";

type Indexes = Pick<WorkspaceIndexes, "apex" | "sobjects">;

/**
 * Members after `receiver.`: of a workspace type, its static members and
 * inner types when the receiver names the type, its instance members when it
 * is a value; of an SObject known from metadata, its fields and
 * relationships. Members the code cannot access are left out, and so is
 * everything of platform types and collections: they are not modelled.
 * Undefined when the receiver's type is not decided.
 */
export function memberItems(
	{ apex, sobjects }: Indexes,
	resolver: FileResolver,
	file: string,
	receiverEnd: number,
	offset: number,
): ApexCompletionItem[] | undefined {
	const receiver = resolver.valueEndingAt(receiverEnd);
	if (!receiver || elementType(receiver.use.type) !== undefined) {
		return undefined;
	}
	const targets = apex.resolveType(receiver.use.type, receiver.use.file);
	if (targets.length === 1) {
		const [target] = targets;
		const from = resolver.typesAt(offset);
		const members = apex
			.membersOf(target)
			.filter(
				(found) =>
					isListedMember(found.member) &&
					isStaticMember(found.member) === receiver.isType &&
					apex.memberAccess(file, from, found) !== "inaccessible",
			);
		const items = memberItemsOf(members);
		if (receiver.isType) {
			items.push(...innerTypeItems(apex.typesIn(target.file), target));
		}
		return sortItems(items);
	}
	if (targets.length > 1) {
		return undefined;
	}
	return sobjectFieldItems({ apex, sobjects }, receiver);
}

/**
 * Names valid where an expression starts: variables in scope, members of
 * the enclosing types (static ones only in a static context and from outer
 * types, as Apex inner classes have no outer instance), and the types the
 * file can name.
 */
export function nameItems(
	{ apex }: Indexes,
	resolver: FileResolver,
	file: string,
	offset: number,
): ApexCompletionItem[] {
	const items: ApexCompletionItem[] = resolver
		.variablesAt(offset)
		.map(({ name, type }) => ({ label: name, kind: "variable", detail: type }));
	const seen = new Set(items.map(({ label }) => label.toLowerCase()));

	const enclosing = resolver.typesAt(offset);
	const isStatic = resolver.isStaticAt(offset);
	enclosing.forEach((type, depth) => {
		const onlyStatic = depth > 0 || isStatic;
		const members = apex
			.membersOf(type)
			.filter(
				(found) =>
					isListedMember(found.member) &&
					(!onlyStatic || isStaticMember(found.member)) &&
					apex.memberAccess(file, enclosing, found) !== "inaccessible",
			);
		// A nearer variable or member hides a farther one of the same name.
		for (const item of memberItemsOf(members)) {
			if (!seen.has(item.label.toLowerCase())) {
				seen.add(item.label.toLowerCase());
				items.push(item);
			}
		}
	});

	for (const item of typeItems({ apex }, file)) {
		if (!seen.has(item.label.toLowerCase())) {
			items.push(item);
		}
	}
	return sortItems(items);
}

/** The types code in a file can name: after `new`, and among names. */
export function typeItems(
	{ apex }: Pick<Indexes, "apex">,
	file: string,
): ApexCompletionItem[] {
	const seen = new Set<string>();
	const items: ApexCompletionItem[] = [];
	for (const { label, target } of apex.typesNamedFrom(file)) {
		if (!seen.has(label.toLowerCase())) {
			seen.add(label.toLowerCase());
			items.push({ label, kind: "type", detail: target.type.kind });
		}
	}
	return sortItems(items);
}

/** Enum values are reached through their type, as static members are. */
const isStaticMember = (member: ApexMember) =>
	member.kind === "enumValue" || member.modifiers.includes("static");

/** Constructors are reached with `new`, not by name. */
const isListedMember = (member: ApexMember) => member.kind !== "constructor";

/** One item per name: overloads share it, and the detail counts them. */
function memberItemsOf(members: ReadonlyArray<MemberOf>): ApexCompletionItem[] {
	const byName = new Map<string, MemberOf[]>();
	for (const found of members) {
		const key = found.member.name.toLowerCase();
		const named = byName.get(key);
		if (named) {
			named.push(found);
		} else {
			byName.set(key, [found]);
		}
	}
	const items: ApexCompletionItem[] = [];
	for (const [first, ...others] of byName.values()) {
		const { member } = first;
		const more =
			others.length === 0
				? ""
				: ` (+${others.length} overload${others.length === 1 ? "" : "s"})`;
		items.push({
			label: member.name,
			kind: itemKind(member),
			detail: `${describe(member)}${more}`,
		});
	}
	return items;
}

/** A member's item kind: fields and properties are fields. */
function itemKind(member: ApexMember): ApexCompletionItem["kind"] {
	switch (member.kind) {
		case "method":
			return "method";
		case "enumValue":
			return "enumValue";
		default:
			return "field";
	}
}

function describe(member: ApexMember): string {
	if (member.kind === "method") {
		const params = member.params.map(({ type, name }) => `${type} ${name}`);
		return `${member.type} ${member.name}(${params.join(", ")})`;
	}
	return member.type;
}

/** Inner types of a type, for `Outer.`. */
function innerTypeItems(
	typesOfFile: ReadonlyArray<IndexedType>,
	outer: IndexedType,
): ApexCompletionItem[] {
	return typesOfFile
		.filter(
			({ type }) => type.outer?.toLowerCase() === outer.type.name.toLowerCase(),
		)
		.map(({ type }) => ({
			label: type.name,
			kind: "type" as const,
			detail: type.kind,
		}));
}

/** Fields and relationships of an SObject receiver known from metadata. */
function sobjectFieldItems(
	{ sobjects }: Indexes,
	receiver: Value,
): ApexCompletionItem[] | undefined {
	const view = sobjects.object(receiver.use.type, receiver.use.file);
	if (!view) {
		return undefined;
	}
	return fieldItems(view);
}

/** A view's fields, and the relationship of each lookup that names one. */
export function fieldItems(view: SObjectView): ApexCompletionItem[] {
	const items: ApexCompletionItem[] = [];
	for (const field of view.fields.values()) {
		const type = field.type || field.apexType;
		items.push({
			label: field.name,
			kind: "field",
			detail: field.origin ? `${type ? `${type} ` : ""}(org schema)` : type,
		});
		// An org snapshot lists the relationship itself.
		const relationship = `${field.name.slice(0, -1)}r`;
		if (
			field.referenceTo &&
			/__c$/i.test(field.name) &&
			!view.fields.has(relationship.toLowerCase())
		) {
			items.push({
				label: relationship,
				kind: "relationship",
				detail: field.referenceTo,
			});
		}
	}
	return sortItems(items);
}

function sortItems(items: ApexCompletionItem[]): ApexCompletionItem[] {
	return items.sort((a, b) => a.label.localeCompare(b.label));
}
