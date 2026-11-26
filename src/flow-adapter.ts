import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { APIResponse, Download, Frame, Locator, Page, Request } from "playwright";
import { preferredPersistentApprovalIndex } from "./approval.js";
import { BrowserManager } from "./browser-manager.js";
import {
  classifySettingsGroup,
  cleanCapabilityLabel,
  creditEstimateFrom,
  creditLimitProblem,
  creditsFromEstimate,
  normalizeCapabilityId,
  parseCreditBalance,
  parseDurationSeconds,
  parseOutputCount,
  type CapabilityOption,
  type MediaCapabilities,
  type SettingsGroup,
  type SettingsGroupKind,
} from "./capabilities.js";
import { CookieBridge } from "./cookie-bridge.js";
import { annotateCharge, FlowError } from "./errors.js";
import {
  clipEditorUrl,
  EXTEND_SELECTORS,
  extendModelKey,
  extendModelLabel,
  grewInPlace,
  HISTORY_SELECTORS,
  mediaIdFromEditorUrl,
  newHistoryStep,
  playerDurationSeconds,
  tokensOfKeys,
  type HistoryStep,
} from "./extend.js";
import { generatedImageMismatch, imageDimensions, mediaExtension, probeMedia } from "./media.js";
import {
  extractNewMediaIds,
  flattenMediaKeys,
  fullSizeAssetUrl,
  identitiesFor,
  requestCarriesPrompt,
  resolveMediaIdentities,
  selectGeneratedMedia,
  selectNewMedia,
  type GeneratedSelection,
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
  type DryRunResult,
  type ExtendRequest,
  type FlowJob,
  type GenerationRequest,
  type GridArchitectRequest,
  type GridArchitectResult,
  type MediaType,
  type SceneResult,
  type FlowLiveHealth,
  type FlowUiHealth,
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


/** Minimum spacing between requests for the same upscale, so Flow's upscale queue is not flooded. */
const UPSCALE_RETRY_MS = 5 * 60 * 1_000;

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

  /** Media ids Flow's network responses reported per submitted job (in memory, best effort). */
  private readonly generationWatches = new Map<string, { prompt: string; armedAt: number; ids: Set<string> }>();
  private readonly watchedPages = new WeakSet<Page>();
  private readonly watchedRequests = new WeakMap<Request, { jobId: string; body: string }>();

  /**
   * Records the media ids in the responses to requests that carry this job's prompt. Each request is
   * bound to the most recently armed job whose prompt it carries, i.e. the submission in progress.
   */
  private watchGenerationResponses(page: Page, jobId: string, prompt: string): void {
    this.generationWatches.set(jobId, { prompt, armedAt: Date.now(), ids: new Set() });
    while (this.generationWatches.size > 50) this.generationWatches.delete(this.generationWatches.keys().next().value!);
    if (this.watchedPages.has(page)) return;
    this.watchedPages.add(page);
    page.on("request", (request) => {
      try {
        if (request.method() !== "POST") return;
        const body = request.postData();
        if (!body || body.length > 4_000_000) return;
        const recent = [...this.generationWatches].filter(([, watch]) => Date.now() - watch.armedAt < 15 * 60_000).reverse();
        const owner = recent.find(([, watch]) => requestCarriesPrompt(body, watch.prompt));
        if (owner) this.watchedRequests.set(request, { jobId: owner[0], body });
      } catch {
        // Diagnostics only: selection still works from the gallery.
      }
    });
    page.on("response", (response) => {
      const bound = this.watchedRequests.get(response.request());
      if (!bound) return;
      void response.text().then((text) => {
        const watch = this.generationWatches.get(bound.jobId);
        if (watch) for (const id of extractNewMediaIds(text, bound.body)) watch.ids.add(id);
      }).catch(() => undefined);
    });
  }

  /** What other jobs of this account mean for picking this job's tiles. */
  private async selectionContext(job: FlowJob): Promise<{ claimedKeys: string[]; newerUnresolvedOutputs: number }> {
    const jobs = await this.store.listJobs(7 * 24 * 60 * 60_000);
    const project = flowProjectId(job.flowProjectUrl ?? "");
    const claimedKeys: string[] = [];
    let newerUnresolvedOutputs = 0;
    for (const other of jobs) {
      if (other.id === job.id || other.accountId !== job.accountId) continue;
      for (const asset of other.generatedAssets ?? []) claimedKeys.push(...asset.keys);
      const sameProject = project !== undefined && flowProjectId(other.flowProjectUrl ?? "") === project;
      const unresolved = ["submitted", "processing"].includes(other.status) && !other.generatedAssets?.length;
      const recent = Date.now() - Date.parse(other.updatedAt) < 45 * 60_000;
      if (sameProject && unresolved && recent && other.mediaType === job.mediaType && other.createdAt > job.createdAt) {
        newerUnresolvedOutputs += Math.max(1, other.outputs);
      }
    }
    return { claimedKeys, newerUnresolvedOutputs };
  }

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

  /**
   * Opens the account's saved profile and reports whether it reaches the Flow workspace (live), and
   * optionally whether the project page still has every control the generation tools rely on
   * (deep). Nothing is generated or submitted. The account's connection status is updated.
   */
  async healthCheck(accountId: string | undefined, deep: boolean): Promise<{ accountId: string; live: FlowLiveHealth; ui?: FlowUiHealth }> {
    const account = await this.store.requireAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const started = Date.now();
      const page = await this.readyPage(account.id, false);
      const access = await this.confirmAccessState(page);
      if (access.workspaceAvailable) await this.store.markAccountConnected(account.id, false);
      else if (access.signedIn) await this.store.markAccountAccessUnavailable(account.id, "Flow opened its public landing page instead of the generation workspace.");
      else await this.store.markAccountNeedsReconnect(account.id, "The saved Flow session is signed out.");
      const live: FlowLiveHealth = {
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        signedIn: access.signedIn,
        workspaceAvailable: access.workspaceAvailable,
        pageKind: access.pageKind,
        url: page.url(),
      };
      if (access.workspaceAvailable) {
        const credits = await this.readCreditBalance(page);
        if (credits !== null) live.creditsRemaining = credits;
      }
      if (!deep || !access.workspaceAvailable) return { accountId: account.id, live };

      await this.openProject(page);
      const landmarks: Record<string, boolean> = {
        promptEditor: Boolean(await firstVisible([this.promptLocator(page)])),
        startGeneration: Boolean(await firstVisible([page.getByRole("button", { name: /^start generation$/i })])),
        addIngredients: Boolean(await firstVisible([page.getByRole("button", { name: /add ingredients/i })])),
        agentToggle: Boolean(await firstVisible([page.getByRole("button", { name: /^agent$/i })])),
        projectSidebar: Boolean(await firstVisible([page.getByRole("button", { name: /characters$/i })])),
      };
      let settingsGroups: string[] = [];
      try {
        const pane = await this.openGenerationSettings(page);
        settingsGroups = (await this.readSettingsGroups(pane)).filter((group) => group.visible).map((group) => group.kind);
        landmarks.generationSettings = true;
        landmarks.modelMenu = Boolean(await firstVisible([pane.getByRole("button", { name: /model/i })]));
      } catch {
        landmarks.generationSettings = false;
      } finally {
        await this.closeGenerationSettings(page);
      }
      for (const kind of ["media", "ratio", "outputs"]) landmarks[`settings.${kind}`] = settingsGroups.includes(kind);
      return {
        accountId: account.id,
        live,
        ui: {
          projectUrl: canonicalFlowProjectUrl(page.url()),
          landmarks,
          settingsGroups,
          missing: Object.entries(landmarks).filter(([, present]) => !present).map(([name]) => name),
        },
      };
    });
  }

  async generate(input: GenerationRequest): Promise<FlowJob> {
    const account = await this.store.requireConnectedAccount(input.accountId);
    let request = input;
    let sourceJob: FlowJob | undefined;
    if (input.startFrameFromJob) {
      sourceJob = await this.store.getJob(input.startFrameFromJob);
      if (sourceJob.accountId !== account.id) {
        throw new FlowError("validation_error", `Job ${sourceJob.id} belongs to account '${sourceJob.accountId}', not '${account.id}'.`);
      }
      if (sourceJob.mediaType !== "video" || !sourceJob.generatedAssets?.length || !["ready", "completed", "upscaling"].includes(sourceJob.status)) {
        throw new FlowError("validation_error", `Job ${sourceJob.id} is not a finished video job, so it has no last frame to continue from.`);
      }
      // Continue in the same project so both clips can later form one scene.
      const flowProject = input.flowProject ?? sourceJob.flowProjectUrl;
      request = { ...input, videoMode: "frames", ...(flowProject ? { flowProject } : {}) };
    }
    return this.browsers.runExclusive(account.id, async () => {
      const job = await this.store.createJob({ ...request, accountId: account.id });
      let page: Page | undefined;
      // Everything before the Generate click is free: a failure there never bills.
      let submitted = false;
      try {
        page = await this.readyPage(account.id, true);
        await this.store.updateJob(job, "configuring", { flowProjectUrl: page.url() });
        await this.openProject(page, request.flowProject);
        if (sourceJob) {
          const lastFrame = await this.extractLastFrame(page, sourceJob);
          request = { ...request, startFrame: lastFrame };
          await this.store.updateJob(job, "configuring", { startFrameFile: lastFrame });
        }
        const creditsBefore = await this.readCreditBalance(page);
        if (creditsBefore !== null) await this.store.updateJob(job, "configuring", { creditsBefore });
        const { creditEstimate } = await this.configureGeneration(page, request);
        await this.store.updateJob(job, "configuring", {
          creditConfirmationMode: "direct_generation",
          flowProjectUrl: page.url(),
          ...(creditEstimate ? { creditEstimate } : {}),
        });
        const overLimit = creditLimitProblem(creditEstimate, request.maxCredits);
        if (overLimit) {
          throw new FlowError("credit_limit_exceeded", overLimit, [
            "Tell the user the quoted cost and ask before raising maxCredits, or pick a cheaper model, resolution, duration or output count.",
          ]);
        }
        if (request.videoMode === "frames") await this.attachFrames(page, request.startFrame, request.endFrame);
        else await this.attachReferences(page, request.referenceFiles, request.ingredients ?? []);
        await this.fillPrompt(page, request.prompt);

        // New cards are inserted at the top; a gallery left scrolled down by an earlier download
        // would keep them unmounted.
        await this.scrollGalleryToTop(page);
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
        this.watchGenerationResponses(page, job.id, request.prompt);
        submitted = true;
        await this.clickGenerate(page, request.mediaType, baseline, baselineFailureSignals);
        await this.store.updateJob(job, "processing");

        const generated = await this.waitForGeneratedMedia(page, job, Math.min(request.timeoutSeconds, 20));
        if (!generated) return job;
        await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(await this.withVideoIds(page, job.mediaType, generated)) });
        return await this.finalizeReadyJob(page, job, Math.min(request.timeoutSeconds, 20));
      } catch (error) {
        const annotated = annotateCharge(error, { submitted, jobId: job.id });
        await this.recordJobError(job, page, annotated);
        throw annotated;
      }
    });
  }

  /**
   * Opens the project, applies every requested setting and reads Flow's quote and the balance,
   * without attaching inputs, typing the prompt or submitting. Creates no job and spends nothing.
   */
  async previewGeneration(input: GenerationRequest): Promise<DryRunResult> {
    const account = await this.store.requireConnectedAccount(input.accountId);
    let flowProject = input.flowProject;
    const notes: string[] = [];
    if (input.startFrameFromJob) {
      const sourceJob = await this.store.getJob(input.startFrameFromJob);
      if (sourceJob.accountId !== account.id || sourceJob.mediaType !== "video" || !sourceJob.generatedAssets?.length) {
        throw new FlowError("validation_error", `Job ${sourceJob.id} is not a finished video job of account '${account.id}', so it has no last frame to continue from.`);
      }
      flowProject ??= sourceJob.flowProjectUrl;
      notes.push("The last frame of the source job is extracted and attached only on the real run.");
    }
    const request: GenerationRequest = {
      ...input,
      ...(input.startFrameFromJob ? { videoMode: "frames" as const } : {}),
      ...(flowProject ? { flowProject } : {}),
    };
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.openProject(page, request.flowProject);
      const creditsAvailable = await this.readCreditBalance(page);
      const { creditEstimate } = await this.configureGeneration(page, request);
      const estimatedCredits = creditsFromEstimate(creditEstimate);
      if (!creditEstimate) notes.push("Flow showed no credit cost line for this request.");
      if (request.referenceFiles.length || request.ingredients?.length || request.startFrame || request.endFrame) {
        notes.push("References, ingredients and frames are attached only on the real run; Flow's quote does not depend on them so far.");
      }
      if (estimatedCredits !== undefined && creditsAvailable !== null && estimatedCredits > creditsAvailable) {
        notes.push(`The balance (${creditsAvailable}) is below the quote (${estimatedCredits}).`);
      }
      const limitProblem = creditLimitProblem(creditEstimate, request.maxCredits);
      return {
        dryRun: true,
        submitted: false,
        mediaType: request.mediaType,
        flowProjectUrl: page.url(),
        ...(creditEstimate ? { creditEstimate } : {}),
        ...(estimatedCredits !== undefined ? { estimatedCredits } : {}),
        ...(creditsAvailable !== null ? { creditsAvailable } : {}),
        ...(request.maxCredits !== undefined ? { maxCredits: request.maxCredits, withinLimit: !limitProblem } : {}),
        settings: {
          model: request.model ?? "ui-default",
          aspectRatio: request.aspectRatio ?? "ui-default",
          ...(request.durationSeconds ? { durationSeconds: request.durationSeconds } : {}),
          ...(request.resolution ? { resolution: request.resolution } : {}),
          ...(request.videoMode ? { videoMode: request.videoMode } : {}),
          outputs: request.outputs,
          upscale: request.upscale,
        },
        notes,
        agentInstruction: limitProblem
          ? `${limitProblem} Tell the user before submitting.`
          : "Nothing was submitted. Show the user the quote; to generate, call the same tool again without dryRun and with confirmCreditSpend=true (keep maxCredits to cap the cost).",
      };
    });
  }

  /**
   * Continues a finished video job by one segment with Flow's own Extend, in the clip editor. An
   * extend job can itself be extended again: Flow continues the newest version of the clip.
   * dryRun walks to the extend prompt and reads what Flow shows, without typing or submitting.
   */
  async extendVideo(input: ExtendRequest): Promise<FlowJob | DryRunResult> {
    const preview = await this.store.getJob(input.jobId);
    const account = await this.store.requireConnectedAccount(input.accountId ?? preview.accountId);
    if (preview.accountId !== account.id) {
      throw new FlowError("validation_error", `Job ${preview.id} belongs to account '${preview.accountId}', not '${account.id}'.`);
    }
    if (preview.mediaType !== "video" || !preview.generatedAssets?.length || !["ready", "completed", "upscaling"].includes(preview.status)) {
      throw new FlowError("validation_error", `Job ${preview.id} is not a finished video job, so there is no clip to extend.`);
    }
    if (!preview.flowProjectUrl || !flowProjectId(preview.flowProjectUrl)) {
      throw new FlowError("validation_error", `Job ${preview.id} has no Flow project URL recorded, so its clip cannot be opened in the editor.`);
    }
    const projectUrl = canonicalFlowProjectUrl(preview.flowProjectUrl);
    return this.browsers.runExclusive(account.id, async () => {
      const source = await this.store.getJob(input.jobId);
      let job: FlowJob | undefined;
      let page: Page | undefined;
      let submitted = false;
      try {
        page = await this.readyPage(account.id, true);
        await this.openProject(page, projectUrl);
        const creditsBefore = await this.readCreditBalance(page);
        const mediaId = await this.openClipEditor(page, source, projectUrl);
        // Extend continues the version the editor shows: pick the source's own History step.
        await this.selectHistoryStep(page, source);
        const historyBaseline = (await this.historySteps(page)).map((step) => step.token).filter((token): token is string => Boolean(token));
        const sourceDurationSeconds = source.mediaProbe?.find((probe) => probe.durationSeconds)?.durationSeconds
          ?? await this.editorClipDuration(page)
          ?? source.durationSeconds;
        const { editor, extendModel, creditEstimate } = await this.enterExtendMode(page);
        const estimatedCredits = creditsFromEstimate(creditEstimate);
        const limitProblem = creditLimitProblem(creditEstimate, input.maxCredits);

        if (input.dryRun) {
          await this.leaveClipEditor(page, projectUrl);
          const notes = [
            "Extend adds one segment per call; call again with the new job ID to go further.",
            "Measured 2026-11-24 on Omni 1.2 Flash 360p: +4 s (4 s → 8 s) for 4 credits, saved as a new version in the clip's History. gflow measured 12 credits for an Omni 1.1 extend on 2026-11-08.",
          ];
          if (!creditEstimate) notes.push("Flow showed no credit cost in extend mode, so maxCredits cannot be checked: a real run with maxCredits set is refused.");
          if (creditsBefore !== null && creditsBefore < 12) notes.push(`The balance (${creditsBefore}) is low: gflow saw Extend disabled on an account holding 12 credits.`);
          return {
            dryRun: true,
            submitted: false,
            mediaType: "extend",
            flowProjectUrl: projectUrl,
            ...(creditEstimate ? { creditEstimate } : {}),
            ...(estimatedCredits !== undefined ? { estimatedCredits } : {}),
            ...(creditsBefore !== null ? { creditsAvailable: creditsBefore } : {}),
            ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits, withinLimit: !limitProblem } : {}),
            settings: {
              sourceJobId: source.id,
              flowMediaId: mediaId,
              ...(extendModel ? { extendModel } : {}),
              ...(sourceDurationSeconds !== undefined ? { sourceDurationSeconds } : {}),
            },
            notes,
            agentInstruction: limitProblem
              ? `${limitProblem} Tell the user before extending.`
              : "Nothing was submitted. Tell the user the extend model and cost information; to extend, call flow_extend_video again without dryRun and with confirmCreditSpend=true.",
          } satisfies DryRunResult;
        }
        if (limitProblem) {
          throw new FlowError("credit_limit_exceeded", limitProblem, [
            "Run flow_extend_video with dryRun=true to see what Flow shows, then ask the user; omit maxCredits only with their approval.",
          ]);
        }

        job = await this.store.createJob({
          accountId: account.id,
          mediaType: "video",
          prompt: input.prompt,
          outputs: 1,
          referenceFiles: [],
          upscale: "none",
          outputDirectory: input.outputDirectory ?? source.outputDirectory,
          download: input.download,
          timeoutSeconds: input.timeoutSeconds,
          flowProject: projectUrl,
          ...(input.fileName ? { fileName: input.fileName } : {}),
          ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
        });
        await this.store.updateJob(job, "configuring", {
          kind: "extend",
          extendOf: source.id,
          flowMediaId: mediaId,
          flowProjectUrl: projectUrl,
          creditConfirmationMode: "direct_generation",
          // The result is read from the clip editor's History, not from the gallery.
          baselineMediaKeys: [],
          extendHistoryBaseline: historyBaseline,
          ...(source.aspectRatio ? { aspectRatio: source.aspectRatio } : {}),
          ...(extendModel ? { extendModel } : {}),
          ...(creditEstimate ? { creditEstimate } : {}),
          ...(creditsBefore !== null ? { creditsBefore } : {}),
          ...(sourceDurationSeconds !== undefined ? { sourceDurationSeconds } : {}),
        });

        await editor.click();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText(input.prompt);
        const submit = page.locator(EXTEND_SELECTORS.submit).first();
        const enabledBy = Date.now() + 5_000;
        while (Date.now() < enabledBy && !(await submit.isEnabled().catch(() => false))) await page.waitForTimeout(250);
        if (!(await submit.isVisible().catch(() => false)) || !(await submit.isEnabled().catch(() => false))) {
          throw new FlowError("ui_changed", "Flow's extend Generate button did not become available after typing the prompt. Nothing was submitted.", [], { charged: "no" });
        }
        await this.store.updateJob(job, "submitted");
        const sentRequest = page.waitForRequest(
          (request) => request.method() === "POST" && request.url().includes(EXTEND_SELECTORS.submitRpc),
          { timeout: 30_000 },
        ).catch(() => null);
        submitted = true;
        await submit.click();
        const sent = await sentRequest;
        const response = sent ? await sent.response().catch(() => null) : null;
        if (response && !response.ok()) {
          const status = response.status();
          throw new FlowError("generation_failed", `Flow answered the extend request with HTTP ${status}.`, [
            "Report it to the user; check flow_health before trying again.",
          ], { charged: status >= 400 && status < 500 ? "no" : "maybe", nextAction: "report" });
        }
        const modelKey = extendModelKey(sent?.postData());
        await this.store.updateJob(job, "processing", {
          ...(modelKey ? { extendModel: extendModel ? `${extendModel} [${modelKey}]` : modelKey } : {}),
        });
        await this.store.updateJob(source, source.status, {
          flowMediaId: mediaId,
          extendedBy: [...(source.extendedBy ?? []), job.id],
        });

        return await this.settleExtend(page, job, Math.min(input.timeoutSeconds, 30));
      } catch (error) {
        const annotated = annotateCharge(error, { submitted, jobId: job?.id });
        if (job) await this.recordJobError(job, page, annotated);
        else if (page) await this.leaveClipEditor(page, projectUrl).catch(() => undefined);
        throw annotated;
      }
    });
  }

  /** Opens the clip editor of a video job: by its recorded media id, or by clicking its tracked tile. */
  private async openClipEditor(page: Page, source: FlowJob, projectUrl: string): Promise<string> {
    const known = source.flowMediaId ? clipEditorUrl(projectUrl, source.flowMediaId) : undefined;
    if (known) {
      await page.goto(known, { waitUntil: "domcontentloaded" });
    } else {
      const [snapshot] = await this.trackedSnapshots(page, source);
      const tile = this.mediaLocator(page, "video").nth(snapshot!.index);
      await tile.scrollIntoViewIfNeeded().catch(() => undefined);
      await tile.click();
      await page.waitForURL((url) => Boolean(mediaIdFromEditorUrl(url.href)), { timeout: 15_000 }).catch(() => undefined);
    }
    const mediaId = mediaIdFromEditorUrl(page.url());
    if (!mediaId || (source.flowMediaId && mediaId !== source.flowMediaId)) {
      throw new FlowError("ui_changed", `Opening job ${source.id}'s clip did not reach its editor (landed on ${new URL(page.url()).pathname}). Nothing was submitted.`, [], { charged: "no" });
    }
    if (!source.flowMediaId) await this.store.updateJob(source, source.status, { flowMediaId: mediaId });
    return mediaId;
  }

  /** Timeline + → Extend; refuses (extend_unavailable) when Flow shows the item disabled. */
  private async enterExtendMode(page: Page): Promise<{ editor: Locator; extendModel?: string | undefined; creditEstimate?: string | undefined }> {
    const addClip = page.locator(EXTEND_SELECTORS.addClip).first();
    await addClip.waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
    if (!(await addClip.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", "The clip editor shows no timeline add-clip (+) button. Nothing was submitted.", [], { charged: "no" });
    }
    await addClip.click();
    const item = page.locator(EXTEND_SELECTORS.menuItem).filter({ has: page.locator(ICON, { hasText: EXTEND_SELECTORS.menuIcon }) }).first();
    await item.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    if (!(await item.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new FlowError("ui_changed", "The timeline menu has no Extend item. Nothing was submitted.", [], { charged: "no" });
    }
    const isDisabled = () => item.evaluate((element) => element.hasAttribute("disabled")
      || element.getAttribute("aria-disabled") === "true"
      || element.classList.contains("mat-mdc-menu-item-disabled")).catch(() => false);
    const graceUntil = Date.now() + 3_000;
    while (await isDisabled() && Date.now() < graceUntil) await page.waitForTimeout(250);
    if (await isDisabled()) {
      const upgradeLink = await page.locator(".cdk-overlay-pane flow-menu-item-actions a").count().catch(() => 0);
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new FlowError("extend_unavailable", "Flow shows the Extend item disabled for this clip on this account. Nothing was submitted.", [
        upgradeLink ? "Flow shows a Google AI plan upgrade link next to it: the plan or a low balance gates Extend." : "The plan or a low balance may gate Extend.",
        "Check the balance with flow_health (live.creditsRemaining); gflow saw Extend disabled on an account holding 12 credits.",
      ], { charged: "no", nextAction: "report" });
    }
    await item.click();
    const editor = page.locator(EXTEND_SELECTORS.promptEditor).first();
    await editor.waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
    if (!(await editor.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", "Flow did not show the extend prompt after choosing Extend. Nothing was submitted.", [], { charged: "no" });
    }
    await page.waitForTimeout(500);
    const boxText = await page.locator(EXTEND_SELECTORS.promptBox).first().innerText().catch(() => "");
    return { editor, extendModel: extendModelLabel(boxText), creditEstimate: creditEstimateFrom(boxText) };
  }

  private async leaveClipEditor(page: Page, projectUrl: string): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.goto(projectUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
  }

  /** Length of the clip version the editor shows, from its player's time display. */
  private async editorClipDuration(page: Page): Promise<number | undefined> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const seconds = playerDurationSeconds(await page.locator("body").innerText({ timeout: 5_000 }).catch(() => ""));
      if (seconds) return seconds;
      await page.waitForTimeout(500);
    }
    return undefined;
  }

  /** The clip editor's History steps, oldest first. */
  private async historySteps(page: Page): Promise<HistoryStep[]> {
    const steps = page.locator(HISTORY_SELECTORS.step);
    if (!(await steps.count())) {
      // The panel can be hidden; its toggle is the "history" icon button in the editor header.
      const toggle = await firstVisible([page.locator("button").filter({ has: page.locator(ICON, { hasText: /^history$/ }) })]);
      if (toggle && /show/i.test(await toggle.innerText().catch(() => ""))) {
        await toggle.click().catch(() => undefined);
        await page.waitForTimeout(800);
      }
    }
    return steps.evaluateAll((elements) => elements.map((element) => {
      const image = element.querySelector("flow-video-tile img") as HTMLImageElement | null;
      const raw = image?.currentSrc || image?.getAttribute("src") || "";
      const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
      return {
        token: raw.match(/\/asb\/([^=?#/]+)/)?.[1],
        pending: /\b\d{1,3}\s*%/.test(text) || !raw,
        failed: /failed|falh|went wrong|try again|unable/i.test(text) && !raw,
        text: text.slice(0, 200),
      };
    }));
  }

  /** Shows the History version of this job in the editor (extend continues the version shown). */
  private async selectHistoryStep(page: Page, job: FlowJob): Promise<void> {
    const tokens = tokensOfKeys(job.generatedAssets?.flatMap((asset) => asset.keys) ?? []);
    const deadline = Date.now() + 15_000;
    let steps = await this.historySteps(page);
    while (!steps.length && Date.now() < deadline) {
      await page.waitForTimeout(500);
      steps = await this.historySteps(page);
    }
    const index = steps.findIndex((step) => step.token && tokens.includes(step.token));
    if (index < 0) {
      if (job.kind === "extend") {
        throw new FlowError("generated_asset_not_found", `The clip's History does not list the version job ${job.id} produced. Nothing was submitted.`, [], { charged: "no", nextAction: "report" });
      }
      return; // A generation's own clip is the version the editor opens with.
    }
    await page.locator(HISTORY_SELECTORS.step).nth(index).locator(HISTORY_SELECTORS.thumbnail).first().click();
    await page.waitForTimeout(1_500);
  }

  /** Waits in the clip editor for the extend's History step, then delivers it. */
  private async settleExtend(page: Page, job: FlowJob, timeoutSeconds: number): Promise<FlowJob> {
    if (!job.extendResultToken) {
      const token = await this.waitForExtendStep(page, job, timeoutSeconds);
      if (!token) return job;
      await this.store.updateJob(job, "ready", { extendResultToken: token, generatedAssets: [{ keys: [`asset-token:${token}`] }] });
    }
    if (job.downloadRequested) {
      await this.store.updateJob(job, "downloading");
      await this.downloadExtendResult(page, job);
    } else {
      await this.store.updateJob(job, "completed");
    }
    if (job.flowProjectUrl) {
      await page.goto(job.flowProjectUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
      await this.waitForPrompt(page, 20_000);
    }
    await this.recordCreditsSpent(page, job);
    return job;
  }

  private async openExtendEditor(page: Page, job: FlowJob): Promise<void> {
    const editorUrl = job.flowProjectUrl && job.flowMediaId ? clipEditorUrl(job.flowProjectUrl, job.flowMediaId) : undefined;
    if (!editorUrl) throw new FlowError("job_asset_identity_missing", `Extend job ${job.id} has no clip editor address recorded.`);
    if (mediaIdFromEditorUrl(page.url()) !== job.flowMediaId) {
      await page.goto(editorUrl, { waitUntil: "domcontentloaded" });
    }
  }

  private async waitForExtendStep(page: Page, job: FlowJob, timeoutSeconds: number): Promise<string | undefined> {
    if (!job.extendHistoryBaseline) {
      throw new FlowError("job_asset_identity_missing", `Extend job ${job.id} has no History baseline recorded.`);
    }
    await this.openExtendEditor(page, job);
    const deadline = Date.now() + timeoutSeconds * 1_000;
    let reloadedAt = Date.now();
    do {
      const step = newHistoryStep(await this.historySteps(page), job.extendHistoryBaseline);
      if (step?.failed) {
        throw new FlowError("generation_failed", `Flow reported that the extend failed: "${step.text}"`, [
          "Report Flow's message to the user; change the prompt if Flow rejected it.",
        ]);
      }
      if (step?.token && !step.pending) return step.token;
      // The panel does not always refresh a finished step on its own.
      if (Date.now() - reloadedAt > 30_000) {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
        reloadedAt = Date.now();
      }
      await page.waitForTimeout(3_000);
    } while (Date.now() < deadline);
    return undefined;
  }

  /** Downloads the extended version from its History step (the gallery keeps showing the source). */
  private async downloadExtendResult(page: Page, job: FlowJob): Promise<void> {
    await this.openExtendEditor(page, job);
    let steps = await this.historySteps(page);
    for (let attempt = 0; attempt < 20 && !steps.some((step) => step.token === job.extendResultToken); attempt += 1) {
      await page.waitForTimeout(500);
      steps = await this.historySteps(page);
    }
    const index = steps.findIndex((step) => step.token === job.extendResultToken);
    if (index < 0) {
      throw new FlowError("generated_asset_not_found", `The clip's History no longer lists the version extend job ${job.id} produced.`);
    }
    // History thumbnails never mount a playable <video>: show the version, then use the editor's
    // own "Download media" menu (Original size is free; Upscaled and GIF are other renders).
    await page.locator(HISTORY_SELECTORS.step).nth(index).locator(HISTORY_SELECTORS.thumbnail).first().click();
    await page.waitForTimeout(1_500);
    const shown = await this.editorClipDuration(page);
    if (shown !== undefined && job.sourceDurationSeconds !== undefined && !grewInPlace(job.sourceDurationSeconds, shown)) {
      throw new FlowError("generated_asset_not_found", `The editor shows ${shown} s for the extended version, not longer than the ${job.sourceDurationSeconds} s source. Refusing to save it as the extended clip.`);
    }
    const menuButton = await firstVisible([
      page.getByRole("button", { name: /^download media$/i }),
      page.locator("button").filter({ has: page.locator(ICON, { hasText: /^download$/ }) }),
    ]);
    if (!menuButton) throw new FlowError("ui_changed", "The clip editor no longer shows its Download media button.");
    await menuButton.click();
    const choices = page.locator(".cdk-overlay-pane button, .cdk-overlay-pane [role='menuitem']");
    await choices.first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    const labels = await choices.evaluateAll((elements) => elements.map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim()));
    let position = labels.findIndex((label) => /original/i.test(label));
    if (position < 0) position = labels.findIndex((label) => label && !/gif|upscal|1080|720p upscaled|4k/i.test(label));
    if (position < 0) {
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new FlowError("ui_changed", `The Download media menu offers no original-size choice (${labels.join("; ") || "empty"}).`);
    }
    const downloadEvent = page.waitForEvent("download", { timeout: 180_000 });
    await choices.nth(position).click();
    const download = await downloadEvent.catch(() => null);
    if (!download) throw new FlowError("download_failed", "Flow did not start the download of the extended clip within 180 seconds.");
    await mkdir(job.outputDirectory, { recursive: true });
    const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
    const extension = path.extname(download.suggestedFilename()) || ".mp4";
    const destination = path.join(job.outputDirectory, `${stem}-${job.id.slice(0, 8)}${extension}`);
    await download.saveAs(destination);
    const probe = await probeMedia(destination);
    if (probe.durationSeconds !== undefined && job.sourceDurationSeconds !== undefined && !grewInPlace(job.sourceDurationSeconds, probe.durationSeconds)) {
      throw new FlowError("generated_asset_not_found", `The downloaded file lasts ${probe.durationSeconds.toFixed(2)} s, not longer than the ${job.sourceDurationSeconds} s source: it is not the extended clip.`, [
        `The file was kept at ${destination} for inspection.`,
      ]);
    }
    const completed = await this.store.updateJob(job, "completed", { downloadedFiles: [destination], mediaProbe: [probe] });
    await this.writeManifest(completed);
  }

  /** Every job operation that fails after touching the job must leave it in a terminal state. */
  private async recordJobError(job: FlowJob, page: Page | undefined, error: unknown): Promise<void> {
    const screenshot = page ? await this.captureDiagnostic(page, `job-${job.id}`) : undefined;
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof FlowError && ["login_required", "flow_access_unavailable"].includes(error.code) ? "needs_attention" : "failed";
    const charge = error instanceof FlowError ? error : annotateCharge(error, { jobId: job.id });
    await this.store.updateJob(job, status, {
      error: message,
      ...(charge.charged ? { charged: charge.charged } : {}),
      ...(charge.nextAction ? { nextAction: charge.nextAction } : {}),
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
        const recoverable = error instanceof FlowError && ["validation_error", "unsupported_option", "credit_limit_exceeded", "login_required", "flow_access_unavailable"].includes(error.code);
        // The job's own generation may already be billed; the code says what THIS call cost.
        const annotated = annotateCharge(error, { jobId: job.id });
        if (!recoverable) await this.recordJobError(job, page, annotated);
        throw annotated;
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
      if (job.kind === "extend") return await this.settleExtend(page, job, timeoutSeconds);
      const interruptedFinalize = !job.upscaleSubmitted && ["upscaling", "downloading"].includes(job.status);
      if (job.generatedAssets?.length && (job.status === "ready" || interruptedFinalize)) {
        return await this.finalizeReadyJob(page, job, timeoutSeconds);
      }
      if (job.upscaleSubmitted && job.chosenUpscale) {
        return await this.refreshUpscale(page, job, timeoutSeconds);
      }
      if (!job.baselineMediaKeys) {
        throw new FlowError("job_asset_identity_missing", "This job predates exact asset tracking and cannot be refreshed safely. Generate it again with the current MCP version.");
      }
      const generated = await this.waitForGeneratedMedia(page, job, timeoutSeconds);
      if (generated &&["processing", "submitted"].includes(job.status)) {
        await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(await this.withVideoIds(page, job.mediaType, generated)) });
        return await this.finalizeReadyJob(page, job, timeoutSeconds);
      }
      return job;
    });
  }

  async upscaleJob(jobId: string, factor: Exclude<UpscaleFactor, "none">, timeoutSeconds: number): Promise<FlowJob> {
    return this.withLockedJob(jobId, async (job, setPage) => {
      if (job.mediaType !== "video") throw new FlowError("validation_error", "Only video jobs can be upscaled.");
      if (job.kind === "extend") {
        throw new FlowError("unsupported_option", "Upscaling an extended clip is not supported yet: the extended version lives in the clip's History, not in the gallery. Nothing was submitted.");
      }
      if (!job.generatedAssets?.length || !["ready", "completed"].includes(job.status)) {
        throw new FlowError("validation_error", `Job ${job.id} is '${job.status}'; only a ready or completed video can be upscaled.`, [
          "Call flow_job_status with this job ID until it is ready or completed.",
        ]);
      }
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      setPage(page);
      // The job only moves to "upscaling" once an offered option was chosen, so a refused
      // factor leaves a completed job usable.
      const upscaleCreditsBefore = await this.readCreditBalance(page);
      const ready = await this.upscaleLatest(page, job, factor, timeoutSeconds);
      if (job.status === "completed" && upscaleCreditsBefore !== null) {
        const after = await this.readCreditBalance(page);
        if (after !== null) await this.store.updateJob(job, job.status, { upscaleCreditsSpent: Math.max(0, upscaleCreditsBefore - after) });
      }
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
      if (job.kind === "extend") await this.downloadExtendResult(page, job);
      else await this.downloadTracked(page, job);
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
      if (!upscaled) return job;
      if (job.status === "completed") {
        await this.recordCreditsSpent(page, job);
        return job;
      }
    }
    if (job.downloadRequested) {
      await this.store.updateJob(job, "downloading");
      await this.downloadTracked(page, job);
    } else {
      await this.store.updateJob(job, "completed");
    }
    await this.recordCreditsSpent(page, job);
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
      if (media === "video") {
        // The mode persists in the project, so a request without frames always resets it to
        // Ingredients rather than inheriting Frames from an earlier job.
        const icon = request.videoMode === "frames" ? "crop_free" : "chrome_extension";
        const group = (await this.readSettingsGroups(pane)).find((candidate) => candidate.visible && candidate.kind === "videoMode");
        const radio = group?.radios.find((candidate) => candidate.icon === icon);
        if ((!group || !radio) && request.videoMode) {
          throw new FlowError("unsupported_option", `Flow does not offer the '${request.videoMode}' video mode here. Nothing was submitted.`);
        }
        if (group && radio) {
          await this.chooseSetting(pane, group, radio.label);
          await page.waitForTimeout(400);
        }
      }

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
      if (media === "video" && request.resolution) {
        await requireGroupChoice("resolution", request.resolution, "resolution");
      }
      await requireGroupChoice("outputs", `x${request.outputs}`, "output count");
      return { creditEstimate: creditEstimateFrom(await pane.innerText().catch(() => "")) };
    } finally {
      await this.closeGenerationSettings(page);
    }
  }

  /**
   * Flow's asset picker (opened by the prompt's "+" and by the Frames Start/End slots) lists the
   * project's media, characters and uploads. A local file is added with Upload media; an existing
   * asset is found with the picker's search. Either is then confirmed with "Add to prompt".
   */
  /** Index of the picker option whose label is exactly `fileName` (labels may add text after it), or -1. */
  private async findOptionIndex(options: Locator, fileName: string): Promise<number> {
    const labels = await options.evaluateAll((elements) => elements.map((element) =>
      ((element as HTMLElement).innerText || element.textContent || "").replace(/\s+/g, " ").trim()));
    const wanted = fileName.trim().toLowerCase();
    return labels.findIndex((label) => {
      const lower = label.toLowerCase();
      return lower === wanted || lower.startsWith(`${wanted} `);
    });
  }

  private async pickAsset(page: Page, opener: Locator, source: { file: string } | { name: string }, purpose: string): Promise<void> {
    await this.dismissOverlays(page);
    if (!(await opener.isVisible().catch(() => false))) {
      throw new FlowError("ui_changed", `Flow's control for ${purpose} could not be found. Nothing was submitted.`);
    }
    await opener.click();
    const pane = page.locator(".cdk-overlay-pane").filter({ has: page.getByRole("listbox") }).last();
    await pane.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
    if (!(await pane.isVisible().catch(() => false))) {
      await this.dismissOverlays(page);
      throw new FlowError("ui_changed", `Flow's asset picker did not open for ${purpose}. Nothing was submitted.`);
    }
    let option: Locator;
    if ("file" in source) {
      await access(source.file);
      const upload = pane.locator("button").filter({ has: page.locator(ICON, { hasText: /^upload$/ }) }).first();
      if (!(await upload.isVisible().catch(() => false))) {
        await this.dismissOverlays(page);
        throw new FlowError("ui_changed", "Flow's asset picker did not offer Upload media. Nothing was submitted.");
      }
      const fileName = path.basename(source.file);
      const search = pane.getByRole("textbox", { name: /search/i }).or(pane.locator('input[aria-label*="Search" i]')).first();
      const hasSearch = await search.isVisible().catch(() => false);
      const options = pane.getByRole("option");
      // Reuse an asset with this exact file name when the project already has it. Uploading the same file
      // again adds a duplicate, and with many same-named assets the picker stopped showing the new one.
      if (hasSearch) {
        await search.fill(fileName);
        await page.waitForTimeout(1_200);
      }
      let index = await this.findOptionIndex(options, fileName);
      if (index < 0) {
        if (hasSearch) {
          await search.fill("");
          await page.waitForTimeout(800);
        }
        const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
        await upload.click();
        await (await chooser).setFiles(source.file);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          index = await this.findOptionIndex(options, fileName);
          if (index >= 0) break;
          await page.waitForTimeout(500);
        }
        if (index < 0) {
          await this.dismissOverlays(page);
          throw new FlowError("ui_changed", `Flow did not list the uploaded '${fileName}' in its asset picker. Nothing was submitted.`);
        }
      }
      option = options.nth(index);
      // The upload is listed immediately but only becomes selectable once its thumbnail loads.
      const readyBy = Date.now() + 120_000;
      while (Date.now() < readyBy) {
        const ready = await option.evaluate((element) => {
          const image = element.querySelector("img");
          return Boolean(image && image.complete && image.naturalWidth > 0) && !/\b\d{1,3}\s*%/.test(element.textContent ?? "");
        }).catch(() => false);
        if (ready) break;
        await page.waitForTimeout(1_000);
      }
      await page.waitForTimeout(1_000);
    } else {
      const search = pane.getByRole("textbox", { name: /search/i }).or(pane.locator('input[aria-label*="Search" i]')).first();
      if (await search.isVisible().catch(() => false)) {
        await search.fill(source.name);
        await page.waitForTimeout(1_200);
      }
      const options = pane.getByRole("option");
      const labels = await options.evaluateAll((elements) => elements.map((element) =>
        ((element as HTMLElement).innerText || element.textContent || "").replace(/\s+/g, " ").trim()));
      const wanted = source.name.trim().toLowerCase();
      // Options read "<name> <type>" (e.g. "Barista Lia Character"); the type may be glued on.
      const assetType = /^\s*(?:character|image|video|avatar|voice|upload|reference|personagem|imagem|v[ií]deo)?\s*$/i;
      const index = labels.findIndex((label) => {
        const lower = label.toLowerCase();
        return lower === wanted || (lower.startsWith(wanted) && assetType.test(label.slice(wanted.length)));
      });
      if (index < 0) {
        await this.dismissOverlays(page);
        throw new FlowError(
          "unsupported_option",
          `No project asset named '${source.name}' was found for ${purpose}. Nothing was submitted.`,
          labels.length ? [`Matching assets: ${labels.slice(0, 10).join("; ")}`] : ["Use flow_list_characters or the exact media name shown in Flow."],
        );
      }
      option = options.nth(index);
    }
    await option.click();
    // Media needs "Add to prompt"; characters are added by the click itself and close the picker.
    const confirm = pane.locator("button").filter({ hasText: /add to prompt/i }).first();
    const confirmBy = Date.now() + 10_000;
    while (Date.now() < confirmBy && await pane.isVisible().catch(() => false) && !(await confirm.isVisible().catch(() => false))) {
      await page.waitForTimeout(300);
    }
    if (await confirm.isVisible().catch(() => false)) {
      const readyBy = Date.now() + 60_000;
      while (Date.now() < readyBy && await confirm.isVisible().catch(() => false) && !(await confirm.isEnabled().catch(() => false))) {
        await page.waitForTimeout(500);
      }
      // The picker may already be closing (direct add); callers verify the result in the prompt.
      await confirm.click({ timeout: 5_000 }).catch(() => undefined);
    }
    await page.waitForTimeout(800);
    await this.dismissOverlays(page);
  }

  private addIngredientsButton(page: Page): Locator {
    return page.getByRole("button", { name: /add ingredients/i }).last()
      .or(page.locator("flow-base-prompt-box button").filter({ has: page.locator(ICON, { hasText: /^add$/ }) }).first());
  }

  /** Adds local files and named project assets (characters, media) as prompt ingredients. */
  private async attachReferences(page: Page, files: string[], names: string[] = []): Promise<void> {
    const chips = page.locator("flow-base-prompt-box flow-ingredient-chip");
    const sources = [...files.map((file) => ({ file })), ...names.map((name) => ({ name }))];
    for (const source of sources) {
      const before = await chips.count();
      await this.pickAsset(page, this.addIngredientsButton(page).first(), source, "an ingredient");
      const attachedBy = Date.now() + 20_000;
      while (Date.now() < attachedBy && await chips.count() <= before) await page.waitForTimeout(500);
      if (await chips.count() <= before) {
        const label = "file" in source ? path.basename(source.file) : source.name;
        throw new FlowError("ui_changed", `Flow did not show '${label}' as an ingredient after Add to prompt. Nothing was submitted.`);
      }
    }
  }

  /**
   * Saves the last frame of a tracked video job as a PNG. The browser decodes Flow's own video URL
   * (same origin, so the canvas stays readable), which needs no local ffmpeg.
   */
  private async extractLastFrame(page: Page, job: FlowJob): Promise<string> {
    // The playable URL redirects to googlevideo.com, which a canvas may not read, so the frame is
    // decoded from the clip's bytes: the job's downloaded file, or the video fetched by the MCP.
    let bytes: Buffer | undefined;
    const local = job.downloadedFiles?.find((file) => /\.(?:mp4|webm|mov)$/i.test(file));
    if (local) bytes = await readFile(local).catch(() => undefined);
    if (!bytes) {
      const [snapshot] = await this.trackedSnapshots(page, job);
      const source = await this.tileVideoSource(page, this.mediaLocator(page, "video").nth(snapshot!.index));
      if (!source) throw new FlowError("ui_changed", `Flow did not expose a playable video for job ${job.id}.`);
      const response = await page.context().request.get(source, { timeout: 120_000 });
      if (!response.ok()) throw new FlowError("download_failed", `Could not fetch job ${job.id}'s video (HTTP ${response.status()}).`);
      bytes = await response.body();
      await response.dispose();
    }
    const dataUrl = await page.evaluate(async (base64) => {
      const binary = atob(base64);
      const array = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) array[index] = binary.charCodeAt(index);
      const url = URL.createObjectURL(new Blob([array], { type: "video/mp4" }));
      try {
        const video = document.createElement("video");
        video.muted = true;
        video.preload = "auto";
        video.src = url;
        await new Promise<void>((resolve, reject) => {
          video.onloadedmetadata = () => resolve();
          video.onerror = () => reject(new Error("video failed to load"));
        });
        // The very last timestamp often has no decodable frame; step back slightly.
        video.currentTime = Math.max(0, video.duration - 0.05);
        await new Promise<void>((resolve, reject) => {
          video.onseeked = () => resolve();
          video.onerror = () => reject(new Error("video failed to seek"));
        });
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d")!.drawImage(video, 0, 0);
        return canvas.toDataURL("image/png");
      } finally {
        URL.revokeObjectURL(url);
      }
    }, bytes.toString("base64"));
    const directory = path.join(this.store.dataDir, "frames");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `last-frame-${job.id.slice(0, 8)}-${Date.now().toString(36)}.png`);
    await writeFile(file, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
    return file;
  }

  /** Fills the Frames mode Start/End slots from a local file (absolute path) or a project asset name. */
  private async attachFrames(page: Page, startFrame?: string, endFrame?: string): Promise<void> {
    for (const [slot, value] of [["Start", startFrame], ["End", endFrame]] as const) {
      if (!value) continue;
      const slotButton = page.locator("flow-base-prompt-box button").filter({ hasText: new RegExp(`^\\s*${slot}\\s*$`) }).first();
      const imagesBefore = await page.locator("flow-base-prompt-box img").count();
      await this.pickAsset(page, slotButton, path.isAbsolute(value) ? { file: value } : { name: value }, `the ${slot.toLowerCase()} frame`);
      const filledBy = Date.now() + 20_000;
      while (Date.now() < filledBy && await page.locator("flow-base-prompt-box img").count() <= imagesBefore) await page.waitForTimeout(500);
      if (await page.locator("flow-base-prompt-box img").count() <= imagesBefore) {
        throw new FlowError("ui_changed", `Flow did not show the ${slot.toLowerCase()} frame after Add to prompt. Nothing was submitted.`);
      }
    }
  }

  /** Returns to the project (where the account menu lives) and measures the credits used since `before`. */
  private async creditsSpentSince(page: Page, projectUrl: string, before: number | null): Promise<number | undefined> {
    if (before === null) return undefined;
    await page.goto(projectUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await this.waitForPrompt(page, 20_000);
    const after = await this.readCreditBalance(page);
    return after === null ? undefined : Math.max(0, before - after);
  }

  /** Records the balance after a finished job and the difference from the balance before submit. */
  private async recordCreditsSpent(page: Page, job: FlowJob): Promise<void> {
    if (job.creditsBefore === undefined || job.creditsAfter !== undefined) return;
    const creditsAfter = await this.readCreditBalance(page);
    if (creditsAfter === null) return;
    await this.store.updateJob(job, job.status, { creditsAfter, creditsSpent: Math.max(0, job.creditsBefore - creditsAfter) });
  }

  /** The Google account panel has no backdrop: close it and confirm it is gone before continuing. */
  private async closeAccountPanel(page: Page, toggle?: Locator): Promise<void> {
    const panel = page.getByText(/google flow credits|cr[eé]ditos do google flow/i).first();
    for (let attempt = 0; attempt < 4 && await panel.isVisible().catch(() => false); attempt += 1) {
      if (attempt === 0) await page.keyboard.press("Escape").catch(() => undefined);
      else if (attempt === 1) await page.getByRole("button", { name: /^close$/i }).last().click({ timeout: 2_000 }).catch(() => undefined);
      else if (toggle) await toggle.click({ timeout: 2_000 }).catch(() => undefined);
      else await page.mouse.click(5, 5).catch(() => undefined);
      await page.waitForTimeout(400);
    }
    await this.dismissOverlays(page);
  }

  /** The account's remaining Flow credits, read from the account menu (null when not shown). */
  private async readCreditBalance(page: Page): Promise<number | null> {
    try {
      await this.dismissOverlays(page);
      const account = await firstVisible([page.getByRole("button", { name: /account details/i })]);
      if (!account) return null;
      await account.click();
      const dialog = page.locator('[role="dialog"], .cdk-overlay-pane').filter({ hasText: /credits?/i }).last();
      await dialog.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
      const text = await dialog.innerText().catch(() => "");
      await this.closeAccountPanel(page, account);
      return parseCreditBalance(text) ?? null;
    } catch {
      await this.closeAccountPanel(page);
      return null;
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
    if (!button) throw new FlowError("ui_changed", "Could not find Flow's Generate control. Nothing was submitted.", [], { charged: "no" });
    if (!(await button.isEnabled().catch(() => true))) {
      throw new FlowError("generation_failed", "Flow's Generate control is disabled after configuring the request. Nothing was submitted.", [
        "Flow may be out of credits for this request, or an input is missing; check flow_health and the request.",
      ], { charged: "no", nextAction: "report" });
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
      const text = tile.textContent ?? "";
      const pending = /\b\d{1,3}\s*%/.test(text);
      const failed = !video && !(image && image.naturalWidth >= 128) && /failed|falh|went wrong|try again/i.test(text);
      const ready = !pending && (video && video.readyState >= 1
        ? Number.isFinite(video.duration) && video.duration > 0
        : Boolean(image && image.complete && image.naturalWidth >= 128));
      // Position decides which tiles are new: Flow inserts generations at the top, while the
      // virtualized grid mounts older tiles below the ones already rendered.
      const rect = tile.getBoundingClientRect();
      const placed = rect.width > 0 || rect.height > 0;
      return {
        index,
        keys: [...new Set(keys)],
        ready,
        pending,
        failed,
        ...(placed ? { top: rect.top, left: rect.left } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
      };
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
        const reason = await this.failedTileMessage(page);
        throw new FlowError(
          "generation_failed",
          `Flow reported that the generation failed${reason ? `: "${reason}"` : " or requires attention."}`,
          /demand|try again later|refund/i.test(reason)
            ? ["This is a temporary Flow capacity problem; Flow refunds the credits. Wait a few minutes and submit the request again."]
            : ["Report Flow's message to the user; change the prompt or settings if Flow rejected them."],
        );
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

  /**
   * Waits for the tiles THIS job produced: new since its baseline, above every baseline tile still
   * on screen, not claimed by another job, finished rendering, and (for overlapping jobs) below
   * the tiles of jobs submitted later. Old items the virtualized gallery mounts while scrolling
   * never qualify, so a fast "new" tile is not mistaken for the result.
   */
  private async waitForGeneratedMedia(page: Page, job: FlowJob, timeoutSeconds: number): Promise<MediaSnapshot[] | null> {
    if (!job.baselineMediaKeys) {
      throw new FlowError("job_asset_identity_missing", "This job has no gallery baseline, so its generated asset cannot be told apart from older items. Generate it again.");
    }
    const deadline = Date.now() + timeoutSeconds * 1_000;
    const failureFloor = job.baselineFailureSignals ?? await this.failureSignals(page);
    await this.scrollGalleryToTop(page);
    let last: GeneratedSelection | undefined;
    while (Date.now() < deadline) {
      await this.throwIfGenerationFailed(page, failureFloor);
      const context = await this.selectionContext(job);
      if (job.mediaType === "video") {
        await this.mediaLocator(page, "video").evaluateAll((elements) => {
          for (const element of elements) {
            const video = element instanceof HTMLVideoElement ? element : element.querySelector("video");
            if (video && video.readyState < 1 && (video.networkState === 0 || video.networkState === 3)) {
              video.preload = "metadata";
              video.load();
            }
          }
        }).catch(() => undefined);
      }
      const snapshots = await this.mediaSnapshots(page, job.mediaType);
      // A video tile's poster image can finish before Flow marks the clip playable.
      if (job.mediaType === "video") {
        const baseline = new Set(job.baselineMediaKeys);
        for (const snapshot of snapshots) {
          if (snapshot.ready || snapshot.pending || !snapshot.sourceUrl || snapshot.keys.some((key) => baseline.has(key))) continue;
          if (await this.isMediaSourceReady(page, snapshot, "video")) snapshot.ready = true;
        }
      }
      last = selectGeneratedMedia(snapshots, {
        baselineKeys: job.baselineMediaKeys,
        expectedCount: job.outputs,
        claimedKeys: context.claimedKeys,
        newerUnresolvedOutputs: context.newerUnresolvedOutputs,
        networkMediaIds: this.generationWatches.get(job.id)?.ids ?? [],
      });
      if (last.kind === "ready") {
        this.generationWatches.delete(job.id);
        return last.assets;
      }
      if (last.reason === "baseline_not_visible") await this.scrollGalleryToTop(page);
      await page.waitForTimeout(2_000);
    }
    return null;
  }

  private async throwIfGenerationFailed(page: Page, failureFloor: number): Promise<void> {
    if (await this.failureSignals(page) <= failureFloor) return;
    const reason = await this.failedTileMessage(page);
    throw new FlowError(
      "generation_failed",
      `Flow reported that the generation failed${reason ? `: "${reason}"` : " or requires attention."}`,
      /demand|try again later|refund/i.test(reason)
        ? ["This is a temporary Flow capacity problem; Flow refunds the credits. Wait a few minutes and submit the request again."]
        : ["Report Flow's message to the user; change the prompt or settings if Flow rejected them."],
    );
  }

  /** New generations appear at the top of the gallery; bring it back there if it scrolled away. */
  private async scrollGalleryToTop(page: Page): Promise<void> {
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      let element: Element | null = document.querySelector("flow-grid-tile-container");
      while (element) {
        if (element.scrollTop > 0) element.scrollTop = 0;
        element = element.parentElement;
      }
    }).catch(() => undefined);
  }

  /** The text Flow shows on the newest failed tile, e.g. "Flow is experiencing high demand…". */
  private async failedTileMessage(page: Page): Promise<string> {
    return page.locator("flow-grid-tile-container").evaluateAll((tiles) => {
      for (const tile of tiles) {
        const text = ((tile as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
        if (/failed|falh|error/i.test(text)) return text.replace(/^warning\s*/i, "").slice(0, 300);
      }
      return "";
    }).catch(() => "");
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
    delete job.upscaleError;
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
      // Flow upscales on its servers ("Upscaling your video…") and delivers the file as a browser
      // download when done; flow_job_status asks for it again later (see refreshUpscale).
      await this.store.updateJob(job, "upscaling", { upscaleRequestedAt: new Date().toISOString() });
      return false;
    }
    await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(await this.withVideoIds(page, job.mediaType, generated)) });
    return true;
  }

  /**
   * A submitted upscale finishes on Flow's servers and is delivered as a browser download, which is
   * lost if the page closed first. Asking for the same option again downloads the finished file; to
   * avoid queueing duplicate upscales, it is re-requested at most every UPSCALE_RETRY_MS.
   */
  private async refreshUpscale(page: Page, job: FlowJob, waitSeconds: number): Promise<FlowJob> {
    const requestedAt = Date.parse(job.upscaleRequestedAt ?? job.updatedAt);
    if (Date.now() - requestedAt < UPSCALE_RETRY_MS) return job;
    const [snapshot] = await this.trackedSnapshots(page, job);
    const tile = this.mediaLocator(page, "video").nth(snapshot!.index);
    await this.readVideoDownloadOptions(page, tile);
    const choice = await this.findVisibleMenuOption(page, job.chosenUpscale!);
    if (!choice) {
      await this.dismissOverlays(page);
      throw new FlowError("ui_changed", `Flow no longer offers '${job.chosenUpscale}' for this video.`);
    }
    const download = page.waitForEvent("download", { timeout: Math.max(15, waitSeconds) * 1_000 }).catch(() => null);
    await choice.click();
    await this.store.updateJob(job, "upscaling", { upscaleRequestedAt: new Date().toISOString() });
    const file = await download;
    await this.dismissOverlays(page);
    if (!file) return job;
    await this.saveCapturedDownload(job, file, job.chosenUpscale!);
    await this.recordCreditsSpent(page, job);
    return job;
  }

  /**
   * Flow's /asb/<token> media URLs are re-issued over time, so a video's durable identity is the
   * content id its playable URL redirects to (googlevideo.com …&id=<hex>).
   */
  private async videoContentId(page: Page, tile: Locator): Promise<string | undefined> {
    const source = await this.tileVideoSource(page, tile);
    if (!source) return undefined;
    try {
      const response = await page.context().request.get(source, { maxRedirects: 0, timeout: 15_000 });
      const location = response.headers()["location"] ?? "";
      await response.dispose();
      return new URL(location).searchParams.get("id") ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Adds each generated video's durable content id to its identity keys. */
  private async withVideoIds(page: Page, type: MediaType, snapshots: MediaSnapshot[]): Promise<MediaSnapshot[]> {
    if (type !== "video") return snapshots;
    const tiles = this.mediaLocator(page, "video");
    for (const snapshot of snapshots) {
      const id = await this.videoContentId(page, tiles.nth(snapshot.index));
      if (id) snapshot.keys = [...new Set([...snapshot.keys, `video-id:${id}`])];
    }
    return snapshots;
  }

  /** Finds a video job's tiles by content id after their URL tokens changed (Videos view only). */
  private async resolveByVideoId(page: Page, job: FlowJob): Promise<MediaSnapshot[] | null> {
    if (job.mediaType !== "video") return null;
    const wanted = (job.generatedAssets ?? []).map((asset) => asset.keys.find((key) => key.startsWith("video-id:")));
    if (!wanted.length || wanted.some((key) => !key)) return null;
    const videos = await firstVisible([page.getByRole("button", { name: /videos$/i })]);
    if (videos) {
      await videos.click();
      await page.waitForTimeout(2_000);
    }
    const snapshots = await this.mediaSnapshots(page, "video");
    const tiles = this.mediaLocator(page, "video");
    const resolved: MediaSnapshot[] = [];
    for (const key of wanted) {
      let match: MediaSnapshot | undefined;
      for (const snapshot of snapshots) {
        if (resolved.includes(snapshot)) continue;
        if (`video-id:${await this.videoContentId(page, tiles.nth(snapshot.index))}` === key) {
          match = snapshot;
          break;
        }
      }
      if (!match) return null;
      match.keys = [...new Set([...match.keys, key!])];
      resolved.push(match);
    }
    return resolved;
  }

  /** The job's tracked tiles, waiting for a freshly opened project gallery to load them. */
  private async trackedSnapshots(page: Page, job: FlowJob): Promise<MediaSnapshot[]> {
    // The gallery only renders tiles near the viewport, so an older asset may need scrolling to.
    const deadline = Date.now() + 60_000;
    let lastSignature = "";
    let unchangedScrolls = 0;
    for (;;) {
      const snapshots = await this.mediaSnapshots(page, job.mediaType);
      try {
        return this.resolveTrackedMedia(snapshots, job);
      } catch (error) {
        if (!(error instanceof FlowError) || error.code !== "generated_asset_not_found" || Date.now() > deadline) throw error;
      }
      const signature = (await page.locator("flow-grid-tile-container").evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("aria-label")).join("|")).catch(() => ""));
      unchangedScrolls = signature === lastSignature ? unchangedScrolls + 1 : 0;
      lastSignature = signature;
      // Wait for the first render, then scroll down until the end of the gallery stops changing it.
      if (unchangedScrolls >= 4) {
        const byContent = await this.resolveByVideoId(page, job);
        if (byContent) return byContent;
        throw new FlowError("generated_asset_not_found", "Flow no longer exposes a unique match for this job's generated asset. Refusing to download a different gallery item.");
      }
      const gallery = page.locator("flow-grid-tile-container").last();
      if (await gallery.count()) {
        await gallery.scrollIntoViewIfNeeded().catch(() => undefined);
        await page.mouse.wheel(0, 1_200).catch(() => undefined);
      }
      await page.waitForTimeout(1_000);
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
        if (job.mediaType === "image") {
          // A gallery thumbnail URL ("…/asb/<token>=s512-rw") also exists for the full image.
          let mismatch = generatedImageMismatch(imageDimensions(body), job.aspectRatio);
          const full = mismatch ? fullSizeAssetUrl(sourceUrl) : undefined;
          if (mismatch && full) {
            const retry = await page.context().request.get(full, { timeout: 120_000 }).catch(() => undefined);
            const retryType = retry?.headers()["content-type"]?.toLowerCase() ?? "";
            if (retry?.ok() && retryType.startsWith("image/")) {
              const retryBody = await retry.body();
              const retryMismatch = generatedImageMismatch(imageDimensions(retryBody), job.aspectRatio);
              if (!retryMismatch) {
                body = retryBody;
                contentType = retryType;
              }
              mismatch = retryMismatch;
            }
            await retry?.dispose().catch(() => undefined);
          }
          if (mismatch) {
            throw new FlowError(
              "generated_asset_not_found",
              `The gallery item tracked for job ${job.id} is not this generation: ${mismatch}. Refusing to save a different image.`,
              ["Report this to the user and generate the image again; do not download another gallery item."],
            );
          }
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
      await this.openProject(page);
      const projectUrl = canonicalFlowProjectUrl(page.url());
      const creditsBefore = await this.readCreditBalance(page);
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
      const screenshot = await this.captureDiagnostic(page, `character-${safeFileStem(request.name || "created")}`);
      const creditsSpent = portraitReady ? await this.creditsSpentSince(page, projectUrl, creditsBefore) : undefined;
      return {
        ...base,
        status: portraitReady && done ? "created" : "submitted",
        characterId,
        ...(creditsSpent !== undefined ? { creditsSpent } : {}),
        appliedSettings,
        message: portraitReady && done
          ? "The character was generated and saved in the project's Characters (credits were spent)."
          : "Flow is still rendering the character's portrait (credits were spent). Call flow_list_characters later to confirm it.",
        screenshot,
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
      if (job.kind === "extend") {
        throw new FlowError("unsupported_option", `Job ${job.id} is an extended version in a clip's History, which Flow's gallery does not offer for scenes; use its downloaded file instead.`);
      }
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

  /**
   * Downloads a Flow scene as one rendered video through its tile menu (Scenes → ⋮ → Download).
   * Flow renders the timeline on request, so the browser waits for the download to start.
   */
  async downloadScene(request: { accountId?: string; sceneName: string; flowProject?: string; outputDirectory: string; fileName?: string; timeoutSeconds: number }): Promise<{ sceneName: string; projectUrl: string; downloadedFile: string; sizeBytes: number }> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, true);
      await this.openProject(page, request.flowProject);
      await this.gotoSection(page, "scenes");
      const tile = page.locator("flow-grid-tile-container").filter({ has: page.locator("flow-scene-tile") })
        .and(page.locator(`[aria-label="${request.sceneName.replace(/"/g, '\\"')}"]`)).first();
      if (!(await tile.isVisible().catch(() => false))) {
        const names = await page.locator("flow-grid-tile-container").filter({ has: page.locator("flow-scene-tile") })
          .evaluateAll((tiles) => tiles.map((item) => item.getAttribute("aria-label") ?? "").filter(Boolean));
        throw new FlowError("validation_error", `No scene named '${request.sceneName}' in this project.`, names.length ? [`Scenes: ${names.join("; ")}`] : ["Create one with flow_create_scene."]);
      }
      await this.openAssetMenu(page, tile);
      const download = await firstVisible([page.getByRole("menuitem").filter({ has: page.locator(ICON, { hasText: /^download$/ }) })]);
      if (!download) {
        await this.dismissOverlays(page);
        throw new FlowError("ui_changed", "The scene's menu no longer offers Download.");
      }
      await mkdir(request.outputDirectory, { recursive: true });
      const captured = page.waitForEvent("download", { timeout: request.timeoutSeconds * 1_000 });
      const itemsBefore = await visibleCount(page.getByRole("menuitem"));
      await download.hover({ force: true });
      await page.waitForTimeout(800);
      if (await visibleCount(page.getByRole("menuitem")) > itemsBefore) {
        // A resolution submenu: take the first (original) choice that is not disabled.
        const entries = page.getByRole("menuitem");
        let chosen = false;
        for (let index = itemsBefore; index < await entries.count() && !chosen; index += 1) {
          const entry = entries.nth(index);
          if (!(await entry.isVisible().catch(() => false)) || await entry.getAttribute("aria-disabled") === "true") continue;
          await entry.click();
          chosen = true;
        }
      } else {
        await download.click();
      }
      let file: Download;
      try {
        file = await captured;
      } catch {
        await this.dismissOverlays(page);
        throw new FlowError("download_failed", `Flow did not start the scene download within ${request.timeoutSeconds} seconds.`);
      }
      await this.dismissOverlays(page);
      const extension = path.extname(file.suggestedFilename()) || ".mp4";
      const destination = path.join(request.outputDirectory, `${safeFileStem(request.fileName || request.sceneName)}-${Date.now().toString(36)}${extension}`);
      await file.saveAs(destination);
      const probe = await probeMedia(destination);
      return { sceneName: request.sceneName, projectUrl: canonicalFlowProjectUrl(page.url()), downloadedFile: destination, sizeBytes: probe.sizeBytes };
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
      await this.openProject(page);
      const projectUrl = canonicalFlowProjectUrl(page.url());
      const creditsBefore = await this.readCreditBalance(page);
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
      const creditsSpent = finished ? await this.creditsSpentSince(page, projectUrl, creditsBefore) : undefined;
      return {
        ...base,
        appliedSettings,
        status: finished ? "completed" : "submitted",
        framesGenerated: frames,
        ...(creditsSpent !== undefined ? { creditsSpent } : {}),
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
