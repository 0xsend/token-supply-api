import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { type AddressInfo, createServer } from "node:net";
import { format } from "node:util";
import { createApp } from "./app";
import { connectSendTokens, limitRpcRequestDuration } from "./ethers";
import { SupplyFeed, lookupSupply } from "./supply";

type Failure = "http-error" | "rpc-error" | "hang" | "wrong-chain";

interface JsonRpcRequest {
	id: number;
	method: string;
	params: [{ to: string; data: string }] | [];
}

const sendV0Address = "0x3f14920c99beb920afa163031c4e47a3e03b3e4a";
const totalSupplySelector = "0x18160ddd";
const balanceOfSelector = "0x70a08231";

/**
 * A JSON-RPC endpoint for one chain that answers eth_chainId and the SEND
 * token's totalSupply/balanceOf calls, or fails in the configured way.
 */
function startStubChain(
	chainId: number,
	answer: (to: string, selector: string) => bigint,
) {
	const chain = { failure: undefined as Failure | undefined };
	const respond = (request: JsonRpcRequest) => {
		if (chain.failure === "rpc-error") {
			return {
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32000, message: "upstream unavailable" },
			};
		}
		if (request.method === "eth_chainId") {
			const reported = chain.failure === "wrong-chain" ? 5 : chainId;
			return {
				jsonrpc: "2.0",
				id: request.id,
				result: `0x${reported.toString(16)}`,
			};
		}
		if (request.method !== "eth_call") {
			throw new Error(`stub does not answer ${request.method}`);
		}
		const [{ to, data }] = request.params as [{ to: string; data: string }];
		const value = answer(to.toLowerCase(), data.slice(0, 10));
		return {
			jsonrpc: "2.0",
			id: request.id,
			result: `0x${value.toString(16).padStart(64, "0")}`,
		};
	};
	const server = Bun.serve({
		port: 0,
		async fetch(httpRequest) {
			if (chain.failure === "http-error") {
				return new Response("bad gateway", { status: 502 });
			}
			if (chain.failure === "hang") {
				return new Promise<Response>(() => {});
			}
			const body: JsonRpcRequest | JsonRpcRequest[] = await httpRequest.json();
			const result = Array.isArray(body) ? body.map(respond) : respond(body);
			return Response.json(result);
		},
	});
	return {
		chain,
		url: `http://127.0.0.1:${server.port}/`,
		stop: () => server.stop(true),
	};
}

// Every multisig holds 1 billion SEND v0 (10 million SEND) on mainnet and
// `baseSendPerMultisig` SEND on Base.
const balances = { baseSendPerMultisig: 10n ** 24n };
const mainnet = startStubChain(1, (to, selector) => {
	expect(to).toBe(sendV0Address);
	return selector === totalSupplySelector ? 100_000_000_000n : 1_000_000_000n;
});
const base = startStubChain(8453, (to, selector) => {
	expect(selector).toBe(balanceOfSelector);
	return to === sendV0Address ? 0n : balances.baseSendPerMultisig;
});

let stops: (() => void)[] = [];

async function serve(urls: { mainnet: string; base: string }) {
	const connectTokens = connectSendTokens(urls);
	const feed = new SupplyFeed(async () => lookupSupply(await connectTokens()));
	const server = createApp(feed).listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	stops.push(() => server.close());
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const get = async (path: string) => {
		const response = await fetch(`${origin}${path}`);
		return { status: response.status, body: await response.text() };
	};
	return { feed, get };
}

const total = "1000000000000000000000000000";

beforeAll(() => {
	limitRpcRequestDuration(250);
});

afterEach(() => {
	for (const stop of stops) stop();
	stops = [];
	mainnet.chain.failure = undefined;
	base.chain.failure = undefined;
	balances.baseSendPerMultisig = 10n ** 24n;
});

describe("before the first successful lookup", () => {
	test("an unreachable RPC leaves the supply endpoints answering 503", async () => {
		const unreachable = startStubChain(1, () => 0n);
		unreachable.stop();
		const { feed, get } = await serve({
			mainnet: unreachable.url,
			base: base.url,
		});

		await feed.refresh();

		expect(await get("/total")).toEqual({
			status: 503,
			body: "supply not yet available",
		});
	});

	test("a failing RPC answers 503 until a refresh succeeds", async () => {
		mainnet.chain.failure = "http-error";
		const { feed, get } = await serve({ mainnet: mainnet.url, base: base.url });

		await feed.refresh();

		expect(await get("/total")).toEqual({
			status: 503,
			body: "supply not yet available",
		});
		expect(await get("/circulating")).toEqual({
			status: 503,
			body: "supply not yet available",
		});
		expect(await get("/amounts.json")).toEqual({
			status: 503,
			body: '{"error":"supply not yet available"}',
		});

		mainnet.chain.failure = undefined;
		await feed.refresh();

		expect(await get("/total")).toEqual({ status: 200, body: total });
		expect(await get("/circulating")).toEqual({
			status: 200,
			body: "912000000000000000000000000",
		});
	});
});

describe("after a successful lookup", () => {
	const failures: Failure[] = [
		"http-error",
		"rpc-error",
		"hang",
		"wrong-chain",
	];
	for (const failure of failures) {
		test(`a ${failure} refresh keeps the last good supply and the next refresh recovers`, async () => {
			const { feed, get } = await serve({
				mainnet: mainnet.url,
				base: base.url,
			});
			await feed.refresh();
			const lastGood = {
				status: 200,
				body: `{"total":"${total}","circulating":"912000000000000000000000000"}`,
			};
			expect(await get("/amounts.json")).toEqual(lastGood);

			base.chain.failure = failure;
			balances.baseSendPerMultisig = 2n * 10n ** 24n;
			await feed.refresh();

			expect(await get("/amounts.json")).toEqual(lastGood);
			expect(await get("/total")).toEqual({ status: 200, body: total });
			expect(await get("/circulating")).toEqual({
				status: 200,
				body: "912000000000000000000000000",
			});

			base.chain.failure = undefined;
			await feed.refresh();

			expect(await get("/amounts.json")).toEqual({
				status: 200,
				body: `{"total":"${total}","circulating":"904000000000000000000000000"}`,
			});
		});
	}
});

describe("a failed refresh logs one line naming the call and the reason", () => {
	const loggedLine = async (url: string) => {
		const errors = spyOn(console, "error");
		try {
			const { feed } = await serve({ mainnet: url, base: base.url });
			await feed.refresh();
			return errors.mock.calls.map((values) => format(...values)).join("\n");
		} finally {
			errors.mockRestore();
		}
	};

	test("a dropped connection", async () => {
		const server = createServer((socket) => socket.destroy());
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		stops.push(() => server.close());
		const { port } = server.address() as AddressInfo;

		// The code for a dropped connection differs between Bun versions.
		expect(await loggedLine(`http://127.0.0.1:${port}/`)).toMatch(
			/^Supply refresh failed; serving no values yet \(RPC mainnet eth_chainId failed: \w+\)$/,
		);
	});

	for (const [failure, reason] of [
		["http-error", "SERVER_ERROR, HTTP 502"],
		["rpc-error", "UNKNOWN_ERROR"],
		["hang", "TimeoutError"],
	] as const) {
		test(`a ${failure}`, async () => {
			mainnet.chain.failure = failure;

			expect(await loggedLine(mainnet.url)).toBe(
				`Supply refresh failed; serving no values yet (RPC mainnet eth_chainId failed: ${reason})`,
			);
		});
	}
});
