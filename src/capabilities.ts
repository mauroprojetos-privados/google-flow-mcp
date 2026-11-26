export interface CapabilityOption {
  id: string;
  label: string;
  selected: boolean;
}

const ICON_WORDS = /\b(?:arrow_drop_down|crop_16_9|crop_9_16|crop_landscape|crop_portrait|crop_square|crop_free|chrome_extension|volume_up|videocam|info)\b/gi;

export function cleanCapabilityLabel(value: string): string {
  return value
    .replace(ICON_WORDS, " ")
    .replace(/[🍌]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCapabilityId(value: string): string {
  return cleanCapabilityLabel(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/^gemini\s+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseOutputCount(value: string): number | undefined {
  const match = cleanCapabilityLabel(value).match(/^(?:x\s*)?(\d+)(?:\s*x)?$/i);
  return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
}

export function parseDurationSeconds(value: string): number | undefined {
  const match = value.match(/\b(4|6|8|10)\s*(?:s|sec|seconds?|seg|segundos?)\b/i);
  return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
}

export type SettingsGroupKind = "media" | "videoMode" | "ratio" | "outputs" | "duration" | "resolution" | "unknown";

export interface SettingsRadio {
  label: string;
  icon: string;
  checked: boolean;
}

export interface SettingsGroup {
  index: number;
  visible: boolean;
  radios: SettingsRadio[];
  kind: SettingsGroupKind;
}

export interface MediaCapabilities {
  models: CapabilityOption[];
  ratios: string[];
  outputs: number[];
  durations: number[];
  resolutions: string[];
  modes: string[];
  creditEstimate?: string | undefined;
}

/** Identifies a settings radio group by the shape of its options, not by translated labels. */
export function classifySettingsGroup(radios: Array<Pick<SettingsRadio, "label" | "icon">>): SettingsGroupKind {
  if (!radios.length) return "unknown";
  const icons = new Set(radios.map((radio) => radio.icon));
  if (icons.has("image") && icons.has("videocam")) return "media";
  if (icons.has("crop_free") || icons.has("chrome_extension")) return "videoMode";
  const all = (pattern: RegExp) => radios.every((radio) => pattern.test(radio.label.trim()));
  if (all(/^\d+:\d+$/)) return "ratio";
  if (all(/^x\s*\d+$/i)) return "outputs";
  if (all(/^\d+\s*s$/i)) return "duration";
  if (all(/^(?:\d{3,4}p|[248]k)$/i)) return "resolution";
  return "unknown";
}

/** The credit cost line Flow shows in the settings popover, e.g. "Generating will use 20 credits". */
export function creditEstimateFrom(text: string): string | undefined {
  const line = text.split(/\n+/).map((part) => part.replace(/\s+/g, " ").trim()).find((part) => /\d[\d.,]*\s*(?:credits?|cr[eé]ditos?)\b/i.test(part));
  return line || undefined;
}

/** The number in Flow's cost line: "Generating will use 20 credits" → 20; no number → undefined. */
export function creditsFromEstimate(text: string | undefined): number | undefined {
  const match = (text ?? "").replace(/\s+/g, " ").match(/(\d{1,3}(?:[., ]\d{3})+|\d+)\s*(?:credits?|cr[eé]ditos?)\b/i);
  if (!match?.[1]) return undefined;
  return Number.parseInt(match[1].replace(/[^\d]/g, ""), 10);
}

/**
 * Refuses a paid submit whose Flow quote is missing or above maxCredits. Called after the request
 * is configured and before Generate is clicked, so a refusal never spends anything.
 */
export function creditLimitProblem(estimate: string | undefined, maxCredits: number | undefined): string | undefined {
  if (maxCredits === undefined) return undefined;
  const quoted = creditsFromEstimate(estimate);
  if (quoted === undefined) {
    return `maxCredits=${maxCredits} was set, but Flow showed no credit cost for this request, so the limit cannot be checked. Nothing was submitted.`;
  }
  if (quoted > maxCredits) {
    return `Flow quotes ${quoted} credits ("${estimate}"), above maxCredits=${maxCredits}. Nothing was submitted.`;
  }
  return undefined;
}

/** "1,009 Google Flow credits" → 1009. Thousand separators may be "," or "." depending on locale. */
export function parseCreditBalance(text: string): number | undefined {
  const match = text.replace(/\s+/g, " ").match(/(\d{1,3}(?:[.,\u00a0]\d{3})+|\d+)\s*(?:google\s+)?(?:flow\s+)?(?:ai\s+)?cr[eé]dit/i);
  if (!match?.[1]) return undefined;
  return Number.parseInt(match[1].replace(/[^\d]/g, ""), 10);
}
