import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { FlowError } from "./errors.js";
import { acquireFileLock, type FileLock } from "./file-lock.js";
import { validateAccountId } from "./paths.js";
import { FlowStore } from "./store.js";
import { isFlowUrl } from "./navigation.js";
import { FLOW_URL } from "./types.js";
import type { TransferredCookie } from "./types.js";

interface AccountBrowser {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

interface SharedBrowserSession {
  endpoint: string;
  ownerPid: number;
  createdAt: string;
}

function systemChromiumCandidates(): string[] {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  if (process.platform === "win32") {
    return [
      path.join(local, "Chromium", "Application", "chrome.exe"),
      "C:\\Program Files\\Chromium\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Chromium\\Application\\chrome.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ];
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ];
  }
  return [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
}

export function findBrowserExecutable(): string | undefined {
  const explicit = process.env.FLOW_MCP_BROWSER_EXECUTABLE;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new FlowError("browser_error", `FLOW_MCP_BROWSER_EXECUTABLE does not exist: ${explicit}`);
    }
    return path.resolve(explicit);
  }
  return systemChromiumCandidates().find(existsSync);
}

async function reserveLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not reserve a local CDP port.")));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForCdp(endpoint: string, process: ChildProcess, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) {
      throw new Error(`Chromium exited before CDP was ready (exit code ${process.exitCode}).`);
    }
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // Browser is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Chromium did not expose CDP at ${endpoint} within ${timeoutMs / 1_000} seconds.`);
}

function ownerIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function terminateOverCdp(browser: Browser): Promise<void> {
  try {
    const session = await browser.newBrowserCDPSession();
    await session.send("Browser.close");
  } catch {
    // Already closing.
  }
  await browser.close().catch(() => undefined);
}

/**
 * Closes a Chromium the MCP launched. Browser.close lets Chromium flush its cookie store to the
 * profile; killing the process instead (TerminateProcess on Windows) drops recently written
 * Google session cookies, so the next launch of that profile comes back signed out.
 */
async function closeManagedBrowser(browser: Browser, process: ChildProcess, graceMs = 10_000): Promise<void> {
  const exited = process.exitCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => process.once("exit", () => resolve()));
  await terminateOverCdp(browser);
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), graceMs).unref()),
  ]);
  if (timedOut && process.exitCode === null && !process.killed) process.kill();
}

