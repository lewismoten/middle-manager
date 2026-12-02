import { DatabaseSync } from 'node:sqlite';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expandHome, type Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { HttpError } from '../http/app.ts';
import { atomic, save, statuses, validate, type Values } from './tasks.ts';

const aliases: Record<string, string[]> = {
  id: ['id', 'task_id', 'card_id'],
  title: ['title', 'name'],
  status: ['status', 'column', 'state'],
  body: ['body', 'description', 'detail'],
  assignee: ['assignee', 'assigned_to', 'owner'],
  project_id: ['project_id', 'project'],
  short_name: ['short_name'],
  priority: ['priority'],
  lane: ['lane'],
  sprint: ['sprint'],
};
const equivalents: Record<string, string> = {
  todo: 'todo',
  ondeck: 'todo',
  do: 'doing',
  failed: 'blocked',
  ready: 'todo',
  queued: 'todo',
  open: 'todo',
  in_progress: 'doing',
  running: 'doing',
  active: 'doing',
  in_review: 'review',
  completed: 'done',
  closed: 'done',
  pending: 'backlog',
  triage: 'backlog',
  archived: 'done',
};
function timestamp(value: unknown): string | null {
  if (value == null || value === '') return null;
  const raw = String(value);
  const numeric = /^-?\d+(?:\.\d+)?$/.test(raw);
  const ms = numeric
    ? Number(raw) * (Math.abs(Number(raw)) < 1e11 ? 1000 : 1)
    : Date.parse(raw.replace(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)$/, '$1T$2Z'));
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** At most this many skipped cards are listed in a result; `cards_skipped` counts them all. */
export const MAX_SKIPPED_LISTED = 50;

export interface SkippedCard {
  board: string;
  ref: string;
  reason: string;
}

/** A priority that is not a whole number (e.g. "high") is imported as no priority. */
function priority(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Imports every board under root. One card that can't be imported (no id, no title, ...) is
 * skipped and reported; the rest of its board still imports. An unknown status becomes backlog.
 */
export function importBoards(db: Db, root: string, projects: Record<string, string> = {}) {
  let boards = 0,
    cards = 0,
    cardsSkipped = 0;
  const skipped: SkippedCard[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name, 'kanban.db');
    if (!entry.isDirectory() || !existsSync(file)) continue;
    const uri = pathToFileURL(file);
    uri.searchParams.set('mode', 'ro');
    const source = new DatabaseSync(uri.href, { readOnly: true });
    try {
      const tables = source.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
      const table = ['tasks', 'cards'].find((t) => tables.some((row) => row.name === t));
      if (!table) throw new Error('No tasks or cards table in ' + entry.name);
      const columns = source
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map((row) => String(row.name));
      const mapping = Object.fromEntries(
        Object.entries(aliases).map(([key, names]) => [
          key,
          names.find((name) => columns.includes(name)),
        ]),
      );
      if (!mapping.id || !mapping.title)
        throw new Error('Missing card identity or title in ' + entry.name);
      const eventColumns = source
        .prepare("SELECT name FROM pragma_table_info('task_events')")
        .all();
      const blockedAt = new Map<string, string | null>();
      if (
        ['task_id', 'kind', 'created_at'].every((key) => eventColumns.some((c) => c.name === key))
      ) {
        for (const event of source
          .prepare(
            "SELECT task_id, MAX(created_at) AS at FROM task_events WHERE kind='blocked' GROUP BY task_id",
          )
          .iterate())
          blockedAt.set(String(event.task_id), timestamp(event.at));
      }
      const ctx: BoardContext = { db, board: entry.name, mapping, columns, blockedAt, projects };
      atomic(db, () => {
        for (const row of source.prepare('SELECT * FROM ' + table).iterate()) {
          const identity = row[mapping.id!];
          const ref = 'hermes-kanban:' + entry.name + ':' + String(identity ?? '');
          // Each card is its own savepoint, so a bad one is undone alone.
          db.exec('SAVEPOINT card');
          try {
            importCard(ctx, row, identity, ref);
            db.exec('RELEASE card');
            cards++;
          } catch (err) {
            db.exec('ROLLBACK TO card');
            db.exec('RELEASE card');
            cardsSkipped++;
            const reason = (err as Error).message;
            if (skipped.length < MAX_SKIPPED_LISTED)
              skipped.push({ board: entry.name, ref, reason });
          }
        }
      });
      boards++;
    } finally {
      source.close();
    }
  }
  if (cardsSkipped)
    console.warn(
      `hermes-kanban import: skipped ${cardsSkipped} card(s); first: ${skipped[0]!.ref}: ${skipped[0]!.reason}`,
    );
  return { boards, cards, cards_skipped: cardsSkipped, skipped };
}
interface BoardContext {
  db: Db;
  board: string;
  mapping: Record<string, string | undefined>;
  columns: string[];
  blockedAt: Map<string, string | null>;
  projects: Record<string, string>;
}

