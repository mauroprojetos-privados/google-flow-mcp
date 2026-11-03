import assert from "node:assert/strict";
import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireFileLock } from "../src/file-lock.js";

const timeoutError = () => new Error("lock timeout");

async function tempLockFile(): Promise<string> {
  return path.join(await mkdtemp(path.join(os.tmpdir(), "flow-lock-")), "x.lock");
}

test("a held lock blocks a second owner until released", async () => {
  const file = await tempLockFile();
  const first = await acquireFileLock(file, { timeoutMs: 1_000, onTimeout: timeoutError });
  await assert.rejects(acquireFileLock(file, { timeoutMs: 300, pollMs: 50, onTimeout: timeoutError }), /lock timeout/);
  await first.release();
  const second = await acquireFileLock(file, { timeoutMs: 1_000, onTimeout: timeoutError });
  assert.equal((await readFile(file, "utf8")).trim(), String(process.pid));
  await second.release();
});

test("a lock left by a dead process is taken over", async () => {
  const file = await tempLockFile();
  await writeFile(file, "999999999\n");
  const lock = await acquireFileLock(file, { timeoutMs: 1_000, pollMs: 20, onTimeout: timeoutError });
  await lock.release();
});

test("a live PID without heartbeat (PID reuse) does not hold the lock forever", async () => {
  const file = await tempLockFile();
  await writeFile(file, `${process.pid}\n`);
  const old = new Date(Date.now() - 120_000);
  await utimes(file, old, old);
  const lock = await acquireFileLock(file, { timeoutMs: 1_000, pollMs: 20, staleMs: 60_000, onTimeout: timeoutError });
  await lock.release();
});
