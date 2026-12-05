// Load and latency check against a running relay. N members form one lobby in
// a star around its owner: each guest sends the owner an unreliable frame per
// tick and the owner sends each guest one, as a listen host's snapshots and
// its clients' updates do. Every frame carries its send time and a sequence
// number, so the receiver reads the one-way time through the relay and counts
// what never arrived or arrived out of order.
//
// node tools/load.mjs --url ws://127.0.0.1:8787 --members 6 --hz 60 --size 500
//   --seconds 30 [--transfer-mb 64 --pace 8] [--stall-seconds 10]
//
// It speaks docs/protocol.md by hand, so it also checks the document against
// the service.

import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";

import WebSocket from "ws";

function argument(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);

	return index < 0 ? fallback : process.argv[index + 1];
}

const base = argument("url", "ws://127.0.0.1:8787");
const memberCount = Number(argument("members", "2"));
const hz = Number(argument("hz", "60"));
const size = Number(argument("size", "500"));
const seconds = Number(argument("seconds", "20"));
const transferMb = Number(argument("transfer-mb", "0"));
const pace = Number(argument("pace", "0")); // chunks a second, 0 for unpaced
const stallSeconds = Number(argument("stall-seconds", "0"));
const warmupSeconds = 2;

const PROTOCOL_VERSION = 1;
const HELLO = 0x01;
const RELIABLE = 0x10;
const UNRELIABLE = 0x11;
const WELCOME = 0x81;
const CLOSED = 0x8e;
const PEER_HEADER = 9;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// The payload's own first byte, which the relay never reads.
const TICK = 0;
const TRANSFER = 1;
const TICK_HEADER = 13; // kind, f64 send time, u32 sequence
const CHUNK = 256 * 1024;

function codeOf(lobby) {
	let code = "";

	for (let index = 7; index >= 0; index--) {
		code += ALPHABET[Number((lobby >> BigInt(5 * index)) & 31n)];
	}

	return code;
}

function hello(secret, name, memberCap) {
	const nameBytes = Buffer.from(name, "utf8");
	const frame = Buffer.alloc(1 + 2 + 32 + 1 + 1 + nameBytes.length);

	frame.writeUInt8(HELLO, 0);
	frame.writeUInt16LE(PROTOCOL_VERSION, 1);
	secret.copy(frame, 3);
	frame.writeUInt8(memberCap, 35);
	frame.writeUInt8(nameBytes.length, 36);
	nameBytes.copy(frame, 37);

	return frame;
}

function peerFrame(type, target, kind, payloadSize) {
	const frame = Buffer.alloc(PEER_HEADER + payloadSize);

	frame.writeUInt8(type, 0);
	frame.writeBigUInt64LE(target, 1);
	frame.writeUInt8(kind, PEER_HEADER);

	return frame;
}