/** Imports one source card; throws when the card can't be imported. */
function importCard(
  { db, board, mapping, columns, blockedAt, projects }: BoardContext,
  row: Record<string, unknown>,
  identity: unknown,
  ref: string,
) {
  if (identity == null || identity === '') throw new Error('Missing card id');
  const values: Values = {};
  for (const [key, col] of Object.entries(mapping)) {
    if (!col || key === 'id') continue;
    const value = row[col];
    values[key] = key === 'priority' ? priority(value) : value == null ? null : String(value);
  }
  const raw = String(values.status ?? 'backlog')
    .toLowerCase()
    .replace(/[ -]/g, '_');
  // An unknown column (e.g. "wontfix") lands in backlog rather than failing the card.
  values.status = statuses.includes(raw) ? raw : (equivalents[raw] ?? 'backlog');
  const project = String(values.project_id ?? '').trim();
  values.project_id = Object.hasOwn(projects, board)
    ? projects[board]!
    : project && project !== 'default'
      ? project
      : board;
  validate(values, true);
  values.source_created_at = timestamp(row.created_at);
  const statusTime =
    values.status === 'blocked'
      ? blockedAt.get(String(row[mapping.id!]))
      : values.status === 'done'
        ? timestamp(row.completed_at)
        : values.status === 'doing'
          ? timestamp(row.started_at)
          : null;
  values.status_since = timestamp(row.status_since) ?? statusTime ?? null;
  const existing = db.prepare('SELECT id FROM tasks WHERE external_ref=?').get(ref);
  const task = save(db, values, 'hermes-kanban', existing ? Number(existing.id) : undefined, ref);
  if (
    columns.some((c) => ['branch', 'branch_name', 'pr', 'pr_url', 'pull_request_url'].includes(c))
  ) {
    const links = JSON.stringify({
      branch: row.branch ?? row.branch_name ?? null,
      pr: row.pr_url ?? row.pull_request_url ?? row.pr ?? null,
    });
    const last = db
      .prepare(
        "SELECT data_json FROM task_events WHERE task_id=? AND kind='link' AND actor='hermes-kanban' ORDER BY id DESC LIMIT 1",
      )
      .get(task.id!);
    if (
      last?.data_json !== links &&
      (last || row.branch || row.branch_name || row.pr_url || row.pull_request_url || row.pr)
    ) {
      db.prepare(
        "INSERT INTO task_events(task_id,at,actor,kind,data_json) VALUES(?,?,'hermes-kanban','link',?)",
      ).run(task.id!, new Date().toISOString(), links);
    }
  }
}

export function runCollector(db: Db, config: Config, id: string) {
  const col = config.collectors.find((c) => c.id === id);
  if (!col || col.kind !== 'hermes-kanban')
    throw new HttpError(404, 'not_found', 'Board collector not found');
  if (typeof col.path !== 'string' || !col.path)
    throw new HttpError(400, 'collector_config', 'Board collector needs a path');
  const map = col.map ?? {};
  if (
    typeof map !== 'object' ||
    Array.isArray(map) ||
    Object.values(map).some((v) => typeof v !== 'string' || !v.trim())
  )
    throw new HttpError(400, 'collector_config', 'Board map must map board names to project ids');
  return importBoards(db, expandHome(col.path), map as Record<string, string>);
}
