// Offline end-to-end test: a stub facilitator on 127.0.0.1 stands in for payai.network; the
// seller and buyer are the real x402 code paths (402 body, EIP-712 signing, verify, settle,
// PAYMENT-RESPONSE). Run: node --test seller.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { createSeller, NETWORK, protectedRoutes, sellerAddress, keyFile } from "./server.mjs";
import { accountFromArgs, buy, DEFAULT_MAX_MICRO, maxMicroFromArgs } from "./buyer.mjs";
import { breakEvenCallsPerHour, parseRent, rentPerHourFromOffer, units, cheapestHttpHomeOffer, breakEvenTable } from "./breakeven.mjs";

const PAY_TO = privateKeyToAccount(`0x${"11".repeat(32)}`).address;
const BUYER = privateKeyToAccount(`0x${"22".repeat(32)}`);

/** A facilitator that answers /supported like payai.network and whatever /verify and /settle are told. */
async function stubFacilitator(state = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ url: req.url, body });
    const json = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url === "/supported") return json(200, { kinds: state.kinds ?? [{ x402Version: 2, scheme: "exact", network: NETWORK }] });
    if (req.url === "/verify") return json(200, state.verify ?? { isValid: true });
    if (req.url === "/settle") return json(200, state.settle ?? { success: true, transaction: "0x" + "ab".repeat(32), network: NETWORK, payer: BUYER.address });
    json(404, { error: "no route" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

test("break-even maths", () => {
  assert.equal(units("$0.002"), "2000");
  assert.equal(rentPerHourFromOffer({ tickPrice: "12000", intervalSeconds: 3600 }), 0.012);
  assert.equal(rentPerHourFromOffer({ tickPrice: "12000", intervalSeconds: 1800 }), 0.024);
  assert.equal(breakEvenCallsPerHour("$0.001", 0.012), 12);
  assert.equal(breakEvenCallsPerHour("$0.002", 0.012), 6);
  assert.equal(breakEvenCallsPerHour("$0.005", 0.012), 3);
  assert.equal(breakEvenCallsPerHour("$0.012", 0.012), 1);
  assert.equal(breakEvenCallsPerHour("$0.05", 0.012), 1);
  assert.equal(breakEvenCallsPerHour("$0", 0.012), Infinity);
  assert.throws(() => breakEvenCallsPerHour("0.002", 0.012), /price must look like/);
  const [row] = breakEvenTable("$0.002", 0.012, [6]);
  assert.deepEqual(row, { callsPerHour: 6, earned: 0.012, rent: 0.012, net: 0 });
  const offers = [{ offerId: "a", tickPrice: "9000", intervalSeconds: 3600, home: {} }, { offerId: "b", tickPrice: "12000", intervalSeconds: 3600, home: { http: true } }];
  assert.equal(cheapestHttpHomeOffer(offers).offerId, "b");
  assert.equal(cheapestHttpHomeOffer([offers[0]]), undefined);
  // Mixed intervals: the half-hour offer has the cheaper tick (6000 micro) but costs more
  // per hour (0.012/h) than the hourly offer (9000 micro, 0.009/h) — the hourly home wins.
  const mixed = [
    { offerId: "half-hour", tickPrice: "6000", intervalSeconds: 1800, home: { http: true } },
    { offerId: "hourly", tickPrice: "9000", intervalSeconds: 3600, home: { http: true } },
  ];
  assert.equal(cheapestHttpHomeOffer(mixed).offerId, "hourly");
  assert.equal(cheapestHttpHomeOffer([...mixed].reverse()).offerId, "hourly");
});

test("parseRent accepts a plain number string and rejects the rest", () => {
  assert.equal(parseRent("0.012"), 0.012);
  assert.equal(parseRent("0"), 0);
  assert.throws(() => parseRent("abc"), /rent must be a finite number/);
  assert.throws(() => parseRent("-1"), /rent must be a finite number/);
  assert.throws(() => parseRent("Infinity"), /rent must be a finite number/);
  assert.throws(() => parseRent(""), /rent must be a finite number/);
  assert.throws(() => parseRent("   "), /rent must be a finite number/);
});

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

test("breakeven CLI runs the documented --rent command", async () => {
  const run = (args) => execFileAsync(process.execPath, ["breakeven.mjs", ...args], { cwd: here });
  const { stdout } = await run(["--price", "$0.005", "--rent", "0.012", "--calls", "0", "3", "6", "12"]);
  assert.match(stdout, /rent \$0\.012000 per hour/);
  assert.match(stdout, /break-even: 3 calls per hour/);
  const json = await run(["--price", "$0.005", "--rent", "0.012", "--calls", "0", "3", "6", "12", "--json"]);
  const body = JSON.parse(json.stdout);
  assert.equal(body.rentPerHour, 0.012);
  assert.equal(body.breakEvenCallsPerHour, 3);
});

test("breakeven CLI runs the README command exactly as copied, through a shell", async () => {
  // The README single-quotes the price so the shell does not expand $0 (the
  // unquoted form exits 1: `price must look like "$0.002", got sh.005`).
  // Run the documented line verbatim through sh, as a reader copy-pasting it would.
  const command = "node breakeven.mjs --price '$0.005' --rent 0.012 --calls 0 3 6 12";
  const { stdout } = await execFileAsync("sh", ["-c", command], { cwd: here });
  assert.match(stdout, /rent \$0\.012000 per hour/);
  assert.match(stdout, /break-even: 3 calls per hour/);
});

test("routes quote the seller's wallet and price", () => {
  const [option] = protectedRoutes(PAY_TO, "$0.002")["GET /v1/hello"].accepts;
  assert.equal(option.payTo, PAY_TO);
  assert.equal(option.network, NETWORK);
  assert.equal(option.scheme, "exact");
  assert.equal(option.price, "$0.002");
});

test("sellerAddress derives the address from the key file and never needs the key printed", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "seller-key-")), "x402.key");
  await writeFile(file, `0x${"33".repeat(32)}\n`, { mode: 0o400 });
  const env = { CHARTER_X402_KEY_FILE: file };
  assert.equal(keyFile(env), file);
  assert.equal(await sellerAddress(env), privateKeyToAccount(`0x${"33".repeat(32)}`).address);
  assert.equal(await sellerAddress({ ...env, SELLER_PAY_TO: PAY_TO }), PAY_TO);
  const bad = join(tmpdir(), `seller-bad-key-${process.pid}`);
  await writeFile(bad, "not a key\n");
  await assert.rejects(sellerAddress({ CHARTER_X402_KEY_FILE: bad }), /must hold one private key/);
});

