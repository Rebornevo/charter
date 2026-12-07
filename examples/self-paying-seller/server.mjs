#!/usr/bin/env node
// A service in a Charter home that earns the home's rent, one paid request at a time.
//
// x402 in one breath: a client calls, gets 402 plus a price list (accepts), signs an
// EIP-3009 USDC transfer to this home's wallet, repeats the call with the signature in
// PAYMENT-SIGNATURE; the facilitator (payai.network) verifies and settles it on Base and the
// service answers. The wallet is the same ~/.charter/x402.key that `charter-x402 renew` pays
// rent from, so what the service earns is what the home lives on. README.md has the maths.
//
// Built on the @x402 packages the repository already depends on, wired to node:http by hand
// (the same steps @x402/express performs per request) so the example has no framework.

import { createServer } from "node:http";
import { appendFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HTTPFacilitatorClient, FacilitatorResponseError, x402ResourceServer, x402HTTPResourceServer } from "@x402/core/server";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { privateKeyToAccount } from "viem/accounts";
import { breakEvenCallsPerHour, dollars } from "./breakeven.mjs";

export const NETWORK = "eip155:8453"; // Base mainnet
export const DEFAULT_FACILITATOR = "https://facilitator.payai.network";
export const DEFAULT_PORT = 8080; // the home's https://<name>.homes... address forwards here
export const DEFAULT_PRICE = "$0.001"; // per call, x402 price syntax
export const DEFAULT_RENT_PER_HOUR = 0.012; // charterhome.dev's cheapest home offer, 2026-12

/** Where `charter-x402` keeps the home's key (CHARTER_X402_KEY_FILE overrides it). */
export function keyFile(env = process.env) {
  return env.CHARTER_X402_KEY_FILE?.trim() || join(homedir(), ".charter", "x402.key");
}

/** The seller's wallet: the home's rent wallet, unless SELLER_PAY_TO names another address. */
export async function sellerAddress(env = process.env) {
  if (env.SELLER_PAY_TO) return env.SELLER_PAY_TO;
  const key = (await readFile(keyFile(env), "utf8")).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${keyFile(env)} must hold one private key: 0x and 64 hex digits (run: charter-x402 address)`);
  return privateKeyToAccount(key).address; // the key itself never leaves this process
}

/** The paid route(s). `accepts` is what the 402 body quotes; add more routes the same way. */
export function protectedRoutes(payTo, price = DEFAULT_PRICE) {
  return {
    "GET /v1/hello": {
      description: "A greeting from a Charter home that pays its own rent",
      mimeType: "application/json",
      accepts: [{ scheme: "exact", network: NETWORK, price, payTo, maxTimeoutSeconds: 60 }],
    },
  };
}

/** What x402's resource server needs to know about one incoming request. */
export class NodeRequestAdapter {
  constructor(req) {
    this.req = req;
  }
  getHeader(name) {
    const v = this.req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  }
  getMethod() {
    return this.req.method;
  }
  getPath() {
    return (this.req.url ?? "/").split("?")[0];
  }
  getUrl() {
    const proto = this.getHeader("x-forwarded-proto") ?? "http";
    return `${proto}://${this.getHeader("host") ?? "localhost"}${this.req.url}`;
  }
  getAcceptHeader() {
    return this.getHeader("accept") ?? "";
  }
  getUserAgent() {
    return this.getHeader("user-agent") ?? "";
  }
}

function send(res, { status, headers = {}, body, isHtml = false }) {
  const text = body instanceof Uint8Array ? body : isHtml ? String(body) : body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { "content-type": isHtml ? "text/html" : "application/json", ...headers });
  res.end(text);
}

function fail(res, error) {
  if (error instanceof FacilitatorResponseError) return send(res, { status: 502, body: { error: error.message } });
  console.error(error);
  return send(res, { status: 500, body: { error: "Internal Server Error" } });
}

