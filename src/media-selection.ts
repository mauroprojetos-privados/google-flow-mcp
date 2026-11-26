import type { MediaAssetIdentity } from "./types.js";

export interface MediaSnapshot {
  index: number;
  keys: string[];
  ready: boolean;
  sourceUrl?: string;
  /** Viewport position of the tile when captured; Flow lists the newest generations first. */
  top?: number;
  left?: number;
  /** Tile shows a progress percentage (still generating). */
  pending?: boolean;
  /** Tile shows Flow's "failed" card instead of media. */
  failed?: boolean;
}

function overlaps(left: string[], right: ReadonlySet<string>): boolean {
  return left.some((key) => right.has(key));
}

export function flattenMediaKeys(snapshots: MediaSnapshot[]): string[] {
  return [...new Set(snapshots.flatMap((snapshot) => snapshot.keys))];
}

/**
 * Any tile whose keys are not in the baseline. Only for flows where the new tile's position is
 * unknown (upscales); generations use selectGeneratedMedia.
 */
export function selectNewMedia(
  snapshots: MediaSnapshot[],
  baselineKeys: string[],
): MediaSnapshot[] {
  const baseline = new Set(baselineKeys);
  return snapshots.filter((snapshot) => snapshot.keys.length > 0 && !overlaps(snapshot.keys, baseline));
}

const ROW_TOLERANCE_PX = 4;

/** Tiles in reading order (top to bottom, then left to right); DOM order when positions are unknown. */
export function visualOrder(snapshots: MediaSnapshot[]): MediaSnapshot[] {
  const positioned = snapshots.every((snapshot) => Number.isFinite(snapshot.top) && Number.isFinite(snapshot.left));
  if (!positioned) return [...snapshots].sort((left, right) => left.index - right.index);
  return [...snapshots].sort((left, right) => {
    const vertical = left.top! - right.top!;
    if (Math.abs(vertical) > ROW_TOLERANCE_PX) return vertical;
    const horizontal = left.left! - right.left!;
    return horizontal !== 0 ? horizontal : left.index - right.index;
  });
}

export interface GeneratedSelectionOptions {
  /** Every key visible in the gallery just before this job was submitted. */
  baselineKeys: string[];
  /** Outputs this job asked for. */
  expectedCount: number;
  /** Keys of assets already assigned to other jobs; never re-assigned. */
  claimedKeys?: Iterable<string>;
  /**
   * Outputs of this account's still-unresolved jobs submitted AFTER this one in the same project.
   * Their tiles are newer, so they sit above this job's tiles at the top of the gallery.
   */
  newerUnresolvedOutputs?: number;
  /** Media ids Flow's generation response reported for this exact submission. */
  networkMediaIds?: Iterable<string>;
}

export type GeneratedSelection =
  | { kind: "ready"; assets: MediaSnapshot[]; via: "network" | "position" }
  | { kind: "waiting"; reason: "baseline_not_visible" | "not_enough_new_tiles" | "still_generating" };

function mediaIdsOf(snapshot: MediaSnapshot): string[] {
  return snapshot.keys
    .filter((key) => /^data-(?:media|asset|generation)-id:/.test(key))
    .map((key) => key.slice(key.indexOf(":") + 1).toLowerCase());
}

/**
 * Picks the tiles a just-submitted generation produced.
 *
 * Flow's gallery is virtualized: scrolling, or the insertion of a new card, mounts OLDER tiles that
 * were not rendered when the baseline was taken. "Not in the baseline" therefore does not mean
 * "new". A generated tile must also sit above every baseline tile still on screen (Flow inserts new
 * generations at the top), must not belong to another job, and must have finished rendering. Tiles
 * of newer overlapping jobs are the topmost ones, so they are skipped before this job's are taken.
 */
