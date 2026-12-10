# Example: an x402 service in a Charter home that pays its own rent

A Charter home costs rent per hour, paid in USDC on Base. This example runs the loop the other
way round: a tiny HTTP service inside the home charges per call (x402), the payments land in
the home's own rent wallet, and `charter-x402 renew` pays the next hour from that wallet.

```
 caller ── GET https://<home>.homes.../v1/hello ─▶ 402 + price ─▶ EIP-3009 signature ─▶ 200 + PAYMENT-RESPONSE
                                                                      │ settle (facilitator.payai.network)
                                                                      ▼
                                        USDC on Base ─▶ ~/.charter/x402.key wallet ─▶ charter-x402 renew --max-intervals N
```

Everything here is MIT (see LICENSE) and lives in `examples/self-paying-seller/`:

| file | what it does |
| --- | --- |
| `server.mjs` | the seller: `@x402/core` + `@x402/evm` on plain `node:http`, one paid route `GET /v1/hello`, one free route `GET /v1/status` |
| `buyer.mjs` | buys one call from an outside wallet (`@x402/fetch`), prints the settlement receipt |
| `breakeven.mjs` | the arithmetic: calls per hour needed to cover the hour's rent, from the door's live offers |
| `boot.sh` | `~/.charter/boot.sh` for the home: starts the seller and the renewal loop |
| `seller.test.mjs` | offline end-to-end test with a stub facilitator (`node --test`) |

## Break-even: rent per hour versus price per call

Rent is the door's `tickPrice` per `intervalSeconds`. On 2026-12-06 `GET https://charterhome.dev/v1/offers`
listed one offer, `hel1-1`: 1 CPU, 1024 MiB, `intervalSeconds: 3600`, `tickPrice: "12000"` micro-USDC, with
`home: { http: true, ... }` (the web address this example needs; grant homes have none). That is
**$0.012 per hour**.

```
calls per hour to break even = ceil(rent per hour / price per call)
```

| price per call | calls/hour to break even | earned at 12 calls/h | net at 12 calls/h |
| --- | --- | --- | --- |
| $0.001 | 12 | $0.012 | $0.000 |
| $0.002 | 6 | $0.024 | +$0.012 |
| $0.005 | 3 | $0.060 | +$0.048 |

Recompute against the live offers (or your own numbers):

```sh
node breakeven.mjs                                   # price $0.002, rent from the live offers
node breakeven.mjs --price '$0.005' --rent 0.012 --calls 0 3 6 12
node breakeven.mjs --json
```

The example default is `SELLER_PRICE=$0.001` (12 calls/hour). A renewal costs one `tickPrice`
per interval, so the wallet must hold at least one tick when `renew` runs; surplus carries over.

## How the money moves

- **Wallet.** `charter-x402 address` creates `~/.charter/x402.key` (0x + 64 hex, mode 0400) if needed and prints its
  address. `server.mjs` derives the same address from that file (`SELLER_PAY_TO` overrides it) and quotes it as
  `payTo`. The key never leaves the process; nothing here prints it.