export class BrowserManager {
  private readonly browsers = new Map<string, AccountBrowser>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly store: FlowStore) {}

  private sessionDirectory(): string {
    return path.join(this.store.dataDir, "browser-sessions");
  }

  private sessionFile(accountId: string): string {
    return path.join(this.sessionDirectory(), `${validateAccountId(accountId)}.json`);
  }

  private launchLockFile(accountId: string): string {
    return path.join(this.sessionDirectory(), `${validateAccountId(accountId)}.launch.lock`);
  }

  private operationLockFile(accountId: string): string {
    return path.join(this.sessionDirectory(), `${validateAccountId(accountId)}.operation.lock`);
  }

  private async attachSharedBrowser(accountId: string): Promise<Page | null> {
    let session: SharedBrowserSession;
    try {
      session = JSON.parse(await readFile(this.sessionFile(accountId), "utf8")) as SharedBrowserSession;
    } catch {
      return null;
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(session.endpoint)) return null;
    let browser: Browser | undefined;
    try {
      const probe = await fetch(`${session.endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (!probe.ok) return null;
      browser = await chromium.connectOverCDP(session.endpoint);
      if (!ownerIsAlive(session.ownerPid)) {
        // The MCP process that launched this Chromium crashed. Nobody will ever close it, and it
        // keeps whatever headed/headless mode it was started with, so terminate it and relaunch.
        await terminateOverCdp(browser);
        browser = undefined;
        await unlink(this.sessionFile(accountId)).catch(() => undefined);
        return null;
      }
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => undefined);
        return null;
      }
      const page = context.pages().find((candidate) => isFlowUrl(candidate.url()))
        ?? context.pages()[0]
        ?? (await context.newPage());
      await this.preparePage(page);
      const connected = browser;
      // close() on a CDP-connected browser only disconnects; the owning process keeps Chromium.
      this.browsers.set(accountId, { context, page, close: async () => { await connected.close().catch(() => undefined); } });
      return page;
    } catch {
      await browser?.close().catch(() => undefined);
      return null;
    }
  }

  private async acquireLaunchLock(accountId: string): Promise<FileLock> {
    return acquireFileLock(this.launchLockFile(accountId), {
      timeoutMs: 25_000,
      onTimeout: () => new FlowError("browser_error", `Timed out waiting for another MCP process to finish opening account '${accountId}'.`),
    });
  }

  async pageFor(accountId: string): Promise<Page> {
    const existing = this.browsers.get(accountId);
    if (existing && !existing.page.isClosed()) return existing.page;

    const shared = await this.attachSharedBrowser(accountId);
    if (shared) return shared;

    const account = await this.store.requireAccount(accountId);
    let launchLock: FileLock | undefined;
    try {
      if (account.browserMode === "attach_cdp") {
        if (!account.cdpUrl) {
          throw new FlowError("validation_error", `Account '${accountId}' uses attach_cdp but has no cdpUrl.`);
        }
        const browser = await chromium.connectOverCDP(account.cdpUrl);
        try {
          const context = browser.contexts()[0];
          if (!context) throw new FlowError("browser_error", `No browser context was exposed at ${account.cdpUrl}.`);
          const page = context.pages().find((candidate) => isFlowUrl(candidate.url()))
            ?? (await context.newPage());
          await this.preparePage(page);
          // The user owns this browser: disconnect on close, never terminate it.
          this.browsers.set(accountId, { context, page, close: async () => { await browser.close().catch(() => undefined); } });
          return page;
        } catch (error) {
          await browser.close().catch(() => undefined);
          throw error;
        }
      }

      const executablePath = account.browserExecutablePath ?? findBrowserExecutable();
      if (!executablePath) {
        throw new FlowError(
          "browser_error",
          "No Chromium or Google Chrome executable was detected.",
          ["Set FLOW_MCP_BROWSER_EXECUTABLE to the browser executable's absolute path."],
        );
      }
      launchLock = await this.acquireLaunchLock(accountId);
      const sharedAfterLock = await this.attachSharedBrowser(accountId);
      if (sharedAfterLock) return sharedAfterLock;
      const port = await reserveLocalPort();
      const endpoint = `http://127.0.0.1:${port}`;
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${this.store.profileDir(accountId)}`,
        "--profile-directory=Default",
        "--no-first-run",
        "--no-default-browser-check",
        // Headless Chromium otherwise defaults to ~800x500, where Flow switches to a compact
        // layout that never mounts a tile's playable <video> on hover.
        "--window-size=1600,1000",
        ...(process.env.FLOW_MCP_HEADLESS === "1" || account.headlessAfterLogin ? ["--headless=new"] : []),
        `--app=${FLOW_URL}`,
      ];
      const processHandle = spawn(executablePath, args, {
        stdio: "ignore",
        windowsHide: false,
      });
      let browser: Browser | undefined;
      try {
        await waitForCdp(endpoint, processHandle);
        browser = await chromium.connectOverCDP(endpoint);
      } catch (error) {
        if (processHandle.exitCode === null && !processHandle.killed) processHandle.kill();
        throw error;
      }
      const launched = browser;
      let page: Page;
      let context: BrowserContext;
      try {
        const firstContext = launched.contexts()[0];
        if (!firstContext) throw new FlowError("browser_error", "Managed Chromium started without a usable browser context.");
        context = firstContext;
        page = context.pages().find((candidate) => isFlowUrl(candidate.url()))
          ?? context.pages()[0]
          ?? (await context.newPage());
        await this.preparePage(page);
        const session: SharedBrowserSession = { endpoint, ownerPid: process.pid, createdAt: new Date().toISOString() };
        await writeFile(this.sessionFile(accountId), `${JSON.stringify(session, null, 2)}\n`, "utf8");
      } catch (error) {
        // Not yet tracked in this.browsers, so nothing else would ever close it, and it would
        // keep the profile directory locked for the next launch.
        await closeManagedBrowser(launched, processHandle);
        throw error;
      }
      this.browsers.set(accountId, {
        context,
        page,
        close: async () => {
          await closeManagedBrowser(launched, processHandle);
          await unlink(this.sessionFile(accountId)).catch(() => undefined);
        },
      });
      return page;
    } catch (error) {
      if (error instanceof FlowError) throw error;
      throw new FlowError(
        "browser_error",
        `Could not connect Chromium for Flow account '${accountId}': ${error instanceof Error ? error.message : String(error)}`,
        [
          "Install Chromium/Chrome, or set FLOW_MCP_BROWSER_EXECUTABLE to its absolute executable path.",
          "For attach_cdp, confirm the localhost /json/version endpoint is reachable.",
        ],
      );
    } finally {
      await launchLock?.release();
    }
  }

  async importCookies(accountId: string, cookies: TransferredCookie[]): Promise<Page> {
    const page = await this.pageFor(accountId);
    const managed = this.browsers.get(accountId);
    if (!managed) throw new FlowError("browser_error", `Browser context for '${accountId}' is unavailable.`);
    await managed.context.clearCookies();
    await managed.context.addCookies(cookies.map((cookie) => {
      const common = {
        name: cookie.name,
        value: cookie.value,
        secure: cookie.secure ?? true,
        httpOnly: cookie.httpOnly ?? false,
        sameSite: cookie.sameSite === "strict" ? "Strict" as const
          : cookie.sameSite === "lax" ? "Lax" as const
            : "None" as const,
        ...(cookie.expirationDate && cookie.expirationDate > 0 ? { expires: cookie.expirationDate } : {}),
      };
      if (cookie.hostOnly) {
        const host = cookie.domain.replace(/^\./, "");
        return { ...common, url: `https://${host}${cookie.path || "/"}` };
      }
      return { ...common, domain: cookie.domain, path: cookie.path || "/" };
    }));
    return page;
  }

  async runExclusive<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.queues.set(accountId, tail);
    await previous;
    let operationLock: FileLock | undefined;
    try {
      // Inside the try: if building the lock path throws, release() must still run, or every
      // later operation for this account in this process would wait on it forever.
      operationLock = await acquireFileLock(this.operationLockFile(accountId), {
        timeoutMs: 90_000,
        onTimeout: () => new FlowError("browser_error", `Timed out waiting for another MCP process using account '${accountId}'.`),
      });
      return await operation();
    } finally {
      await operationLock?.release();
      release();
      if (this.queues.get(accountId) === tail) this.queues.delete(accountId);
    }
  }

  async reset(accountId: string): Promise<void> {
    const existing = this.browsers.get(accountId);
    if (!existing) return;
    this.browsers.delete(accountId);
    await existing.close();
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.browsers.values()].map(({ close }) => close()));
    this.browsers.clear();
  }

  private async preparePage(page: Page): Promise<void> {
    page.setDefaultTimeout(10_000);
    page.setDefaultNavigationTimeout(45_000);
    // Headless app windows ignore --window-size and start near 800x500, where Flow switches to
    // a compact layout: tile menus lose their download submenu and videos never mount on hover.
    const width = await page.evaluate(() => window.innerWidth).catch(() => 0);
    if (width > 0 && width < 1_200) await page.setViewportSize({ width: 1_600, height: 1_000 }).catch(() => undefined);
  }
}
