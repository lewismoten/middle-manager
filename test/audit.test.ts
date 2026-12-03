import { describe, expect, it } from 'vitest';
import {
  ANON_AUDIT_PER_MINUTE,
  AUDIT_PATH_MAX,
  AuditLog,
  TRIM_EVERY,
} from '../server/http/audit.ts';
import { DEFAULT_RETENTION } from '../server/config.ts';
import { runRetention, trimAudit } from '../server/retention.ts';
import { memoryDb } from './helpers.ts';

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

describe('audit log bounds', () => {
  it('rate-limits writes without a token into one summary row per minute', () => {
    const db = memoryDb();
    let now = T0;
    const log = new AuditLog(
      db,
      () => 1_000_000,
      () => now,
    );
    for (let i = 0; i < 500; i++) log.record(null, 'POST', `/api/v1/tasks/x${i}`, 401);
    // Writes with a token are always logged, even in a flood.
    log.record('writer', 'POST', '/api/v1/tasks', 201);
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;
    expect(count()).toBe(ANON_AUDIT_PER_MINUTE + 1);
    now += 60_000;
    log.record(null, 'POST', '/api/v1/tasks/next', 401);
    const last = db.prepare('SELECT token_name, method, path, status FROM audit ORDER BY id').all();
    expect(last.at(-2)).toEqual({
      token_name: null,
      method: '*',
      path: `[${500 - ANON_AUDIT_PER_MINUTE} more writes without a valid token]`,
      status: 401,
    });
    expect(last.at(-1)).toMatchObject({ path: '/api/v1/tasks/next' });
    db.close();
  });

  it('cuts long paths and trims the table to audit_max_rows while it runs', () => {
    const db = memoryDb();
    const log = new AuditLog(db, () => 100);
    log.record('writer', 'POST', '/api/v1/' + 'x'.repeat(16_000), 404);
    const { path } = db.prepare('SELECT path FROM audit').get() as { path: string };
    expect(path.length).toBe(AUDIT_PATH_MAX);
    for (let i = 1; i < TRIM_EVERY; i++) log.record('writer', 'POST', `/api/v1/n/${i}`, 201);
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit').get()).toEqual({ n: 100 });
    // The newest rows are the ones kept.
    expect(db.prepare('SELECT path FROM audit ORDER BY id DESC LIMIT 1').get()).toEqual({
      path: `/api/v1/n/${TRIM_EVERY - 1}`,
    });
    db.close();
  });

  it('retention trims to audit_max_rows as well as by age', () => {
    const db = memoryDb();
    const insert = db.prepare(
      "INSERT INTO audit (at, token_name, method, path, status) VALUES (?, 't', 'POST', '/x', 201)",
    );
    for (let i = 0; i < 30; i++) insert.run(new Date(T0 - i * 1000).toISOString());
    expect(trimAudit(db, 1000)).toBe(0);
    const r = runRetention(db, { ...DEFAULT_RETENTION, audit_max_rows: 10 }, new Date(T0));
    expect(r.deleted.audit).toBe(20);
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit').get()).toEqual({ n: 10 });
    db.close();
  });
});
