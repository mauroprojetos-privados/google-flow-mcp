import { canonicalFlowProjectUrl, flowProjectId } from "./navigation.js";

/**
 * Flow's Extend lives in the clip editor (/project/<project>/edit/<media id>): the timeline's add-clip
 * (+) button opens a menu whose Extend item carries the keyboard_double_arrow_right icon; the prompt box
 * then switches to extend mode. Selectors follow the structure observed on flow.google.com
 * (custom elements, classes, Material icon ligatures), not translated text.
 */
export const EXTEND_SELECTORS = {
  addClip: "flow-scene-timeline button.add-clip-button",
  menuItem: ".cdk-overlay-pane [role='menuitem']",
  menuIcon: /^keyboard_double_arrow_right$/,
  promptBox: "flow-edit-video-prompt-box",
  promptEditor: "flow-edit-video-prompt-box .ProseMirror",
  submit: "flow-edit-video-prompt-box flow-generate-icon-button button",
  /** The batchexecute RPC Flow sends for a billed extend. */
  submitRpc: "fZytfe",
} as const;

/** The clip editor URL for a media id in a project, or undefined when the URL has no project. */
export function clipEditorUrl(projectUrl: string, mediaId: string): string | undefined {
  if (!flowProjectId(projectUrl) || !/^[\w-]{8,}$/.test(mediaId)) return undefined;
  return `${canonicalFlowProjectUrl(projectUrl).replace(/\/+$/, "")}/edit/${mediaId}`;
}

/** The media id in a clip editor URL (/project/<id>/edit/<media id>). */
export function mediaIdFromEditorUrl(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).pathname.match(/\/project\/[^/]+\/edit\/([\w-]{8,})(?:\/|$)/)?.[1];
  } catch {
    return undefined;
  }
}

/** The model key Flow put in its extend request, e.g. macaron_cookie_extend_4s or veo_3_1_extension_lite. */
export function extendModelKey(requestBody: string | null | undefined): string | undefined {
  return (requestBody ?? "").match(/\b(macaron_[a-z0-9_]*extend[a-z0-9_]*|veo_[a-z0-9_]*extension[a-z0-9_]*)\b/i)?.[1];
}

/** Seconds an Omni extend key names: macaron_cookie_extend_4s → 4. */
export function extendKeySeconds(key: string | undefined): number | undefined {
  const seconds = key?.match(/_extend_(\d+)s(?:_|$)/)?.[1];
  return seconds ? Number.parseInt(seconds, 10) : undefined;
}

/** The extend-mode chip label in the prompt box text, e.g. "Extend (Veo 3.1 - Lite)", without icon ligatures. */
export function extendModelLabel(promptBoxText: string): string | undefined {
  const line = promptBoxText
    .split(/\n+/)
    .map((part) => part.replace(/\b(?:close|arrow_forward|keyboard_double_arrow_right)\b/g, " ").replace(/\s+/g, " ").trim())
    .find((part) => /\b(?:extend|estender|extender|ampliar|prolongar)\b/i.test(part) && part.length <= 80);
  return line || undefined;
}

/**
 * The clip editor's History panel: one step per version of the clip. Measured on flow.google.com on
 * 2026-11-24 (Omni 1.2 Flash, 360p): an extend adds a step under the same media id (4 s → 8 s, 4 credits)
 * while the gallery and the editor keep showing the selected version; the extended step offers "Redo
 * Extend", which bills again and is never clicked.
 */
export const HISTORY_SELECTORS = {
  step: "flow-editor-history-step-video",
  thumbnail: "flow-video-tile img",
} as const;

/** The asset token of a Flow media URL (…/asb/<token>=s512-rw → <token>). */
export function assetToken(rawUrl: string | null | undefined): string | undefined {
  return (rawUrl ?? "").match(/\/asb\/([^=?#/]+)/)?.[1];
}

/** Asset tokens a job's identity keys name (url:, asset:, url-stable: or asset-token: keys). */
export function tokensOfKeys(keys: string[]): string[] {
  const tokens = keys.map((key) => key.startsWith("asset-token:") ? key.slice("asset-token:".length) : assetToken(key));
  return [...new Set(tokens.filter((token): token is string => Boolean(token)))];
}

/** The clip length the editor's player shows ("00:00:00 … 00:08:00", minutes:seconds:frames). */
export function playerDurationSeconds(text: string): number | undefined {
  const values = [...text.matchAll(/\b(\d{2}):(\d{2}):(\d{2})\b/g)].map((match) => Number(match[1]) * 60 + Number(match[2]) + Number(match[3]) / 100);
  const longest = Math.max(0, ...values);
  return longest > 0 ? longest : undefined;
}

export interface HistoryStep {
  token?: string | undefined;
  pending: boolean;
  failed: boolean;
  text: string;
}

/**
 * The step this extend added: one that was not in the panel before submit (a step still rendering may
 * have no thumbnail yet). The newest is listed last. Undefined while none appeared.
 */
export function newHistoryStep(steps: HistoryStep[], baselineTokens: string[]): HistoryStep | undefined {
  const known = new Set(baselineTokens);
  const fresh = steps.filter((step) => !step.token || !known.has(step.token));
  return fresh[fresh.length - 1];
}

/**
 * An Omni extend grows the source clip in place under its own media id (≈ +4 s measured by gflow on
 * 2026-11-08). The clip counts as extended once it is clearly longer than before.
 */
export function grewInPlace(beforeSeconds: number | undefined, nowSeconds: number | undefined): boolean {
  if (beforeSeconds === undefined || nowSeconds === undefined) return false;
  return nowSeconds > beforeSeconds + 1.5;
}
