import { mkdir, open, readFile, stat, unlink, utimes } from "node:fs/promises";
import path from "node:path";

export interface FileLock {
  release(): Promise<void>;
}

export interface FileLockOptions {
  timeoutMs: number;
  /** A lock whose heartbeat is older than this is abandoned, even if its PID is alive (PID reuse). */
  staleMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
  onTimeout: () => Error;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user. Only ESRCH means it is gone.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function removeStaleLock(file: string, staleMs: number): Promise<void> {
  try {
    const before = await stat(file);
    const pid = Number.parseInt((await readFile(file, "utf8")).trim(), 10);
    const age = Date.now() - before.mtimeMs;
    const stale = age > staleMs
      || (Number.isInteger(pid) && pid > 0 ? !processIsAlive(pid) : age > Math.min(staleMs, 30_000));
    if (!stale) return;
    // Another process may have replaced the stale lock with a fresh one since we read it.
    const now = await stat(file);
    if (now.ino !== before.ino || now.mtimeMs !== before.mtimeMs) return;
    await unlink(file);
  } catch {
    // Already released by its owner or removed by another waiter.
  }
}

/**
 * Cross-process exclusive lock: a file created with O_EXCL that holds the owner's PID and whose
 * mtime is refreshed while held. Waiters remove it when the owner died or stopped heartbeating.
 */
export async function acquireFileLock(file: string, options: FileLockOptions): Promise<FileLock> {
  const staleMs = options.staleMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  const pollMs = options.pollMs ?? 250;
  await mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    try {
      const handle = await open(file, "wx");
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      const heartbeat = setInterval(() => {
        const now = new Date();
        void utimes(file, now, now).catch(() => undefined);
      }, heartbeatMs);
      heartbeat.unref();
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          await unlink(file).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw options.onTimeout();
      await removeStaleLock(file, staleMs);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
