import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Lease } from '../types.js';
import { HomeStore } from './homes.js';
import { LeaseStore } from './store.js';
import { homeWebHandler, homeWebLookup, webAsk, type HomeWebDeps } from './web.js';

const DOMAIN = 'homes.example.net';
const ID = '0123456789abcdef';
const NAME = `h${ID}.${DOMAIN}`;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** A port nothing listens on: bound once, then closed. */
async function deadPort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

function read(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

/** One request to the router with a chosen Host header, as Caddy would send it. */
function call(port: number, host: string, opts: { method?: string; path?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/', headers: { host, ...opts.headers } },
      (res) => void read(res).then((body) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }), reject),
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** A router in front of `lookup`, and a way to stop it. */
async function router(lookup: HomeWebDeps['lookup'], opts: Partial<HomeWebDeps> = {}) {
  const server = createServer(homeWebHandler({ domain: DOMAIN, lookup, ...opts }));
  const port = await listen(server);
  return { port, server, close: () => new Promise((r) => server.close(r)) };
}

test('a request for a running home\'s name reaches the server in that home, and its answer comes back', async () => {
  const seen: { method?: string; url?: string; host?: string; body: string }[] = [];
  const home = createServer((req, res) => {
    void read(req).then((body) => {
      seen.push({ method: req.method, url: req.url, host: req.headers.host, body });
      res.writeHead(201, { 'content-type': 'application/json', 'x-from-home': 'yes' });
      res.end('{"ok":true}');
    });
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined));
  try {
    const res = await call(r.port, NAME, { method: 'POST', path: '/pay?x=1', body: 'hello', headers: { 'content-type': 'text/plain' } });
    assert.equal(res.status, 201);
    assert.equal(res.headers['x-from-home'], 'yes');
    assert.equal(res.body, '{"ok":true}');
    // The home sees the public name as Host, so an app can build its own links and x402 resource URLs.
    assert.deepEqual(seen, [{ method: 'POST', url: '/pay?x=1', host: NAME, body: 'hello' }]);
  } finally {
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('a name that is no home of this host answers 404', async () => {
  const r = await router(() => undefined);
  try {
    for (const host of [`h${'f'.repeat(16)}.${DOMAIN}`, DOMAIN, 'example.com', `x.${NAME}`]) {
      const res = await call(r.port, host);
      assert.equal(res.status, 404, host);
      assert.match(res.body, /no home/);
    }
  } finally {
    await r.close();
  }
});

test('a home that is not running answers 503 with a plain note', async () => {
  const r = await router(() => 'stopped');
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 503);
    assert.match(res.body, /not running/);
  } finally {
    await r.close();
  }
});

test('a running home with nothing listening on its web port answers 502', async () => {
  const port = await deadPort();
  const r = await router(() => ({ port }));
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 502);
    assert.match(res.body, /8080/);
  } finally {
    await r.close();
  }
});

test('webAsk: a certificate may be issued only for the name of a home this host holds, running or not', () => {
  const lookup: HomeWebDeps['lookup'] = (id) => (id === ID ? 'stopped' : undefined);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, NAME), true);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, `h${'f'.repeat(16)}.${DOMAIN}`), false);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, DOMAIN), false);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, undefined), false);
});

test('the certificate question is answered on the router itself, at /ask on a name that is no home', async () => {
  const r = await router((id) => (id === ID ? 'stopped' : undefined));
  try {
    assert.equal((await call(r.port, '127.0.0.1', { path: `/ask?domain=${NAME}` })).status, 200);
    assert.equal((await call(r.port, '127.0.0.1', { path: `/ask?domain=h${'f'.repeat(16)}.${DOMAIN}` })).status, 404);
    assert.equal((await call(r.port, '127.0.0.1', { path: '/ask' })).status, 404);
  } finally {
    await r.close();
  }
});

test('homeWebLookup: a running lease gives the home\'s loopback web port; a held home with none is stopped', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  const lookup = homeWebLookup(store, homes);
  assert.equal(lookup(ID), undefined, 'no record: no home of this host');
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  assert.equal(lookup(ID), 'stopped');
  const lease: Lease = { id: 'l1', offerId: 'o', job: { image: 'charter-home', args: {} }, state: 'awaiting_first_tick', createdAt: 1, paidIntervals: 0, homeId: ID };
  store.put(lease);
  assert.equal(lookup(ID), 'stopped', 'opened but not paid: nothing runs yet');
  store.put({ ...lease, state: 'running', paidIntervals: 1 });
  assert.deepEqual(lookup(ID), { port: 23003 });
  store.put({ ...lease, state: 'closed' });
  assert.equal(lookup(ID), 'stopped');
});

test('homeWebLookup: a lease opened with WEB=0 (the door\'s "no web address") is off, though it runs', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  store.put({ id: 'l1', offerId: 'o', job: { image: 'charter-home', args: { WEB: '0' } }, state: 'running', createdAt: 1, paidIntervals: 1, homeId: ID });
  assert.equal(homeWebLookup(store, homes)(ID), 'off');
});

