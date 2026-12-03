// Token readers: sum a run's token usage from the harness's own session log on this host.
//
// Extension point: add a TokenReader to TOKEN_READERS for another harness. A reader
//   - locates the session file for a run (from log_ref, or by cwd + start time), and
//   - folds JSONL lines into totals (incrementally: only appended bytes are read again).
//
// log_ref forms understood: "claude-code:<session-id>", "codex:<session-id>", or an absolute
// path to a .jsonl file.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AgentKind, RunRow } from './runs.ts';

export interface TokenTotals {
  tokens_in: number;
  tokens_out: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  model: string | null;
}

export interface ReaderDirs {
  claude_dir: string;
  codex_dir: string;
}

export interface TokenReader<S = unknown> {
  kind: AgentKind;
  /** Prefix used in log_ref, e.g. "codex" for "codex:<session-id>". */
  ref: string;
  /** Finds the session file for a run, or null when it cannot be told apart from others. */
  locate(
    run: Pick<RunRow, 'log_ref' | 'worktree' | 'started_at'> & Partial<Pick<RunRow, 'ended_at'>>,
    dirs: ReaderDirs,
  ): Located | null;
  init(): S;
  /** Folds one parsed JSONL line into the state. */
  line(state: S, obj: Record<string, unknown>): void;
  totals(state: S): TokenTotals;
}

export interface Located {
  file: string;
  /** A stable log_ref to store on the run, e.g. "codex:<id>". */
  ref: string;
}

type Obj = Record<string, unknown>;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Obj | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null;

// ---- Claude Code: ~/.claude/projects/<cwd with non-alphanumerics as "-">/<session-id>.jsonl ----

/** How Claude Code names a project folder for a working directory. */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

interface ClaudeState {
  /** Usage per assistant message id: a message is written once per content block, same usage. */
  byMessage: Map<string, { i: number; o: number; cr: number; cw: number }>;
  model: string | null;
}

export const claudeReader: TokenReader<ClaudeState> = {
  kind: 'claude-code',
  ref: 'claude-code',
  locate(run, dirs) {
    const ref = run.log_ref ?? '';
    if (ref.startsWith('claude-code:')) {
      const id = ref.slice('claude-code:'.length);
      if (!/^[A-Za-z0-9-]+$/.test(id)) return null;
      const direct = run.worktree
        ? path.join(dirs.claude_dir, claudeProjectDir(run.worktree), `${id}.jsonl`)
        : null;
      if (direct && existsSync(direct)) return { file: direct, ref };
      for (const d of safeReaddir(dirs.claude_dir)) {
        const f = path.join(dirs.claude_dir, d, `${id}.jsonl`);
        if (existsSync(f)) return { file: f, ref };
      }
      return null;
    }
    if (ref.endsWith('.jsonl') && path.isAbsolute(ref))
      return existsSync(ref) ? { file: ref, ref } : null;
    if (ref || !run.worktree) return null;
    // No log_ref: the one session in this project folder written since the run started.
    const dir = path.join(dirs.claude_dir, claudeProjectDir(run.worktree));
    const since = Date.parse(run.started_at) - 60_000;
    const fresh = safeReaddir(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(dir, f))
      .filter((f) => mtimeMs(f) >= since && birthMs(f) >= since);
    if (fresh.length !== 1) return null;
    const file = fresh[0] as string;
    return { file, ref: `claude-code:${path.basename(file, '.jsonl')}` };
  },
  init: () => ({ byMessage: new Map(), model: null }),
  line(s, o) {
    const msg = obj(o.message);
    const usage = obj(msg?.usage);
    if (!msg || !usage) return;
    const key = String(msg.id ?? o.requestId ?? o.uuid ?? s.byMessage.size);
    s.byMessage.set(key, {
      i: num(usage.input_tokens),
      o: num(usage.output_tokens),
      cr: num(usage.cache_read_input_tokens),
      cw: num(usage.cache_creation_input_tokens),
    });
    if (typeof msg.model === 'string' && !msg.model.startsWith('<')) s.model = msg.model;
  },
  totals(s) {
    const t = {
      tokens_in: 0,
      tokens_out: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      model: s.model,
    };
    for (const u of s.byMessage.values()) {
      t.tokens_in += u.i;
      t.tokens_out += u.o;
      t.tokens_cache_read += u.cr;
      t.tokens_cache_write += u.cw;
    }
    return t;
  },
};

