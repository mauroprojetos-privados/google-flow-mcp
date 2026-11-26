import assert from "node:assert/strict";
import test from "node:test";
import {
  extractNewMediaIds,
  flattenMediaKeys,
  fullSizeAssetUrl,
  identitiesFor,
  requestCarriesPrompt,
  resolveMediaIdentities,
  selectGeneratedMedia,
  selectNewMedia,
  visualOrder,
  type MediaSnapshot,
} from "../src/media-selection.js";

const ready = (index: number, ...keys: string[]): MediaSnapshot => ({ index, keys, ready: true });

test("new media is selected by identity, not DOM position", () => {
  const baseline = ["url:blob:jellyfish"];
  const current = [
    ready(0, "url:blob:rainy"),
    ready(1, "url:blob:jellyfish"),
  ];

  assert.deepEqual(selectNewMedia(current, baseline), [current[0]]);
});

test("a tracked generated asset still resolves after gallery reordering", () => {
  const generated = ready(1, "url:https://video.example/videoplayback?id=rainy&signature=one", "url-stable:https://video.example/videoplayback?id=rainy");
  const identities = identitiesFor([generated]);
  const reordered = [
    ready(0, "url:https://video.example/videoplayback?id=rainy&signature=two", "url-stable:https://video.example/videoplayback?id=rainy"),
    ready(1, "url:blob:jellyfish"),
  ];

  assert.deepEqual(resolveMediaIdentities(reordered, identities), [reordered[0]]);
});

test("ambiguous or missing identities fail closed", () => {
  const identity = [{ keys: ["url-stable:https://video.example/shared"] }];
  const ambiguous = [
    ready(0, "url-stable:https://video.example/shared"),
    ready(1, "url-stable:https://video.example/shared"),
  ];

  assert.equal(resolveMediaIdentities(ambiguous, identity), null);
  assert.equal(resolveMediaIdentities([ready(0, "url:blob:other")], identity), null);
});

// --- Generated-asset selection on Flow's virtualized gallery -------------------------------

const tile = (index: number, top: number, left: number, keys: string[], state: Partial<MediaSnapshot> = {}): MediaSnapshot => ({
  index,
  keys,
  ready: true,
  pending: false,
  top,
  left,
  ...state,
});
const old = (index: number, top: number, left: number, id: string) =>
  tile(index, top, left, [`url:https://flow.google.com/asb/${id}=s512-rw`, `data-media-id:${id}`]);
const fresh = (index: number, top: number, left: number, id: string) =>
  tile(index, top, left, [`url:https://flow-content.google/image/${id}?Expires=1`, `data-media-id:${id}`]);
const pendingTile = (index: number, top: number, left: number, key: string) =>
  tile(index, top, left, [key], { ready: false, pending: true });
/** The baseline tiles shifted down/right by the cards inserted above them. */
const shifted = (items: MediaSnapshot[], indexOffset: number, topOffset = 0) =>
  items.map((item, index) => ({ ...item, index: index + indexOffset, top: item.top! + topOffset }));

const baselineGallery = [old(0, 0, 0, "old-a"), old(1, 0, 300, "old-b"), old(2, 300, 0, "old-c"), old(3, 300, 300, "old-d")];
const baselineKeys = flattenMediaKeys(baselineGallery);
const lastKey = (selection: ReturnType<typeof selectGeneratedMedia>) =>
  selection.kind === "ready" ? selection.assets.map((item) => item.keys.at(-1)) : selection.reason;

test("an old item mounted by lazy-load after the baseline is never taken as the result", () => {
  // The new card is still generating at the top; scrolling mounted an older item at the bottom.
  const gallery = [pendingTile(0, 0, 0, "dom:new-card"), ...shifted(baselineGallery, 1, 300), old(5, 900, 0, "coffee-croissant")];
  assert.ok(selectNewMedia(gallery, baselineKeys).some((item) => item.index === 5), "the old rule accepted it");
  assert.deepEqual(selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 1 }), { kind: "waiting", reason: "still_generating" });

  // Even with no new card at all, a lazily mounted item does not count as a result.
  const scrolledOnly = [...baselineGallery, old(4, 600, 0, "coffee-croissant")];
  assert.deepEqual(selectGeneratedMedia(scrolledOnly, { baselineKeys, expectedCount: 1 }), { kind: "waiting", reason: "not_enough_new_tiles" });
});

test("when the baseline scrolled out of view nothing is selected", () => {
  const gallery = [old(0, 0, 0, "older-1"), old(1, 0, 300, "older-2")];
  assert.deepEqual(selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 1 }), { kind: "waiting", reason: "baseline_not_visible" });
});

test("a slow (30 s) generation is picked only when its own card finishes", () => {
  let gallery: MediaSnapshot[] = [];
  for (let second = 0; second < 30; second += 2) {
    gallery = [pendingTile(0, 0, 0, "dom:new-card"), ...shifted(baselineGallery, 1, 300)];
    // From the 6th second on, the grid lazily mounts two older items below the baseline.
    if (second >= 6) gallery.push(old(5, 900, 0, "6dee0a4f-old"), old(6, 900, 300, "ffb80d27-old"));
    assert.equal(selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 1 }).kind, "waiting", `poll at ${second}s`);
  }
  const finished = [fresh(0, 0, 0, "e708c18b-shark"), ...gallery.slice(1)];
  assert.deepEqual(lastKey(selectGeneratedMedia(finished, { baselineKeys, expectedCount: 1 })), ["data-media-id:e708c18b-shark"]);
});

