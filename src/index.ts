import { createApp } from "./app";
import { assert } from "./assert";
import { connectSendTokens, limitRpcRequestDuration } from "./ethers";
import { SupplyFeed, lookupSupply } from "./supply";

const mainnetRpcUrl = process.env.MAINNET_RPC_URL;
const baseRpcUrl = process.env.BASE_RPC_URL;
assert(!!mainnetRpcUrl, "MAINNET_RPC_URL not set");
assert(!!baseRpcUrl, "BASE_RPC_URL not set");
const port = Number(process.env.PORT || 8080);

// 5 minute refresh interval in production, 10 second refresh interval in development
const refreshIntervalMs =
	process.env.NODE_ENV === "production" ? 5 * 60 * 1000 : 10000;
// A lookup makes 27 sequential requests, so its worst case stays under the
// production refresh interval.
const rpcRequestTimeoutMs = 10_000;

limitRpcRequestDuration(rpcRequestTimeoutMs);
const connectTokens = connectSendTokens({
	mainnet: mainnetRpcUrl,
	base: baseRpcUrl,
});
const feed = new SupplyFeed(async () => lookupSupply(await connectTokens()));
feed.start(refreshIntervalMs);

createApp(feed).listen(port, "::", () => {
	const mainnetRpcHost = new URL(mainnetRpcUrl).hostname;
	const baseRpcHost = new URL(baseRpcUrl).hostname;
	console.log(
		`Reading mainnet:${mainnetRpcHost} and base:${baseRpcHost}. Listening on port ${port}...`,
	);
});
