// The audit log: one row per API write (SPEC 1.4). Bounded three ways, because anyone who can
// reach the port can send writes, even if they are refused:
// - writes without a valid token get at most ANON_AUDIT_PER_MINUTE rows a minute; the rest of
//   that minute is counted and written as one summary row when the next write is audited
// - the stored path is cut to AUDIT_PATH_MAX characters
// - the table is trimmed to retention.audit_max_rows every TRIM_EVERY inserts (and daily by the
//   retention job), so it never holds more than audit_max_rows + TRIM_EVERY rows

import type { Db } from '../db/index.ts';
import { trimAudit } from '../retention.ts';

export const AUDIT_PATH_MAX = 512;
export const ANON_AUDIT_PER_MINUTE = 20;
export const TRIM_EVERY = 1000;
const MINUTE_MS = 60_000;

export class AuditLog {
  private readonly db: Db;
  private readonly maxRows: () => number;
  private readonly now: () => number;
  private minute = -1;
  private anonThisMinute = 0;
  private anonDropped = 0;
  private insertsSinceTrim = 0;

  constructor(db: Db, maxRows: () => number, now: () => number = Date.now) {
    this.db = db;
    this.maxRows = maxRows;
    this.now = now;
  }

  /** Records one write. `tokenName` is null when the request had no valid token. */
  record(tokenName: string | null, method: string, path: string, status: number): void {
    const t = this.now();
    const minute = Math.floor(t / MINUTE_MS);
    if (minute !== this.minute) {
      this.flush(t);
      this.minute = minute;
      this.anonThisMinute = 0;
    }
    if (tokenName === null) {
      if (this.anonThisMinute >= ANON_AUDIT_PER_MINUTE) {
        this.anonDropped++;
        return;
      }
      this.anonThisMinute++;
    }
    this.insert(t, tokenName, method, path, status);
  }

  /** Writes the summary row for writes that were counted but not logged one by one. */
  private flush(t: number): void {
    if (!this.anonDropped) return;
    const n = this.anonDropped;
    this.anonDropped = 0;
    this.insert(t, null, '*', `[${n} more writes without a valid token]`, 401);
  }

  private insert(
    t: number,
    tokenName: string | null,
    method: string,
    path: string,
    status: number,
  ) {
    const stored = path.length > AUDIT_PATH_MAX ? path.slice(0, AUDIT_PATH_MAX - 1) + '…' : path;
    try {
      this.db
        .prepare('INSERT INTO audit (at, token_name, method, path, status) VALUES (?, ?, ?, ?, ?)')
        .run(new Date(t).toISOString(), tokenName, method, stored, status);
      if (++this.insertsSinceTrim >= TRIM_EVERY) {
        this.insertsSinceTrim = 0;
        trimAudit(this.db, this.maxRows());
      }
    } catch (err) {
      console.error('audit insert failed:', (err as Error).message);
    }
  }
}
