import { describe, expect, it } from "vitest";
import { parseProject, type Span, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";
import { cases, type SoqlCase } from "./soql-coverage/cases";
import { files, manifests } from "./soql-coverage/fixture";

const workspace = createWorkspace();
workspace.setModel(
	new WorkspaceModel(
		Object.entries(manifests).map(([file, manifest]) =>
			parseProject(file, JSON.stringify(manifest)),
		),
	),
);
const texts = new Map(Object.entries(files));
for (const [file, text] of texts) {
	workspace.update(file, text);
}

const wrap = (id: string, body: string) => `public class C_${id} {
	Account helper() { return null; }
	void m(List<Account> accs, Account acc, Set<Id> ids, String nameVar, Integer n) {
		${body}
	}
}
`;

/**
 * A definition as the cases write it. A span that runs past the name it
 * starts with is shown with its text, so a wrong length fails the case.
 */
function label({ file, offset, length }: Span): string {
	const raw = (texts.get(file) ?? "").slice(offset, offset + length);
	const word = /^[\w.]+/.exec(raw)?.[0] ?? raw;
	const name = word === raw ? raw : `${word} [span ${length} chars: "${raw}"]`;
	const namespace = file.startsWith("/m/") ? " (ns)" : "";

	const field = /\/objects\/([^/]+)\/fields\/[^/]+$/.exec(file);
	if (field) {
		return `${field[1]}.${name}${namespace}`;
	}
	const object = /\/objects\/([^/]+)\/[^/]+\.object-meta\.xml$/.exec(file);
	if (object) {
		return `object:${object[1]}${namespace}`;
	}
	const described = /\/standardObjects\/([^/]+)\.cls$/.exec(file);
	if (described) {
		return `${described[1]}.${name}`;
	}
	return `apex:${name}`;
}

function answer(row: SoqlCase): string[] {
	const file = `/w/app/classes/C_${row.id}.cls`;
	const marked = wrap(row.id, row.code);
	const offset = marked.indexOf("|");
	const text = marked.replace("|", "");
	texts.set(file, text);
	workspace.update(file, text);
	return workspace.definitions(file, text, offset).map(label).sort();
}

function isAccepted(row: SoqlCase, actual: string[]): boolean {
	const shown = JSON.stringify(actual);
	return [row.expect, ...(row.alt ?? [])].some(
		(labels) => JSON.stringify([...labels].sort()) === shown,
	);
}

const name = (row: SoqlCase) =>
	`${row.id}: ${row.code}${row.note ? ` (${row.note})` : ""}`;

for (const dimension of new Set(cases.map((row) => row.dim))) {
	describe(`SOQL coverage: ${dimension}`, () => {
		for (const row of cases.filter(
			(candidate) => candidate.dim === dimension,
		)) {
			if (row.known) {
				// When the gap is fixed this fails: then remove `known` from the case.
				it(`${name(row)} [known gap: ${row.known}]`, () => {
					const actual = answer(row);
					expect(
						isAccepted(row, actual),
						`answered as expected (${JSON.stringify(actual)}): remove \`known\``,
					).toBe(false);
				});
			} else {
				const reason = row.outOfScope ? ` [by design: ${row.outOfScope}]` : "";
				it(`${name(row)}${reason}`, () => {
					const actual = answer(row);
					expect(isAccepted(row, actual), JSON.stringify(actual)).toBe(true);
				});
			}
		}
	});
}