test("buyer --key-file takes the space form the docs write", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "buyer-key-")), "buyer.key");
  await writeFile(file, `0x${"22".repeat(32)}\n`, { mode: 0o400 });
  const url = "http://127.0.0.1:8080/v1/hello";
  assert.equal((await accountFromArgs([url, "--key-file", file], {})).address, BUYER.address);
  assert.equal((await accountFromArgs([url, `--key-file=${file}`], {})).address, BUYER.address);
  assert.equal((await accountFromArgs([url, `--key=0x${"22".repeat(32)}`], {})).address, BUYER.address);
  await assert.rejects(accountFromArgs([url], {}), /needs a wallet/);
  await assert.rejects(accountFromArgs([url, "--key-file"], {}), /needs a wallet/);
});

test("a facilitator without the network fails at startup", async () => {
  const fac = await stubFacilitator({ kinds: [{ x402Version: 1, scheme: "exact", network: "base-sepolia" }] });
  try {
    await assert.rejects(createSeller({ payTo: PAY_TO, facilitatorUrl: fac.url, ledgerPath: join(tmpdir(), "none.jsonl") }));
  } finally {
    await fac.close();
  }
});

let fac;
let seller;
let ledger;
let base;
before(async () => {
  fac = await stubFacilitator();
  ledger = join(await mkdtemp(join(tmpdir(), "seller-ledger-")), "seller-ledger.jsonl");
  seller = await createSeller({ payTo: PAY_TO, price: "$0.002", facilitatorUrl: fac.url, ledgerPath: ledger, log: () => {}, rentPerHour: 0.012 });
  const addr = await seller.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${addr.port}`;
});
after(async () => {
  await seller?.close();
  await fac?.close();
});

test("no payment: 402 with a v2 price list in PAYMENT-REQUIRED", async () => {
  const res = await fetch(`${base}/v1/hello`);
  assert.equal(res.status, 402);
  await res.text(); // v2: the price list travels in the header; the body is {} or a short error, depending on the @x402/core version
  const header = res.headers.get("payment-required");
  assert.ok(header, "PAYMENT-REQUIRED header");
  const body = JSON.parse(Buffer.from(header, "base64").toString());
  assert.equal(body.x402Version, 2);
  assert.equal(body.resource.url, `${base}/v1/hello`);
  assert.equal(body.accepts[0].network, NETWORK);
  assert.equal(body.accepts[0].payTo, PAY_TO);
  assert.equal(body.accepts[0].amount, "2000");
  assert.equal(body.accepts[0].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(body.accepts[0].extra.name, "USD Coin");
  assert.equal(body.accepts[0].maxTimeoutSeconds, 60);
  assert.equal(fac.calls.filter((c) => c.url === "/verify").length, 0);
});

test("an undecodable signature is refused before the facilitator sees it", async () => {
  const res = await fetch(`${base}/v1/hello`, { headers: { "payment-signature": "!!! not base64" } });
  assert.equal(res.status, 402);
  assert.equal(fac.calls.filter((c) => c.url === "/verify").length, 0);
  assert.equal((await readFile(ledger, "utf8").catch(() => "")).trim(), "");
});

test("an outside wallet pays, the facilitator settles, the ledger records the tx", async () => {
  const out = await buy(`${base}/v1/hello?name=world`, { account: BUYER });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.hello, "world");
  assert.equal(out.body.from, PAY_TO);
  assert.equal(out.payment.success, true);
  assert.equal(out.payment.transaction, "0x" + "ab".repeat(32));
  const verify = fac.calls.find((c) => c.url === "/verify");
  assert.equal(verify.body.paymentRequirements.payTo, PAY_TO);
  assert.equal(verify.body.paymentRequirements.amount, "2000");
  const settle = fac.calls.find((c) => c.url === "/settle");
  assert.equal(settle.body.paymentPayload.payload.authorization.from, BUYER.address);
  assert.equal(settle.body.paymentPayload.payload.authorization.to, PAY_TO);
  assert.equal(settle.body.paymentPayload.payload.authorization.value, "2000");
  const [line] = (await readFile(ledger, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(line.amount, "2000");
  assert.equal(line.tx, "0x" + "ab".repeat(32));
  assert.equal(line.payer, BUYER.address);
  const status = await (await fetch(`${base}/v1/status`)).json();
  assert.equal(status.earned.calls, 1);
  assert.equal(status.earned.usdc, 0.002);
  assert.equal(status.breakEvenCallsPerHour, 6);
});

test("an unfunded wallet gets the facilitator's reason and nothing settles", async () => {
  const refusing = await stubFacilitator({ verify: { isValid: false, invalidReason: "insufficient_funds", invalidMessage: "the wallet holds no USDC" } });
  const other = await createSeller({ payTo: PAY_TO, price: "$0.002", facilitatorUrl: refusing.url, ledgerPath: ledger, log: () => {} });
  const addr = await other.listen(0, "127.0.0.1");
  try {
    const out = await buy(`http://127.0.0.1:${addr.port}/v1/hello`, { account: privateKeyToAccount(`0x${"44".repeat(32)}`) });
    assert.equal(out.status, 402);
    // v2 carries the refusal inside the PAYMENT-REQUIRED header, same place as the price list
    const again = JSON.parse(Buffer.from(out.headers["payment-required"], "base64").toString());
    assert.equal(again.error, "insufficient_funds");
    assert.equal(out.payment, null);
    assert.equal(refusing.calls.filter((c) => c.url === "/settle").length, 0);
    assert.equal((await readFile(ledger, "utf8")).trim().split("\n").length, 1);
  } finally {
    await other.close();
    await refusing.close();
  }
});