function percentile(sorted, fraction) {
	return sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

function summarize(label, samples) {
	const sorted = Float64Array.from(samples).sort();
	const format = (value) => (Number.isNaN(value) ? "   n/a" : value.toFixed(1).padStart(6));

	console.log(
		`${label.padEnd(34)} n=${String(sorted.length).padStart(7)}  ` +
			`p50=${format(percentile(sorted, 0.5))}  p90=${format(percentile(sorted, 0.9))}  ` +
			`p99=${format(percentile(sorted, 0.99))}  max=${format(sorted[sorted.length - 1] ?? NaN)} ms`,
	);
}

const counters = { sent: 0, received: 0, lost: 0, reordered: 0, closes: 0, closedFrames: 0 };
const phases = { steady: [], transfer: [], stall: [], after: [] };
let phase = "warmup";
let transferBytes = 0;
let transferDone = null;
let transferStart = 0;
let transferSeconds = NaN;
let dataCenter = "";

// Opens a member and resolves once its welcome has landed.
function connect(path, name) {
	return new Promise((resolve, reject) => {
		const secret = randomBytes(32);
		const socket = new WebSocket(`${base}${path}`);
		const member = {
			id: createHash("sha256").update(secret).digest().readBigUInt64LE(0),
			socket,
			lobby: 0n,
			sequence: new Map(),
			lastSeen: new Map(),
		};

		socket.on("open", () => socket.send(hello(secret, name, memberCount)));
		socket.on("unexpected-response", (_request, response) =>
			reject(new Error(`${name}: the upgrade answered HTTP ${response.statusCode}`)),
		);
		socket.on("error", reject);
		socket.on("close", () => counters.closes++);
		socket.on("message", (data) => {
			const now = performance.now();
			const type = data.readUInt8(0);

			if (type === WELCOME) {
				if (data.readBigUInt64LE(3) !== member.id) {
					reject(new Error(`${name}: the relay derived another id`));
					return;
				}

				member.lobby = data.readBigUInt64LE(11);
				dataCenter = data.toString("utf8", 29, 29 + data.readUInt8(28));
				resolve(member);
				return;
			}

			if (type === CLOSED) {
				// The owner closing at the end closes the guests still leaving.
				if (phase !== "done") {
					counters.closedFrames++;
					console.log(`${name}: closed, reason ${data.readUInt8(1)}`);
				}

				return;
			}

			if (type !== RELIABLE && type !== UNRELIABLE) {
				return;
			}

			if (data.readUInt8(PEER_HEADER) === TRANSFER) {
				transferBytes += data.length - PEER_HEADER;

				if (transferDone && transferBytes >= transferMb * 1024 * 1024) {
					transferSeconds = (now - transferStart) / 1000;
					transferDone();
				}

				return;
			}

			const from = data.readBigUInt64LE(1);
			const sent = data.readDoubleLE(PEER_HEADER + 1);
			const sequence = data.readUInt32LE(PEER_HEADER + 9);
			const last = member.lastSeen.get(from) ?? 0;

			counters.received++;

			if (sequence <= last) {
				counters.reordered++;
			} else {
				counters.lost += sequence - last - 1;
				member.lastSeen.set(from, sequence);
			}

			if (phases[phase]) {
				phases[phase].push(now - sent);
			}
		});
	});
}

function sendTick(member, target) {
	if (member.socket.readyState !== WebSocket.OPEN) {
		return;
	}

	const next = (member.sequence.get(target) ?? 0) + 1;
	const frame = peerFrame(UNRELIABLE, target, TICK, Math.max(size, TICK_HEADER));

	member.sequence.set(target, next);
	frame.writeDoubleLE(performance.now(), PEER_HEADER + 1);
	frame.writeUInt32LE(next, PEER_HEADER + 9);
	member.socket.send(frame);
	counters.sent++;
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function transfer(from, to) {
	const total = transferMb * 1024 * 1024;
	const finished = new Promise((resolve) => (transferDone = resolve));

	transferStart = performance.now();

	for (let offset = 0; offset < total; offset += CHUNK) {
		from.socket.send(peerFrame(RELIABLE, to.id, TRANSFER, Math.min(CHUNK, total - offset)));

		if (pace > 0) {
			await sleep(1000 / pace);
		} else if (from.socket.bufferedAmount > 8 * CHUNK) {
			while (from.socket.bufferedAmount > 2 * CHUNK) {
				await sleep(1);
			}
		}
	}

	await finished;
}

async function main() {
	const owner = await connect("/lobby/new", "owner");
	const code = codeOf(owner.lobby);
	const guests = [];

	for (let index = 1; index < memberCount; index++) {
		guests.push(await connect(`/lobby/${code}`, `guest${index}`));
	}

	console.log(
		`lobby ${code} at ${base} in ${dataCenter || "an unread data center"}: ` +
			`${memberCount} members, ${hz} Hz, ${size} B, ${seconds} s` +
			(transferMb ? `, transfer ${transferMb} MB ${pace ? `paced ${pace} chunks/s` : "unpaced"}` : "") +
			(stallSeconds ? `, stall ${stallSeconds} s` : ""),
	);

	const interval = setInterval(() => {
		for (const guest of guests) {
			sendTick(owner, guest.id);
			sendTick(guest, owner.id);
		}
	}, 1000 / hz);

	await sleep(warmupSeconds * 1000);
	phase = "steady";
	await sleep(seconds * 1000);

	if (transferMb > 0) {
		// The last guest sends the owner a file's worth of reliable frames.
		phase = "transfer";
		await transfer(guests[guests.length - 1], owner);
		phase = "after";
		await sleep(5000);
	}

	if (stallSeconds > 0) {
		// The last guest stops reading while the owner keeps sending to it.
		const stalled = guests[guests.length - 1];

		phase = "stall";
		stalled.socket._socket.pause();
		await sleep(stallSeconds * 1000);
		stalled.socket._socket.resume();
		phase = "after";
		await sleep(5000);
	}

	phase = "done";
	clearInterval(interval);
	await sleep(1000);

	for (const guest of guests) {
		guest.socket.close();
	}

	owner.socket.close();

	console.log("one-way time through the relay (send to receive):");
	summarize("  steady", phases.steady);

	if (transferMb > 0) {
		summarize("  during transfer", phases.transfer);
	}

	if (stallSeconds > 0) {
		summarize("  during stall (all receivers)", phases.stall);
	}

	if (phases.after.length) {
		summarize("  after", phases.after);
	}

	if (transferMb > 0) {
		console.log(
			`transfer: ${transferMb} MB in ${transferSeconds.toFixed(1)} s ` +
				`(${(transferMb / transferSeconds).toFixed(1)} MB/s)`,
		);
	}

	console.log(JSON.stringify(counters));
	await sleep(300);
	process.exit(counters.reordered === 0 && counters.closedFrames === 0 ? 0 : 1);
}

main().catch((error) => {
	console.error(error.message ?? error);
	process.exit(1);
});
