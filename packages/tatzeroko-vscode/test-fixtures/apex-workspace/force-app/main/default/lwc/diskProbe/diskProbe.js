//@ts-check
// Only Tatzeroko's types make `gone` an error: the native suite changes,
// deletes and creates diskHelper.js on disk, as another tool would.
import { load } from "./diskHelper";

export async function probe() {
	const list = await load({ size: 1 });
	list[0].name;
	return list[0].gone;
}