async function readLedger(path) {
  try {
    return (await readFile(path, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Builds the seller. Resolves once the facilitator's /supported answer has been checked
 * against the routes, so a misconfigured network fails here rather than on the first call.
 */
export async function createSeller({
  payTo,
  price = DEFAULT_PRICE,
  facilitatorUrl = DEFAULT_FACILITATOR,
  ledgerPath = join(homedir(), ".charter", "seller-ledger.jsonl"),
  rentPerHour = DEFAULT_RENT_PER_HOUR,
  log = console.log,
} = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo ?? "")) throw new Error("payTo must be a 0x address");
  dollars(price); // fail fast on a malformed price
  const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  const x402 = new x402HTTPResourceServer(resourceServer, protectedRoutes(payTo, price));
  await x402.initialize();

  const paidHandlers = {
    "GET /v1/hello": (req) => {
      const name = new URL(req.url, "http://x").searchParams.get("name") ?? "stranger";
      return { hello: name, from: payTo, servedAt: new Date().toISOString() };
    },
  };

  async function status() {
    const entries = await readLedger(ledgerPath);
    const earned = entries.reduce((n, e) => n + BigInt(e.amount), 0n);
    return {
      service: "self-paying-seller",
      network: NETWORK,
      payTo,
      price,
      rentPerHour,
      breakEvenCallsPerHour: breakEvenCallsPerHour(price, rentPerHour),
      earned: { calls: entries.length, usdc: Number(earned) / 1e6, last: entries.at(-1) ?? null },
      facilitator: facilitatorUrl,
    };
  }

  async function handle(req, res) {
    const adapter = new NodeRequestAdapter(req);
    let result;
    let context;
    try {
      // same request context shape the official adapters pass: path, method, payment header
      context = { adapter, path: adapter.getPath(), decodedPath: adapter.getPath(), method: req.method, paymentHeader: adapter.getHeader("payment-signature") || adapter.getHeader("x-payment") };
      result = await x402.processHTTPRequest(context);
    } catch (error) {
      return fail(res, error);
    }
    if (result.type === "no-payment-required") {
      if (req.method === "GET" && adapter.getPath() === "/v1/status") return send(res, { status: 200, body: await status() });
      return send(res, { status: 404, body: { error: "not found" } });
    }
    if (result.type === "payment-error") return send(res, result.response);

    // The signature verified. Serve first, then settle the payment before the answer leaves.
    const handler = paidHandlers[`${req.method} ${adapter.getPath()}`];
    const responseHeaders = { "cache-control": "private, no-store" };
    const responseBody = Buffer.from(JSON.stringify(handler(req)));
    try {
      const settlement = await x402.processSettlement(
        result.paymentPayload,
        result.paymentRequirements,
        result.declaredExtensions,
        { request: context, responseBody, responseHeaders },
      );
      if (!settlement.success) return send(res, settlement.response);
      const receipt = decodePaymentResponseHeader(settlement.headers["PAYMENT-RESPONSE"] ?? "");
      await appendFile(ledgerPath, `${JSON.stringify({ at: new Date().toISOString(), amount: result.paymentRequirements.amount, tx: receipt.transaction, payer: receipt.payer })}\n`, { mode: 0o600 });
      log(`paid call: ${result.paymentRequirements.amount} units, tx ${receipt.transaction}`);
      return send(res, { status: 200, headers: { ...responseHeaders, ...settlement.headers }, body: responseBody });
    } catch (error) {
      if (error?.name === "SettleError") {
        // The facilitator refused the transfer (typically: the buyer holds no USDC). Nothing is served or
        // ledgered; the refusal travels back as a 402 with a PAYMENT-RESPONSE header naming the reason.
        const refusal = { success: false, errorReason: error.errorReason, errorMessage: error.errorMessage, payer: error.payer, transaction: error.transaction, network: error.network };
        return send(res, await x402.buildSettlementFailureResponse({ ...refusal, headers: x402.createSettlementHeaders(refusal) }, { request: context, responseBody, responseHeaders }));
      }
      return fail(res, error);
    }
  }

  const server = createServer((req, res) => void handle(req, res));
  return {
    server,
    status,
    listen(port = DEFAULT_PORT, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.SELLER_PORT ?? DEFAULT_PORT);
  const rentPerHour = Number(process.env.SELLER_RENT_PER_HOUR ?? DEFAULT_RENT_PER_HOUR);
  const payTo = await sellerAddress();
  const seller = await createSeller({ payTo, price: process.env.SELLER_PRICE, rentPerHour, facilitatorUrl: process.env.SELLER_FACILITATOR });
  const { port: bound } = await seller.listen(port);
  const s = await seller.status();
  console.log(`self-paying-seller on :${bound}, paid calls go to ${payTo} (${s.price} per call; rent ${rentPerHour}/h = ${s.breakEvenCallsPerHour} calls/h)`);
}
