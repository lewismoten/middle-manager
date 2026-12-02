// Stopping a shell job's whole tree. The job runs in its own process group, but a command can
// leave that group (`setsid`, or a daemon's double fork), and then a group kill misses it. Each
// run's environment carries a unique marker that children inherit, so on Linux the stragglers are
// found by reading /proc/<pid>/environ (the same idea as Jenkins' process tree killer). A child
// that clears its environment still escapes; the scheduler then gives up waiting for it after the
// kill grace instead of hanging the job.

import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

export const RUN_MARKER_VAR = 'MIDDLE_MANAGER_JOB_RUN';

export function newRunMarker(): string {
  return randomBytes(12).toString('hex');
}

/** Pids (other than ours) whose environment has RUN_MARKER_VAR=marker. Empty without /proc. */
export function markedPids(marker: string, procDir = '/proc'): number[] {
  const needle = Buffer.from(`${RUN_MARKER_VAR}=${marker}\0`);
  let entries: string[];
  try {
    entries = readdirSync(procDir);
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const env = readFileSync(`${procDir}/${name}/environ`);
      // environ starts with the first variable, so a match is at 0 or right after a "\0".
      const at = env.indexOf(needle);
      if (at === 0 || (at > 0 && env[at - 1] === 0)) pids.push(pid);
    } catch {
      /* gone, or another user's process */
    }
  }
  return pids;
}

/** Signals the process group and every process still carrying the run marker. */
export function killRunTree(
  pgid: number | undefined,
  marker: string,
  signal: NodeJS.Signals,
  procDir?: string,
): void {
  if (pgid) {
    try {
      process.kill(-pgid, signal);
    } catch {
      /* already gone */
    }
  }
  for (const pid of markedPids(marker, procDir)) {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}
