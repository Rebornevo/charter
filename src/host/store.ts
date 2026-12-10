import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(lock: string): { pid: number; nonce: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: unknown; nonce?: unknown };
    if (typeof parsed.pid === 'number' && typeof parsed.nonce === 'string') {
      return { pid: parsed.pid, nonce: parsed.nonce };
    }
  } catch {
    // lock missing, torn, or mid-write
  }
  return undefined;
}

function withFileLock(file: string, fn: () => void): void {
  const lock = `${file}.lock`;
  const nonce = randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, nonce });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lock, 'wx', 0o600);
      writeFileSync(fd, payload);
      closeSync(fd);
      fd = undefined;
      break;
    } catch (e) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        const holder = readLock(lock);
        const ageMs = Date.now() - statSync(lock).mtimeMs;
        if (holder && !pidAlive(holder.pid)) {
          unlinkSync(lock);
        } else if (!holder && ageMs > LOCK_STALE_MS) {
          unlinkSync(lock);
        }
      } catch {
        // lock already released by another process
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for store lock ${lock}`);
      sleepSync(5);
    }
  }
  try {
    fn();
  } finally {
    try {
      if (readLock(lock)?.nonce === nonce) unlinkSync(lock);
    } catch {
      // ignore unlink error
    }
  }
}

/**
 * Leases keyed by id. With a file path every read goes back to disk, so the
 * `charter-host land` process and the running host see each other's writes; a
 * write replaces the file whole (temp file, then rename) so a reader never
 * sees half a file. With no path the store is memory only (tests).
 */
export class LeaseStore {
  private mem = new Map<string, Lease>();

  constructor(private readonly file?: string) {}

  private load(): Map<string, Lease> {
    if (!this.file) return this.mem;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw e;
    }
    const list = JSON.parse(raw) as Lease[];
    return new Map(list.map((l) => [l.id, l]));
  }

  get(id: string): Lease | undefined {
    return this.load().get(id);
  }

  all(): Lease[] {
    return [...this.load().values()];
  }

  put(l: Lease): void {
    if (!this.file) {
      this.mem.set(l.id, l);
      return;
    }
    const file = this.file;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    withFileLock(file, () => {
      const map = this.load();
      map.set(l.id, l);
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
      renameSync(tmp, file);
    });
  }
}

/**
 * Fixes the price of every live lease that has none (opened before prices were fixed per lease) at `current`,
 * the price this host runs at now. Run at start, before the first tick is gated, so a host that raises its
 * price after this build keeps those leases at the old one. Deploy this build before raising a price.
 */
export function fixTickPrices(store: LeaseStore, current: Micro): void {
  for (const l of store.all()) if (isLive(l) && l.tickPrice === undefined) store.put({ ...l, tickPrice: current.toString() });
}

/** What a tick on lease `id` costs: its fixed price (`leaseTickPrice`), or `current()` for a lease the store does not hold. */
export function leasePrices(store: LeaseStore, current: () => Micro): (id: string) => Micro {
  return (id) => {
    const l = store.get(id);
    return l ? leaseTickPrice(l, current()) : current();
  };
}
