import type { ChargeState, NextAction } from "./errors.js";

export const FLOW_URL = "https://flow.google.com/";

export type MediaType = "video" | "image";
export type UpscaleFactor = string;
export type AccountConnectionStatus = "unverified" | "connected" | "needs_reconnect" | "access_unavailable";
export type JobStatus =
  | "created"
  | "configuring"
  | "submitted"
  | "processing"
  | "ready"
  | "upscaling"
  | "downloading"
  | "completed"
  | "failed"
  | "needs_attention";

export interface AccountRecord {
  id: string;
  label: string;
  createdAt: string;
  lastOpenedAt?: string;
  browserMode?: "managed" | "extension" | "attach_cdp";
  cdpUrl?: string;
  browserExecutablePath?: string;
  headlessAfterLogin?: boolean;
  connectionStatus?: AccountConnectionStatus;
  lastValidatedAt?: string;
  lastValidationError?: string;
  /** Last time this account's saved session reached the Flow workspace. */
  lastConnectedAt?: string;
}

export interface AccountOptions {
  browserMode?: "managed" | "extension" | "attach_cdp";
  cdpUrl?: string;
  browserExecutablePath?: string;
}

export interface TransferredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  hostOnly?: boolean;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "no_restriction" | "lax" | "strict" | "unspecified";
  expirationDate?: number;
}

export interface TransferredBrowserSession {
  cookies: TransferredCookie[];
  browser?: string;
  profile?: string;
  receivedAt: string;
}

export interface AccountsFile {
  version: 1;
  defaultAccountId?: string;
  accounts: AccountRecord[];
}

export interface MediaProbe {
  format?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  codec?: string;
  sizeBytes: number;
  sha256: string;
  ffprobeAvailable: boolean;
}

export interface MediaAssetIdentity {
  keys: string[];
}