// ---- Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<session-id>.jsonl ----
// token_count events carry a running total; input_tokens includes the cached part.

interface CodexState {
  total: Obj | null;
  model: string | null;
}

function codexDays(dir: string, start: number, end: number): string[] {
  if (!Number.isFinite(start) || Number.isNaN(end)) return [];
  // Folders use local dates. Include a day on either side of the UTC range.
  const lower = new Date(start - 86400_000).toISOString().slice(0, 10);
  const upper = Number.isFinite(end)
    ? new Date(end + 86400_000).toISOString().slice(0, 10)
    : '9999-12-31';
  const days: string[] = [];
  for (const year of safeReaddir(dir)) {
    if (year < lower.slice(0, 4) || year > upper.slice(0, 4)) continue;
    for (const month of safeReaddir(path.join(dir, year))) {
      const prefix = `${year}-${month}`;
      if (prefix < lower.slice(0, 7) || prefix > upper.slice(0, 7)) continue;
      for (const day of safeReaddir(path.join(dir, year, month))) {
        const date = `${prefix}-${day}`;
        if (date >= lower && date <= upper) days.push(path.join(dir, year, month, day));
      }
    }
  }
  return days;
}

/** Reads just the first line (session_meta) of a Codex session file. */
function firstJsonLine(file: string): Obj | null {
  try {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString('utf8');
      const nl = text.indexOf('\n');
      return obj(JSON.parse(nl >= 0 ? text.slice(0, nl) : text));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export const codexReader: TokenReader<CodexState> = {
  kind: 'codex',
  ref: 'codex',
  locate(run, dirs) {
    const ref = run.log_ref ?? '';
    if (ref.endsWith('.jsonl') && path.isAbsolute(ref))
      return existsSync(ref) ? { file: ref, ref } : null;
    const id = ref.startsWith('codex:') ? ref.slice('codex:'.length) : null;
    if (id !== null && !/^[A-Za-z0-9-]+$/.test(id)) return null;
    if (ref && id === null) return null;
    const start = Date.parse(run.started_at);
    const since = start - 60_000;
    const until = run.ended_at ? Date.parse(run.ended_at) + 60_000 : Infinity;
    let best: { file: string; id: string; gap: number } | null = null;
    let ties = 0;
    for (const day of codexDays(dirs.codex_dir, since, until)) {
      for (const f of safeReaddir(day)) {
        if (!f.endsWith('.jsonl')) continue;
        const file = path.join(day, f);
        if (id) {
          if (f.includes(id)) return { file, ref };
          continue;
        }
        if (!run.worktree) continue;
        const meta = obj(firstJsonLine(file)?.payload);
        if (!meta || meta.cwd !== run.worktree) continue;
        const time = Date.parse(String(meta.timestamp ?? ''));
        if (!(time >= since && time <= until)) continue;
        // Prefer the earliest session after startup, then the closest just before it.
        const gap = time - start;
        if (best && gap === best.gap) ties++;
        if (
          !best ||
          (gap >= 0 && (best.gap < 0 || gap < best.gap)) ||
          (gap < 0 && gap > best.gap)
        ) {
          best = { file, id: String(meta.id ?? meta.session_id ?? ''), gap };
          ties = 0;
        }
      }
    }
    if (!best || ties || !best.id) return null;
    return { file: best.file, ref: `codex:${best.id}` };
  },
  init: () => ({ total: null, model: null }),
  line(s, o) {
    const p = obj(o.payload);
    if (!p) return;
    if (o.type === 'turn_context') {
      // The turn's model; newer logs also carry it under collaboration_mode.settings.
      const m = p.model ?? obj(obj(p.collaboration_mode)?.settings)?.model;
      if (typeof m === 'string' && m) s.model = m;
    }
    if (p.type === 'token_count') {
      const total = obj(obj(p.info)?.total_token_usage);
      if (total) s.total = total;
    }
  },
  totals(s) {
    const t = s.total ?? {};
    const input = num(t.input_tokens);
    const cached = num(t.cached_input_tokens);
    return {
      tokens_in: Math.max(0, input - cached),
      tokens_out: num(t.output_tokens),
      tokens_cache_read: cached,
      tokens_cache_write: num(t.cache_write_input_tokens),
      model: s.model,
    };
  },
};

/** Readers by agent kind. Add one here for another harness. */
export const TOKEN_READERS: Partial<Record<AgentKind, TokenReader<never>>> = {
  'claude-code': claudeReader as TokenReader<never>,
  codex: codexReader as TokenReader<never>,
};

export function readerFor(run: Pick<RunRow, 'agent_kind' | 'log_ref'>): TokenReader<never> | null {
  const prefix = run.log_ref?.split(':')[0];
  const byRef = Object.values(TOKEN_READERS).find((r) => r?.ref === prefix);
  return byRef ?? TOKEN_READERS[run.agent_kind] ?? null;
}

// ---- Incremental file folding ----

interface Cursor {
  offset: number;
  state: unknown;
  reader: TokenReader<unknown>;
  /** Inside an over-long line: drop bytes up to the next newline. */
  skipping: boolean;
}

const MAX_CURSORS = 500;
/** One read call reads at most this much; the rest is read on the next scan. */
export const MAX_READ_BYTES = 32 * 1024 * 1024;
/** A single line longer than this is skipped (no session record is this big). */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

/**
 * Keeps per-file read positions so growing session logs are only read once. Each call reads at
 * most MAX_READ_BYTES and is linear in what it reads: a huge first read (or a file with no
 * newlines) can't block the event loop for long, and the totals catch up over later scans.
 */
export class SessionTail {
  private cursors = new Map<string, Cursor>();
  private readonly limits: { readBytes: number; lineBytes: number };

  /** Limits are for tests; readBytes must be larger than lineBytes so a read always advances. */
  constructor(limits = { readBytes: MAX_READ_BYTES, lineBytes: MAX_LINE_BYTES }) {
    this.limits = limits;
  }

  read<S>(reader: TokenReader<S>, file: string): TokenTotals {
    let c = this.cursors.get(file);
    const size = statSync(file).size;
    if (!c || c.reader !== (reader as TokenReader<unknown>) || size < c.offset) {
      c = {
        offset: 0,
        state: reader.init(),
        reader: reader as TokenReader<unknown>,
        skipping: false,
      };
      if (this.cursors.size >= MAX_CURSORS) {
        const oldest = this.cursors.keys().next().value;
        if (oldest !== undefined) this.cursors.delete(oldest);
      }
      this.cursors.set(file, c);
    }
    const state = c.state as S;
    if (size > c.offset) {
      const fd = openSync(file, 'r');
      try {
        const end = Math.min(size, c.offset + this.limits.readBytes);
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, end - c.offset));
        // The unfinished line so far, kept as pieces so a long line is not re-copied per chunk.
        let pending: Buffer[] = [];
        let pendingLen = 0;
        let pos = c.offset;
        while (pos < end) {
          const n = readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
          if (n <= 0) break;
          pos += n;
          const data = chunk.subarray(0, n);
          let start = 0;
          let nl: number;
          while ((nl = data.indexOf(10, start)) >= 0) {
            const piece = data.subarray(start, nl);
            const lineLen = pendingLen + piece.length;
            if (!c.skipping) {
              const line = pending.length ? Buffer.concat([...pending, piece], lineLen) : piece;
              parseLine(reader, state, line.toString('utf8'));
            }
            c.skipping = false;
            pending = [];
            pendingLen = 0;
            c.offset += lineLen + 1;
            start = nl + 1;
          }
          const rest = data.subarray(start);
          if (c.skipping) {
            c.offset += rest.length;
          } else if (pendingLen + rest.length > this.limits.lineBytes) {
            // Too long to be a session record: skip it rather than buffer it.
            c.offset += pendingLen + rest.length;
            c.skipping = true;
            pending = [];
            pendingLen = 0;
          } else if (rest.length) {
            pending.push(Buffer.from(rest)); // `chunk` is reused, so copy
            pendingLen += rest.length;
          }
        }
        // A trailing line without "\n" is still being written (or cut by the read budget);
        // it is read again next time from c.offset.
      } finally {
        closeSync(fd);
      }
    }
    return reader.totals(state);
  }
}

function parseLine<S>(reader: TokenReader<S>, state: S, text: string): void {
  if (!text.trim()) return;
  try {
    const o = JSON.parse(text) as unknown;
    if (obj(o)) reader.line(state, o as Obj);
  } catch {
    /* a torn or foreign line: skip it */
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function mtimeMs(f: string): number {
  try {
    return statSync(f).mtimeMs;
  } catch {
    return 0;
  }
}

/** File creation time where the filesystem has one, else mtime (then the check is weaker). */
function birthMs(f: string): number {
  try {
    const s = statSync(f);
    return s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs;
  } catch {
    return 0;
  }
}
