//@ts-check
// Each expected error is one that only real types produce. If a type became `any`,
// the compiler reports the unused expectation instead, so this file is clean only
// while types are exact.

import rows from "@salesforce/apex/TypedController.rows";
// The fixture installs no `lwc` types: `wire` is `any` here, and the adapter,
// its configuration and the annotations are what is checked.
// @ts-ignore
import { LightningElement, wire } from "lwc";

export async function probe() {
	const list = await rows({ size: 1 });
	/** @type {string} */
	const name = list[0].children[0].name;
	// @ts-expect-error
	list[0].gone;
	// @ts-expect-error
	list[0].children[0].name.gone;
	// @ts-expect-error
	await rows({ size: "x" });
	// @ts-expect-error
	await rows({ nope: 1 });
	return name;
}

// What `@wire(rows)` delivers, to a property or to a function. A decorator
// cannot give its member a type, so both are annotated, with the method's
// result: that also holds beside Salesforce's stubs, where `rows` is a plain
// function.
/** @typedef {{ data?: Awaited<ReturnType<typeof rows>>, error?: unknown }} Wired */

/** @param {Wired} wired */
export function probeWired({ data, error }) {
	/** @type {string | undefined} */
	const name = data?.[0].children[0].name;
	// @ts-expect-error
	data?.[0].gone;
	// @ts-expect-error
	error.message;
	return name;
}

export default class TypedProbe extends LightningElement {
	/** @type {Wired | undefined} */
	@wire(rows, { size: 1 }) property;

	/** @param {Wired} wired */
	@wire(rows) handler({ data }) {
		// @ts-expect-error
		data?.[0].gone;
	}

	read() {
		// @ts-expect-error
		this.property?.data?.[0].gone;
		return this.property?.data?.[0].children[0].name;
	}
}

// The control: proves that diagnostics run in this file.
export const control = probe.doesNotExist;