test("two overlapping jobs each get their own image, whichever finishes first", () => {
  // Job A was submitted first; job B's baseline saw A's card while it was still generating.
  const jobA = { baselineKeys, expectedCount: 1 };
  const galleryAtB = [pendingTile(0, 0, 0, "dom:card-a"), ...shifted(baselineGallery, 1, 300)];
  const jobB = { baselineKeys: flattenMediaKeys(galleryAtB), expectedCount: 1 };

  // B finishes first while A's card (re-rendered, so B's baseline key is gone) still generates.
  const bFirst = [fresh(0, 0, 0, "image-b"), pendingTile(1, 0, 300, "dom:card-a-rerendered"), ...shifted(baselineGallery, 2, 300)];
  assert.deepEqual(selectGeneratedMedia(bFirst, { ...jobA, newerUnresolvedOutputs: 1 }), { kind: "waiting", reason: "still_generating" });
  const b = selectGeneratedMedia(bFirst, jobB);
  assert.deepEqual(lastKey(b), ["data-media-id:image-b"]);

  // Then A finishes; B already claimed its image and is no longer unresolved.
  const bothDone = [fresh(0, 0, 0, "image-b"), fresh(1, 0, 300, "image-a"), ...shifted(baselineGallery, 2, 300)];
  const claimedByB = b.kind === "ready" ? flattenMediaKeys(b.assets) : [];
  assert.deepEqual(lastKey(selectGeneratedMedia(bothDone, { ...jobA, claimedKeys: claimedByB })), ["data-media-id:image-a"]);

  // A finishes first while B is still unresolved: A skips B's newer card instead of taking it...
  const aFirst = [pendingTile(0, 0, 0, "dom:card-b"), fresh(1, 0, 300, "image-a"), ...shifted(baselineGallery, 2, 300)];
  const a = selectGeneratedMedia(aFirst, { ...jobA, newerUnresolvedOutputs: 1 });
  assert.deepEqual(lastKey(a), ["data-media-id:image-a"]);
  // ...and B waits for its own card rather than taking A's image.
  const claimedByA = a.kind === "ready" ? flattenMediaKeys(a.assets) : [];
  assert.deepEqual(selectGeneratedMedia(aFirst, { ...jobB, claimedKeys: claimedByA }), { kind: "waiting", reason: "still_generating" });
});

test("an asset already assigned to another job is never assigned again", () => {
  const gallery = [fresh(0, 0, 0, "378010b3"), ...shifted(baselineGallery, 1, 300)];
  assert.deepEqual(
    selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 1, claimedKeys: ["data-media-id:378010b3"] }),
    { kind: "waiting", reason: "not_enough_new_tiles" },
  );
});

test("media ids from Flow's generation response pick the exact tile among the new ones", () => {
  const gallery = [fresh(0, 0, 0, "image-b"), fresh(1, 0, 300, "image-a"), ...shifted(baselineGallery, 2, 300)];
  const result = selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 1, networkMediaIds: ["IMAGE-A"] });
  assert.equal(result.kind === "ready" && result.via, "network");
  assert.deepEqual(lastKey(result), ["data-media-id:image-a"]);
  // A response id never reaches an old item below the baseline.
  const lazy = [...baselineGallery, old(4, 900, 0, "old-but-listed")];
  assert.equal(selectGeneratedMedia(lazy, { baselineKeys, expectedCount: 1, networkMediaIds: ["old-but-listed"] }).kind, "waiting");
});

test("several outputs are taken together and failed cards are skipped", () => {
  const gallery = [
    tile(0, 0, 0, ["dom:failed"], { ready: false, failed: true }),
    fresh(1, 0, 300, "out-1"),
    fresh(2, 0, 600, "out-2"),
    ...shifted(baselineGallery, 3, 300),
  ];
  assert.deepEqual(lastKey(selectGeneratedMedia(gallery, { baselineKeys, expectedCount: 2 })), ["data-media-id:out-1", "data-media-id:out-2"]);
  // One of two outputs still rendering: wait for both.
  const half = [fresh(0, 0, 0, "out-1"), pendingTile(1, 0, 300, "dom:out-2"), ...shifted(baselineGallery, 2, 300)];
  assert.equal(selectGeneratedMedia(half, { baselineKeys, expectedCount: 2 }).kind, "waiting");
});

test("visual order follows position, not DOM order", () => {
  const gallery = [old(0, 300, 0, "old-a"), fresh(1, 0, 0, "new")];
  assert.deepEqual(visualOrder(gallery).map((item) => item.index), [1, 0]);
  assert.deepEqual(lastKey(selectGeneratedMedia(gallery, { baselineKeys: ["data-media-id:old-a"], expectedCount: 1 })), ["data-media-id:new"]);
});

test("network helpers match the exact prompt and only new ids", () => {
  const prompt = "Cutout puppet parts sheet\nshark \"sleepy\"";
  assert.equal(requestCarriesPrompt(JSON.stringify({ requests: [{ prompt }], project: "p" }), prompt), true);
  assert.equal(requestCarriesPrompt(JSON.stringify({ requests: [{ prompt: "Cutout puppet parts sheet\nreporter" }] }), prompt), false);
  assert.equal(requestCarriesPrompt(`f.req=${encodeURIComponent(JSON.stringify([prompt]))}`, prompt), true);
  const project = "637bf02c-7de4-4a15-9d1e-56ba1db3ef39";
  const media = "E708C18B-1111-2222-3333-444455556666";
  assert.deepEqual(extractNewMediaIds(`{"project":"${project}","media":[{"name":"${media}"}]}`, `{"project":"${project}"}`), [media.toLowerCase()]);
  assert.equal(fullSizeAssetUrl("https://flow.google.com/asb/ANqvLOYha0bw=s512-rw"), "https://flow.google.com/asb/ANqvLOYha0bw=s0");
  assert.equal(fullSizeAssetUrl("https://flow-content.google/image/abc?Expires=1"), undefined);
});
