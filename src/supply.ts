import { debug } from "debug";
import { formatUnits } from "ethers";
import { type SendTokens, SupplyLookupError } from "./ethers";

const log = debug("send:supply");

export const multisigAddresses = [
	["Team", "0xB6073D163cFBdE99D573891B094721eA6e319b57"],
	["Treasury", "0x05CEa6C36f3a44944A4F4bA39B1820677AcB97EE"],
	["Rewards", "0xD3DCFf1823714a4399AD2927A3800686D4CEB53A"],
	["Revenues", "0x71fa02bb11e4b119bEDbeeD2f119F62048245301"],
	["Contributors", "0xA9127eE59d9D8eBCfeF58B22Bd6CeaaBEb584A3C"],
	["Distributions", "0x077c4E5983e5c495599C1Eb5c1511A52C538eB50"],
	["Multisig Signers", "0xa8b5861Eb8764b509f5D9eF0E71833ab5c9D547D"],
	["Exchange Listings", "0x9B0F6329f7A0e5091A9EEC1102Eaf97B53E67447"],
] as const;

// 1 billion SEND at 18 decimals.
const expectedTotalSupply = 1_000_000_000n * 10n ** 18n;

export interface Supply {
	total: bigint;
	circulating: bigint;
}

/**
 * Send V0 uses 0 decimals and has 100 billion supply
 * Send V1 uses 18 decimals and has 1 billion supply
 * send v1 = send v0 * 10^18 / 100 = 1e16
 */
function sendV0Conversion(amount: bigint): bigint {
	return amount * 10n ** 16n;
}

export async function lookupSupply(tokens: SendTokens): Promise<Supply> {
	// Mainnet SEND v0 is the source of truth for total supply; Base holds
	// bridged tokens.
	const total = sendV0Conversion(await tokens.mainnetSendV0.totalSupply());
	if (total !== expectedTotalSupply) {
		throw new SupplyLookupError(
			`total supply ${total} is not ${expectedTotalSupply}`,
		);
	}

	let locked = 0n;
	for (const [name, address] of multisigAddresses) {
		const mainnetV0 = await tokens.mainnetSendV0.balanceOf(address);
		const baseV0 = await tokens.baseSendV0.balanceOf(address);
		const base = await tokens.baseSend.balanceOf(address);
		log(`Multisig ${name} balances:`, { mainnetV0, baseV0, base });
		locked += sendV0Conversion(mainnetV0) + sendV0Conversion(baseV0) + base;
	}

	const circulating = total - locked;
	if (circulating <= 0n) {
		throw new SupplyLookupError(
			`circulating supply ${circulating} is not positive`,
		);
	}
	return { total, circulating };
}

function printSummary({ total, circulating }: Supply) {
	console.log(
		"Total supply:",
		Number(formatUnits(total, 18)).toLocaleString("en-US"),
	);
	console.log(
		"Circulating supply:",
		Number(formatUnits(circulating, 18)).toLocaleString("en-US"),
	);
	console.log("% of supply circulating:", `${(circulating * 100n) / total}%`);
}

/**
 * Holds the last supply that was read in full. A failed refresh leaves it
 * unchanged, so readers keep the last good values until a refresh succeeds.
 */
export class SupplyFeed {
	#latest: Supply | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#running = false;

	constructor(private readonly lookup: () => Promise<Supply>) {}

	/** The last good supply, or undefined before the first successful refresh. */
	get latest() {
		return this.#latest;
	}

	/**
	 * Reads the supply and publishes it only when every read succeeded. Chain
	 * failures are logged and absorbed; any other error is a bug and propagates.
	 */
	async refresh() {
		try {
			this.#latest = await this.lookup();
		} catch (error) {
			if (!(error instanceof SupplyLookupError)) throw error;
			console.error(
				"Supply refresh failed; serving",
				this.#latest ? "last good values" : "no values yet",
				`(${error.message})`,
			);
			return;
		}
		printSummary(this.#latest);
	}

	/**
	 * Refreshes now and then every intervalMs after the previous refresh ends,
	 * so refreshes never overlap.
	 */
	start(intervalMs: number) {
		this.#running = true;
		const tick = async () => {
			await this.refresh();
			if (this.#running) this.#timer = setTimeout(tick, intervalMs);
		};
		void tick();
	}

	stop() {
		this.#running = false;
		clearTimeout(this.#timer);
	}
}