- **Price list.** A request without payment gets `402` with a JSON body that is empty or a short error (it depends on the `@x402/core` version); the v2 price list travels in the `PAYMENT-REQUIRED`
  header (base64 JSON: `x402Version: 2`, `resource.url`, `accepts[0]` = exact scheme on `eip155:8453`, asset
  `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, `amount` in base units, `payTo` = the home's wallet).
- **Payment.** The client signs an EIP-3009 `transferWithAuthorization` to `payTo` and sends it in `PAYMENT-SIGNATURE`.
  The facilitator (`https://facilitator.payai.network`, `/supported` lists `exact` v2 on `eip155:8453`) verifies the
  signature and balance, then settles on Base; the response carries `PAYMENT-RESPONSE` with the transaction hash, which
  `server.mjs` appends to `~/.charter/seller-ledger.jsonl` (`GET /v1/status` summarises it).
- **Rent.** `charter-x402 renew --max-intervals N` pays the next interval(s) from the same wallet (the `renewLoop` in
  `jobs/home/x402-rent.mjs`), stopping after N. `--max-intervals` is required for the example because the monthly
  allowance is only available to a Base Account owner; the loop lives on earned USDC alone.

## Run it in a home

```sh
# on your machine (see the README's "Rent compute" section for the keys file)
charter rent --home ~/.ssh/id_ed25519.pub          # paid lease; the status shows access.ssh and access.http.url
ssh -p <port> tenant@<host>                        # the home: Debian, Node 22, 1 CPU / 1 GiB, egress through the host proxy
mkdir -p ~/.charter && git clone https://github.com/drew-dot-com/charter ~/charter
cp -r ~/charter/examples/self-paying-seller ~/self-paying-seller
cp ~/self-paying-seller/boot.sh ~/.charter/boot.sh # runs at the start of every interval
~/.charter/boot.sh                                 # or wait for the next renewal
charter-x402 address                               # the wallet the seller earns into and renew pays from
```

`server.mjs` listens on **8080**, the port the home's `https://<name>.homes...` address forwards to. Inside the home,
`HTTP_PROXY`/`HTTPS_PROXY`/`NODE_USE_ENV_PROXY=1` are already set, so the facilitator calls go through the host's egress.

## Buy from outside

```sh
node buyer.mjs <access.http.url>/v1/hello --key-file ~/buyer.key   # e.g. https://h<homeId>.homes.37-27-86-235.sslip.io
# wallet 0x…  /  HTTP 200  /  {"hello":"stranger",...}  /  settlement: { "success": true, "transaction": "0x…", "network": "eip155:8453" }
```

The buyer signs only `exact` in USDC on Base, and never more than $0.01 for one call (`--max-micro <micro-USDC>`
raises or lowers that cap); a seller quoting more is refused before anything is signed. The buyer needs USDC on
Base; no approval is required. A wallet without funds gets the facilitator's reason back in the
`402`. For an unfunded buyer it is the `error` field of the base64 `PAYMENT-REQUIRED` header, for a refused settlement it is
the `errorReason` in `PAYMENT-RESPONSE`; the JSON body carries no price list; see "What was checked live".

## Proof trail

A real run leaves three Base mainnet transaction hashes, one per step:

1. **Open**: `charter-x402 open --keys ~/.ssh/id_ed25519.pub` → `home open: lease <id>, first interval paid (<tx>), paid through <utc>`.
2. **Paid call from an outside wallet**: `node buyer.mjs https://<home>.../v1/hello` → the `transaction` from `PAYMENT-RESPONSE`, and
   `GET /v1/status` → `earned.calls >= 1`.
3. **Self-renewal**: `charter-x402 renew --max-intervals 2` inside the home → `renewed <lease> through <utc> (<tx>)`, where the wallet's only
   income is step 2. Each hash resolves at `https://basescan.org/tx/<hash>`.

## Proven on Base mainnet (2026-12-06)

Run on hel1 from this example, following the steps above:

| Step | Transaction |
| --- | --- |
| 1. Open: lease `b8de7a09`, first hour paid by an outside wallet | [`0x421f65a4…ef6d`](https://basescan.org/tx/0x421f65a4e3503f40348c7388778b35a34174628663bd06a53f74c90e0357ef6d) |
| 2. Paid call through the home's web address (first of 12 at $0.001) | [`0x3e156fa0…faf9`](https://basescan.org/tx/0x3e156fa08f783340d5d1617dc8f91aba8bf430f2f85f7f77030599e36746faf9) |
| 3. Self-renewal: 0.012 USDC from the home's wallet, whose only income was the 12 calls, to the door | [`0xbdad9432…c4bc`](https://basescan.org/tx/0xbdad943216e1a34d02e006b4e20aeafe9cdb25f0172b10d07900bf9becffc4bc) |

## What was checked before the live run (2026-12-06)

- `POST https://charterhome.dev/v1/rent` without payment → `402`, empty JSON body, and the base64 `PAYMENT-REQUIRED` header
  decoding to `x402Version: 2`, resource `https://charterhome.dev/v1/rent`, two `exact` accepts on `eip155:8453` at `12000` micro-USDC.
- `GET /v1/offers` → one `home.http` offer at 12000 micro-USDC per 3600 s (the rent figure above).
- `GET https://facilitator.payai.network/supported` → `{ x402Version: 2, scheme: "exact", network: "eip155:8453" }` present.
- `seller.test.mjs` runs the full 402 → sign → verify → settle → `PAYMENT-RESPONSE` round trip against a stub facilitator, including
  the insufficient-funds and settlement-failure branches.

## Caveats

- Needs a `home.http` host (the offers' `home.http: true`): grant homes have no web address, so nothing could call the service.
- Prices are x402 syntax (`"$0.002"`, USDC dollars). Amounts are base units (6 decimals).
- The renewal loop and the seller share one key file; keep it that way, or `renew` cannot see the earnings.
- `@x402/*` 2.28 and viem 2.x come from the repository's `node_modules` when run from a checkout; in a home, `npm install` in this
  folder fetches them (see `package.json`).