test('a home whose web address is off answers 404, and no certificate is issued for it', async () => {
  const r = await router(() => 'off');
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 404);
    assert.match(res.body, /no web address/);
    assert.equal(webAsk({ domain: DOMAIN, lookup: () => 'off' }, NAME), false);
  } finally {
    await r.close();
  }
});

test('taking a home\'s web address down cuts a stream already in flight', async () => {
  let n = 0;
  const home = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    // A drip well inside any inactivity timeout: only the takedown can end this stream.
    const drip = setInterval(() => res.write(`chunk${++n}\n`), 20);
    res.on('close', () => clearInterval(drip));
  });
  const homePort = await listen(home);
  let off = false;
  const r = await router(() => (off ? 'off' : { port: homePort }), { recheckMs: 25 });
  let req: ReturnType<typeof request> | undefined;
  try {
    const chunks: string[] = [];
    let closed = false;
    req = request({ host: '127.0.0.1', port: r.port, path: '/', headers: { host: NAME } }, (res) => {
      res.on('data', (c: Buffer) => chunks.push(c.toString()));
      res.on('end', () => (closed = true));
      res.on('error', () => (closed = true));
      res.on('aborted', () => (closed = true));
    });
    req.on('error', () => (closed = true));
    req.end();
    // The stream runs while the address is up...
    for (let i = 0; i < 100 && chunks.length < 3; i++) await new Promise((x) => setTimeout(x, 20));
    assert.ok(chunks.length >= 3, 'stream flowed while the home was up');
    assert.equal(closed, false);
    // ...and is cut once the address is taken down, not left dripping.
    off = true;
    for (let i = 0; i < 100 && !closed; i++) await new Promise((x) => setTimeout(x, 20));
    assert.equal(closed, true, 'stream was cut after the takedown');
    const settled = chunks.length;
    await new Promise((x) => setTimeout(x, 120));
    assert.equal(chunks.length, settled, 'no chunk arrived after the cut');
  } finally {
    req?.destroy();
    r.server.closeAllConnections();
    home.closeAllConnections();
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('the answer timeout bounds how long a home takes to start answering, not a stream already under way', async () => {
  const home = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first');
    setTimeout(() => res.end('second'), 200);
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 200);
    assert.equal(res.body, 'firstsecond');
  } finally {
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('a home that does not start answering within the timeout answers 502', async () => {
  const home = createServer((_req, res) => {
    setTimeout(() => res.end('too late'), 200);
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 502);
  } finally {
    await r.close();
    home.closeAllConnections();
    await new Promise((x) => home.close(x));
  }
});

test('a client that disconnects mid-stream releases the upstream connection to the home', async () => {
  let homeClosed = false;
  const home = createServer((_req, res) => {
    res.on('close', () => { homeClosed = true; });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first');
    setTimeout(() => { if (!res.destroyed) res.end('second'); }, 5000).unref();
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: r.port, path: '/', headers: { host: NAME } }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => { /* our own destroy */ });
      req.end();
      setTimeout(() => reject(new Error('never received the first chunk')), 2000).unref();
    });
    const deadline = Date.now() + 1000;
    while (!homeClosed && Date.now() < deadline) await new Promise((x) => setTimeout(x, 20));
    assert.equal(homeClosed, true, 'the home still holds the abandoned stream open after the client went away');
  } finally {
    await r.close();
    home.closeAllConnections();
    await new Promise((x) => home.close(x));
  }
});

test('malformed request URL on non-home host answers 400 instead of throwing', async () => {
  const r = await router(() => undefined);
  try {
    const res = await call(r.port, '127.0.0.1', { path: '//[invalid' });
    assert.equal(res.status, 400);
  } finally {
    await r.close();
  }
});

test('headers named in Connection are stripped as hop-by-hop in both directions', async () => {
  let seenHeaders: Record<string, string | string[] | undefined> = {};
  const up = createServer((req, res) => {
    seenHeaders = req.headers;
    res.writeHead(200, { connection: 'x-up-secret', 'x-up-secret': 'drop', 'x-keep': 'yes' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => up.listen(0, '127.0.0.1', resolve));
  const upPort = (up.address() as AddressInfo).port;
  const r = await router(() => ({ port: upPort }));
  try {
    const res = await call(r.port, NAME, {
      headers: { connection: 'x-req-secret, keep-alive', 'x-req-secret': 'drop', 'x-pass': 'ok' },
    });
    assert.equal(res.status, 200);
    assert.equal(seenHeaders['x-req-secret'], undefined);
    assert.equal(seenHeaders['x-pass'], 'ok');
    assert.equal(res.headers['x-up-secret'], undefined);
    assert.equal(res.headers['x-keep'], 'yes');
  } finally {
    await r.close();
    await new Promise<void>((resolve) => up.close(() => resolve()));
  }
});
