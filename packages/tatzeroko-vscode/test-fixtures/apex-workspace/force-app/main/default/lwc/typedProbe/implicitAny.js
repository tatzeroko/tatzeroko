//@ts-check
// TypeScript 7 sees `rows` as any, so also reports `list` as implicitly any
// (#366). With the types it has one, and only `value` below has none.

import rows from "@salesforce/apex/TypedController.rows";

export const first = rows({ size: 1 }).then((list) => list);

// The control: nothing types `value`, with or without Tatzeroko's types.
export const control = (value) => value;
