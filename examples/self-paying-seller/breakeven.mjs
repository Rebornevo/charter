#!/usr/bin/env node
// Break-even maths for a self-paying seller: how many paid calls per hour cover one hour of
// rent? Pure arithmetic on the numbers the Charter door and the facilitator publish, so the
// README's figures can be recomputed (and tested) without a wallet.
//
//   node breakeven.mjs                       # live offers from https://charterhome.dev/v1/offers
//   node breakeven.mjs --price '$0.002' --rent 0.012 --calls 0 3 6 12
//   node breakeven.mjs --door https://charterhome.dev --json

export const DOOR = "https://charterhome.dev";
export const USDC_DECIMALS = 6;

/** "$0.002" -> 0.002 (x402 price syntax for USDC dollars). */
export function dollars(price) {
  const m = /^\$([0-9]+(?:\.[0-9]+)?)$/.exec(String(price).trim());
  if (!m) throw new Error(`price must look like "$0.002", got ${price}`);
  const d = Number(m[1]);
  if (!Number.isFinite(d) || d < 0) throw new Error(`bad price ${price}`);
  return d;
}

/** Price in base units of the asset: "$0.002" -> "2000" (USDC has 6 decimals). */
export function units(price, decimals = USDC_DECIMALS) {
  return BigInt(Math.round(dollars(price) * 10 ** decimals)).toString();
}

/** Rent per hour in dollars from an offer's tickPrice (micro-USDC) and intervalSeconds. */
export function rentPerHourFromOffer(offer) {
  const tick = Number(offer.tickPrice) / 10 ** USDC_DECIMALS;
  return (tick * 3600) / Number(offer.intervalSeconds);
}

/** Rent per hour in dollars from a `--rent` CLI value: "0.012" -> 0.012. */
export function parseRent(value) {
  if (typeof value === "string" && value.trim() === "") throw new Error(`rent must be a finite number >= 0, got ${value}`);
  const rent = Number(value);
  if (!Number.isFinite(rent) || rent < 0) throw new Error(`rent must be a finite number >= 0, got ${value}`);
  return rent;
}

/** Calls per hour at which earnings first cover rent: ceil(rent / price). */
export function breakEvenCallsPerHour(price, rentPerHourDollars) {
  const perCall = dollars(price);
  if (perCall === 0) return Infinity;
  return Math.max(0, Math.ceil(rentPerHourDollars / perCall - 1e-9));
}

/** Dollars earned per hour at a given call rate. */
export function hourlyEarnings(price, callsPerHour) {
  return Math.round(dollars(price) * callsPerHour * 10 ** USDC_DECIMALS) / 10 ** USDC_DECIMALS;
}

/** The cheapest home offer with a web address (access.http): the kind this example needs.
 * Cheapest means lowest rent per hour, not lowest tick: hosts set their own interval, so
 * a short-interval offer can have the cheaper tick while costing more per hour. */
export function cheapestHttpHomeOffer(offers) {
  const homes = offers.filter((o) => o.home?.http);
  if (homes.length === 0) return undefined;
  return homes.reduce((a, b) => (rentPerHourFromOffer(a) <= rentPerHourFromOffer(b) ? a : b));
}

/** One row per call rate: what the hour costs and what is left. */
export function breakEvenTable(price, rentPerHourDollars, callRates) {
  return callRates.map((calls) => {
    const earned = hourlyEarnings(price, calls);
    return { callsPerHour: calls, earned, rent: rentPerHourDollars, net: Math.round((earned - rentPerHourDollars) * 10 ** USDC_DECIMALS) / 10 ** USDC_DECIMALS };
  });
}

const fmt = (d) => `$${d.toFixed(USDC_DECIMALS)}`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i === -1 ? dflt : args[i + 1];
  };
  const door = opt("--door", DOOR);
  const price = opt("--price", "$0.002");
  const defaults = [0, 3, 6, 12, 30];
  const callRates = args.includes("--calls") ? args.slice(args.indexOf("--calls") + 1).filter((a) => /^\d+$/.test(a)).map(Number) : defaults;
  const json = args.includes("--json");
  let rent = opt("--rent", undefined);
  if (rent !== undefined) rent = parseRent(rent);
  let offer;
  if (rent === undefined) {
    const res = await fetch(`${door}/v1/offers`, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`GET ${door}/v1/offers -> ${res.status}`);
    const body = await res.json();
    offer = cheapestHttpHomeOffer(Array.isArray(body) ? body : body.offers ?? []);
    if (!offer) throw new Error(`${door}/v1/offers lists no home with a web address (home.http)`);
    rent = rentPerHourFromOffer(offer);
  }
  const n = breakEvenCallsPerHour(price, rent);
  const table = breakEvenTable(price, rent, callRates);
  if (json) {
    console.log(JSON.stringify({ price, rentPerHour: rent, breakEvenCallsPerHour: n, offer: offer?.offerId, table }, null, 2));
  } else {
    console.log(`price ${price} per call, rent ${fmt(rent)} per hour${offer ? ` (${offer.offerId})` : ""}`);
    console.log(`break-even: ${n} calls per hour`);
    for (const r of table) console.log(`  ${String(r.callsPerHour).padStart(3)} calls/h  earns ${fmt(r.earned).padStart(9)}  net ${fmt(r.net).padStart(10)}`);
  }
}
