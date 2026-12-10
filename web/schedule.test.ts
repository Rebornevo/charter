import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Lease } from '../src/types.js';
import { leaseSettled, nextTickAt, pollMs } from './schedule.js';

function lease(over: Partial<Lease>): Lease {
  return {
    id: 'a'.repeat(32),
    offerId: 'offer-1',
    job: { image: 'charter-job-fetch', args: { URLS: 'https://example.com/' } },
    state: 'running',
    createdAt: 1_000,
    paidIntervals: 0,
    ...over,
  };
}

test('awaiting_first_tick is due now', () => {
  assert.equal(nextTickAt(lease({ state: 'awaiting_first_tick' }), 123_456), 123_456);
});

test('running is due halfway through the paid interval: 15 s before the paid time runs out on a 30 s interval', () => {
  assert.equal(nextTickAt(lease({ state: 'running', paidIntervals: 2, paidThrough: 90_000 }), 50_000, 30), 75_000);
});

test('the lead is never under ten seconds, and ten seconds when the interval is not known yet', () => {
  assert.equal(nextTickAt(lease({ state: 'running', paidIntervals: 2, paidThrough: 90_000 }), 50_000, 16), 80_000);
  assert.equal(nextTickAt(lease({ state: 'running', paidIntervals: 2, paidThrough: 90_000 }), 50_000), 80_000);
});

test('running is already overdue when now is past that point', () => {
  assert.equal(nextTickAt(lease({ state: 'running', paidIntervals: 2, paidThrough: 90_000 }), 85_000, 30), 75_000);
});

test('done and closed leases are never due', () => {
  assert.equal(nextTickAt(lease({ state: 'done', paidIntervals: 3, paidThrough: 90_000 }), 50_000), null);
  assert.equal(nextTickAt(lease({ state: 'closed', closedReason: 'missed_tick', paidIntervals: 3 }), 50_000), null);
});

test('a lease that is still booting, or running without a paid time, is not due yet', () => {
  assert.equal(nextTickAt(lease({ state: 'booting' }), 50_000), null);
  assert.equal(nextTickAt(lease({ state: 'running' }), 50_000), null);
});

test('pollMs: every 5 s on a short or unknown interval, a sixtieth of the interval past 5 minutes', () => {
  assert.equal(pollMs(undefined), 5_000);
  assert.equal(pollMs(30), 5_000);
  assert.equal(pollMs(300), 5_000);
  assert.equal(pollMs(3600), 60_000);
});

test('leaseSettled: a closed lease with its landing known has nothing left to poll for, output or not', () => {
  const landing = { chain: 'base', tx: '0x' + '1'.repeat(64), shared: false };
  // A closed lease never loads output (only a done job does), so its output stays idle for good:
  // requiring a loaded output here would poll the door every 15 s for as long as the tab is open.
  assert.equal(leaseSettled(lease({ state: 'closed', closedReason: 'missed_tick', paidIntervals: 3, landing }), 'idle'), true);
  assert.equal(leaseSettled(lease({ state: 'closed', closedReason: 'missed_tick', paidIntervals: 3 }), 'idle'), false, 'no landing yet: still worth a poll');
});

test('leaseSettled: a done home has no output to load; a done job settles once its output is in', () => {
  const landing = { chain: 'base', tx: '0x' + '1'.repeat(64), shared: false };
  const home = { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAA' } };
  assert.equal(leaseSettled(lease({ state: 'done', job: home, paidIntervals: 3, landing }), 'idle'), true);
  assert.equal(leaseSettled(lease({ state: 'done', paidIntervals: 3, landing }), 'idle'), false, 'the output is still to load');
  assert.equal(leaseSettled(lease({ state: 'done', paidIntervals: 3, landing }), 'loading'), false);
  assert.equal(leaseSettled(lease({ state: 'done', paidIntervals: 3, landing }), 'done'), true);
  assert.equal(leaseSettled(lease({ state: 'done', paidIntervals: 3, landing }), 'error'), true);
  assert.equal(leaseSettled(lease({ state: 'done', paidIntervals: 3 }), 'done'), false, 'no landing yet');
  assert.equal(leaseSettled(lease({ state: 'running', paidIntervals: 3, landing }), 'done'), false);
  assert.equal(leaseSettled(undefined, 'idle'), false);
});
