/**
 * A signal that aborts when `signal` does or after `ms`, whichever is first.
 * Written by hand: `AbortSignal.any` is missing from the oldest Node the
 * server supports. Call `dispose` when the guarded work ends.
 */
export function withDeadline(signal: AbortSignal, ms: number) {
	const controller = new AbortController();
	let hasTimedOut = false;
	const abort = () => controller.abort();
	const timer = setTimeout(() => {
		hasTimedOut = true;
		controller.abort();
	}, ms);
	timer.unref?.();
	if (signal.aborted) {
		controller.abort();
	} else {
		signal.addEventListener("abort", abort, { once: true });
	}
	return {
		signal: controller.signal,
		/** Whether the time ran out, as opposed to `signal` aborting. */
		hasTimedOut: () => hasTimedOut && !signal.aborted,
		dispose() {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		},
	};
}