export interface FlowJob {
  id: string;
  accountId: string;
  mediaType: MediaType;
  status: JobStatus;
  prompt: string;
  flowProject?: string;
  flowProjectUrl?: string;
  model?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  outputs: number;
  upscale: UpscaleFactor;
  availableUpscales?: string[];
  chosenUpscale?: string;
  upscaleSubmitted?: boolean;
  upscaleBaselineMediaKeys?: string[];
  upscaleBaselineFailureSignals?: number;
  /** When the upscale was last requested; Flow delivers it as a download once its server finishes. */
  upscaleRequestedAt?: string;
  /** Why a requested upscale was not applied; the original clip was delivered instead. */
  upscaleError?: string;
  outputDirectory: string;
  downloadRequested?: boolean;
  fileName?: string;
  downloadedFiles?: string[];
  mediaProbe?: MediaProbe[];
  error?: string;
  diagnosticScreenshot?: string;
  /** direct_generation = submitted from Flow's standard generator (Agent mode is turned off). */
  creditConfirmationMode?: "auto_approve" | "direct_generation";
  /** The cost line Flow showed in the settings popover before submission. */
  creditEstimate?: string;
  /** Account credit balance read before submission and after completion (other activity on the account also counts). */
  creditsBefore?: number;
  creditsAfter?: number;
  creditsSpent?: number;
  /** Credits measured around a separate flow_upscale_video call. */
  upscaleCreditsSpent?: number;
  /** The PNG extracted from startFrameFromJob and uploaded as this clip's first frame. */
  startFrameFile?: string;
  baselineMediaCount?: number;
  baselineMediaKeys?: string[];
  /** Failure messages already on the page before submit; only new ones fail the job. */
  baselineFailureSignals?: number;
  generatedAssets?: MediaAssetIdentity[];
  /** Set when the job failed: whether Flow may have billed it, and what to do next. */
  charged?: ChargeState;
  nextAction?: NextAction;
  /** The credit cap the caller set; the submit was refused when Flow quoted more. */
  maxCredits?: number;
  /** "extend" = continuation of an earlier video job (flow_extend_video). */
  kind?: "generation" | "extend";
  /** extend: the video job this one continues. */
  extendOf?: string;
  /** Flow's own media id of the clip (from its editor URL /project/<id>/edit/<media id>). */
  flowMediaId?: string;
  /** extend: the model chip Flow showed in extend mode, e.g. "Extend (Veo 3.1 - Lite)". */
  extendModel?: string;
  /** extend: the source clip's length before the extension. */
  sourceDurationSeconds?: number;
  /** extend: asset tokens of the clip editor's History steps before submit. */
  extendHistoryBaseline?: string[];
  /** extend: asset token of the History step the extend produced. */
  extendResultToken?: string;
  /** Extend jobs that continued this clip, oldest first. */
  extendedBy?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface GenerationRequest {
  accountId: string;
  mediaType: MediaType;
  prompt: string;
  flowProject?: string;
  model?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  outputs: number;
  referenceFiles: string[];
  /** Names of project assets (characters, images, videos) to add as ingredients. */
  ingredients?: string[];
  /** Video only: "frames" (Start/End frame) or "ingredients" (references). */
  videoMode?: "frames" | "ingredients";
  /** Video frames: an absolute image path or a project asset name. */
  startFrame?: string;
  endFrame?: string;
  /** Start from the last frame of this earlier video job (continuity between clips). */
  startFrameFromJob?: string;
  /** Video resolution offered by the popover, e.g. 360p or 720p. */
  resolution?: string;
  upscale: UpscaleFactor;
  outputDirectory: string;
  fileName?: string;
  download: boolean;
  timeoutSeconds: number;
  /** Refuse before submitting when Flow's quoted cost is missing or above this. */
  maxCredits?: number;
}

/** What a dry run found: the request configured in Flow, its quote, nothing submitted. */
export interface DryRunResult {
  dryRun: true;
  submitted: false;
  mediaType: MediaType | "extend";
  flowProjectUrl?: string;
  creditEstimate?: string;
  estimatedCredits?: number;
  creditsAvailable?: number;
  maxCredits?: number;
  withinLimit?: boolean;
  settings: Record<string, unknown>;
  notes: string[];
  agentInstruction: string;
}

export interface ExtendRequest {
  accountId?: string | undefined;
  /** The finished video job to continue (an earlier extend job continues the newest version). */
  jobId: string;
  prompt: string;
  outputDirectory?: string | undefined;
  fileName?: string | undefined;
  download: boolean;
  timeoutSeconds: number;
  maxCredits?: number | undefined;
  dryRun: boolean;
}

export interface UiCapabilities {
  url: string;
  signedIn: boolean;
  workspaceAvailable: boolean;
  pageKind: "workspace" | "signed_out" | "landing_or_unavailable";
  agentInstruction: string;
  language?: string;
  models?: {
    image: Array<{ id: string; label: string; selected: boolean }>;
    video: Array<{ id: string; label: string; selected: boolean }>;
  };
  aspectRatiosByMedia?: { image: string[]; video: string[] };
  outputCountsByMedia?: { image: number[]; video: number[] };
  durationsByMedia?: { image: number[]; video: number[] };
  videoResolutions?: string[];
  videoModes?: string[];
  creditEstimateByMedia?: { image?: string | undefined; video?: string | undefined };
  visibleModels: string[];
  visibleAspectRatios: string[];
  visibleDurations: number[];
  availableUpscales: string[];
  unavailableUpscales?: string[];
  upscaleOptions?: UpscaleOption[];
  pageTextExcerpt: string;
  screenshot?: string;
}

export interface UpscaleOption {
  id: string;
  label: string;
  available: boolean;
  kind: "preview" | "original" | "upscale" | "unknown";
}

export interface CreateCharacterRequest {
  accountId?: string | undefined;
  name?: string | undefined;
  description: string;
  referenceImages?: string[] | undefined;
  model?: string | undefined;
}

export interface CharacterResult {
  /**
   * created = the portrait rendered and the editor was closed with Done; submitted = Flow accepted
   * the prompt but the portrait was still rendering; ui_discovered = nothing was submitted.
   */
  status: "created" | "submitted" | "ui_discovered";
  characterId?: string | undefined;
  creditsSpent?: number | undefined;
  characterName?: string | undefined;
  description: string;
  referenceImagesCount: number;
  appliedSettings?: string[] | undefined;
  message?: string | undefined;
  elements?: UiElementInventory | undefined;
  screenshot?: string | undefined;
}

export interface CharacterItem {
  name: string;
  description?: string | undefined;
}

export interface CharacterListResult {
  url: string;
  characters: CharacterItem[];
  screenshot?: string | undefined;
}

export interface CreateSceneRequest {
  accountId?: string | undefined;
  /** Completed or ready video jobs whose tracked clips are added to the scene, in order. */
  videoJobIds: string[];
  /** Optional scene name; Flow names new scenes "Untitled Scene <timestamp>". */
  name?: string | undefined;
}

export interface SceneResult {
  /** created = a new scene holds every requested clip. */
  status: "created";
  sceneName: string;
  clipsAdded: number;
  projectUrl: string;
  message?: string | undefined;
  screenshot?: string | undefined;
}

export interface GridArchitectRequest {
  accountId?: string | undefined;
  themePrompt: string;
  engine?: string | undefined;
  ratio?: string | undefined;
  visualLogic?: string | undefined;
  shotCount?: number | undefined;
  referenceFiles?: string[] | undefined;
  timeoutSeconds?: number | undefined;
  outputDirectory?: string | undefined;
  fileName?: string | undefined;
}

export interface GridArchitectResult {
  /** completed = the applet finished its run; submitted = still generating when the wait ended. */
  status: "completed" | "submitted" | "ui_discovered";
  framesGenerated?: number | undefined;
  creditsSpent?: number | undefined;
  downloadedFile?: string | undefined;
  themePrompt: string;
  engine?: string | undefined;
  ratio?: string | undefined;
  visualLogic?: string | undefined;
  shotCount?: number | undefined;
  appliedSettings: string[];
  message?: string | undefined;
  elements?: UiElementInventory | undefined;
  screenshot?: string | undefined;
}

export interface ToolItem {
  name: string;
  description?: string | undefined;
  href?: string | undefined;
  author?: string | undefined;
  /** Gallery tab: the user's own tools, community tools or Google templates. */
  source?: "my_tools" | "community" | "templates" | undefined;
}

export interface ToolListResult {
  url: string;
  tools: ToolItem[];
  screenshot?: string | undefined;
}

export interface UiButton {
  text: string;
  ariaLabel?: string | undefined;
  role?: string | undefined;
}

export interface UiInput {
  type: string;
  placeholder?: string | undefined;
  ariaLabel?: string | undefined;
  name?: string | undefined;
}

export interface UiTab {
  text: string;
  selected?: boolean | undefined;
}

export interface UiLink {
  text: string;
  href?: string | undefined;
}

export interface UiElementInventory {
  buttons: UiButton[];
  inputs: UiInput[];
  tabs: UiTab[];
  links: UiLink[];
}

export interface UiDiscoveryResult {
  url: string;
  section: string;
  title: string;
  elements: UiElementInventory;
  pageTextExcerpt: string;
  screenshot?: string | undefined;
}


export interface FlowLiveHealth {
  checkedAt: string;
  durationMs: number;
  signedIn: boolean;
  workspaceAvailable: boolean;
  pageKind: "workspace" | "signed_out" | "landing_or_unavailable";
  url: string;
  /** Remaining Flow credits shown in the account menu, when available. */
  creditsRemaining?: number;
}

export interface FlowUiHealth {
  projectUrl: string;
  /** Every control the generation tools depend on, and whether the current Flow UI still has it. */
  landmarks: Record<string, boolean>;
  settingsGroups: string[];
  missing: string[];
}