export function selectGeneratedMedia(snapshots: MediaSnapshot[], options: GeneratedSelectionOptions): GeneratedSelection {
  const baseline = new Set(options.baselineKeys);
  const claimed = new Set(options.claimedKeys ?? []);
  const expected = Math.max(1, options.expectedCount);
  const usable = (snapshot: MediaSnapshot) => snapshot.keys.length > 0 && !snapshot.failed && !overlaps(snapshot.keys, claimed);
  const ordered = visualOrder(snapshots);
  const boundary = ordered.findIndex((snapshot) => overlaps(snapshot.keys, baseline));
  if (baseline.size > 0 && boundary === -1) return { kind: "waiting", reason: "baseline_not_visible" };
  const above = ordered.slice(0, boundary === -1 ? ordered.length : boundary).filter(usable);

  // The ids Flow's own response reported tell overlapping jobs apart exactly. They only choose
  // AMONG the new tiles above the baseline, so a stray id can never pull in an old gallery item.
  const networkIds = new Set([...(options.networkMediaIds ?? [])].map((id) => id.toLowerCase()));
  if (networkIds.size) {
    const matched = above.filter((snapshot) => mediaIdsOf(snapshot).some((id) => networkIds.has(id)));
    if (matched.length >= expected) {
      const assets = matched.slice(0, expected);
      return assets.every((asset) => asset.ready && !asset.pending)
        ? { kind: "ready", assets, via: "network" }
        : { kind: "waiting", reason: "still_generating" };
    }
  }

  const skip = Math.max(0, options.newerUnresolvedOutputs ?? 0);
  const assets = above.slice(skip, skip + expected);
  if (assets.length < expected) return { kind: "waiting", reason: "not_enough_new_tiles" };
  if (!assets.every((asset) => asset.ready && !asset.pending)) return { kind: "waiting", reason: "still_generating" };
  return { kind: "ready", assets, via: "position" };
}

export function identitiesFor(snapshots: MediaSnapshot[]): MediaAssetIdentity[] {
  return snapshots.map((snapshot) => ({ keys: [...snapshot.keys] }));
}

export function resolveMediaIdentities(
  snapshots: MediaSnapshot[],
  identities: MediaAssetIdentity[],
): MediaSnapshot[] | null {
  const usedIndexes = new Set<number>();
  const resolved: MediaSnapshot[] = [];

  for (const identity of identities) {
    const keys = new Set(identity.keys);
    const matches = snapshots.filter((snapshot) => !usedIndexes.has(snapshot.index) && overlaps(snapshot.keys, keys));
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    usedIndexes.add(match.index);
    resolved.push(match);
  }

  return resolved;
}

/** The original-size variant of a Flow "/asb/<token>=<size directives>" thumbnail URL. */
export function fullSizeAssetUrl(url: string): string | undefined {
  const match = url.match(/^(https?:\/\/[^?#]*\/asb\/[^=?#/]+)=[^?#/]*$/);
  return match && !url.endsWith("=s0") ? `${match[1]}=s0` : undefined;
}

const UUID =/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function containsString(value: unknown, needle: string, depth = 0): boolean {
  if (depth > 40) return false;
  if (typeof value === "string") return value.includes(needle);
  if (Array.isArray(value)) return value.some((item) => containsString(item, needle, depth + 1));
  if (value && typeof value === "object") return Object.values(value).some((item) => containsString(item, needle, depth + 1));
  return false;
}

/** True when a request body carries this exact prompt (JSON, form-encoded or raw). */
export function requestCarriesPrompt(body: string, prompt: string): boolean {
  const needle = prompt.trim();
  if (needle.length < 8 || !body) return false;
  try {
    if (containsString(JSON.parse(body), needle)) return true;
  } catch {
    // Not JSON; the raw checks below apply.
  }
  const escaped = JSON.stringify(needle).slice(1, -1);
  if (body.includes(needle) || body.includes(escaped)) return true;
  try {
    const decoded = decodeURIComponent(body.replace(/\+/g, " "));
    if (decoded.includes(needle) || decoded.includes(escaped)) return true;
  } catch {
    // Malformed escape sequences: not a form body.
  }
  return false;
}

/** UUIDs a response introduced; ids already in the request (project, references) are excluded. */
export function extractNewMediaIds(responseText: string, requestText: string): string[] {
  const known = new Set((requestText.match(UUID) ?? []).map((id) => id.toLowerCase()));
  return [...new Set((responseText.match(UUID) ?? []).map((id) => id.toLowerCase()))].filter((id) => !known.has(id));
}
