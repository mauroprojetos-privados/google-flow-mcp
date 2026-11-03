import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { APIResponse, Download, Frame, Locator, Page } from "playwright";
import { preferredPersistentApprovalIndex } from "./approval.js";
import { BrowserManager } from "./browser-manager.js";
import {
  classifySettingsGroup,
  cleanCapabilityLabel,
  creditEstimateFrom,
  normalizeCapabilityId,
  parseDurationSeconds,
  parseOutputCount,
  type CapabilityOption,
  type MediaCapabilities,
  type SettingsGroup,
  type SettingsGroupKind,
} from "./capabilities.js";
import { CookieBridge } from "./cookie-bridge.js";
import { FlowError } from "./errors.js";
import { mediaExtension, probeMedia } from "./media.js";
import {
  flattenMediaKeys,
  identitiesFor,
  resolveMediaIdentities,
  selectNewMedia,
  type MediaSnapshot,
} from "./media-selection.js";
import { canonicalFlowProjectUrl, FLOW_SECTIONS, flowProjectId, flowSectionUrl, isFlowUrl, type FlowSection } from "./navigation.js";
import { safeFileStem } from "./paths.js";
import { dedupeBy, escapeRegex, failureSignalCount, literalLabelPattern, normalizeText } from "./ui-text.js";
import { FlowStore } from "./store.js";
import {
  chooseUpscaleOption,
  extractUpscaleOptions,
  normalizeUpscaleId,
  type AssetMenuEntry,
} from "./upscale.js";
import {
  FLOW_URL,
  type CharacterItem,
  type CharacterListResult,
  type CharacterResult,
  type CreateCharacterRequest,
  type CreateSceneRequest,
  type FlowJob,
  type GenerationRequest,
  type GridArchitectRequest,
  type GridArchitectResult,
  type MediaType,
  type SceneResult,
  type ToolItem,
  type ToolListResult,
  type UiCapabilities,
  type UiDiscoveryResult,
  type UiElementInventory,
  type UpscaleFactor,
} from "./types.js";

const LOGIN_TEXT = /sign in|choose an account|use your google account/i;
/** Flow renders Material Symbols as <mat-icon>; the legacy UI used <i class="google-symbols">. */
const ICON = "mat-icon, i.google-symbols, i";

interface PageAccessState {
  signedIn: boolean;
  workspaceAvailable: boolean;
  pageKind: "workspace" | "signed_out" | "landing_or_unavailable";
}

export function classifyPageAccess(signedIn: boolean, workspaceAvailable: boolean): PageAccessState {
  if (workspaceAvailable) return { signedIn: true, workspaceAvailable: true, pageKind: "workspace" };
  return {
    signedIn,
    workspaceAvailable: false,
    pageKind: signedIn ? "landing_or_unavailable" : "signed_out",
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}


const TERMINAL_JOB_STATUSES: readonly string[] = ["completed", "failed", "needs_attention"];

async function firstVisible(locators: Locator[]): Promise<Locator | null> {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 20); index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

async function lastVisible(locator: Locator): Promise<Locator | null> {
  const count = await locator.count().catch(() => 0);
  for (let index = count - 1; index >= 0; index -= 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function visibleText(locator: Locator): Promise<string[]> {
  const values: string[] = [];
  const count = Math.min(await locator.count().catch(() => 0), 100);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      const text = (await candidate.innerText().catch(() => "")).trim();
      if (text) values.push(text);
    }
  }
  return unique(values);
}

async function visibleCount(locator: Locator): Promise<number> {
  let visible = 0;
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) visible += 1;
  }
  return visible;
}

export class FlowAdapter {
  constructor(
    private readonly store: FlowStore,
    private readonly browsers: BrowserManager,
    private readonly cookieBridge: CookieBridge,
  ) {}

  async connectAccount(
    accountId?: string,
    label?: string,
    options: {
      browserMode?: "extension" | "attach_cdp";
      cdpUrl?: string;
      chooseGoogleAccount?: boolean;
      waitForBridgeSeconds?: number;
      waitForAccountSelectionSeconds?: number;
    } = {},
  ): Promise<string> {
    const attached = options.browserMode === "attach_cdp";
    const bridgeWaitSeconds = options.waitForBridgeSeconds ?? 15;
    const selectionWaitSeconds = options.waitForAccountSelectionSeconds ?? 300;
    const transferred = attached ? undefined : await this.cookieBridge.waitForSession(bridgeWaitSeconds);
    const id = accountId ?? await this.store.availableAccountId(transferred?.profile || "flow-account");
    const accountAlreadyExisted = (await this.store.listAccounts()).accounts.some((item) => item.id === id);
    const account = await this.store.ensureAccount(id, label ?? transferred?.profile, {
      browserMode: attached ? "attach_cdp" : "extension",
      ...(options.cdpUrl ? { cdpUrl: options.cdpUrl } : {}),
    });
    if (!attached) await this.store.setHeadlessAfterLogin(account.id, false);
    try {
      return await this.browsers.runExclusive(account.id, async () => {
      await this.browsers.reset(account.id);
      const page = transferred
        ? await this.browsers.importCookies(account.id, transferred.cookies)
        : await this.browsers.pageFor(account.id);
      const startUrl = options.chooseGoogleAccount
        // Google rejects labs.google as a direct AccountChooser continuation
        // with HTTP 400. Use the supported Google Account destination, then
        // navigate to Flow after the user selects an existing account.
        ? `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent("https://myaccount.google.com/")}`
        : FLOW_URL;
      await page.goto(startUrl, { waitUntil: "domcontentloaded" });
      await this.store.touchAccount(account.id);
      const deadline = Date.now() + selectionWaitSeconds * 1_000;
      let chooserCompleted = !options.chooseGoogleAccount;
      let access = chooserCompleted
        ? await this.pageAccessState(page)
        : { signedIn: false, workspaceAvailable: false, pageKind: "signed_out" as const };
      let noWorkspaceSince: number | undefined;
      while (!access.workspaceAvailable && Date.now() < deadline) {
        await page.waitForTimeout(1_000);
        if (!chooserCompleted && /^https:\/\/myaccount\.google\.com(?:\/|$)/i.test(page.url())) {
          chooserCompleted = true;
          await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
        }
        access = await this.pageAccessState(page);
        if (chooserCompleted && access.signedIn && !access.workspaceAvailable) {
          noWorkspaceSince ??= Date.now();
          if (Date.now() - noWorkspaceSince >= 5_000) break;
        } else {
          noWorkspaceSince = undefined;
        }
      }
      if (!access.workspaceAvailable && access.signedIn) {
        const message = `Google account '${account.id}' is signed in, but Flow opened its public landing page instead of the generation workspace.`;
        await this.store.markAccountAccessUnavailable(account.id, message);
        if (!attached) await this.browsers.reset(account.id);
        throw new FlowError(
          "flow_access_unavailable",
          message,
          [
            "Restart with flow_begin_account_connection, wait for the user's extension click, then call flow_complete_account_connection for an account that has Flow access.",
            "Do not open, scroll, or automate the landing page with generic browser/computer-use tools.",
          ],
        );
      }
      if (!access.workspaceAvailable && selectionWaitSeconds > 0) {
        const message = `The existing Google session received from Chromium was not accepted by Flow within ${selectionWaitSeconds} seconds.`;
        await this.store.markAccountNeedsReconnect(account.id, message);
        if (!attached) await this.browsers.reset(account.id);
        throw new FlowError(
          "login_required",
          message,
          ["Restart with flow_begin_account_connection and follow its user-confirmed two-step workflow."],
        );
      }
      const currentUrl = page.url();
      if (access.workspaceAvailable) {
        await this.store.markAccountConnected(account.id);
      }
      if (access.workspaceAvailable && !attached) {
        await this.store.setHeadlessAfterLogin(account.id, true);
        await this.browsers.reset(account.id);
      }
      return [
        `${access.workspaceAvailable ? "Connected" : "Opened"} Google Flow account '${account.id}' (${account.label}).`,
        account.browserMode === "attach_cdp"
          ? `Attached to Chromium CDP: ${account.cdpUrl}`
          : `Connected through Flow Login Bridge (${transferred?.cookies.length ?? 0} Google session cookies transferred locally).`,
        `Current URL: ${currentUrl}`,
        access.workspaceAvailable
          ? attached
            ? "The session is signed in and ready. The attached browser remains open."
            : "The session is signed in and ready. The temporary login window was closed; future automation runs invisibly."
          : "The account chooser contains the accounts already signed into the normal browser; no credentials need to be entered.",
      ].join("\n");
      });
    } catch (error) {
      if (!accountAlreadyExisted) await this.store.removeAccountRecord(account.id);
      throw error;
    }
  }

