import { request, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { isLive, webOff } from '../lease.js';
import { HOME_WEB_PORT, homeIdOfWebName, webPortOf, type HomeStore } from './homes.js';
import type { LeaseStore } from './store.js';

export interface HomeWebDeps {
  /** The DNS name the homes' web names live under (CHARTER_HOME_WEB_DOMAIN). */
  domain: string;
  /**
   * The loopback port of a home's web server when a lease is running in it, 'stopped' when this host
   * holds the home but nothing runs in it, 'off' when the running lease has no web address (webOff),
   * undefined when it is no home of this host.
   */
  lookup: (homeId: string) => { port: number } | 'stopped' | 'off' | undefined;
  /** How long a home may take to start answering, in ms. Default 60 s. */
  timeoutMs?: number;
  /**
   * How often an in-flight request re-reads `lookup`, in ms. Default 5 s. A home taken down
   * (or stopped, or gone) mid-request has its stream cut at the next re-read, so a slow drip
   * cannot keep a taken-down address serving past the takedown.
   */
  recheckMs?: number;
}

/** Headers that belong to one connection, not to the request or the answer. */
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade']);

function note(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`${text}\n`);
}

function passed(headers: IncomingMessage['headers']): Record<string, string | string[]> {
  const skip = new Set(HOP);
  const conn = headers.connection;
  const connRaw = Array.isArray(conn) ? conn.join(',') : (conn ?? '');
  for (const token of connRaw.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) skip.add(name);
  }
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !skip.has(k.toLowerCase())) out[k] = v;
  return out;
}

/** Whether a TLS certificate may be issued for `name`: only a home this host holds (Caddy's on-demand `ask`). */
export function webAsk(deps: HomeWebDeps, name: string | undefined): boolean {
  const id = homeIdOfWebName(name, deps.domain);
  if (id === undefined) return false;
  const home = deps.lookup(id);
  return home !== undefined && home !== 'off';
}

/** `lookup` over the host's own records: a home answers only while a lease is running in it. */
export function homeWebLookup(store: LeaseStore, homes: HomeStore): HomeWebDeps['lookup'] {
  return (homeId) => {
    const rec = homes.get(homeId);
    if (!rec) return undefined;
    const running = store.all().find((l) => l.homeId === homeId && isLive(l) && l.state === 'running');
    if (!running) return 'stopped';
    return webOff(running) ? 'off' : { port: webPortOf(rec) };
  };
}

/**
 * The host's web router: the Host header names a home, and the request goes to that home's web port on
 * the host's loopback. It listens on loopback behind the host's TLS front, which is the only caller.
 * The home sees the public name as Host. Plain HTTP requests only: no WebSocket upgrade.
 * On any name that is no home, `GET /ask?domain=<name>` answers Caddy's on-demand TLS question (webAsk).
 */
export function homeWebHandler(deps: HomeWebDeps): RequestListener {
  return (req, res) => {
    const id = homeIdOfWebName(req.headers.host, deps.domain);
    const home = id === undefined ? undefined : deps.lookup(id);
    if (id === undefined) {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://router');
      } catch {
        return note(res, 400, 'Bad request.');
      }
      if (url.pathname === '/ask') {
        const ok = webAsk(deps, url.searchParams.get('domain') ?? undefined);
        return note(res, ok ? 200 : 404, ok ? 'ok' : 'There is no home at this name.');
      }
    }
    if (id === undefined || home === undefined) return note(res, 404, 'There is no home at this name.');
    if (home === 'off') return note(res, 404, 'This home has no web address.');
    if (home === 'stopped') return note(res, 503, 'This home is not running.');
    const up = request(
      { host: '127.0.0.1', port: home.port, method: req.method, path: req.url, headers: passed(req.headers), timeout: deps.timeoutMs ?? 60_000 },
      (answer) => {
        // The timeout is for starting to answer: a stream already under way (SSE, a slow
        // download) may idle far longer than that between chunks and must not be cut.
        up.setTimeout(0);
        res.writeHead(answer.statusCode ?? 502, passed(answer.headers));
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      },
    );
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => note(res, 502, `Nothing in this home is answering on port ${HOME_WEB_PORT}.`));
    req.on('aborted', () => up.destroy());
    // Once answering starts there is no socket timeout left to reap an abandoned stream, and
    // 'aborted' does not fire for a completed GET: if the caller goes away mid-answer, release
    // the home. On a normal finish this fires after the answer has ended, so it is a no-op.
    res.on('close', () => up.destroy());
    // The lookup above is not the last word: it is re-read while the request is in flight, and
    // the stream is cut once this home no longer answers at this port (taken down, stopped, or
    // gone). Without this, a home dripping a byte inside the inactivity timeout keeps serving
    // a taken-down address for as long as the client holds the connection.
    const recheck = setInterval(() => {
      let now: ReturnType<HomeWebDeps['lookup']>;
      try {
        now = deps.lookup(id);
      } catch {
        now = undefined;
      }
      if (!now || typeof now !== 'object' || now.port !== home.port) {
        clearInterval(recheck);
        up.destroy();
        res.destroy();
      }
    }, deps.recheckMs ?? 5_000);
    recheck.unref();
    res.on('close', () => clearInterval(recheck));
    req.pipe(up);
  };
}
