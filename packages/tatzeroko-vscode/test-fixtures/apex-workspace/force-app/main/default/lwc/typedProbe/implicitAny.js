//@ts-check
// TypeScript 7 sees `rows` as any, so also reports `list`, `name` and `all` as
// implicitly any (#366, #375). With the types each has one.

import rows from "@salesforce/apex/TypedController.rows";

export const first = rows({ size: 1 }).then((list) => list);
export const bound = rows({ size: 1 }).then(([{ name }]) => name);
export const rest = rows({ size: 1 }).then((...all) => all);

// The controls: nothing types these, with or without Tatzeroko's types.
export const control = (value) => value;
export const loose = ({ unbound }) => unbound;
export const empty = (nothing = []) => nothing;
export const spread = (...others) => others;