  async inspect(accountId?: string): Promise<UiCapabilities> {
    const account = await this.store.requireAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, false);
      const access = await this.confirmAccessState(page);
      if (access.workspaceAvailable) await this.store.markAccountConnected(account.id, false);
      else if (access.signedIn) {
        await this.store.markAccountAccessUnavailable(account.id, "Flow opened its public landing page instead of the generation workspace.");
      } else {
        await this.store.markAccountNeedsReconnect(account.id, "The saved Flow session is signed out.");
      }
      const body = await page.locator("body").innerText().catch(() => "");
      if (!access.workspaceAvailable) {
        const screenshot = this.store.diagnosticPath(`inspect-${account.id}`);
        await page.screenshot({ path: screenshot, fullPage: false });
        return {
          url: page.url(),
          signedIn: access.signedIn,
          workspaceAvailable: false,
          pageKind: access.pageKind,
          agentInstruction: access.signedIn
            ? "Stop. This Google account does not expose the Flow generation workspace. Restart the begin/complete account connection workflow for another account; never browse or scroll the public Flow page."
            : "Stop. Restart the begin/complete account connection workflow; never use generic browser automation to log in or operate Flow.",
          language: await page.locator("html").getAttribute("lang").then((value) => value || "unknown").catch(() => "unknown"),
          visibleModels: [],
          visibleAspectRatios: [],
          visibleDurations: [],
          availableUpscales: [],
          unavailableUpscales: [],
          upscaleOptions: [],
          pageTextExcerpt: body.slice(0, 2_000),
          screenshot,
        };
      }
      await this.openProject(page);
      const capabilities = await this.readGenerationCapabilities(page);
      const videos = this.mediaLocator(page, "video");
      const upscaleOptions = (await videos.count()) > 0
        ? await this.readVideoDownloadOptions(page, videos.first()).catch(() => [])
        : [];
      await this.dismissOverlays(page);
      const screenshot = this.store.diagnosticPath(`inspect-${account.id}`);
      await page.screenshot({ path: screenshot, fullPage: false });
      return {
        url: page.url(),
        signedIn: true,
        workspaceAvailable: true,
        pageKind: "workspace",
        agentInstruction: "Use only the returned live options with flow_generate_video or flow_generate_image. Do not operate Flow through generic browser/computer-use tools.",
        language: await page.locator("html").getAttribute("lang").then((value) => value || "unknown").catch(() => "unknown"),
        models: { image: capabilities.image.models, video: capabilities.video.models },
        aspectRatiosByMedia: { image: capabilities.image.ratios, video: capabilities.video.ratios },
        outputCountsByMedia: { image: capabilities.image.outputs, video: capabilities.video.outputs },
        durationsByMedia: { image: capabilities.image.durations, video: capabilities.video.durations },
        videoResolutions: capabilities.video.resolutions,
        videoModes: capabilities.video.modes,
        creditEstimateByMedia: { image: capabilities.image.creditEstimate, video: capabilities.video.creditEstimate },
        visibleModels: unique([...capabilities.image.models, ...capabilities.video.models].map((option) => option.label)),
        visibleAspectRatios: unique([...capabilities.image.ratios, ...capabilities.video.ratios]),
        visibleDurations: capabilities.video.durations,
        availableUpscales: upscaleOptions
          .filter((option) => option.kind === "upscale" && option.available)
          .map((option) => option.id),
        unavailableUpscales: upscaleOptions
          .filter((option) => option.kind === "upscale" && !option.available)
          .map((option) => option.id),
        upscaleOptions,
        pageTextExcerpt: body.slice(0, 2_000),
        screenshot,
      };
    });
  }

  async generate(request: GenerationRequest): Promise<FlowJob> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const job = await this.store.createJob({ ...request, accountId: account.id });
      let page: Page | undefined;
      try {
        page = await this.readyPage(account.id, true);
        await this.store.updateJob(job, "configuring", { flowProjectUrl: page.url() });
        await this.openProject(page, request.flowProject);
        const { creditEstimate } = await this.configureGeneration(page, request);
        await this.store.updateJob(job, "configuring", {
          creditConfirmationMode: "direct_generation",
          flowProjectUrl: page.url(),
          ...(creditEstimate ? { creditEstimate } : {}),
        });
        await this.attachReferences(page, request.referenceFiles);
        await this.fillPrompt(page, request.prompt);

        const baselineSnapshots = await this.stableMediaBaseline(page, request.mediaType);
        const baseline = baselineSnapshots.length;
        const baselineMediaKeys = flattenMediaKeys(baselineSnapshots);
        const baselineFailureSignals = await this.failureSignals(page);
        await this.store.updateJob(job, "submitted", {
          baselineMediaCount: baseline,
          baselineMediaKeys,
          baselineFailureSignals,
          flowProjectUrl: page.url(),
        });
        await this.clickGenerate(page, request.mediaType, baseline, baselineFailureSignals);
        await this.store.updateJob(job, "processing");

        const generated = await this.waitForNewMedia(
          page,
          request.mediaType,
          baselineMediaKeys,
          request.outputs,
          Math.min(request.timeoutSeconds, 20),
          baselineFailureSignals,
        );
        if (!generated) return job;
        await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
        return await this.finalizeReadyJob(page, job, Math.min(request.timeoutSeconds, 20));
      } catch (error) {
        await this.recordJobError(job, page, error);
        throw error;
      }
    });
  }

  /** Every job operation that fails after touching the job must leave it in a terminal state. */
  private async recordJobError(job: FlowJob, page: Page | undefined, error: unknown): Promise<void> {
    const screenshot = page ? await this.captureDiagnostic(page, `job-${job.id}`) : undefined;
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof FlowError && ["login_required", "flow_access_unavailable"].includes(error.code) ? "needs_attention" : "failed";
    await this.store.updateJob(job, status, {
      error: message,
      ...(screenshot ? { diagnosticScreenshot: screenshot } : {}),
    });
  }

  /**
   * Runs a job operation under the account lock on a FRESH copy of the job. Reading the job
   * before waiting for the lock would let a parallel poll act on a stale snapshot (upscaling
   * twice, spending credits twice) and then overwrite the newer record.
   */
  private async withLockedJob(jobId: string, operation: (job: FlowJob, setPage: (page: Page) => void) => Promise<FlowJob>): Promise<FlowJob> {
    const { accountId } = await this.store.getJob(jobId);
    return this.browsers.runExclusive(accountId, async () => {
      const job = await this.store.getJob(jobId);
      let page: Page | undefined;
      try {
        return await operation(job, (value) => { page = value; });
      } catch (error) {
        // Precondition and login errors leave the job untouched: the generation may still be
        // running on Flow, and polling again after reconnecting must be able to pick it up. A
        // refused option (e.g. an upscale the asset does not offer) leaves the asset untouched.
        const recoverable = error instanceof FlowError && ["validation_error", "unsupported_option", "login_required", "flow_access_unavailable"].includes(error.code);
        if (!recoverable) await this.recordJobError(job, page, error);
        throw error;
      }
    });
  }

  async refreshJob(jobId: string, timeoutSeconds = 15): Promise<FlowJob> {
    const snapshot = await this.store.getJob(jobId);
    if (TERMINAL_JOB_STATUSES.includes(snapshot.status)) return snapshot;
    return this.withLockedJob(jobId, async (job, setPage) => {
      if (TERMINAL_JOB_STATUSES.includes(job.status)) return job;
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      setPage(page);
      const interruptedFinalize = !job.upscaleSubmitted && ["upscaling", "downloading"].includes(job.status);
      if (job.generatedAssets?.length && (job.status === "ready" || interruptedFinalize)) {
        return await this.finalizeReadyJob(page, job, timeoutSeconds);
      }
      if (job.upscaleSubmitted && job.upscaleBaselineMediaKeys?.length) {
        const upscaled = await this.waitForNewMedia(page, "video", job.upscaleBaselineMediaKeys, 1, timeoutSeconds, job.upscaleBaselineFailureSignals);
        if (upscaled) {
          await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(upscaled) });
          return await this.finalizeReadyJob(page, job, timeoutSeconds);
        }
        return job;
      }
      if (!job.baselineMediaKeys) {
        throw new FlowError("job_asset_identity_missing", "This job predates exact asset tracking and cannot be refreshed safely. Generate it again with the current MCP version.");
      }
      const generated = await this.waitForNewMedia(page, job.mediaType, job.baselineMediaKeys, job.outputs, timeoutSeconds, job.baselineFailureSignals);
      if (generated && ["processing", "submitted"].includes(job.status)) {
        await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
        return await this.finalizeReadyJob(page, job, timeoutSeconds);
      }
      return job;
    });
  }

  async upscaleJob(jobId: string, factor: Exclude<UpscaleFactor, "none">, timeoutSeconds: number): Promise<FlowJob> {
    return this.withLockedJob(jobId, async (job, setPage) => {
      if (job.mediaType !== "video") throw new FlowError("validation_error", "Only video jobs can be upscaled.");
      if (!job.generatedAssets?.length || !["ready", "completed"].includes(job.status)) {
        throw new FlowError("validation_error", `Job ${job.id} is '${job.status}'; only a ready or completed video can be upscaled.`, [
          "Call flow_job_status with this job ID until it is ready or completed.",
        ]);
      }
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      setPage(page);
      // The job only moves to "upscaling" once an offered option was chosen, so a refused
      // factor leaves a completed job usable.
      const ready = await this.upscaleLatest(page, job, factor, timeoutSeconds);
      if (ready && job.status !== "completed") await this.store.updateJob(job, "ready");
      return job;
    });
  }

  async downloadJob(jobId: string): Promise<FlowJob> {
    return this.withLockedJob(jobId, async (job, setPage) => {
      if (!job.generatedAssets?.length) {
        throw new FlowError("validation_error", `Job ${job.id} is '${job.status}' and has no generated assets to download yet.`, [
          "Call flow_job_status with this job ID until it is ready or completed.",
        ]);
      }
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      setPage(page);
      await this.store.updateJob(job, "downloading");
      await this.downloadTracked(page, job);
      return job;
    });
  }

  private async finalizeReadyJob(page: Page, job: FlowJob, timeoutSeconds: number): Promise<FlowJob> {
    if (job.mediaType === "video" && job.upscale !== "none" && !job.chosenUpscale) {
      // upscaleLatest moves the job to "upscaling" only after an offered option was chosen.
      let upscaled: boolean;
      try {
        upscaled = await this.upscaleLatest(page, job, job.upscale, timeoutSeconds);
      } catch (error) {
        // The clip itself is fine: deliver the original and report why the upscale was refused.
        await this.dismissOverlays(page);
        if (!(error instanceof FlowError) || error.code !== "unsupported_option") throw error;
        await this.store.updateJob(job, job.status, { upscaleError: error.message, upscale: "none" });
        upscaled = true;
      }
      if (!upscaled || job.status === "completed") return job;
    }
    if (job.downloadRequested) {
      await this.store.updateJob(job, "downloading");
      await this.downloadTracked(page, job);
    } else {
      await this.store.updateJob(job, "completed");
    }
    return job;
  }

  private async readyPage(accountId: string, requireLogin: boolean, url?: string): Promise<Page> {
    const page = await this.browsers.pageFor(accountId);
    if (!isFlowUrl(page.url())) {
      await page.goto(url || FLOW_URL, { waitUntil: "domcontentloaded" });
    } else if (url && page.url() !== url) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    }
    await page.waitForTimeout(1_000);
    if (requireLogin) {
      const access = await this.confirmAccessState(page, url);
      if (!access.signedIn) {
        await this.store.markAccountNeedsReconnect(accountId, "The saved Flow session is signed out.");
        throw new FlowError(
          "login_required",
          `Google Flow account '${accountId}' is not signed in.`,
          [
            `Call flow_begin_account_connection, tell the user to click Connect Flow in the extension, then call flow_complete_account_connection with accountId '${accountId}'.`,
            "Never substitute generic browser/computer-use automation for the MCP login or generation tools.",
          ],
        );
      }
      if (!access.workspaceAvailable) {
        const message = `Google account '${accountId}' is signed in, but Flow opened its public landing page instead of the generation workspace.`;
        await this.store.markAccountAccessUnavailable(accountId, message);
        throw new FlowError(
          "flow_access_unavailable",
          message,
          [
            "Restart the flow_begin_account_connection and flow_complete_account_connection workflow and select an account that has Flow access.",
            "Do not open, scroll, click, or automate the public Flow page with browser/computer-use tools.",
          ],
        );
      }
      await this.store.markAccountConnected(accountId, false);
    }
    return page;
  }

  private async pageAccessState(page: Page): Promise<PageAccessState> {
    const workspaceAvailable = await this.hasWorkspace(page);
    const signedIn = await this.isSignedIn(page);
    return classifyPageAccess(signedIn, workspaceAvailable);
  }

  /**
   * Google rotates session cookies and Flow can briefly render its public page while loading, so a
   * single signed-out reading is retried on a fresh load before the saved session is given up.
   */
  private async confirmAccessState(page: Page, url?: string): Promise<PageAccessState> {
    const first = await this.waitForAccessState(page, 8_000);
    if (first.workspaceAvailable) return first;
    await page.goto(url || FLOW_URL, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    return this.waitForAccessState(page, 15_000);
  }

  private async waitForAccessState(page: Page, timeoutMs: number): Promise<PageAccessState> {
    const deadline = Date.now() + timeoutMs;
    let state = await this.pageAccessState(page);
    while (!state.workspaceAvailable && Date.now() < deadline) {
      await page.waitForTimeout(500);
      state = await this.pageAccessState(page);
    }
    return state;
  }

  private async hasWorkspace(page: Page): Promise<boolean> {
    if (flowProjectId(page.url())) return true;
    if (!isFlowUrl(page.url())) return false;
    if (await firstVisible([this.promptLocator(page)])) return true;
    if (await this.projectLinks(page).count().catch(() => 0)) return true;
    return Boolean(await firstVisible([this.newProjectControl(page)]));
  }

  /** Project cards on the Flow dashboard, most recently edited first. */
  private projectLinks(page: Page): Locator {
    return page.locator('a[href*="/project/"]');
  }

  private newProjectControl(page: Page): Locator {
    return page.getByRole("button", { name: /new project|nuevo proyecto|novo projeto|nouveau projet|create project/i })
      .or(page.locator("button").filter({ has: page.locator(ICON, { hasText: /^add_2$/ }) }));
  }

  private async isSignedIn(page: Page): Promise<boolean> {
    if (/accounts\.google\.com/i.test(page.url())) return false;
    const signIn = await firstVisible([
      page.getByRole("button", { name: /^sign in$/i }),
      page.getByRole("link", { name: /^sign in$/i }),
    ]);
    if (signIn) return false;
    const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 8_000);
    if (LOGIN_TEXT.test(body)) return false;
    if (await firstVisible([this.promptLocator(page)])) return true;
    const accountControl = await firstVisible([
      page.locator('button[aria-label*="Google Account" i], a[aria-label*="Google Account" i]'),
      page.locator('img[alt*="profile" i], img[alt*="account" i]'),
      page.locator('button img[src*="googleusercontent.com/a/"]'),
    ]);
    return Boolean(accountControl);
  }

  private promptLocator(page: Page): Locator {
    return page.locator([
      'div[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][aria-label]',
      'textarea[placeholder*="prompt" i]',
      'textarea[placeholder*="describe" i]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][data-placeholder*="prompt" i]',
      "textarea",
    ].join(", "));
  }

  private async openProject(page: Page, projectName?: string): Promise<void> {
    // A menu left open by an earlier operation would swallow every click on this page.
    await this.dismissOverlays(page);
    // A project URL (e.g. a job manifest's flowProjectUrl) targets that exact project.
    if (projectName && flowProjectId(projectName)) {
      const target = canonicalFlowProjectUrl(projectName);
      if (canonicalFlowProjectUrl(page.url()) !== target) await page.goto(target, { waitUntil: "domcontentloaded" });
      projectName = undefined;
    }
    const projectWorkspaceUrl = canonicalFlowProjectUrl(page.url());
    if (projectWorkspaceUrl !== page.url()) {
      await page.goto(projectWorkspaceUrl, { waitUntil: "domcontentloaded" });
    }
    if (flowProjectId(page.url())) {
      if (await this.waitForPrompt(page)) {
        await this.ensureStandardMode(page);
        return;
      }
      throw new FlowError("ui_changed", "A Flow project opened, but the prompt editor could not be located.");
    }
    if (page.url() !== FLOW_URL && !isFlowUrl(page.url())) {
      await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
    }

    // The New project button renders before the project grid, so only conclude that the
    // account has no projects after the grid had time to load.
    await this.newProjectControl(page).first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
    await this.projectLinks(page).first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);

    let target: Locator | null = null;
    if (projectName) {
      const card = page.locator(":is(flow-project-card, [role='listitem'], div)")
        .filter({ hasText: literalLabelPattern(projectName) })
        .filter({ has: this.projectLinks(page) })
        .last();
      target = await firstVisible([
        card.locator('a[href*="/project/"]').first(),
        page.getByRole("link", { name: literalLabelPattern(projectName) }),
      ]);
    }
    // Flow lists projects most recently edited first.
    target ??= await firstVisible([this.projectLinks(page).first()]);
    if (target) {
      await target.click();
      if (await this.waitForPrompt(page)) {
        await this.ensureStandardMode(page);
        return;
      }
    }

    const create = await firstVisible([this.newProjectControl(page).first()]);
    if (!create) {
      throw new FlowError(
        "ui_changed",
        "Could not find a Flow project or the New project control.",
        ["Reconnect with flow_begin_account_connection and flow_complete_account_connection, then retry."],
      );
    }
    await create.click();
    if (!(await this.waitForPrompt(page))) {
      throw new FlowError("ui_changed", "A Flow project opened, but the prompt editor could not be located.");
    }
    await this.ensureStandardMode(page);
  }

  /**
   * Flow's Agent mode routes the prompt through an assistant that interprets it. The MCP needs
   * the direct generator, whose settings popover exposes exact media, model, ratio and count.
   * Agent mode is a per-project toggle shown by its tune/Settings control next to the prompt.
   */
  private async ensureStandardMode(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    const agentSettings = page.locator("button").filter({ has: page.locator(ICON, { hasText: /^tune$/ }) });
    if (!(await firstVisible([agentSettings]))) return;
    const agentChip = await firstVisible([page.getByRole("button", { name: /^agent$/i })]);
    if (!agentChip) throw new FlowError("ui_changed", "Flow is in Agent mode, but its Agent toggle could not be found.");
    await agentChip.click();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (!(await firstVisible([agentSettings]))) return;
      await page.waitForTimeout(250);
    }
    throw new FlowError("ui_changed", "Flow stayed in Agent mode after toggling it off.");
  }

  private async waitForPrompt(page: Page, timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await firstVisible([this.promptLocator(page)])) return true;
      await page.waitForTimeout(500);
    }
    return false;
  }

  /**
   * Opens the generator's settings popover ("Settings trigger" next to the prompt): media type,
   * video mode, aspect ratio, model family, resolution, duration and output count are all
   * Material radio groups there, so they are read and selected structurally.
   */
  private async openGenerationSettings(page: Page): Promise<Locator> {
    const pane = page.locator(".cdk-overlay-pane").filter({ has: page.getByRole("radiogroup") }).last();
    if (await pane.isVisible().catch(() => false)) return pane;
    const trigger = await firstVisible([
      page.getByRole("button", { name: /^settings trigger$/i }),
      page.locator("button").filter({ has: page.locator(ICON, { hasText: /^crop_(?:16_9|9_16|square|landscape|portrait)$/ }) }).last(),
    ]);
    if (!trigger) throw new FlowError("ui_changed", "Could not find Flow's generation settings control next to the prompt.");
    await trigger.click();
    await pane.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    if (!(await pane.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", "Flow's generation settings did not open.");
    }
    return pane;
  }

  private async closeGenerationSettings(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(300);
  }

  private async readSettingsGroups(pane: Locator): Promise<SettingsGroup[]> {
    const raw = await pane.getByRole("radiogroup").evaluateAll((groups) => groups.map((group) => {
      const radios = [...group.querySelectorAll('[role="radio"]')].map((radio) => {
        const icons = [...radio.querySelectorAll("mat-icon, i")].map((icon) => (icon.textContent ?? "").trim()).filter(Boolean);
        let label = (radio.textContent ?? "").replace(/\s+/g, " ").trim();
        for (const icon of icons) label = label.replace(icon, " ").replace(/\s+/g, " ").trim();
        return { label, icon: icons[0] ?? "", checked: radio.getAttribute("aria-checked") === "true" };
      });
      const rect = (group as HTMLElement).getBoundingClientRect();
      return { visible: rect.width > 0 && rect.height > 0, radios };
    }));
    return raw.map((group, index) => ({ index, ...group, kind: classifySettingsGroup(group.radios) }));
  }

  private async chooseSetting(pane: Locator, group: SettingsGroup, label: string): Promise<void> {
    const position = group.radios.findIndex((radio) => radio.label.toLowerCase() === label.toLowerCase());
    if (position < 0) throw new Error(`missing ${label}`);
    if (group.radios[position]!.checked) return;
    await pane.getByRole("radiogroup").nth(group.index).getByRole("radio").nth(position).click();
    await pane.page().waitForTimeout(300);
  }

  private async selectMediaType(page: Page, pane: Locator, media: MediaType): Promise<void> {
    const groups = await this.readSettingsGroups(pane);
    const group = groups.find((candidate) => candidate.kind === "media");
    if (!group) throw new FlowError("ui_changed", "Flow's generation settings no longer expose the Image/Video switch.");
    const icon = media === "video" ? "videocam" : "image";
    const radio = group.radios.find((candidate) => candidate.icon === icon);
    if (!radio) throw new FlowError("unsupported_option", `Flow's generation settings do not offer ${media} generation.`);
    await this.chooseSetting(pane, group, radio.label);
    await page.waitForTimeout(400);
  }

  private async readModelOptions(page: Page, pane: Locator): Promise<{ options: CapabilityOption[]; trigger: Locator | null }> {
    const trigger = await firstVisible([
      pane.getByRole("button", { name: /model/i }),
      pane.locator('button[aria-haspopup="menu"]'),
    ]);
    if (!trigger) return { options: [], trigger: null };
    const selectedLabel = cleanCapabilityLabel(await trigger.innerText().catch(() => ""));
    await trigger.click();
    await page.waitForTimeout(400);
    const labels = await visibleText(page.getByRole("menuitem"));
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(300);
    const options = unique(labels.map(cleanCapabilityLabel)).map((label) => ({
      id: normalizeCapabilityId(label),
      label,
      selected: normalizeCapabilityId(label) === normalizeCapabilityId(selectedLabel),
    }));
    return { options, trigger };
  }

  private async readMediaCapabilities(page: Page, pane: Locator): Promise<MediaCapabilities> {
    const groups = (await this.readSettingsGroups(pane)).filter((group) => group.visible);
    const labelsOf = (kind: SettingsGroupKind) => groups.find((group) => group.kind === kind)?.radios.map((radio) => radio.label) ?? [];
    const { options } = await this.readModelOptions(page, pane);
    return {
      models: options,
      ratios: labelsOf("ratio"),
      outputs: labelsOf("outputs").map(parseOutputCount).filter((value): value is number => value !== undefined),
      durations: labelsOf("duration").map(parseDurationSeconds).filter((value): value is number => value !== undefined),
      resolutions: labelsOf("resolution"),
      modes: labelsOf("videoMode"),
      creditEstimate: creditEstimateFrom(await pane.innerText().catch(() => "")),
    };
  }

  /** Reads every option the generator offers for images and videos, then restores the selection. */
  private async readGenerationCapabilities(page: Page): Promise<{ image: MediaCapabilities; video: MediaCapabilities }> {
    const pane = await this.openGenerationSettings(page);
    try {
      const mediaGroup = (await this.readSettingsGroups(pane)).find((group) => group.kind === "media");
      const original: MediaType = mediaGroup?.radios.find((radio) => radio.checked)?.icon === "videocam" ? "video" : "image";
      const result = {} as { image: MediaCapabilities; video: MediaCapabilities };
      for (const media of [original, original === "image" ? "video" : "image"] as MediaType[]) {
        await this.selectMediaType(page, pane, media);
        result[media] = await this.readMediaCapabilities(page, pane);
      }
      await this.selectMediaType(page, pane, original);
      return result;
    } finally {
      await this.closeGenerationSettings(page);
    }
  }

  /**
   * Applies every requested setting exactly. A setting the current UI does not offer fails with
   * unsupported_option before anything is submitted, so no credits are spent on the wrong output.
   */
  private async configureGeneration(page: Page, request: GenerationRequest): Promise<{ creditEstimate?: string | undefined }> {
    const pane = await this.openGenerationSettings(page);
    try {
      const media = request.mediaType;
      await this.selectMediaType(page, pane, media);

      if (request.model && request.model !== "ui-default") {
        const requestedId = normalizeCapabilityId(request.model);
        const { options, trigger } = await this.readModelOptions(page, pane);
        const requested = options.find((option) => option.id === requestedId);
        if (!requested || !trigger) {
          throw new FlowError(
            "unsupported_option",
            `Model '${request.model}' is not offered for ${media} generation.`,
            options.map((option) => `${option.id} (${option.label})`),
          );
        }
        if (!requested.selected) {
          await trigger.click();
          await page.waitForTimeout(400);
          const items = page.getByRole("menuitem");
          const count = await items.count();
          let clicked = false;
          for (let index = 0; index < count && !clicked; index += 1) {
            const item = items.nth(index);
            if (!(await item.isVisible().catch(() => false))) continue;
            if (normalizeCapabilityId(await item.innerText().catch(() => "")) !== requestedId) continue;
            await item.click();
            clicked = true;
          }
          if (!clicked) throw new FlowError("ui_changed", `Flow listed '${requested.label}', but its menu item disappeared.`);
          await page.waitForTimeout(500);
        }
      }

      const requireGroupChoice = async (kind: SettingsGroupKind, label: string, description: string) => {
        const group = (await this.readSettingsGroups(pane)).find((candidate) => candidate.visible && candidate.kind === kind);
        const offered = group?.radios.map((radio) => radio.label) ?? [];
        if (!group || !offered.some((option) => option.toLowerCase() === label.toLowerCase())) {
          throw new FlowError(
            "unsupported_option",
            `The requested ${description} '${label}' is not offered for ${media} generation${offered.length ? ` (offered: ${offered.join(", ")})` : ""}.`,
            ["Call flow_inspect_account to see the live options, or omit this setting to use Flow's default."],
          );
        }
        await this.chooseSetting(pane, group, offered.find((option) => option.toLowerCase() === label.toLowerCase())!);
      };

      if (request.aspectRatio && request.aspectRatio !== "ui-default") {
        await requireGroupChoice("ratio", request.aspectRatio, "aspect ratio");
      }
      if (media === "video" && request.durationSeconds) {
        await requireGroupChoice("duration", `${request.durationSeconds}s`, "duration");
      }
      await requireGroupChoice("outputs", `x${request.outputs}`, "output count");
      return { creditEstimate: creditEstimateFrom(await pane.innerText().catch(() => "")) };
    } finally {
      await this.closeGenerationSettings(page);
    }
  }

  /**
   * The prompt's "+" (Add ingredients) opens Flow's asset picker. "Upload media" adds the file to
   * the project's assets; the new asset must then be selected and confirmed with "Add to prompt",
   * which turns it into an ingredient chip in the prompt box.
   */
  private async attachReferences(page: Page, files: string[]): Promise<void> {
    if (!files.length) return;
    for (const file of files) await access(file);
    const chips = page.locator("flow-base-prompt-box flow-ingredient-chip");
    for (const file of files) {
      const chipsBefore = await chips.count();
      const add = await firstVisible([
        page.getByRole("button", { name: /add ingredients/i }).last(),
        page.locator("flow-base-prompt-box button").filter({ has: page.locator(ICON, { hasText: /^add$/ }) }).first(),
      ]);
      if (!add) throw new FlowError("ui_changed", "Reference files were supplied, but Flow's add-ingredients control could not be found. Nothing was submitted.");
      await add.click();
      const pane = page.locator(".cdk-overlay-pane").filter({ has: page.getByRole("listbox") }).last();
      const upload = pane.locator("button").filter({ has: page.locator(ICON, { hasText: /^upload$/ }) }).first();
      await upload.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
      if (!(await upload.isVisible().catch(() => false))) {
        await this.dismissOverlays(page);
        throw new FlowError("ui_changed", "Flow's asset picker did not offer Upload media. Nothing was submitted.");
      }
      // Uploaded assets are listed by file name, newest first.
      const stem = path.basename(file, path.extname(file)).slice(0, 12);
      const matching = pane.getByRole("option").filter({ hasText: stem });
      const matchesBefore = await matching.count();
      const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
      await upload.click();
      await (await chooser).setFiles(file);
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && await matching.count() <= matchesBefore) await page.waitForTimeout(500);
      if (await matching.count() <= matchesBefore) {
        await this.dismissOverlays(page);
        throw new FlowError("ui_changed", `Flow did not list the uploaded '${path.basename(file)}' in its asset picker. Nothing was submitted.`);
      }
      await matching.first().click();
      const confirm = pane.locator("button").filter({ hasText: /add to prompt/i }).first();
      await confirm.waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
      const readyBy = Date.now() + 60_000;
      while (Date.now() < readyBy && !(await confirm.isEnabled().catch(() => false))) await page.waitForTimeout(500);
      await confirm.click();
      const attachedBy = Date.now() + 20_000;
      while (Date.now() < attachedBy && await chips.count() <= chipsBefore) await page.waitForTimeout(500);
      await this.dismissOverlays(page);
      if (await chips.count() <= chipsBefore) {
        throw new FlowError("ui_changed", `Flow did not show '${path.basename(file)}' as an ingredient after Add to prompt. Nothing was submitted.`);
      }
    }
  }

  private async fillPrompt(page: Page, prompt: string): Promise<void> {
    const editor = await firstVisible([this.promptLocator(page)]);
    if (!editor) throw new FlowError("ui_changed", "Could not locate Flow's prompt editor.");
    const tag = await editor.evaluate((element) => element.tagName.toLowerCase());
    if (tag === "textarea" || tag === "input") await editor.fill(prompt);
    else {
      await editor.click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.insertText(prompt);
    }
  }

  private async clickGenerate(page: Page, mediaType: MediaType, mediaBaseline: number, failureBaseline: number): Promise<void> {
    const agentUi = Boolean(await firstVisible([
      page.locator("button").filter({ has: page.locator(ICON, { hasText: /^tune$/ }) }),
    ]));
    const checkIcons = page.locator(ICON).filter({ hasText: /^check$/ });
    const approvalBaseline = await visibleCount(checkIcons);
    const button = await firstVisible([
      page.getByRole("button", { name: /^start generation$/i }).last(),
      page.locator("button").filter({ has: page.locator(ICON, { hasText: /^arrow_forward$/ }) }).last(),
      page.getByRole("button", { name: /^generate(?: image| video)?$/i }).last(),
      page.getByRole("button", { name: /^(?:crear|generar)$/i }).last(),
      page.getByText(/^generate(?: image| video)?$/i),
    ]);
    if (!button) throw new FlowError("ui_changed", "Could not find Flow's Generate control.");
    if (!(await button.isEnabled().catch(() => true))) {
      throw new FlowError("generation_failed", "Flow's Generate control is disabled after configuring the request.");
    }
    await button.click();
    await page.waitForTimeout(500);
    if (agentUi) {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const checks = await visibleCount(checkIcons);
        const preferredApproval = preferredPersistentApprovalIndex(approvalBaseline, checks);
        if (preferredApproval !== null) {
          const persistentCheck = await lastVisible(checkIcons);
          if (!persistentCheck) continue;
          const approve = persistentCheck.locator("xpath=ancestor::button[1]");
          await approve.click();
          await page.waitForTimeout(500);
          return;
        }
        if (await this.mediaLocator(page, mediaType).count() > mediaBaseline) return;
        if (await this.failureSignals(page) > failureBaseline) {
          throw new FlowError("generation_failed", "Flow reported that generation could not start.");
        }
        await page.waitForTimeout(1_000);
      }
      throw new FlowError("ui_changed", "Flow Agent did not expose a credit confirmation or begin generation within 120 seconds.");
    }
    const dialog = await firstVisible([page.locator('[role="dialog"]')]);
    if (dialog) {
      const confirm = await lastVisible(dialog.locator("button"));
      if (confirm && await confirm.isEnabled().catch(() => false)) {
        const icon = await confirm.locator(ICON).first().innerText().catch(() => "");
        if (!/^close$/i.test(icon.trim())) await confirm.click();
      }
    }
  }

  /** Generated assets are gallery tiles; a video tile shows a poster <img> until hovered. */
  private mediaLocator(page: Page, type: MediaType): Locator {
    return page.locator("flow-grid-tile-container").filter({ has: page.locator(`flow-${type}-tile`) });
  }

  private async mediaSnapshots(page: Page, type: MediaType): Promise<MediaSnapshot[]> {
    return this.mediaLocator(page, type).evaluateAll((tiles) => tiles.map((tile, index) => {
      const keys: string[] = [];
      let sourceUrl: string | undefined;
      const addUrl = (raw: string | null | undefined) => {
        if (!raw || raw.startsWith("data:")) return;
        try {
          sourceUrl ??= new URL(raw, window.location.href).href;
        } catch {
          // Identity fallback below still applies.
        }
        keys.push(`url:${raw}`);
        // Flow's /asb/<token> media URLs take a "=<directives>" suffix (e.g. "=mm,22,15" for the
        // playable variant a hovered tile mounts); the token alone identifies the asset.
        const asset = raw.match(/^(.*\/asb\/[^=?#/]+)(?:=[^?#/]*)?(?:[?#].*)?$/);
        if (asset?.[1]) {
          try {
            keys.push(`asset:${new URL(asset[1], window.location.href).href}`);
          } catch {
            // The exact URL key above remains.
          }
        }
        if (!raw.startsWith("blob:")) {
          try {
            const parsed = new URL(raw, window.location.href);
            const originalParameterCount = [...parsed.searchParams].length;
            for (const name of [...parsed.searchParams.keys()]) {
              if (/^(?:x-goog-|signature$|sig$|expire$|expires$|token$|key-pair-id$)/i.test(name)) {
                parsed.searchParams.delete(name);
              }
            }
            parsed.hash = "";
            parsed.searchParams.sort();
            if (parsed.searchParams.size > 0 || originalParameterCount === 0) {
              keys.push(`url-stable:${parsed.toString()}`);
            }
          } catch {
            // The exact value above remains a usable identity.
          }
        }
      };

      const video = tile.querySelector("video");
      const image = tile.querySelector("img");
      if (video) {
        addUrl(video.currentSrc);
        addUrl(video.getAttribute("src"));
        for (const source of video.querySelectorAll("source")) addUrl(source.src || source.getAttribute("src"));
      }
      if (image) {
        addUrl(image.currentSrc);
        addUrl(image.getAttribute("src"));
      }
      const element: Element = tile;
      for (const attribute of ["data-asset-id", "data-generation-id", "data-media-id"]) {
        for (const holder of [element, ...element.querySelectorAll(`[${attribute}]`)]) {
          const value = holder.getAttribute(attribute);
          if (value) keys.push(`${attribute}:${value}`);
        }
      }

      if (!keys.length) {
        const html = element as HTMLElement;
        html.dataset.flowMcpAssetKey ||= `dom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        keys.push(html.dataset.flowMcpAssetKey);
      }

      // A tile only shows its poster/image once Flow has finished the asset; pending tiles
      // render a progress placeholder without media.
      // A tile still rendering shows a blurred placeholder image plus its progress ("1%").
      const pending = /\b\d{1,3}\s*%/.test(tile.textContent ?? "");
      const ready = !pending && (video && video.readyState >= 1
        ? Number.isFinite(video.duration) && video.duration > 0
        : Boolean(image && image.complete && image.naturalWidth >= 128));
      return { index, keys: [...new Set(keys)], ready, ...(sourceUrl ? { sourceUrl } : {}) };
    }));
  }

  private async stableMediaBaseline(page: Page, type: MediaType): Promise<MediaSnapshot[]> {
    // The prompt renders before the gallery: an empty baseline taken too early would make every
    // existing tile look like this job's output. Only an empty project waits the full 15 s.
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "attached", timeout: 15_000 }).catch(() => undefined);
    const deadline = Date.now() + 3_000;
    let previous = "";
    let stableRounds = 0;
    let snapshots: MediaSnapshot[] = [];
    while (Date.now() < deadline && stableRounds < 2) {
      snapshots = await this.mediaSnapshots(page, type);
      const signature = JSON.stringify(snapshots.map((snapshot) => snapshot.keys).sort());
      stableRounds = signature === previous ? stableRounds + 1 : 0;
      previous = signature;
      if (stableRounds < 2) await page.waitForTimeout(400);
    }
    return snapshots;
  }

  private async waitForNewMedia(
    page: Page,
    type: MediaType,
    baselineKeys: string[],
    expectedCount: number,
    timeoutSeconds: number,
    failureBaseline?: number,
    cancel?: { cancelled: boolean },
  ): Promise<MediaSnapshot[] | null> {
    const deadline = Date.now() + timeoutSeconds * 1_000;
    // Old failed cards ("Generation failed · Try again") stay on the project page, so only a
    // failure message that appeared after this job's baseline counts. Jobs created before the
    // baseline was recorded fall back to the count seen on the first poll.
    const failureFloor = failureBaseline ?? await this.failureSignals(page);
    while (Date.now() < deadline && !cancel?.cancelled) {
      if (await this.failureSignals(page) > failureFloor) {
        throw new FlowError("generation_failed", "Flow reported that the generation failed or requires attention.");
      }
      const media = this.mediaLocator(page, type);
      await media.evaluateAll((elements) => {
        for (const element of elements) {
          if (element instanceof HTMLVideoElement && element.readyState < 1 && (element.networkState === 0 || element.networkState === 3)) {
            element.preload = "metadata";
            element.load();
          }
        }
      }).catch(() => undefined);
      const candidates = selectNewMedia(await this.mediaSnapshots(page, type), baselineKeys);
      const readiness = await Promise.all(candidates.map(async (candidate) => ({
        candidate,
        ready: candidate.ready || await this.isMediaSourceReady(page, candidate, type),
      })));
      const ready = readiness.filter((entry) => entry.ready).map((entry) => entry.candidate);
      if (ready.length >= expectedCount) {
        return ready.slice(0, expectedCount);
      }
      await page.waitForTimeout(2_000);
    }
    return null;
  }

  private async failureSignals(page: Page): Promise<number> {
    return failureSignalCount(await page.locator("body").innerText().catch(() => ""));
  }

  private async isMediaSourceReady(page: Page, candidate: MediaSnapshot, type: MediaType): Promise<boolean> {
    if (!candidate.sourceUrl || candidate.sourceUrl.startsWith("blob:")) return false;
    try {
      const response = await page.context().request.head(candidate.sourceUrl, { timeout: 8_000 });
      const contentType = response.headers()["content-type"]?.toLowerCase() ?? "";
      const ready = response.ok() && contentType.startsWith(`${type}/`);
      await response.dispose();
      return ready;
    } catch {
      return false;
    }
  }

  /** Opens a gallery tile's "More options" menu (the tile's own more_vert button). */
  private async openAssetMenu(page: Page, tile: Locator): Promise<void> {
    await this.dismissOverlays(page);
    if (!(await tile.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", "The generated asset exists, but Flow did not expose a visible asset card.");
    }
    await tile.scrollIntoViewIfNeeded();
    await tile.hover();
    await page.waitForTimeout(400);
    const more = await firstVisible([
      tile.locator("button").filter({ has: page.locator(ICON, { hasText: /^more_vert$/ }) }).last(),
      tile.getByRole("button", { name: /more options|more|menu|options/i }).last(),
    ]);
    if (!more) throw new FlowError("ui_changed", "Could not open the generated asset's context menu.");
    await more.click();
    await page.getByRole("menuitem").first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  }

  /** Short-side resolution of the tile's playable video, which Flow mounts only while hovered. */
  private async tileVideoHeight(page: Page, tile: Locator): Promise<number> {
    await tile.scrollIntoViewIfNeeded().catch(() => undefined);
    await tile.hover().catch(() => undefined);
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      const height = await tile.evaluate((element) => {
        const video = element instanceof HTMLVideoElement ? element : element.querySelector("video");
        if (!video) return 0;
        // load() restarts loading, so request metadata only once per element.
        if (video.readyState < 1 && !video.dataset.flowMcpLoad) {
          video.dataset.flowMcpLoad = "1";
          video.preload = "metadata";
          video.load();
        }
        // "720p"/"1080p" name the short side, so a 9:16 clip at 720x1280 is 720p.
        return video.videoWidth && video.videoHeight ? Math.min(video.videoWidth, video.videoHeight) : 0;
      }).catch(() => 0);
      if (height) return height;
      await page.waitForTimeout(300);
    }
    return 0;
  }

  private async tileVideoSource(page: Page, tile: Locator): Promise<string | undefined> {
    await tile.scrollIntoViewIfNeeded().catch(() => undefined);
    await tile.hover().catch(() => undefined);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      // currentSrc carries the playable variant; the bare src attribute is the poster URL.
      const source = await tile.evaluate((element) => element.querySelector("video")?.currentSrc ?? "").catch(() => "");
      if (source) return source;
      await page.waitForTimeout(300);
    }
    return undefined;
  }

  private async readVideoDownloadOptions(page: Page, media: Locator): Promise<import("./types.js").UpscaleOption[]> {
    const originalHeight = await this.tileVideoHeight(page, media);
    await this.openAssetMenu(page, media);
    const download = await firstVisible([
      page.locator('[role="menuitem"]').filter({ has: page.locator(ICON, { hasText: /^download$/ }) }),
    ]);
    if (download) {
      const before = await visibleCount(page.locator('[role="menuitem"]'));
      if (await download.getAttribute("aria-haspopup")) await download.hover({ force: true });
      else await download.click().catch(() => undefined);
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && await visibleCount(page.locator('[role="menuitem"]')) <= before) {
        await page.waitForTimeout(250);
      }
      if (await visibleCount(page.locator('[role="menuitem"]')) <= before) {
        await download.click().catch(() => undefined);
        await page.waitForTimeout(800);
      }
    }
    const entries: AssetMenuEntry[] = [];
    const items = page.locator('[role="menuitem"], [role="option"]');
    const itemCount = await items.count();
    for (let index = 0; index < itemCount; index += 1) {
      const item = items.nth(index);
      if (!await item.isVisible().catch(() => false)) continue;
      const text = await item.innerText().catch(() => "");
      if (!text.trim()) continue;
      const disabled = await item.evaluate((element) =>
        element.getAttribute("aria-disabled") === "true"
          || element.hasAttribute("data-disabled")
          || (element instanceof HTMLButtonElement && element.disabled),
      ).catch(() => false);
      entries.push({ text, disabled });
    }
    return extractUpscaleOptions(entries, originalHeight || undefined);
  }

  private async findVisibleMenuOption(page: Page, id: string): Promise<Locator | null> {
    const items = page.locator('[role="menuitem"], [role="option"]');
    const itemCount = await items.count();
    for (let index = 0; index < itemCount; index += 1) {
      const item = items.nth(index);
      if (!await item.isVisible().catch(() => false)) continue;
      if (normalizeUpscaleId(await item.innerText().catch(() => "")) === normalizeUpscaleId(id)) return item;
    }
    return null;
  }

  private async upscaleLatest(
    page: Page,
    job: FlowJob,
    requested: Exclude<UpscaleFactor, "none">,
    timeoutSeconds: number,
  ): Promise<boolean> {
    const media = this.mediaLocator(page, "video");
    const tracked = await this.trackedSnapshots(page, job);
    const before = await this.mediaSnapshots(page, "video");
    const targetSnapshot = tracked.at(-1);
    if (!targetSnapshot) throw new FlowError("unsupported_option", "No generated video is visible to upscale.");
    const target = media.nth(targetSnapshot.index);
    const discovered = await this.readVideoDownloadOptions(page, target);
    const options = discovered
      .filter((option) => option.kind === "upscale" && option.available)
      .map((option) => option.id);

    let chosen: string;
    try {
      chosen = chooseUpscaleOption(options, requested);
    } catch (error) {
      await this.dismissOverlays(page);
      throw error;
    }
    const failureBaseline = await this.failureSignals(page);
    await this.store.updateJob(job, "upscaling", {
      upscale: requested,
      upscaleBaselineFailureSignals: failureBaseline,
      availableUpscales: options,
      chosenUpscale: chosen,
      upscaleSubmitted: true,
      upscaleBaselineMediaKeys: flattenMediaKeys(before),
    });
    const choice = await this.findVisibleMenuOption(page, chosen);
    if (!choice) throw new FlowError("ui_changed", `Flow offered '${chosen}', but its control disappeared before selection.`);
    const downloadWait = page.waitForEvent("download", { timeout: timeoutSeconds * 1_000 })
      .then((download) => ({ kind: "download" as const, download }))
      .catch(() => ({ kind: "download_timeout" as const }));
    // Stopped as soon as the race settles: otherwise it keeps polling the shared page for up to
    // timeoutSeconds after the account lock has been released to the next operation.
    const cancelMediaWait = { cancelled: false };
    const mediaWait = this.waitForNewMedia(page, "video", flattenMediaKeys(before), 1, timeoutSeconds, failureBaseline, cancelMediaWait)
      .then((generated) => ({ kind: "media" as const, generated }))
      .catch((error: unknown) => ({ kind: "media_error" as const, error }));
    await choice.click();
    const result = await Promise.race([downloadWait, mediaWait]);
    if (result.kind === "download") {
      cancelMediaWait.cancelled = true;
      await mediaWait;
      await this.saveCapturedDownload(job, result.download, chosen);
      return true;
    }
    const mediaResult = result.kind === "download_timeout" ? await mediaWait : result;
    if (mediaResult.kind === "media_error") throw mediaResult.error;
    const generated = mediaResult.generated;
    if (!generated) {
      await this.store.updateJob(job, "processing");
      return false;
    }
    await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
    return true;
  }

  /** The job's tracked tiles, waiting for a freshly opened project gallery to load them. */
  private async trackedSnapshots(page: Page, job: FlowJob): Promise<MediaSnapshot[]> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        return this.resolveTrackedMedia(await this.mediaSnapshots(page, job.mediaType), job);
      } catch (error) {
        if (!(error instanceof FlowError) || error.code !== "generated_asset_not_found" || Date.now() > deadline) throw error;
        await page.waitForTimeout(1_000);
      }
    }
  }

  private resolveTrackedMedia(snapshots: MediaSnapshot[], job: FlowJob): MediaSnapshot[] {
    if (!job.generatedAssets?.length) {
      throw new FlowError(
        "job_asset_identity_missing",
        "This job has no exact generated-asset identity. Refusing to guess from gallery order; generate it again with the current MCP version.",
      );
    }
    const resolved = resolveMediaIdentities(snapshots, job.generatedAssets);
    if (!resolved) {
      throw new FlowError(
        "generated_asset_not_found",
        "Flow no longer exposes a unique match for this job's generated asset. Refusing to download a different gallery item.",
      );
    }
    return resolved;
  }

  private async downloadTracked(page: Page, job: FlowJob): Promise<void> {
    await mkdir(job.outputDirectory, { recursive: true });
    const tracked = await this.trackedSnapshots(page, job);
    const assetCount = tracked.length;
    const downloaded: string[] = [];

    for (let offset = 0; offset < assetCount; offset += 1) {
      const targetSnapshot = tracked[offset]!;
      // A video tile's poster URL serves a JPEG; the playable MP4 URL only exists on the
      // <video> Flow mounts while the tile is hovered.
      const sourceUrl = job.mediaType === "video"
        ? await this.tileVideoSource(page, this.mediaLocator(page, "video").nth(targetSnapshot.index))
        : targetSnapshot.sourceUrl;
      if (!sourceUrl) {
        throw new FlowError("download_failed", "The tracked Flow asset has no downloadable source URL.");
      }
      let response: APIResponse | undefined;
      try {
        let contentType: string;
        let body: Buffer;
        if (sourceUrl.startsWith("blob:")) {
          const captured = await page.evaluate(async (url) => {
            const result = await fetch(url);
            if (!result.ok) throw new Error(`HTTP ${result.status}`);
            const bytes = new Uint8Array(await result.arrayBuffer());
            let binary = "";
            for (let index = 0; index < bytes.length; index += 32_768) {
              binary += String.fromCharCode(...bytes.subarray(index, index + 32_768));
            }
            return { base64: btoa(binary), contentType: result.headers.get("content-type") ?? "" };
          }, sourceUrl);
          contentType = captured.contentType.toLowerCase();
          body = Buffer.from(captured.base64, "base64");
        } else {
          response = await page.context().request.get(sourceUrl, { timeout: 120_000 });
          contentType = response.headers()["content-type"]?.toLowerCase() ?? "";
          if (!response.ok()) {
            throw new FlowError("download_failed", `Flow returned HTTP ${response.status()} for the tracked asset.`);
          }
          body = await response.body();
        }
        if (!contentType.startsWith(`${job.mediaType}/`)) {
          throw new FlowError("download_failed", `Flow returned ${contentType || "an unknown content type"} for the tracked asset.`);
        }
        const extension = mediaExtension(contentType, job.mediaType);
        const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
        const suffix = assetCount > 1 ? `-${offset + 1}` : "";
        const destination = path.join(job.outputDirectory, `${stem}-${job.id.slice(0, 8)}${suffix}${extension}`);
        await writeFile(destination, body);
        downloaded.push(destination);
      } catch (error) {
        if (error instanceof FlowError) throw error;
        throw new FlowError("download_failed", `Could not download the tracked Flow asset: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await response?.dispose().catch(() => undefined);
      }
    }

    const probes = await Promise.all(downloaded.map((file) => probeMedia(file)));
    const completed = await this.store.updateJob(job, "completed", {
      downloadedFiles: downloaded,
      mediaProbe: probes,
    });
    await this.writeManifest(completed);
  }

  private async saveCapturedDownload(job: FlowJob, download: Download, suffix: string): Promise<void> {
    await mkdir(job.outputDirectory, { recursive: true });
    const suggested = download.suggestedFilename();
    const extension = path.extname(suggested) || ".mp4";
    const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
    const normalizedSuffix = safeFileStem(normalizeUpscaleId(suffix));
    const destination = path.join(
      job.outputDirectory,
      `${stem}-${job.id.slice(0, 8)}-${normalizedSuffix}${extension}`,
    );
    await download.saveAs(destination);
    const probe = await probeMedia(destination);
    const completed = await this.store.updateJob(job, "completed", {
      downloadedFiles: [...(job.downloadedFiles ?? []), destination],
      mediaProbe: [...(job.mediaProbe ?? []), probe],
    });
    await this.writeManifest(completed);
  }

  private async writeManifest(job: FlowJob): Promise<void> {
    if (!job.downloadedFiles?.length) return;
    const first = job.downloadedFiles[0]!;
    const manifest = `${first.slice(0, first.length - path.extname(first).length)}.flow.json`;
    await writeFile(manifest, `${JSON.stringify(job, null, 2)}\n`, "utf8");
  }

  private async captureDiagnostic(page: Page, prefix: string): Promise<string | undefined> {
    try {
      const file = this.store.diagnosticPath(prefix);
      await page.screenshot({ path: file, fullPage: false });
      return file;
    } catch {
      return undefined;
    }
  }

  /**
   * Flow's "New character" page (project sidebar → Characters) generates a reusable character
   * from a description, optional uploaded references and a model family. Submitting spends credits.
   */
  async createCharacter(request: CreateCharacterRequest): Promise<CharacterResult> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    const referenceImages = request.referenceImages ?? [];
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.gotoSection(page, "newCharacter");
      const base = {
        characterName: request.name,
        description: request.description,
        referenceImagesCount: referenceImages.length,
      };

      const describeField = () => firstVisible([
        page.getByRole("textbox", { name: /describe|descri|décri/i }),
        page.locator('div[role="textbox"]'),
      ]);
      let field = await describeField();
      if (!field) {
        const opener = await firstVisible([
          page.getByRole("button", { name: /new character|create character|novo personagem|criar personagem|nuevo personaje|nouveau personnage/i }),
          page.getByRole("link", { name: /new character|create character|novo personagem|nuevo personaje/i }),
        ]);
        if (opener) {
          await opener.click();
          await page.waitForTimeout(1_500);
          field = await describeField();
        }
      }
      if (!field) {
        return {
          ...base,
          status: "ui_discovered",
          message: "The Characters page opened, but no character description field was found. Nothing was submitted and no credits were spent.",
          elements: await this.detectInteractiveElements(page),
          screenshot: await this.captureDiagnostic(page, "character-ui"),
        };
      }

      // Validate everything that could fail before typing or uploading anything.
      const appliedSettings: string[] = [];
      if (request.model) {
        const trigger = await firstVisible([page.getByRole("button", { name: /select model|model family|model/i })]);
        if (!trigger) {
          throw new FlowError("unsupported_option", "The New character page does not offer a model choice. Omit model to use Flow's default.");
        }
        await trigger.click();
        await page.waitForTimeout(400);
        const requestedId = normalizeCapabilityId(request.model);
        const items = page.getByRole("menuitem");
        const offered: string[] = [];
        let choice: Locator | null = null;
        for (let index = 0; index < await items.count(); index += 1) {
          const item = items.nth(index);
          if (!(await item.isVisible().catch(() => false))) continue;
          const label = cleanCapabilityLabel(await item.innerText().catch(() => ""));
          offered.push(label);
          if (normalizeCapabilityId(label) === requestedId) choice ??= item;
        }
        if (!choice) {
          await page.keyboard.press("Escape").catch(() => undefined);
          throw new FlowError("unsupported_option", `Model '${request.model}' is not offered for characters.`, offered);
        }
        await choice.click();
        await page.waitForTimeout(300);
        appliedSettings.push(`model=${request.model}`);
      }

      if (referenceImages.length > 1) {
        throw new FlowError(
          "unsupported_option",
          "Flow builds a character from one uploaded photo. Pass a single reference image. Nothing was submitted.",
        );
      }
      if (referenceImages.length) {
        // Upload creates the character straight from the photo; the description becomes its
        // Character info, which Flow's agent uses when the character appears in scenes.
        const upload = await firstVisible([page.getByRole("button", { name: /^upload$/i })]);
        if (!upload) throw new FlowError("ui_changed", "The New character page no longer exposes its Upload control. Nothing was submitted.");
        const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
        await upload.click();
        await (await chooser).setFiles(referenceImages[0]!);
        appliedSettings.push("referenceImages=1");
      } else {
        const prompt = request.name ? `${request.name}: ${request.description}` : request.description;
        await field.click();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText(prompt);

        const submit = await firstVisible([
          page.getByRole("button", { name: /^start generation$/i }).last(),
          page.locator("button").filter({ has: page.locator(ICON, { hasText: /^arrow_forward$/ }) }).last(),
        ]);
        if (!submit || !(await submit.isEnabled().catch(() => false))) {
          return {
            ...base,
            status: "ui_discovered",
            appliedSettings,
            message: "The character was described, but Flow's generate control was missing or disabled. Nothing was submitted.",
            elements: await this.detectInteractiveElements(page),
            screenshot: await this.captureDiagnostic(page, "character-form"),
          };
        }
        await submit.click();
      }

      // Submitting opens the character's editor (/character/<id>) while its portrait renders.
      const editorDeadline = Date.now() + 45_000;
      while (Date.now() < editorDeadline && !/\/character\/[^/?#]+/.test(page.url())) await page.waitForTimeout(500);
      const characterId = page.url().match(/\/character\/([^/?#]+)/)?.[1];
      if (!characterId) {
        return {
          ...base,
          status: "submitted",
          appliedSettings,
          message: "Flow accepted the character prompt (this spends credits) but did not open its editor. Call flow_list_characters to confirm it was saved.",
          screenshot: await this.captureDiagnostic(page, "character-submitted"),
        };
      }
      if (request.name) {
        const nameInput = page.getByRole("textbox", { name: /character name/i }).or(page.locator('input[aria-label="Character name"]')).first();
        if (!(await nameInput.isEditable().catch(() => false))) {
          await page.getByRole("button", { name: /edit name/i }).first().click().catch(() => undefined);
        }
        await nameInput.fill(request.name);
        await nameInput.press("Enter").catch(() => undefined);
        appliedSettings.push(`name=${request.name}`);
      }
      if (referenceImages.length) {
        const info = page.getByRole("textbox", { name: /character personality/i }).or(page.locator("textarea")).first();
        if (await info.isVisible().catch(() => false)) {
          await info.fill(request.description);
          appliedSettings.push("characterInfo=description");
        }
      }
      // The portrait is ready once its own download control appears.
      const portraitReady = await page.getByRole("button", { name: /download image/i }).first()
        .waitFor({ state: "visible", timeout: 180_000 }).then(() => true).catch(() => false);
      const done = await firstVisible([page.getByRole("button", { name: /^done$/i })]);
      if (done) await done.click();
      await page.waitForTimeout(2_000);
      return {
        ...base,
        status: portraitReady && done ? "created" : "submitted",
        characterId,
        appliedSettings,
        message: portraitReady && done
          ? "The character was generated and saved in the project's Characters (credits were spent)."
          : "Flow is still rendering the character's portrait (credits were spent). Call flow_list_characters later to confirm it.",
        screenshot: await this.captureDiagnostic(page, `character-${safeFileStem(request.name || "created")}`),
      };
    });
  }

  async listCharacters(accountId?: string): Promise<CharacterListResult> {
    const account = await this.store.requireConnectedAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.gotoSection(page, "characters");
      const tiles = page.locator("flow-grid-tile-container").filter({ has: page.locator("flow-character-tile") });
      await tiles.first().waitFor({ state: "attached", timeout: 8_000 }).catch(() => undefined);
      const raw = await tiles.evaluateAll((elements) => elements.map((tile) => ({
        name: tile.querySelector(".character-tile-name")?.textContent ?? tile.getAttribute("aria-label") ?? "",
      })));
      const characters: CharacterItem[] = dedupeBy(
        raw.map((card) => ({ name: normalizeText(card.name, 80) })).filter((card) => card.name.length > 0),
        (card) => card.name,
      );
      return {
        url: page.url(),
        characters,
        screenshot: await this.captureDiagnostic(page, "list-characters"),
      };
    });
  }

  /**
   * Scenes are timelines assembled from video clips: a clip's menu → Add to scene → New scene
   * creates one, and the same submenu then lists existing scenes to append more clips.
   */
  async createScene(request: CreateSceneRequest): Promise<SceneResult> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    const jobs = await Promise.all(request.videoJobIds.map((id) => this.store.getJob(id)));
    for (const job of jobs) {
      if (job.accountId !== account.id) throw new FlowError("validation_error", `Job ${job.id} belongs to account '${job.accountId}', not '${account.id}'.`);
      if (job.mediaType !== "video") throw new FlowError("validation_error", `Job ${job.id} is an image job; scenes are assembled from videos.`);
      if (!job.generatedAssets?.length || !["ready", "completed"].includes(job.status)) {
        throw new FlowError("validation_error", `Job ${job.id} is '${job.status}'; only ready or completed videos can be added to a scene.`);
      }
    }
    const projects = unique(jobs.map((job) => canonicalFlowProjectUrl(job.flowProjectUrl ?? "")));
    if (projects.length !== 1 || !flowProjectId(projects[0]!)) {
      throw new FlowError("validation_error", "All videos of a scene must come from the same Flow project.", projects);
    }
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true, projects[0]);
      await this.openProject(page);
      const sceneTiles = page.locator("flow-grid-tile-container").filter({ has: page.locator("flow-scene-tile") });
      const sceneNames = async () => (await sceneTiles.evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("aria-label") ?? ""))).filter(Boolean);
      const before = new Set(await sceneNames());

      let sceneName = "";
      let added = 0;
      for (const job of jobs) {
        const [snapshot] = await this.trackedSnapshots(page, job);
        const tile = this.mediaLocator(page, "video").nth(snapshot!.index);
        await this.openAssetMenu(page, tile);
        const addToScene = await firstVisible([page.getByRole("menuitem").filter({ has: page.locator(ICON, { hasText: /^play_movies$/ }) })]);
        if (!addToScene) throw new FlowError("ui_changed", "The clip's menu no longer offers Add to scene.");
        await addToScene.hover({ force: true });
        await page.waitForTimeout(800);
        const target = sceneName
          ? page.getByRole("menuitem").filter({ hasText: new RegExp(`^\\s*${escapeRegex(sceneName)}\\s*$`) })
          : page.getByRole("menuitem").filter({ has: page.locator(ICON, { hasText: /^add$/ }) });
        const choice = await firstVisible([target.last()]);
        if (!choice) {
          await this.dismissOverlays(page);
          throw new FlowError("ui_changed", sceneName ? `Flow did not list the scene '${sceneName}' under Add to scene.` : "Flow did not offer New scene under Add to scene.");
        }
        await choice.click();
        added += 1;
        await this.dismissOverlays(page);
        if (!sceneName) {
          const deadline = Date.now() + 20_000;
          while (Date.now() < deadline && !sceneName) {
            // A new scene tile is first labelled with a placeholder such as "Creating...".
            sceneName = (await sceneNames()).find((name) => !before.has(name) && !/(?:\.\.\.|…)\s*$/.test(name)) ?? "";
            if (!sceneName) await page.waitForTimeout(500);
          }
          if (!sceneName) throw new FlowError("ui_changed", "Flow did not show the new scene in the project gallery.");
        }
        await page.waitForTimeout(1_000);
      }

      let message = `Scene '${sceneName}' was created with ${added} clip(s).`;
      if (request.name && request.name !== sceneName) {
        const renamed = await this.renameTile(page, page.locator(`flow-grid-tile-container[aria-label="${sceneName.replace(/"/g, '\\"')}"]`).first(), request.name);
        if (renamed) {
          message += ` It was renamed to '${request.name}'.`;
          sceneName = request.name;
        }
        else message += ` Renaming it to '${request.name}' was not possible in the current UI.`;
      }
      return {
        status: "created",
        sceneName,
        clipsAdded: added,
        projectUrl: projects[0]!,
        message,
        screenshot: await this.captureDiagnostic(page, "scene-created"),
      };
    });
  }

  /** Closes Material menus; their transparent backdrop swallows Escape and blocks other clicks. */
  private async dismissOverlays(page: Page): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const backdrop = page.locator(".cdk-overlay-backdrop-showing").last();
      if (!(await backdrop.isVisible().catch(() => false))) return;
      await backdrop.click({ force: true }).catch(() => undefined);
      await page.waitForTimeout(250);
    }
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  private async renameTile(page: Page, tile: Locator, name: string): Promise<boolean> {
    try {
      await this.openAssetMenu(page, tile);
      const rename = await firstVisible([page.getByRole("menuitem").filter({ has: page.locator(ICON, { hasText: /^edit$/ }) })]);
      if (!rename) {
        await this.dismissOverlays(page);
        return false;
      }
      await rename.click();
      await page.waitForTimeout(500);
      const input = await firstVisible([page.locator('input.editing, input:focus, [role="dialog"] input').first()]);
      if (!input) return false;
      await input.fill(name);
      await input.press("Enter");
      await page.waitForTimeout(1_000);
      const confirm = await firstVisible([page.getByRole("dialog").getByRole("button", { name: /^(?:rename|save|ok|done)$/i })]);
      if (confirm) await confirm.click();
      await page.waitForTimeout(1_000);
      return Boolean(await firstVisible([page.locator(`flow-grid-tile-container[aria-label="${name.replace(/"/g, '\\"')}"]`)]));
    } catch {
      await this.dismissOverlays(page);
      return false;
    }
  }

  /**
   * Grid Architect is a Flow Tools applet (Templates → Grid Architect) rendered in a sandboxed
   * iframe. Opening the template creates a "Remix of Grid Architect" in My Tools, so an existing
   * copy is reused. Every requested setting is applied before GENERATE, which spends credits.
   */
  async runGridArchitect(request: GridArchitectRequest): Promise<GridArchitectResult> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.gotoSection(page, "gridArchitect");
      const base = {
        themePrompt: request.themePrompt,
        engine: request.engine,
        ratio: request.ratio,
        visualLogic: request.visualLogic,
        shotCount: request.shotCount,
      };
      const app = await this.openGridArchitect(page);
      if (!app) {
        return {
          ...base,
          appliedSettings: [],
          status: "ui_discovered",
          message: "Flow Tools opened, but the Grid Architect applet could not be found or did not load. Nothing was submitted.",
          elements: await this.detectInteractiveElements(page),
          screenshot: await this.captureDiagnostic(page, "grid-architect-ui"),
        };
      }

      const appliedSettings: string[] = [];
      const dropdowns: Array<[string, string | undefined, string]> = [
        ["ENGINE", request.engine, "engine"],
        ["FORMAT RATIO", request.ratio, "ratio"],
        ["VISUAL LOGIC", request.visualLogic, "visualLogic"],
      ];
      for (const [label, value, key] of dropdowns) {
        if (!value) continue;
        await this.chooseGridDropdown(page, app, label, value);
        appliedSettings.push(`${key}=${value}`);
      }
      if (request.shotCount !== undefined) {
        const layouts = await app.locator("button").evaluateAll((buttons) => buttons.map((button) => {
          const svg = button.querySelector(":scope > svg");
          if (!svg || (button.textContent ?? "").trim()) return 0;
          const shapes = [...svg.children];
          const rects = shapes.filter((shape) => shape.tagName.toLowerCase() === "rect");
          const square = rects.length > 0 && rects.length === shapes.length
            && rects.every((rect) => rect.getAttribute("width") === rect.getAttribute("height"));
          return square ? rects.length : 0;
        }));
        const index = layouts.indexOf(request.shotCount);
        if (index < 0) {
          throw new FlowError(
            "unsupported_option",
            `Grid Architect does not offer a ${request.shotCount}-shot grid (offered: ${layouts.filter(Boolean).join(", ") || "none"}). Nothing was submitted.`,
          );
        }
        await app.locator("button").nth(index).click();
        await page.waitForTimeout(400);
        appliedSettings.push(`shotCount=${request.shotCount}`);
      }

      const unified = await firstVisible([app.locator("button").filter({ hasText: /unified theme/i })]);
      if (unified) await unified.click();
      if (request.referenceFiles?.length) {
        for (const file of request.referenceFiles) await this.attachGridReference(page, app, file);
        appliedSettings.push(`referenceFiles=${request.referenceFiles.length}`);
      }
      const prompt = await firstVisible([app.locator("textarea")]);
      if (!prompt) throw new FlowError("ui_changed", "Could not locate Grid Architect's theme prompt. Nothing was submitted.");
      await prompt.fill(request.themePrompt);

      const generate = await firstVisible([app.locator("button").filter({ hasText: /^\s*generate\s*$/i })]);
      if (!generate || !(await generate.isEnabled().catch(() => false))) {
        return {
          ...base,
          appliedSettings,
          status: "ui_discovered",
          message: "Grid Architect was configured, but its GENERATE button was missing or disabled. Nothing was submitted and no credits were spent.",
          elements: await this.detectInteractiveElements(page),
          screenshot: await this.captureDiagnostic(page, "grid-architect-ui"),
        };
      }
      await generate.click();
      // The applet orchestrates the master generation and the frame split in this page, so the
      // browser must stay open until it finishes; closing it early abandons the grid.
      const finished = await this.waitForGridArchitect(page, app, generate, (request.timeoutSeconds ?? 300) * 1_000);
      const frames = await app.locator("img").evaluateAll((images) => images.filter((image) => {
        const element = image as HTMLImageElement;
        return element.naturalWidth >= 256 && element.getBoundingClientRect().width > 80;
      }).length).catch(() => 0);
      let downloadedFile: string | undefined;
      if (finished && request.outputDirectory) {
        const button = await firstVisible([app.locator("button").filter({ hasText: /download full grid/i })]);
        if (button) {
          await mkdir(request.outputDirectory, { recursive: true });
          const download = page.waitForEvent("download", { timeout: 60_000 }).catch(() => null);
          await button.click();
          const captured = await download;
          if (captured) {
            const extension = path.extname(captured.suggestedFilename()) || ".png";
            downloadedFile = path.join(request.outputDirectory, `${safeFileStem(request.fileName || "grid-architect")}-${Date.now().toString(36)}${extension}`);
            await captured.saveAs(downloadedFile);
          }
        }
      }
      return {
        ...base,
        appliedSettings,
        status: finished ? "completed" : "submitted",
        framesGenerated: frames,
        ...(downloadedFile ? { downloadedFile } : {}),
        message: finished
          ? `Grid Architect finished (credits were spent): ${frames} frame image(s) are shown in the applet.`
          : "Grid Architect is still generating (credits were spent). Its result stays in the applet's history.",
        screenshot: await this.captureDiagnostic(page, "grid-architect"),
      };
    });
  }

  private async openGridArchitect(page: Page): Promise<Frame | null> {
    const tabs = page.getByRole("radiogroup").first().getByRole("radio");
    const openCard = async (pattern: RegExp): Promise<boolean> => {
      const name = await firstVisible([page.locator(".applet-name").filter({ hasText: pattern }).first()]);
      if (!name) return false;
      await name.scrollIntoViewIfNeeded();
      await name.click();
      return true;
    };
    await page.waitForTimeout(1_500);
    // My Tools first: reuse an existing (remixed) copy instead of creating another one.
    if (await tabs.count() >= 3) await tabs.nth(0).click();
    await page.waitForTimeout(1_500);
    let opened = await openCard(/grid architect/i);
    if (!opened) {
      if (await tabs.count() >= 3) await tabs.nth(2).click();
      await page.waitForTimeout(2_000);
      opened = await openCard(/^\s*grid architect\s*$/i);
    }
    if (!opened) return null;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const start = frame.getByText(/^\s*start architecting\s*$/i);
        if (await start.isVisible().catch(() => false)) {
          await start.click();
          await page.waitForTimeout(1_500);
        }
        if (await frame.getByText(/^\s*configuration\s*$/i).isVisible().catch(() => false)) return frame;
      }
      await page.waitForTimeout(1_000);
    }
    return null;
  }

  /**
   * GLOBAL REFERENCES is a dashed "+" tile in the applet. It opens either the OS file chooser or
   * Flow's asset picker (Upload media → Add to prompt); either way a thumbnail appears in the section.
   */
  private async attachGridReference(page: Page, app: Frame, file: string): Promise<void> {
    await access(file);
    const label = app.getByText(/global references/i).first();
    if (!(await label.isVisible().catch(() => false))) {
      throw new FlowError("unsupported_option", "Grid Architect no longer exposes GLOBAL REFERENCES. Nothing was submitted.");
    }
    const section = label.locator("xpath=ancestor::*[.//button][1]");
    const thumbnails = () => section.locator("img").count().catch(() => 0);
    const before = await thumbnails();
    const add = label.locator("xpath=following::button[1]");
    await add.scrollIntoViewIfNeeded().catch(() => undefined);
    const chooser = page.waitForEvent("filechooser", { timeout: 6_000 }).catch(() => null);
    await add.click();
    const directChooser = await chooser;
    if (directChooser) {
      await directChooser.setFiles(file);
    } else {
      const pane = page.locator(".cdk-overlay-pane").filter({ has: page.getByRole("listbox") }).last();
      const upload = pane.locator("button").filter({ has: page.locator(ICON, { hasText: /^upload$/ }) }).first();
      if (!(await upload.isVisible().catch(() => false))) {
        await this.dismissOverlays(page);
        throw new FlowError("ui_changed", "Grid Architect's reference control opened neither a file chooser nor Flow's asset picker. Nothing was submitted.");
      }
      const stem = path.basename(file, path.extname(file)).slice(0, 12);
      const matching = pane.getByRole("option").filter({ hasText: stem });
      const matchesBefore = await matching.count();
      const pickerChooser = page.waitForEvent("filechooser", { timeout: 10_000 });
      await upload.click();
      await (await pickerChooser).setFiles(file);
      const listedBy = Date.now() + 90_000;
      while (Date.now() < listedBy && await matching.count() <= matchesBefore) await page.waitForTimeout(500);
      await matching.first().click();
      const confirm = pane.locator("button").filter({ hasText: /add|insert|select|use/i }).last();
      const readyBy = Date.now() + 60_000;
      while (Date.now() < readyBy && !(await confirm.isEnabled().catch(() => false))) await page.waitForTimeout(500);
      await confirm.click();
    }
    const attachedBy = Date.now() + 60_000;
    while (Date.now() < attachedBy && await thumbnails() <= before) await page.waitForTimeout(500);
    await this.dismissOverlays(page);
    if (await thumbnails() <= before) {
      throw new FlowError("ui_changed", `Grid Architect did not show '${path.basename(file)}' as a global reference. Nothing was submitted.`);
    }
  }

  private async waitForGridArchitect(page: Page, app: Frame, generate: Locator, timeoutMs: number): Promise<boolean> {
    await page.waitForTimeout(3_000);
    const deadline = Date.now() + timeoutMs;
    let idleRounds = 0;
    while (Date.now() < deadline) {
      const busy = await app.evaluate(() => /\b\d{1,3}%/.test(document.body.innerText)).catch(() => true);
      const enabled = await generate.isEnabled().catch(() => false);
      idleRounds = !busy && enabled ? idleRounds + 1 : 0;
      if (idleRounds >= 3) return true;
      await page.waitForTimeout(2_000);
    }
    return false;
  }

  private async chooseGridDropdown(page: Page, app: Frame, label: string, value: string): Promise<void> {
    const control = app.locator("button").filter({ hasText: new RegExp(`^\\s*${escapeRegex(label)}`, "i") }).first();
    if (!(await control.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", `Grid Architect no longer exposes its ${label} setting. Nothing was submitted.`);
    }
    const currentValue = async () => (await control.innerText().catch(() => "")).replace(new RegExp(escapeRegex(label), "i"), "").trim();
    if ((await currentValue()).toLowerCase() === value.trim().toLowerCase()) return;
    const visibleLeaves = () => app.evaluate(() => [...document.querySelectorAll("body *")]
      .filter((element) => element.children.length === 0 && (element as HTMLElement).getBoundingClientRect().height > 0)
      .map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean));
    const before = new Set(await visibleLeaves());
    await control.click();
    await page.waitForTimeout(600);
    const offered = (await visibleLeaves()).filter((text) => !before.has(text));
    const option = await firstVisible([app.getByText(value.trim(), { exact: true }).last()]);
    if (!option || !offered.some((text) => text.toLowerCase() === value.trim().toLowerCase())) {
      await control.click().catch(() => undefined);
      throw new FlowError(
        "unsupported_option",
        `Grid Architect's ${label} does not offer '${value}'. Nothing was submitted.`,
        [`Offered: ${[await currentValue(), ...offered].filter(Boolean).join(", ")}`],
      );
    }
    await option.click();
    await page.waitForTimeout(400);
    if ((await currentValue()).toLowerCase() !== value.trim().toLowerCase()) {
      throw new FlowError("ui_changed", `Grid Architect did not apply ${label}='${value}'. Nothing was submitted.`);
    }
  }

  async listTools(accountId?: string): Promise<ToolListResult> {
    const account = await this.store.requireConnectedAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.gotoSection(page, "tools");
      const tabs = page.getByRole("radiogroup").first().getByRole("radio");
      const sources = ["my_tools", "community", "templates"] as const;
      const tools: ToolItem[] = [];
      for (let index = 0; index < Math.min(await tabs.count(), sources.length); index += 1) {
        await tabs.nth(index).click();
        await page.waitForTimeout(2_000);
        const cards = await page.locator(".applet-name").evaluateAll((names) => names.map((name) => {
          const info = name.closest(".applet-card-info") ?? name.parentElement;
          const author = info?.querySelector(".applet-author")?.textContent ?? "";
          const title = name.textContent ?? "";
          const description = (info?.textContent ?? "")
            .replace(title, " ").replace(author, " ").replace(/more_vert/g, " ");
          return { name: title, author, description };
        }));
        for (const card of cards) {
          tools.push({
            name: normalizeText(card.name, 80),
            author: normalizeText(card.author, 80) || undefined,
            description: normalizeText(card.description, 300) || undefined,
            source: sources[index],
          });
        }
      }
      return {
        url: page.url(),
        tools: dedupeBy(tools.filter((tool) => tool.name.length > 0), (tool) => `${tool.source}:${tool.name}`),
        screenshot: await this.captureDiagnostic(page, "tools-gallery"),
      };
    });
  }

  async discoverUi(accountId?: string, section: FlowSection = "main"): Promise<UiDiscoveryResult> {
    const account = await this.store.requireConnectedAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.gotoSection(page, section);
      const body = await page.locator("body").innerText().catch(() => "");
      return {
        url: page.url(),
        section,
        title: await page.title().catch(() => ""),
        elements: await this.detectInteractiveElements(page),
        pageTextExcerpt: body.slice(0, 1_500),
        screenshot: await this.captureDiagnostic(page, `discover-${section}`),
      };
    });
  }

  private async gotoSection(page: Page, section: FlowSection): Promise<void> {
    const definition = FLOW_SECTIONS[section];
    if (definition.scope === "home") {
      if (page.url() !== FLOW_URL) await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
      await this.newProjectControl(page).first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
      await this.projectLinks(page).first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
      return;
    }
    await this.openProject(page);
    const target = flowSectionUrl(section, page.url());
    if (page.url() !== target) await page.goto(target, { waitUntil: "domcontentloaded" });
    if ("sidebar" in definition) {
      const entry = await firstVisible([page.getByRole("button", { name: definition.sidebar })]);
      if (!entry) throw new FlowError("ui_changed", `Flow's project sidebar no longer has the '${section}' entry.`);
      await entry.click();
    }
    await page.waitForTimeout(2_000);
  }

  private async detectInteractiveElements(page: Page): Promise<UiElementInventory> {
    return page.evaluate(() => {
      const isVisible = (el: Element): boolean => {
        const htmlEl = el as HTMLElement;
        return !!(htmlEl.offsetWidth || htmlEl.offsetHeight || el.getClientRects().length);
      };
      const clean = (value: string | null | undefined, max: number): string => (value || "").replace(/\s+/g, " ").trim().slice(0, max);

      const buttons = Array.from(document.querySelectorAll('button, [role="button"], a.button'))
        .filter(isVisible)
        .map((el) => ({
          text: clean(el.textContent, 60),
          ariaLabel: el.getAttribute("aria-label") || undefined,
          role: el.getAttribute("role") || undefined,
        }))
        .filter((b) => b.text.length > 0 || !!b.ariaLabel)
        .slice(0, 50);

      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable="true"]'))
        .filter(isVisible)
        .slice(0, 30)
        .map((el) => {
          const inputEl = el as HTMLInputElement;
          return {
            type: inputEl.type || el.tagName.toLowerCase(),
            placeholder: inputEl.placeholder || el.getAttribute("data-placeholder") || undefined,
            ariaLabel: el.getAttribute("aria-label") || undefined,
            name: inputEl.name || undefined,
          };
        });

      const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
        .filter(isVisible)
        .map((el) => ({
          text: clean(el.textContent, 40),
          selected: el.getAttribute("aria-selected") === "true",
        }))
        .filter((t) => t.text.length > 0)
        .slice(0, 20);

      const links = Array.from(document.querySelectorAll("a[href]"))
        .filter(isVisible)
        .map((el) => ({
          text: clean(el.textContent, 50),
          href: (el as HTMLAnchorElement).href || undefined,
        }))
        .filter((l) => l.text.length > 0)
        .slice(0, 30);

      return { buttons, inputs, tabs, links };
    });
  }
}
