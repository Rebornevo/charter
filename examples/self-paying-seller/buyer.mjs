#!/usr/bin/env node
// Buy one call from a self-paying seller with an outside wallet.
//
//   node buyer.mjs <access.http.url from the lease status>/v1/hello --key-file ~/buyer.key
//   node buyer.mjs http://127.0.0.1:8080/v1/hello --key=$BUYER_PRIVATE_KEY [--max-micro 10000]
//
// The key file holds one private key (0x + 64 hex). It is read to sign and never printed.
// Needs USDC on Base in that wallet; no approval is needed (EIP-3009).

import { readFile } from "node:fs/promises";
import { privateKeyToAccount } from "viem/accounts";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentResponseHeader } from "@x402/core/http";

export const NETWORK = "eip155:8453"; // Base mainnet
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The most one call may cost by default, micro-USDC: ten times the example's $0.001 price. */
export const DEFAULT_MAX_MICRO = 10000n;

/**
 * The payment policy: of what a 402 offers, only `exact` in USDC on Base at no more than `maxMicro`
 * is ever signed. Without it the buyer signed whatever the seller quoted (the x402 client's own
 * default cap is $1, five hundred times this example's price).
 */
export function onlyUsdcExact(maxMicro = DEFAULT_MAX_MICRO) {
  return (_version, reqs) =>
    reqs.filter(
      (r) =>
        r.scheme === "exact" &&
        r.network === NETWORK &&
        String(r.asset).toLowerCase() === BASE_USDC.toLowerCase() &&
        /^\d+$/.test(String(r.amount)) &&
        BigInt(r.amount) <= maxMicro,
    );
}

/**
 * `--max-micro <n>` (or `--max-micro=<n>`): the most one call may cost, micro-USDC. Given twice it
 * is refused: `--max-micro 500000 --max-micro 10000` used to resolve first-wins and cap at 500000,
 * fifty times the cap the caller last asked for.
 */
export function maxMicroFromArgs(args) {
  const hits = args.flatMap((a, i) => (a === "--max-micro" || a.startsWith("--max-micro=") ? [i] : []));
  if (hits.length > 1) throw new Error("--max-micro given more than once");
  const i = hits[0] ?? -1;
  if (i === -1) return DEFAULT_MAX_MICRO;
  const raw = args[i].startsWith("--max-micro=") ? args[i].slice(12) : args[i + 1];
  if (!/^\d{1,18}$/.test(raw ?? "") || BigInt(raw) <= 0n) throw new Error("--max-micro takes a positive whole number of micro-USDC, such as 10000");
  return BigInt(raw);
}

/** One paid request: 402 -> sign -> retry. Resolves to { status, body, payment } (payment = settlement receipt). */
export async function buy(url, { account, fetchImpl = globalThis.fetch, maxMicro = DEFAULT_MAX_MICRO } = {}) {
  const payFetch = wrapFetchWithPaymentFromConfig(fetchImpl, {
    schemes: [{ network: NETWORK, client: new ExactEvmScheme(account) }],
    policies: [onlyUsdcExact(maxMicro)],
  });
  const res = await payFetch(url, { headers: { accept: "application/json" } });
  const header = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  const payment = header ? decodePaymentResponseHeader(header) : null;
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  const headers = Object.fromEntries(res.headers);
  return { status: res.status, headers, body, payment };
}

export async function accountFromArgs(args, env = process.env) {
  const inline = args.find((a) => a.startsWith("--key="))?.slice(6);
  const eqFile = args.find((a) => a.startsWith("--key-file="))?.slice(11);
  // The docs write the space form (--key-file <file>); take the next
  // argument as the path, unless it is another flag or there is none.
  const spaceAt = args.indexOf("--key-file");
  const spaceNext = spaceAt >= 0 ? args[spaceAt + 1] : undefined;
  const spaceFile = spaceNext !== undefined && !spaceNext.startsWith("--") ? spaceNext : undefined;
  const file = eqFile ?? spaceFile ?? env.BUYER_X402_KEY_FILE;
  const key = inline ?? (file ? (await readFile(file, "utf8")).trim() : undefined);
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("needs a wallet: --key=0x<64 hex>, --key-file <file> or BUYER_X402_KEY_FILE=<file>");
  }
  return privateKeyToAccount(key);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const url = args.find((a) => !a.startsWith("--"));
  if (!url) {
    console.error("usage: node buyer.mjs <url> (--key=0x... | --key-file <file>) [--max-micro <micro-USDC>]");
    process.exit(2);
  }
  const account = await accountFromArgs(args);
  const out = await buy(url, { account, maxMicro: maxMicroFromArgs(args) });
  console.log(`wallet ${account.address}`);
  console.log(`HTTP ${out.status}`);
  console.log(typeof out.body === "string" ? out.body : JSON.stringify(out.body, null, 2));
  if (out.payment) console.log(`settlement: ${JSON.stringify(out.payment, null, 2)}`);
  process.exit(out.status === 200 ? 0 : 1);
}
