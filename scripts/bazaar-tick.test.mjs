import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listed } from './bazaar-tick.mjs';

test('listed pages past the first 100 catalog entries and finds the door on page 2', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const offset = Number(u.searchParams.get('offset') ?? '0');
    const items =
      offset === 0
        ? Array.from({ length: 100 }, (_, i) => ({ resource: `https://other.example/item/${i}` }))
        : [{ resource: 'https://charterhome.dev/v1/leases/abc/ticks' }];
    return new Response(JSON.stringify({ items, pagination: { total: 101 } }), { status: 200 });
  };

  const out = await listed('0x1234', { door: 'https://charterhome.dev', fetchFn });
  assert.equal(out, 'LISTED: https://charterhome.dev/v1/leases/abc/ticks');
  assert.equal(calls.length, 2);
});

test('listed reports not listed with total only after exhausting all pages', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const offset = Number(u.searchParams.get('offset') ?? '0');
    const items =
      offset === 0
        ? Array.from({ length: 100 }, (_, i) => ({ resource: `https://other.example/a/${i}` }))
        : Array.from({ length: 5 }, (_, i) => ({ resource: `https://other.example/b/${i}` }));
    return new Response(JSON.stringify({ items, pagination: { total: 105 } }), { status: 200 });
  };

  const out = await listed('0x1234', { door: 'https://charterhome.dev', fetchFn });
  assert.equal(out, 'not listed: the catalog has 105 entries for payee 0x1234, none from this door');
  assert.equal(calls.length, 2);
});
