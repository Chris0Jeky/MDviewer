#!/usr/bin/env node
// Host-wide serial lock for local Playwright runs (#362).
//
// Several lane worktrees on one machine can each start Playwright at once; a full suite spawns
// many headless browser processes and together they can exhaust RAM. The lock lives in the OS
// temp directory (shared across worktrees of the same user) and is skipped when CI is set, so
// hosted runners stay parallel. Stale locks (dead pid, or older than E2E_LOCK_STALE_MINUTES,
// default 40) are reclaimed. Usage: node scripts/e2e-lock.mjs <playwright arguments...>
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("Usage: node scripts/e2e-lock.mjs <playwright arguments...>");
  process.exit(2);
}

const require = createRequire(import.meta.url);
const cli = require.resolve("@playwright/test/cli");
const passthrough = process.env.CI ? true : process.env.MDV_E2E_NO_LOCK === "1";

function lockDirPath() {
  const user = typeof process.getuid === "function" ? String(process.getuid()) : userInfo().username.replace(/[^\w.-]/g, "_");
  return join(tmpdir(), `mdviewer-e2e-${user}.lock`);
}

const staleMinutes = Number(process.env.E2E_LOCK_STALE_MINUTES ?? "40");
const staleMs = (Number.isFinite(staleMinutes) && staleMinutes > 0 ? staleMinutes : 40) * 60_000;
const waitMs = 1_000;
const lockDir = lockDirPath();
const ownerPath = join(lockDir, "owner.json");
// Every transition of lockDir (create, stale reclaim, release) runs under this tiny guard
// directory, so a delayed waiter cannot delete a lock another waiter just acquired (#390 review).
const guardDir = `${lockDir}.guard`;
const guardOwnerPath = join(guardDir, "owner.json");
const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readOwner(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function ownerInfo(dir = lockDir) {
  return readOwner(dir === guardDir ? guardOwnerPath : ownerPath);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function dirIsStale(dir, owner, stale) {
  if (owner) {
    if (!pidAlive(owner.pid)) return true;
    const started = Number(owner.startedAt);
    return Number.isFinite(started) && Date.now() - started > stale;
  }
  try {
    return Date.now() - statSync(dir).mtimeMs > 10_000;
  } catch {
    return false;
  }
}

const lockIsStale = () => dirIsStale(lockDir, ownerInfo(), staleMs);
const guardIsStale = () => dirIsStale(guardDir, readOwner(guardOwnerPath), 30_000);

/** Take the micro guard; reclaim it only when its owner is gone or clearly hung. */
function tryGuard() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(guardDir);
      writeFileSync(guardOwnerPath, JSON.stringify({ token, pid: process.pid, startedAt: Date.now() }));
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") return false;
    }
    if (!guardIsStale()) return false;
    try {
      rmSync(guardDir, { recursive: true, force: true });
    } catch { /* raced with another reclamer */ }
  }
  return false;
}

function releaseGuard() {
  const owner = readOwner(guardOwnerPath);
  if (owner && owner.token === token) {
    try {
      rmSync(guardDir, { recursive: true, force: true });
    } catch { /* already gone */ }
  }
}

async function acquire() {
  let announced = false;
  for (;;) {
    if (tryGuard()) {
      let acquired = false;
      try {
        if (existsSync(lockDir) && lockIsStale()) rmSync(lockDir, { recursive: true, force: true });
        if (!existsSync(lockDir)) {
          try {
            mkdirSync(lockDir);
            writeFileSync(ownerPath, JSON.stringify({ token, pid: process.pid, startedAt: Date.now(), cwd: process.cwd(), args }));
            acquired = true;
          } catch (error) {
            if (error?.code !== "EEXIST") throw error;
          }
        }
      } finally {
        releaseGuard();
      }
      if (acquired) return;
    } else {
      // Another waiter is in its micro guard section or reclaiming; retry promptly.
      await sleep(25);
      continue;
    }
    if (!announced) {
      const owner = ownerInfo();
      const who = owner
        ? `pid ${owner.pid}, started ${new Date(Number(owner.startedAt)).toISOString()}${owner.cwd ? ` in ${owner.cwd}` : ""}`
        : "unknown owner";
      console.log(`Waiting for another local MDviewer Playwright run to finish (${who}; lock ${lockDir})...`);
      announced = true;
    }
    await sleep(waitMs);
  }
}

function release() {
  if (!tryGuard()) return; // next run reclaims the dead owner's lock at once
  try {
    const owner = ownerInfo();
    if (owner && owner.token === token) rmSync(lockDir, { recursive: true, force: true });
  } catch { /* already gone */ } finally {
    releaseGuard();
  }
}

let released = false;
const releaseOnce = () => {
  if (released) return;
  released = true;
  release();
};
process.on("exit", releaseOnce);

if (!passthrough) await acquire();
if (process.env.MDV_E2E_LOCK_DRY_RUN === "1") {
  console.log(`lock acquired: ${lockDir}`);
  releaseOnce();
  process.exit(0);
}
if (!existsSync(cli)) {
  releaseOnce();
  console.error(`Playwright CLI not found at ${cli}`);
  process.exit(1);
}

const child = spawn(process.execPath, [cli, ...args], { stdio: "inherit", cwd: process.cwd(), env: process.env });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.on("error", error => {
  releaseOnce();
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  releaseOnce();
  if (code !== null) process.exitCode = code;
  else process.exitCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
});
