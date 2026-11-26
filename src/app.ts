import express from "express";
import { type Supply, multisigAddresses } from "./supply";

const unavailable = "supply not yet available";

/**
 * Serves the latest supply. Before the first successful lookup the supply
 * endpoints answer 503, which also keeps the pod unready.
 */
export function createApp(feed: { readonly latest: Supply | undefined }) {
	const app = express();

	// set CORS headers
	app.use((req, res, next) => {
		res.setHeader("Access-Control-Allow-Origin", "*");
		next();
	});

	// log requests
	app.use((req, res, next) => {
		console.log(`${req.method} ${req.path}`);
		next();
	});

	app.get("/", (req, res) => {
		// redirect to naked domain
		res.redirect(301, "https://www.send.it/");
	});

	app.get("/amounts.json", (req, res) => {
		const supply = feed.latest;
		if (!supply) {
			res.status(503).send({ error: unavailable });
			return;
		}
		res.send({
			total: supply.total.toString(),
			circulating: supply.circulating.toString(),
		});
	});

	app.get("/total", (req, res) => {
		const supply = feed.latest;
		if (!supply) {
			res.status(503).send(unavailable);
			return;
		}
		res.send(supply.total.toString());
	});

	app.get("/circulating", (req, res) => {
		const supply = feed.latest;
		if (!supply) {
			res.status(503).send(unavailable);
			return;
		}
		res.send(supply.circulating.toString());
	});

	app.get("/multisigs", (req, res) => {
		res.send(multisigAddresses);
	});

	return app;
}