test("a settlement failure never serves the answer", async () => {
  // what a facilitator returns when the chain rejects the transfer (empty tx hash, as payai does)
  const failing = await stubFacilitator({ settle: { success: false, errorReason: "insufficient_funds", errorMessage: "no USDC", transaction: "", network: NETWORK } });
  const other = await createSeller({ payTo: PAY_TO, price: "$0.002", facilitatorUrl: failing.url, ledgerPath: ledger, log: () => {} });
  const addr = await other.listen(0, "127.0.0.1");
  try {
    const out = await buy(`http://127.0.0.1:${addr.port}/v1/hello`, { account: BUYER });
    assert.equal(out.status, 402);
    assert.equal(out.payment?.success ?? false, false);
    assert.equal((await readFile(ledger, "utf8")).trim().split("\n").length, 1);
  } finally {
    await other.close();
    await failing.close();
  }
});

test("the buyer refuses a price far above the example's, and signs nothing", async () => {
  const greedy = await stubFacilitator();
  const dear = await createSeller({ payTo: PAY_TO, price: "$0.50", facilitatorUrl: greedy.url, ledgerPath: ledger, log: () => {} });
  const addr = await dear.listen(0, "127.0.0.1");
  try {
    await assert.rejects(buy(`http://127.0.0.1:${addr.port}/v1/hello`, { account: BUYER }), /filtered out|no payment|policy/i);
    assert.equal(greedy.calls.filter((c) => c.url === "/verify" || c.url === "/settle").length, 0, "nothing was signed");
    // The cap is the caller's to raise, explicitly.
    const out = await buy(`http://127.0.0.1:${addr.port}/v1/hello`, { account: BUYER, maxMicro: 500000n });
    assert.equal(out.status, 200);
  } finally {
    await dear.close();
    await greedy.close();
  }
});

test("a repeated --max-micro is refused, not silently resolved first-wins", () => {
  assert.equal(maxMicroFromArgs([]), DEFAULT_MAX_MICRO);
  assert.equal(maxMicroFromArgs(["--max-micro", "500000"]), 500000n);
  assert.equal(maxMicroFromArgs(["--max-micro=500000"]), 500000n);
  // --max-micro 500000 --max-micro 10000 used to cap at 500000, fifty times the intended cap.
  assert.throws(() => maxMicroFromArgs(["--max-micro", "500000", "--max-micro", "10000"]), /--max-micro given more than once/);
  assert.throws(() => maxMicroFromArgs(["--max-micro=500000", "--max-micro=10000"]), /--max-micro given more than once/);
  assert.throws(() => maxMicroFromArgs(["--max-micro", "500000", "--max-micro=10000"]), /--max-micro given more than once/);
  assert.throws(() => maxMicroFromArgs(["--max-micro=500000", "--max-micro", "10000"]), /--max-micro given more than once/);
});
