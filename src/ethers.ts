import { Contract, FetchRequest, JsonRpcProvider, Network } from "ethers";
import type { GetUrlResponse } from "ethers";

export const MAINNET_CHAIN_ID = 1n;
export const BASE_CHAIN_ID = 8453n;

const sendV0Address = "0x3f14920c99BEB920Afa163031c4e47a3e03B3e4A";
const sendAddress = "0xEab49138BA2Ea6dd776220fE26b7b8E446638956";
const abi = [
	"function balanceOf(address addr) view returns (uint)",
	"function totalSupply() view returns (uint)",
];

/**
 * Any failure reading the chain: transport errors, JSON-RPC errors, timeouts,
 * or an answer that is not what the token contracts guarantee. A lookup that
 * fails this way publishes nothing.
 */
export class SupplyLookupError extends Error {}

export interface Token {
	totalSupply(): Promise<bigint>;
	balanceOf(address: string): Promise<bigint>;
}

export interface SendTokens {
	mainnetSendV0: Token;
	baseSendV0: Token;
	baseSend: Token;
}

/**
 * Bounds every RPC request ethers makes in this process. ethers' default
 * transport arms a socket timeout that never aborts the request, so a stalled
 * endpoint would hang a lookup forever; this transport aborts it instead.
 */
export function limitRpcRequestDuration(timeoutMs: number) {
	FetchRequest.registerGetUrl(
		async (request: FetchRequest): Promise<GetUrlResponse> => {
			const response = await fetch(request.url, {
				method: request.method,
				headers: request.headers,
				body: request.body ?? undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
			const headers: Record<string, string> = {};
			response.headers.forEach((value, name) => {
				headers[name] = value;
			});
			return {
				statusCode: response.status,
				statusMessage: response.statusText,
				headers,
				body: new Uint8Array(await response.arrayBuffer()),
			};
		},
	);
}

function connect(url: string, chainId: bigint) {
	// A static network skips ethers' start-up network detection, which retries
	// forever against an unreachable endpoint. The chain ID is verified on
	// every lookup instead.
	const network = Network.from(chainId);
	return new JsonRpcProvider(url, network, { staticNetwork: network });
}

/**
 * Names a failed RPC call by its error code or type, and its HTTP status when
 * the endpoint answered, so a failure logs as one short line.
 */
function summarizeRpcError(error: unknown) {
	if (!(error instanceof Error)) return "unknown error";
	const { code, response } = error as Error & {
		code?: unknown;
		response?: { statusCode?: unknown };
	};
	const kind = typeof code === "string" ? code : error.name;
	const status = response?.statusCode;
	return typeof status === "number" ? `${kind}, HTTP ${status}` : kind;
}

async function read<T>(description: string, call: () => Promise<T>) {
	try {
		return await call();
	} catch (error) {
		throw new SupplyLookupError(
			`RPC ${description} failed: ${summarizeRpcError(error)}`,
		);
	}
}

async function assertChainId(
	name: string,
	provider: JsonRpcProvider,
	expected: bigint,
) {
	const chainId = BigInt(
		await read(`${name} eth_chainId`, () => provider.send("eth_chainId", [])),
	);
	if (chainId !== expected) {
		throw new SupplyLookupError(
			`${name} RPC reports chain ID ${chainId}, expected ${expected}`,
		);
	}
}

function token(
	name: string,
	address: string,
	provider: JsonRpcProvider,
): Token {
	const contract = new Contract(address, abi, provider);
	return {
		totalSupply: () =>
			read(`${name} totalSupply`, () => contract.totalSupply()),
		balanceOf: (holder) =>
			read(`${name} balanceOf(${holder})`, () => contract.balanceOf(holder)),
	};
}

/**
 * Connects to both chains. Each call verifies the endpoints still serve the
 * expected chains before returning the token readers.
 */
export function connectSendTokens(urls: { mainnet: string; base: string }) {
	const mainnet = connect(urls.mainnet, MAINNET_CHAIN_ID);
	const base = connect(urls.base, BASE_CHAIN_ID);
	const tokens: SendTokens = {
		mainnetSendV0: token("mainnet SEND v0", sendV0Address, mainnet),
		baseSendV0: token("base SEND v0", sendV0Address, base),
		baseSend: token("base SEND", sendAddress, base),
	};
	return async (): Promise<SendTokens> => {
		await assertChainId("mainnet", mainnet, MAINNET_CHAIN_ID);
		await assertChainId("base", base, BASE_CHAIN_ID);
		return tokens;
	};
}
