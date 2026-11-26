#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FLOW_ACCOUNT_GUIDANCE, FLOW_AGENT_INSTRUCTIONS, FLOW_TOOL_GUARD } from "./agent-contract.js";
import { BrowserManager, findBrowserExecutable } from "./browser-manager.js";
import { CookieBridge } from "./cookie-bridge.js";
import { errorText, FlowError } from "./errors.js";
import { FlowAdapter } from "./flow-adapter.js";
import { FLOW_SECTIONS, type FlowSection } from "./navigation.js";
import { assertExistingFiles, requireAbsoluteDirectory } from "./paths.js";
import { FlowStore, isRecoverableAccount } from "./store.js";
import type { FlowJob, GenerationRequest, UiCapabilities } from "./types.js";

const SERVER_VERSION = "0.4.0";
const store = new FlowStore();
await store.initialize();
const browsers = new BrowserManager(store);
const cookieBridge = new CookieBridge();
await cookieBridge.start();
const flow = new FlowAdapter(store, browsers, cookieBridge);
const extensionDirectory = fileURLToPath(new URL("../extension/", import.meta.url));

const server = new McpServer({
  name: "flow-mcp",
  version: SERVER_VERSION,
  description: "Automates Google Flow through user-owned, persistent Chromium sessions and saves generated media locally.",
}, {
  instructions: FLOW_AGENT_INSTRUCTIONS,
});

function ok(value: string | FlowJob | UiCapabilities | unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  };
}

function failed(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: errorText(error) }], isError: true };
}

const accountId = z
  .string()
  .min(1)
  .max(48)
  .describe("Local account profile ID such as 'personal' or 'studio'. Each managed ID has an isolated persistent Chromium profile.");
const connectedAccountId = accountId.optional().describe(FLOW_ACCOUNT_GUIDANCE);
const upscale = z
  .string()
  .min(2)
  .max(80)
  .describe("Exact normalized upscale ID returned by flow_inspect_account (for example 1080p, 2x, or 4k), none, or highest_available. Unsupported and unavailable choices fail explicitly.");
const referenceFiles = z
  .array(z.string())
  .default([])
  .describe("Absolute paths to optional local images or videos to attach as Flow references/ingredients/frames.");
const outputDirectory = z
  .string()
  .describe("Absolute directory where downloads and .flow.json manifests are saved, e.g. C:\\project\\public\\generated\\flow.");
const timeoutSeconds = z
  .number()
  .int()
  .min(15)
  .max(900)
  .default(600)
  .describe("Maximum seconds to wait for this generation or upscale. A timeout leaves a persistent job that can be polled.");
const ingredients = z
  .array(z.string().min(1).max(120))
  .max(10)
  .default([])
  .describe("Names of existing project assets to add as ingredients, exactly as Flow shows them: characters from flow_list_characters (keeps a character consistent across clips), or image/video titles.");
const frameSource = z
  .string()
  .min(1)
  .max(1000)
  .describe("An absolute path to a local image, or the name of an image already in the Flow project.");
const confirmCreditSpend = z
  .literal(true)
  .describe("Must be true. Confirms the user explicitly authorized this operation to consume Google Flow/AI credits.");
const confirmCreditSpendUnlessDryRun = z
  .literal(true)
  .optional()
  .describe("Must be true for a real run: confirms the user explicitly authorized this operation to consume Google Flow/AI credits. Not needed when dryRun=true.");
const maxCredits = z
  .number()
  .int()
  .min(0)
  .max(100_000)
  .optional()
  .describe("Credit cap for this call. The MCP reads the cost Flow quotes before submitting and refuses (credit_limit_exceeded, nothing spent) when the quote is higher, or when Flow shows no quote at all. Set it to the budget the user approved.");
const dryRun = z
  .boolean()
  .default(false)
  .describe("true = apply the settings in Flow and return its credit quote and the balance WITHOUT submitting: no job, no credits. Use it to show the user the cost before a paid run.");

function requireSpendConfirmation(input: { dryRun: boolean; confirmCreditSpend?: true | undefined }): void {
  if (!input.dryRun && input.confirmCreditSpend !== true) {
    throw new FlowError("validation_error", "confirmCreditSpend must be true for a real run (or set dryRun=true to only read the quote).");
  }
}

