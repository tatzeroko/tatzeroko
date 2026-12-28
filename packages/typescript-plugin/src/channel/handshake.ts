/**
 * How the two ends of the typings channel prove to each other that they were
 * given the same secret, where the endpoint itself does not keep others out:
 * a Windows named pipe.
 *
 * Three lines of JSON: the plugin sends a nonce; the server answers with its
 * own and a proof; the plugin sends its proof. A proof is an HMAC over the
 * sender's direction, the pipe's name and both nonces, so it can be neither
 * reflected, replayed nor relayed from another pipe. The server sends no
 * declarations before the plugin's proof, and the plugin reads none before the
 * server's. The secret never crosses the pipe.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";

/** A shorter secret could be guessed from a proof, so it is refused. */
export const MIN_SECRET_LENGTH = 32;

/** Both ends give up on a handshake that takes longer. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

/** A server holds no more unproven connections than this; the oldest goes. */
export const MAX_PENDING = 16;

/** Longer than any line of the handshake. */
const MAX_LINE_LENGTH = 256;

const HEX_32_BYTES = /^[a-f0-9]{64}$/;

/** What a proof is made with: the secret, and the endpoint it is good for. */
export type ChannelKey = { readonly secret: string; readonly endpoint: string };

/** An HMAC of the fields, which their JSON keeps apart. */
export const sign = (
	secret: string,
	...fields: ReadonlyArray<string>
): string =>
	createHmac("sha256", secret)
		.update(JSON.stringify(["tatzeroko/typings", ...fields]))
		.digest("hex");

/** Compares without telling how much of a wrong value was right. */
export const isSame = (value: unknown, expected: string): boolean => {
	if (typeof value !== "string") {
		return false;
	}
	const given = Buffer.from(value);
	const wanted = Buffer.from(expected);
	return given.length === wanted.length && timingSafeEqual(given, wanted);
};

const nonce = (): string => randomBytes(32).toString("hex");

const line = (message: Record<string, string>): string =>
	`${JSON.stringify(message)}\n`;

/** Takes the peer's next line; a longer one, or more than one, ends it. */
const readLine = (
	socket: Socket,
	take: (message: Record<string, unknown>) => void,
) => {
	let text = "";
	const onData = (data: string) => {
		text += data;
		const end = text.indexOf("\n");
		if (end < 0 && text.length <= MAX_LINE_LENGTH) {
			return;
		}
		socket.off("data", onData);
		let message: unknown;
		// The peer has nothing more to say until it is answered.
		if (end === text.length - 1 && end <= MAX_LINE_LENGTH) {
			try {
				message = JSON.parse(text);
			} catch {
				// Refused below.
			}
		}
		if (typeof message === "object" && message !== null) {
			take(message as Record<string, unknown>);
		} else {
			socket.destroy();
		}
	};
	socket.on("data", onData);
};

/** Ends a connection that has not finished in time; returns how to stop that. */
const deadline = (socket: Socket, timeout: number): (() => void) => {
	const timer = setTimeout(() => socket.destroy(), timeout);
	timer.unref();
	const stop = () => clearTimeout(timer);
	socket.once("close", stop);
	return stop;
};

/**
 * The server's side, for every connection to one endpoint. `onProven` runs
 * once the peer has shown it has the secret, and is where sending may start.
 */
export const createServerHandshake = (
	{ secret, endpoint }: ChannelKey,
	timeout = HANDSHAKE_TIMEOUT_MS,
) => {
	const pending = new Set<Socket>();
	return (socket: Socket, onProven: () => void): void => {
		pending.add(socket);
		// The oldest, not the newest: connections that only wait cannot keep
		// out one that proves itself at once.
		if (pending.size > MAX_PENDING) {
			const [oldest] = pending;
			pending.delete(oldest);
			oldest.destroy();
		}
		const stop = deadline(socket, timeout);
		socket.once("close", () => pending.delete(socket));
		socket.setEncoding("utf8");
		readLine(socket, ({ nonce: theirs }) => {
			if (typeof theirs !== "string" || !HEX_32_BYTES.test(theirs)) {
				socket.destroy();
				return;
			}
			const ours = nonce();
			const proofOf = (sender: string) =>
				sign(secret, sender, endpoint, theirs, ours);
			readLine(socket, ({ proof }) => {
				if (!isSame(proof, proofOf("client"))) {
					socket.destroy();
					return;
				}
				stop();
				pending.delete(socket);
				onProven();
			});
			socket.write(line({ nonce: ours, proof: proofOf("server") }));
		});
	};
};

/**
 * The plugin's side. `onProven` runs once the server has shown it has the
 * secret, and must start reading; `onImpostor` where its proof is wrong.
 */
export const proveToServer = (
	socket: Socket,
	{ secret, endpoint }: ChannelKey,
	{
		onProven,
		onImpostor,
	}: { readonly onProven: () => void; readonly onImpostor: () => void },
	timeout = HANDSHAKE_TIMEOUT_MS,
): void => {
	const ours = nonce();
	const stop = deadline(socket, timeout);
	socket.setEncoding("utf8");
	readLine(socket, ({ nonce: theirs, proof }) => {
		const proofOf = (sender: string) =>
			sign(secret, sender, endpoint, ours, String(theirs));
		if (
			typeof theirs !== "string" ||
			!HEX_32_BYTES.test(theirs) ||
			!isSame(proof, proofOf("server"))
		) {
			onImpostor();
			socket.destroy();
			return;
		}
		stop();
		socket.write(line({ proof: proofOf("client") }));
		onProven();
	});
	socket.write(line({ nonce: ours }));
};
