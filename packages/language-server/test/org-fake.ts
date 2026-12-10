import type { RunCli } from "../src/org-sync/session";

// Synthetic IDs and a fake session; nothing here reaches a real org or CLI.
export const ORG = "00D000000000001";
export const OTHER_ORG = "00D000000000002";
export const USER = "005000000000001";
export const OTHER_USER = "005000000000002";
export const TOKEN = `${ORG}!FAKE.session.token`;
export const INSTANCE = "https://fake.my.salesforce.test";

type FakeField = {
	name: string;
	type: string;
	referenceTo?: string[];
	relationshipName?: string | null;
};
export type FakeObject = {
	custom: boolean;
	fields: FakeField[];
	changedAt: number;
};

/**
 * An org answering the REST paths a schema sync uses, honouring
 * `If-Modified-Since` by each object's change time, with failures injected
 * by path.
 */
export function fakeOrg() {
	let clock = Date.parse("2026-12-01T10:00:00Z");
	const org = {
		orgId: ORG,
		userId: USER,
		listChangedAt: clock,
		objects: new Map<string, FakeObject>([
			[
				"Invoice__c",
				{
					custom: true,
					changedAt: clock,
					fields: [
						{ name: "Id", type: "id" },
						{ name: "Total__c", type: "currency" },
						{
							name: "Account__c",
							type: "reference",
							referenceTo: ["Account"],
							relationshipName: "Account__r",
						},
					],
				},
			],
			[
				"Setting__mdt",
				{
					custom: true,
					changedAt: clock,
					fields: [{ name: "Value__c", type: "string" }],
				},
			],
			[
				"Account",
				{
					custom: false,
					changedAt: clock,
					fields: [{ name: "Name", type: "string" }],
				},
			],
			[
				"Contact",
				{
					custom: false,
					changedAt: clock,
					fields: [{ name: "Email", type: "email" }],
				},
			],
		]),
		/** Status to answer for a path matching a pattern, instead of data. */
		failures: [] as Array<{ match: RegExp; status: number; body?: string }>,
		/** Called before each answer, e.g. to cancel a sync midway. */
		beforeAnswer: (_path: string) => {},
		requests: [] as Array<{ path: string; authorization: string | null }>,
		tick(ms = 60_000) {
			clock += ms;
			return clock;
		},
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const headers = new Headers(init?.headers);
			if (init?.signal?.aborted) {
				throw new DOMException("aborted", "AbortError");
			}
			org.requests.push({
				path: url.pathname,
				authorization: headers.get("authorization"),
			});
			org.beforeAnswer(url.pathname);
			if (init?.signal?.aborted) {
				throw new DOMException("aborted", "AbortError");
			}
			const date = new Date(clock).toUTCString();
			const answer = (status: number, body: unknown) =>
				new Response(status === 304 ? null : JSON.stringify(body), {
					status,
					headers: { date },
				});
			for (const failure of org.failures) {
				if (failure.match.test(url.pathname)) {
					return new Response(failure.body ?? "[]", {
						status: failure.status,
						headers: { date },
					});
				}
			}
			if (headers.get("authorization") !== `Bearer ${org.token}`) {
				return answer(401, [{ errorCode: "INVALID_SESSION_ID" }]);
			}
			const since = Date.parse(headers.get("if-modified-since") ?? "");
			const isFresh = (changedAt: number) =>
				!Number.isNaN(since) && changedAt <= since;

			if (url.pathname === "/services/data/") {
				return answer(200, [{ version: "61.0" }, { version: "66.0" }]);
			}
			if (url.pathname === "/services/oauth2/userinfo") {
				return answer(200, {
					organization_id: `${org.orgId}AAA`,
					user_id: `${org.userId}AAA`,
				});
			}
			if (url.pathname === "/services/data/v66.0/sobjects") {
				if (isFresh(org.listChangedAt)) {
					return answer(304, undefined);
				}
				return answer(200, {
					sobjects: [...org.objects].map(([name, object]) => ({
						name,
						custom: object.custom,
					})),
				});
			}
			const describe =
				/^\/services\/data\/v66\.0\/sobjects\/(\w+)\/describe$/.exec(
					url.pathname,
				);
			const object = describe && org.objects.get(describe[1]);
			if (describe && object) {
				if (isFresh(object.changedAt)) {
					return answer(304, undefined);
				}
				return answer(200, {
					name: describe[1],
					fields: object.fields,
					childRelationships: [],
				});
			}
			return answer(404, [{ errorCode: "NOT_FOUND" }]);
		}) as typeof fetch,
		token: TOKEN,
		instanceUrl: INSTANCE,
	};
	return org;
}

/** A Salesforce CLI that knows one alias, with the org's current session. */
export function fakeCli(org: ReturnType<typeof fakeOrg>, alias = "dev") {
	const calls: string[][] = [];
	const run: RunCli = async (args) => {
		calls.push([...args]);
		const asked = args[args.indexOf("--target-org") + 1];
		if (asked !== alias) {
			return {
				code: 1,
				stdout: JSON.stringify({
					status: 1,
					name: "NamedOrgNotFoundError",
					message: `No authorization information found for ${asked}.`,
				}),
			};
		}
		return {
			code: 0,
			stdout: JSON.stringify({
				status: 0,
				result: {
					id: `${org.orgId}AAA`,
					accessToken: org.token,
					instanceUrl: org.instanceUrl,
					username: "user@example.test",
				},
			}),
		};
	};
	return { run, calls };
}