server.registerTool(
  "flow_help",
  {
    title: "What Can Google Flow MCP Do?",
    description: "Call this when the user asks what Google Flow MCP can do, how to use it, or for example requests. Returns a concise multilingual-ready capability guide without opening a browser or spending credits.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const accounts = await store.listAccounts();
      return ok({
        product: "Google Flow MCP",
        summary: "Create Google Flow videos and images from natural-language requests, discover the exact options on the connected account, use real Flow upscaling, and download validated media into the user's project.",
        capabilities: [
          "Generate one or more videos with live Flow video models such as Omni 1.2 Flash or Veo 3.1 Lite",
          "Make a clip longer without a cut with Flow's Extend, one segment per call (flow_extend_video)",
          "Show Flow's credit quote and the balance before spending (dryRun) and cap a call's cost (maxCredits)",
          "Say in every error whether Flow billed it and what to do next (Charged / Next action)",
          "Generate or edit images with the available Nano Banana variants (Pro, 2.1, 2 Lite)",
          "Use prompts in any language",
          "Select live aspect ratios, output counts, and video durations exactly as Flow offers them; unsupported values fail before any credits are spent",
          "Attach local image/video references, ingredients, or frames",
          "Use Flow's available video upscale options such as 1080p or highest_available",
          "Report the credit cost Flow shows before each submission (creditEstimate on the job)",
          "Track each job's exact generated assets so gallery reordering cannot substitute an older file",
          "Download media plus reproducibility manifests, hashes, and optional FFprobe metadata",
          "Keep multiple Google Flow accounts in isolated local sessions",
          "Generate reusable characters in the project's Characters (flow_create_character, flow_list_characters)",
          "Assemble generated videos into a Flow scene timeline (flow_create_scene)",
          "Generate consistent shot grids with the Grid Architect tool and save the grid image (flow_grid_architect)",
          "List My Tools, Community and Template tools and scan Flow sections for diagnostics (flow_list_tools, flow_discover_ui)",
        ],
        exampleRequests: [
          "Create one 16:9 Omni 1.2 Flash video of a glass jellyfish floating through a rainy neon city and save it in my project.",
          "How many credits would a 360p vertical test clip cost? Do not generate yet.",
          "Extend that clip by one more segment where the jellyfish swims out of frame.",
          "Generate a vertical 9:16 image with Nano Banana 2.1 using this reference image.",
          "Inspect my Flow account and tell me which models, ratios, durations, output counts, and upscales are available.",
          "Upscale the last generated video to the highest option my Flow account currently offers.",
          "Download the finished clip into my Remotion public/generated/flow folder.",
        ],
        connectedAccountIds: accounts.accounts.filter((account) => account.connectionStatus === "connected").map((account) => account.id),
        defaultAccountId: accounts.defaultAccountId,
        ready: Boolean(accounts.defaultAccountId),
        agentInstruction: "Answer the user in their language with relevant examples. For generation, call flow_list_accounts, flow_inspect_account, then the matching flow_generate_* tool; never operate the Flow website with generic browser tools.",
      });
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_health",
  {
    title: "Check Google Flow MCP Health",
    description: `Call when unsure whether Flow MCP can work right now: before a batch of generations, after an error, or when the user asks if Flow is connected. Returns status (ok, needs_login, access_unavailable, no_account, browser_missing, ui_changed, error), a one-line summary and the exact nextAction. Default mode reads local state only; live=true opens the saved profile to confirm the Flow login; deep=true also checks that the project page still has every control the generation tools use. Never generates or spends credits. ${FLOW_TOOL_GUARD}`,
    inputSchema: {
      accountId: connectedAccountId,
      live: z.boolean().default(true).describe("Open the saved browser profile and confirm it reaches the Flow workspace (about 10-20 s)."),
      deep: z.boolean().default(false).describe("Also open a project and verify the generation controls (prompt, settings popover, model menu, Start generation) still exist. Implies live."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: acct, live, deep }) => {
    try {
      const accounts = await store.listAccounts();
      const accountIdToCheck = acct ?? accounts.defaultAccountId;
      const account = accounts.accounts.find((item) => item.id === accountIdToCheck);
      let browserExecutable: string | undefined;
      let browserError: string | undefined;
      try {
        browserExecutable = findBrowserExecutable();
      } catch (error) {
        browserError = errorText(error);
      }
      const recentJobs = await store.listJobs(24 * 60 * 60 * 1000);
      const jobs = {
        active: recentJobs.filter((job) => !["completed", "failed", "needs_attention"].includes(job.status))
          .map((job) => ({ id: job.id, status: job.status, mediaType: job.mediaType, updatedAt: job.updatedAt })),
        recentFailures: recentJobs.filter((job) => job.status === "failed" || job.status === "needs_attention").slice(0, 5)
          .map((job) => ({ id: job.id, error: job.error, updatedAt: job.updatedAt })),
      };
      const base = {
        server: { version: SERVER_VERSION, dataDir: store.dataDir, browserExecutable, ...(browserError ? { browserError } : {}) },
        loginBridge: cookieBridge.status(),
        accounts: accounts.accounts.map((item) => ({
          id: item.id,
          connectionStatus: item.connectionStatus,
          isDefault: item.id === accounts.defaultAccountId,
          lastConnectedAt: item.lastConnectedAt,
          lastValidatedAt: item.lastValidatedAt,
          lastValidationError: item.lastValidationError,
        })),
        jobs,
      };
      const report = (status: string, summary: string, nextAction: string, extra: Record<string, unknown> = {}) =>
        ok({ status, summary, nextAction, ...extra, ...base });

      if (!browserExecutable) {
        return report("browser_missing", "No Chromium or Chrome executable was found for the managed browser.", "Tell the user to install Google Chrome or Chromium, or set FLOW_MCP_BROWSER_EXECUTABLE.");
      }
      if (!account) {
        return report("no_account", "No Flow account is connected to this MCP.", "Call flow_begin_account_connection and follow its user instructions.");
      }
      if (!live && !deep) {
        const usable = account.connectionStatus === "connected" || isRecoverableAccount(account);
        return report(
          usable ? "ok" : account.connectionStatus === "access_unavailable" ? "access_unavailable" : "needs_login",
          usable
            ? `Account '${account.id}' has a saved Flow session (not re-checked; use live=true to confirm).`
            : `Account '${account.id}' has no usable Flow session (${account.connectionStatus}).`,
          usable ? "Proceed with the requested Flow tool." : "Call flow_begin_account_connection and follow its user instructions.",
        );
      }
      const checked = await flow.healthCheck(account.id, deep);
      if (!checked.live.workspaceAvailable) {
        return checked.live.signedIn
          ? report("access_unavailable", `Google is signed in on '${account.id}', but Flow shows its public page instead of the workspace.`, "Tell the user this Google account has no Flow access; reconnect with an account that has it.", { live: checked.live })
          : report("needs_login", `The saved Flow session of '${account.id}' is signed out.`, "Call flow_begin_account_connection, then ask the user to click Connect Flow in the extension.", { live: checked.live });
      }
      if (checked.ui?.missing.length) {
        return report("ui_changed", `Signed in, but the Flow page is missing controls the MCP uses: ${checked.ui.missing.join(", ")}.`, "Do not retry generations; tell the user Flow's interface changed and the MCP needs an update.", { live: checked.live, ui: checked.ui });
      }
      return report("ok", `Account '${account.id}' is signed in to Flow${deep ? " and every generation control is present" : ""}.`, "Proceed with the requested Flow tool.", { live: checked.live, ...(checked.ui ? { ui: checked.ui } : {}) });
    } catch (error) {
      return ok({ status: "error", summary: errorText(error), nextAction: "Report this error to the user; do not fall back to browser automation." });
    }
  },
);

server.registerTool(
  "flow_list_accounts",
  {
    title: "List Google Flow Accounts",
    description: `MANDATORY FIRST STEP for Google Flow work. Returns readyForGeneration and the verified default account. When readyForGeneration=true, use defaultAccountId and DO NOT call either account-connection tool. ${FLOW_TOOL_GUARD}`,
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const accounts = await store.listAccounts();
      const connectedAccountIds = accounts.accounts.filter((account) => account.connectionStatus === "connected").map((account) => account.id);
      const defaultAccount = accounts.accounts.find((account) => account.id === accounts.defaultAccountId);
      // A previously connected default whose last check looked signed out is re-verified by the
      // next tool call instead of forcing the user through the extension again.
      const sessionRecheckPending = Boolean(defaultAccount && isRecoverableAccount(defaultAccount));
      const readyForGeneration = Boolean(defaultAccount && (connectedAccountIds.includes(defaultAccount.id) || sessionRecheckPending));
      return ok({
        ...accounts,
        connectedAccountIds,
        readyForGeneration,
        sessionRecheckPending,
        connectionRequired: !readyForGeneration,
        agentInstruction: sessionRecheckPending
          ? `Use '${accounts.defaultAccountId}': its saved session is re-verified automatically on the next tool call (call flow_inspect_account). Start the begin/complete account connection only if a tool then returns login_required.`
          : readyForGeneration
          ? `ACCOUNT IS ALREADY CONNECTED. Use '${accounts.defaultAccountId}'. Call flow_inspect_account next. DO NOT call flow_begin_account_connection, flow_complete_account_connection, flow_login_bridge_status, PowerShell, or browser/computer-use tools.`
          : "No verified default account exists. Call flow_begin_account_connection, STOP and tell the user to click Connect Flow in the extension, then wait for their reply before calling flow_complete_account_connection.",
      });
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_login_bridge_status",
  {
    title: "Check Flow Login Bridge",
    description: "Login diagnostic only. Reports whether the localhost Flow Login Bridge is waiting for the Chromium extension. Do not use this for generation and do not open Flow with browser tools. Normally call flow_list_accounts first.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      return ok(cookieBridge.status());
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_begin_account_connection",
  {
    title: "Begin Google Flow Account Connection",
    description: `FIRST CONNECTION STEP. Returns the exact user instructions and extension path immediately; it never blocks waiting for a click. After this response, STOP and tell the user to open Flow Login Bridge in their normal signed-in Chromium, click Connect Flow, and reply when the popup says Session sent. Do not call the completion tool until the user replies. ${FLOW_TOOL_GUARD}`,
    inputSchema: {
      accountId: accountId.optional().describe("Optional intended local account ID, used only to make the returned instructions specific."),
      label: z.string().max(100).optional().describe("Optional intended local label, used only in the returned connection plan."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ accountId: id, label }) => {
    try {
      const accounts = await store.listAccounts();
      const connectedDefault = accounts.defaultAccountId
        ? accounts.accounts.find((account) => account.id === accounts.defaultAccountId && account.connectionStatus === "connected")
        : undefined;
      if (connectedDefault && (!id || id === connectedDefault.id)) {
        return ok({
          status: "ALREADY_CONNECTED",
          accountId: connectedDefault.id,
          readyForGeneration: true,
          connectionRequired: false,
          nextTool: "flow_inspect_account",
          agentInstruction: `Use connected account '${connectedDefault.id}'. DO NOT ask the user to reconnect and DO NOT run browser or process diagnostics.`,
        });
      }
      const connection = cookieBridge.armForSession(300);
      const { connectionId, ...bridge } = connection;
      return ok({
        status: "USER_ACTION_REQUIRED",
        accountId: id,
        label,
        connectionId,
        bridge,
        extensionDirectory,
        userMessage: [
          "Open your normal Chromium browser—the one where your Google accounts are already signed in.",
          "Open the Flow Login Bridge extension.",
          "Click Connect Flow.",
          "Wait until the popup says: Session sent.",
          "Return here and say: connected.",
        ],
        nextTool: "flow_complete_account_connection",
        connectedAccountIds: accounts.accounts.filter((account) => account.connectionStatus === "connected").map((account) => account.id),
        agentInstruction: "STOP NOW. Show userMessage to the user in their language and wait for their reply. Preserve connectionId, but do not call flow_complete_account_connection in this turn.",
      });
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_complete_account_connection",
  {
    title: "Complete Google Flow Account Connection",
    description: `SECOND CONNECTION STEP. Call only after the user confirms they clicked Connect Flow and the extension popup says Session sent. Before calling, tell the user that a temporary Google chooser will open and they should click the desired existing account. Requires the begin-step connectionId and explicit user confirmation; if the session was not sent it fails immediately instead of blocking. ${FLOW_TOOL_GUARD}`,
    inputSchema: {
      connectionId: z.string().uuid().describe("Required token returned by flow_begin_account_connection. Never invent or reuse it."),
      userConfirmedSessionSent: z.literal(true).describe("Must be true only after the user explicitly says the extension popup displayed Session sent."),
      accountId: accountId.optional().describe("Optional local ID. Omit for the simplest setup; a safe ID is created automatically."),
      label: z.string().max(100).optional().describe("Optional local label. Omit to use the transferred Chromium profile name."),
      chooseGoogleAccount: z.boolean().default(true).describe("Keep true to show Google's chooser populated with the transferred existing accounts."),
      waitForAccountSelectionSeconds: z.number().int().min(30).max(900).default(300).describe("Time for the user to click an existing account in the temporary Google chooser and for Flow to load."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ connectionId, accountId: id, label, chooseGoogleAccount, waitForAccountSelectionSeconds }) => {
    try {
      cookieBridge.assertSessionReady(connectionId);
      return ok(await flow.connectAccount(id, label, {
        browserMode: "extension",
        chooseGoogleAccount,
        waitForBridgeSeconds: 1,
        waitForAccountSelectionSeconds,
      }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_inspect_account",
  {
    title: "Inspect Google Flow Account UI",
    description: `MANDATORY before generation. Verifies the real Flow workspace and returns a language-independent live capability map. A landing page returns workspaceAvailable=false and a stop instruction; never browse or scroll it. ${FLOW_TOOL_GUARD}`,
    inputSchema: { accountId: connectedAccountId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: id }) => {
    try {
      return ok(await flow.inspect(id));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_generate_video",
  {
    title: "Generate and Download a Google Flow Video",
    description: `THE REQUIRED AND EXCLUSIVE PATH for every Google Flow video request. Submits one persistent job, waits briefly, and returns. If status=processing, poll flow_job_status with the SAME job ID; never generate again. It optionally upscales and downloads locally. Never open or control Flow with browser/computer-use tools. Requires explicit credit authorization.`,
    inputSchema: {
      accountId: connectedAccountId,
      prompt: z.string().min(3).max(20_000).describe("Video prompt in any language, describing subject, action, setting, camera, lighting, style, and audio as desired."),
      flowProject: z.string().max(200).optional().describe("Existing Flow project to use: its name as shown on the Flow dashboard, or its URL (e.g. a previous job's flowProjectUrl). If omitted, the most recently edited project is used, or a new one is created."),
      model: z.string().default("ui-default").describe("Normalized video model ID returned by flow_inspect_account, e.g. omni-1-1-flash, veo-3-1-lite, veo-3-1-fast, or veo-3-1-quality. Exact visible labels are also accepted. Use ui-default to keep the selected model."),
      aspectRatio: z.string().regex(/^(?:ui-default|\d+:\d+)$/).default("ui-default").describe("Exact video aspect ratio returned by flow_inspect_account, or ui-default."),
      durationSeconds: z.number().int().min(1).max(120).optional().describe("Clip length in seconds, exactly one of durationsByMedia.video from flow_inspect_account (e.g. 4, 6, 8, 10). Omit to keep Flow's selected duration."),
      outputs: z.number().int().min(1).max(4).default(1).describe("Number of generated video outputs requested from Flow. Credits are typically charged per generation."),
      referenceFiles,
      ingredients,
      videoMode: z.enum(["ingredients", "frames"]).optional().describe("Flow video mode. frames animates from startFrame (and optionally to endFrame); ingredients (Flow's default) uses referenceFiles/ingredients. Set automatically to frames when startFrame or endFrame is given."),
      startFrame: frameSource.optional().describe("First frame for videoMode=frames: an absolute image path or a project image name."),
      endFrame: frameSource.optional().describe("Optional last frame for videoMode=frames: an absolute image path or a project image name."),
      startFrameFromJob: z.string().uuid().optional().describe("Continue from the last frame of an earlier finished video job (same account): the MCP extracts that frame and starts this clip from it, in the same Flow project. Use to chain clips into a continuous sequence. Implies videoMode=frames; combine with endFrame if needed."),
      resolution: z.string().max(10).optional().describe("Generation resolution exactly as flow_inspect_account lists in videoResolutions, e.g. 360p for fast drafts or 720p. Omit to keep Flow's selection."),
      upscale: upscale.default("none"),
      outputDirectory,
      fileName: z.string().max(120).optional().describe("Optional safe file stem. The job ID and downloaded extension are added automatically."),
      download: z.boolean().default(true).describe("When true, download ready outputs immediately. When false, leave them in Flow and return the job."),
      timeoutSeconds,
      maxCredits,
      dryRun,
      confirmCreditSpend: confirmCreditSpendUnlessDryRun,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    try {
      requireSpendConfirmation(input);
      const account = await store.requireConnectedAccount(input.accountId);
      const request: GenerationRequest = {
        accountId: account.id,
        mediaType: "video",
        prompt: input.prompt,
        outputs: input.outputs,
        referenceFiles: assertExistingFiles(input.referenceFiles),
        ...videoModeFields(input),
        ...(input.startFrameFromJob ? { startFrameFromJob: input.startFrameFromJob } : {}),
        upscale: input.upscale,
        outputDirectory: requireAbsoluteDirectory(input.outputDirectory),
        download: input.download,
        timeoutSeconds: input.timeoutSeconds,
        ...(input.flowProject ? { flowProject: input.flowProject } : {}),
        ...(input.model !== "ui-default" ? { model: input.model } : {}),
        ...(input.aspectRatio !== "ui-default" ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.durationSeconds ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.fileName ? { fileName: input.fileName } : {}),
        ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
      };
      return ok(input.dryRun ? await flow.previewGeneration(request) : await flow.generate(request));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_generate_image",
  {
    title: "Generate and Download a Google Flow Image",
    description: `THE REQUIRED AND EXCLUSIVE PATH for every Google Flow image request. Submits one persistent job, waits briefly, and returns. If status=processing, poll flow_job_status with the SAME job ID; never generate again. It generates or edits through the verified workspace and downloads locally. Never open or control Flow with browser/computer-use tools. Requires explicit credit authorization.`,
    inputSchema: {
      accountId: connectedAccountId,
      prompt: z.string().min(3).max(20_000).describe("Detailed image prompt or edit instruction in any language."),
      flowProject: z.string().max(200).optional().describe("Existing Flow project to use: its name as shown on the Flow dashboard, or its URL (e.g. a previous job's flowProjectUrl). If omitted, the most recently edited project is used, or a new one is created."),
      model: z.string().default("ui-default").describe("Normalized image model ID returned by flow_inspect_account, e.g. nano-banana-pro, nano-banana-2-1, or nano-banana-2-lite. Exact visible labels are also accepted. Use ui-default to keep the selected model."),
      aspectRatio: z.string().regex(/^(?:ui-default|\d+:\d+)$/).default("ui-default").describe("Exact image aspect ratio returned by flow_inspect_account, or ui-default."),
      outputs: z.number().int().min(1).max(4).default(1).describe("Number of image outputs requested."),
      referenceFiles,
      ingredients,
      outputDirectory,
      fileName: z.string().max(120).optional().describe("Optional safe file stem. The job ID and downloaded extension are added automatically."),
      download: z.boolean().default(true).describe("Download ready outputs when true; otherwise return the Flow job without downloading."),
      timeoutSeconds,
      maxCredits,
      dryRun,
      confirmCreditSpend: confirmCreditSpendUnlessDryRun,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    try {
      requireSpendConfirmation(input);
      const account = await store.requireConnectedAccount(input.accountId);
      const request: GenerationRequest = {
        accountId: account.id,
        mediaType: "image",
        prompt: input.prompt,
        outputs: input.outputs,
        referenceFiles: assertExistingFiles(input.referenceFiles),
        ...(input.ingredients.length ? { ingredients: input.ingredients } : {}),
        upscale: "none",
        outputDirectory: requireAbsoluteDirectory(input.outputDirectory),
        download: input.download,
        timeoutSeconds: input.timeoutSeconds,
        ...(input.flowProject ? { flowProject: input.flowProject } : {}),
        ...(input.model !== "ui-default" ? { model: input.model } : {}),
        ...(input.aspectRatio !== "ui-default" ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.fileName ? { fileName: input.fileName } : {}),
        ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
      };
      return ok(input.dryRun ? await flow.previewGeneration(request) : await flow.generate(request));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_job_status",
  {
    title: "Check a Google Flow Job",
    description: `The exclusive status path for jobs returned by a Flow generation tool. Poll the SAME job ID until completed or failed; never resubmit generation. It safely finalizes any download already authorized by the original request. Never inspect Flow with generic browser/computer-use tools.`,
    inputSchema: {
      jobId: z.string().uuid().describe("UUID returned by flow_generate_video or flow_generate_image."),
      waitSeconds: z.number().int().min(0).max(60).default(10).describe("Seconds to poll before returning; use 0 for an immediate snapshot."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ jobId, waitSeconds }) => {
    try {
      return ok(waitSeconds === 0 ? await store.getJob(jobId) : await flow.refreshJob(jobId, waitSeconds));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_upscale_video",
  {
    title: "Upscale an Existing Google Flow Video Job",
    description: `The exclusive path for real Flow video upscaling. Uses live available options and rejects unavailable/upgrade-only choices. Never right-click or control Flow with generic browser/computer-use tools. May consume credits and requires explicit authorization.`,
    inputSchema: {
      jobId: z.string().uuid().describe("UUID of an existing video generation job."),
      factor: z.string().min(2).max(80).refine((value) => value !== "none", "Use a live upscale ID or highest_available, not none.").describe("Exact available upscale ID returned by flow_inspect_account, such as 1080p or 2x, or highest_available. Missing/unavailable options fail explicitly."),
      timeoutSeconds,
      confirmCreditSpend,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ jobId, factor, timeoutSeconds: timeout }) => {
    try {
      return ok(await flow.upscaleJob(jobId, factor, timeout));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_extend_video",
  {
    title: "Extend a Google Flow Video Clip",
    description: `The exclusive path to make a Flow clip longer without a cut: Flow's own Extend continues the shot (motion and audio carry across) from a finished video job, one segment per call. For N segments call it N times, each with the previous extend job's ID (Flow continues the newest version). On Omni, Flow grows the same clip in place (about +4 s, 12 credits measured by gflow on 2026-11-08); other models may return a separate clip. Returns a persistent job: poll flow_job_status with its ID; never extend again to "retry". Use dryRun=true first to see the extend model and the balance without spending. Requires explicit credit authorization. ${FLOW_TOOL_GUARD}`,
    inputSchema: {
      accountId: connectedAccountId,
      jobId: z.string().uuid().describe("Finished video job to continue: from flow_generate_video, or an earlier flow_extend_video job to add one more segment."),
      prompt: z.string().min(3).max(20_000).describe("What happens next in the same shot (camera, action, sound). Flow keeps the source clip's look and aspect ratio."),
      outputDirectory: outputDirectory.optional().describe("Absolute directory for the extended clip. Defaults to the source job's directory."),
      fileName: z.string().max(120).optional().describe("Optional safe file stem. The job ID and extension are added automatically."),
      download: z.boolean().default(true).describe("Download the extended clip when ready."),
      timeoutSeconds,
      maxCredits,
      dryRun,
      confirmCreditSpend: confirmCreditSpendUnlessDryRun,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    try {
      requireSpendConfirmation(input);
      return ok(await flow.extendVideo({
        ...(input.accountId ? { accountId: input.accountId } : {}),
        jobId: input.jobId,
        prompt: input.prompt,
        ...(input.outputDirectory ? { outputDirectory: requireAbsoluteDirectory(input.outputDirectory) } : {}),
        ...(input.fileName ? { fileName: input.fileName } : {}),
        download: input.download,
        timeoutSeconds: input.timeoutSeconds,
        ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
        dryRun: input.dryRun,
      }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_download_job",
  {
    title: "Download an Existing Google Flow Job",
    description: `The exclusive path to download an existing Flow job. Uses the exact asset identities recorded for that job and fails instead of guessing from gallery order. Never download through generic browser/computer-use tools. Saves to the configured absolute directory, validates files, writes manifests, and does not start a generation.`,
    inputSchema: { jobId: z.string().uuid().describe("Exact UUID returned by the video or image generation whose asset must be downloaded. Never substitute a different or guessed job ID.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ jobId }) => {
    try {
      return ok(await flow.downloadJob(jobId));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_create_character",
  {
    title: "Create a Character in Google Flow Character Studio",
    description: "Generates a reusable character in the open Flow project (sidebar → Characters → New character) from a description, optional uploaded reference images and model family, names it, waits for the portrait and saves it with Done. Spends credits. Returns status=created with characterId, submitted when the portrait was still rendering, or ui_discovered when nothing was submitted; a requested model that is not offered fails before anything is submitted.",
    inputSchema: {
      accountId: connectedAccountId,
      name: z.string().max(80).optional().describe("Character name applied in the character editor."),
      description: z.string().min(3).max(5000).describe("Detailed visual and character description."),
      referenceImages: referenceFiles.describe("Local absolute paths to reference photos of the character."),
      model: z.string().max(60).optional().describe("Optional model family offered on the New character page, e.g. nano-banana-2-1 or nano-banana-pro."),
      confirmCreditSpend,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ accountId: acct, name, description, referenceImages: refImages, model }) => {
    try {
      return ok(await flow.createCharacter({ accountId: acct, name, description, referenceImages: assertExistingFiles(refImages), model }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_list_characters",
  {
    title: "List Saved Characters in Google Flow",
    description: "Lists the characters saved in the current Flow project (sidebar → Characters).",
    inputSchema: {
      accountId: connectedAccountId,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: acct }) => {
    try {
      return ok(await flow.listCharacters(acct));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_create_scene",
  {
    title: "Assemble a Google Flow Scene from generated videos",
    description: "Creates a new Flow scene (the project's Scenes timeline) from videos this MCP generated: the first job's clip starts a New scene and the remaining clips are added to it in order, then the scene is optionally renamed. Takes video job IDs from flow_generate_video; it never guesses gallery items. Creating a scene does not generate media or spend credits.",
    inputSchema: {
      accountId: connectedAccountId,
      videoJobIds: z.array(z.string().uuid()).min(1).max(20).describe("IDs of ready or completed flow_generate_video jobs, in timeline order. All must belong to the same Flow project."),
      name: z.string().min(1).max(100).optional().describe("Optional scene name."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ accountId: acct, videoJobIds, name }) => {
    try {
      return ok(await flow.createScene({ accountId: acct, videoJobIds, name }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_download_scene",
  {
    title: "Download a Google Flow Scene as one video",
    description: `Downloads a scene (a timeline built with flow_create_scene or in Flow) as a single video file rendered by Flow. Does not generate media. ${FLOW_TOOL_GUARD}`,
    inputSchema: {
      accountId: connectedAccountId,
      sceneName: z.string().min(1).max(200).describe("Scene name exactly as returned by flow_create_scene or shown in Flow's Scenes."),
      flowProject: z.string().max(200).optional().describe("Project holding the scene: its dashboard name or URL (e.g. the job's flowProjectUrl). Defaults to the most recently edited project."),
      outputDirectory,
      fileName: z.string().max(120).optional().describe("Optional safe file stem; defaults to the scene name."),
      timeoutSeconds: z.number().int().min(30).max(900).default(300).describe("How long to wait for Flow to render and start the download."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: acct, sceneName, flowProject, outputDirectory: dir, fileName, timeoutSeconds: wait }) => {
    try {
      return ok(await flow.downloadScene({
        ...(acct ? { accountId: acct } : {}), sceneName, ...(flowProject ? { flowProject } : {}),
        outputDirectory: requireAbsoluteDirectory(dir), ...(fileName ? { fileName } : {}), timeoutSeconds: wait,
      }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_grid_architect",
  {
    title: "Run Google Flow Grid Architect",
    description: "Runs the Grid Architect applet from Flow Tools (Templates → Grid Architect, reusing an existing remix in My Tools) to generate a consistent grid of shots from one theme prompt. Every requested setting must be offered by the applet, otherwise the call fails with unsupported_option before anything is submitted. The managed browser stays open until the applet finishes (status=completed) or timeoutSeconds passes (status=submitted).",
    inputSchema: {
      accountId: connectedAccountId,
      themePrompt: z.string().min(3).max(5000).describe("Master prompt that drives the whole grid (the applet's Unified Theme mode)."),
      engine: z.string().max(60).optional().describe("Applet ENGINE exactly as shown, e.g. Nano Banana 2 or Nano Banana Pro. Omit to keep the applet's default."),
      ratio: z.string().max(20).optional().describe("Applet FORMAT RATIO, e.g. 16:9, 1:1, 9:16, 4:3, 3:4."),
      visualLogic: z.string().max(80).optional().describe("Applet VISUAL LOGIC, e.g. Style from References, Ultra Realistic, Cinematic Movie, Film Noir, Anime / Manga."),
      shotCount: z.number().int().min(1).max(9).optional().describe("Grid size: 4 (2x2) or 9 (3x3), as offered by the applet."),
      referenceFiles: referenceFiles.describe("Optional global reference images for the grid."),
      timeoutSeconds: z.number().int().min(30).max(900).default(300).describe("How long to keep the browser open waiting for the applet to finish."),
      outputDirectory: outputDirectory.optional().describe("Optional absolute directory to save the finished grid image (the applet's Download full grid)."),
      fileName: z.string().max(120).optional().describe("Optional safe file stem for the saved grid."),
      confirmCreditSpend,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ accountId: acct, themePrompt, engine, ratio, visualLogic, shotCount, referenceFiles: refFiles, timeoutSeconds: wait, outputDirectory: dir, fileName }) => {
    try {
      return ok(await flow.runGridArchitect({
        accountId: acct, themePrompt, engine, ratio, visualLogic, shotCount, referenceFiles: assertExistingFiles(refFiles), timeoutSeconds: wait,
        outputDirectory: dir ? requireAbsoluteDirectory(dir) : undefined, fileName,
      }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_list_tools",
  {
    title: "List Google Flow Tools Gallery",
    description: "Lists Flow Tools from the My Tools, Community and Templates tabs with author, description and source.",
    inputSchema: {
      accountId: connectedAccountId,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: acct }) => {
    try {
      return ok(await flow.listTools(acct));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "flow_discover_ui",
  {
    title: "Discover and Diagnose Google Flow UI Elements",
    description: "Scans interactive UI elements (buttons, inputs, tabs, links) in a Google Flow section. Diagnostic tool for self-healing and layout inspection.",
    inputSchema: {
      accountId: connectedAccountId,
      section: z.enum(Object.keys(FLOW_SECTIONS) as [FlowSection, ...FlowSection[]]).default("main").describe("Target Flow section to scan."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ accountId: acct, section }) => {
    try {
      return ok(await flow.discoverUi(acct, section));
    } catch (error) {
      return failed(error);
    }
  },
);

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Never let a hung browser keep the process (and its port and profile) alive.
  const forceExit = setTimeout(() => process.exit(0), 10_000);
  forceExit.unref();
  await browsers.closeAll().catch(() => undefined);
  await cookieBridge.close().catch(() => undefined);
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
// The cookie bridge's HTTP server keeps the event loop alive, so without this the process would
// outlive its MCP client, holding the bridge port, the managed Chromium, and the session file.
process.stdin.once("end", () => void shutdown());
process.stdin.once("close", () => void shutdown());

function videoModeFields(input: {
  referenceFiles: string[];
  ingredients: string[];
  videoMode?: "ingredients" | "frames" | undefined;
  startFrame?: string | undefined;
  endFrame?: string | undefined;
  startFrameFromJob?: string | undefined;
  resolution?: string | undefined;
}): Pick<GenerationRequest, "ingredients" | "videoMode" | "startFrame" | "endFrame" | "resolution"> {
  if (input.startFrameFromJob && input.startFrame) {
    throw new FlowError("validation_error", "Use either startFrame or startFrameFromJob, not both.");
  }
  const framesRequested = Boolean(input.startFrame || input.endFrame || input.startFrameFromJob);
  const videoMode = input.videoMode ?? (framesRequested ? "frames" : undefined);
  if (videoMode === "frames") {
    if (!input.startFrame && !input.endFrame && !input.startFrameFromJob) {
      throw new FlowError("validation_error", "videoMode=frames needs startFrame or startFrameFromJob (and optionally endFrame).");
    }
    if (input.referenceFiles.length || input.ingredients.length) {
      throw new FlowError("unsupported_option", "Flow's Frames mode has no ingredients: use startFrame/endFrame, or videoMode=ingredients with referenceFiles/ingredients.");
    }
  } else if (framesRequested) {
    throw new FlowError("unsupported_option", "startFrame and endFrame need videoMode=frames.");
  }
  for (const frame of [input.startFrame, input.endFrame]) {
    if (frame && path.isAbsolute(frame)) assertExistingFiles([frame]);
  }
  return {
    ...(input.ingredients.length ? { ingredients: input.ingredients } : {}),
    ...(videoMode ? { videoMode } : {}),
    ...(input.startFrame ? { startFrame: input.startFrame } : {}),
    ...(input.endFrame ? { endFrame: input.endFrame } : {}),
    ...(input.resolution ? { resolution: input.resolution } : {}),
  };
}

const transport = new StdioServerTransport();
transport.onclose = () => void shutdown();
await server.connect(transport);
console.error(`[flow-mcp] ready; data directory: ${store.dataDir}`);
