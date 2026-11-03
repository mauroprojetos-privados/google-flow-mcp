import assert from "node:assert/strict";
import test from "node:test";
import { classifySettingsGroup, cleanCapabilityLabel, creditEstimateFrom, normalizeCapabilityId, parseCreditBalance, parseDurationSeconds, parseOutputCount } from "../src/capabilities.js";

test("normalizes Flow model labels independently of decoration", () => {
  assert.equal(normalizeCapabilityId("Gemini Omni Flash"), "omni-flash");
  assert.equal(normalizeCapabilityId("🍌 Nano Banana 2 Lite arrow_drop_down"), "nano-banana-2-lite");
  assert.equal(normalizeCapabilityId("Veo 3.1 - Quality"), "veo-3-1-quality");
  assert.equal(cleanCapabilityLabel("🍌 Nano Banana Pro arrow_drop_down"), "Nano Banana Pro");
});

test("parses structural duration and output labels", () => {
  assert.equal(parseOutputCount("1x"), 1);
  assert.equal(parseOutputCount("x4"), 4);
  assert.equal(parseDurationSeconds("Vídeo · 8s"), 8);
  assert.equal(parseDurationSeconds("Video · 10 sec"), 10);
});

test("classifies Flow settings radio groups by option shape", () => {
  const radios = (labels: string[], icons: string[] = []) => labels.map((label, index) => ({ label, icon: icons[index] ?? "" }));
  assert.equal(classifySettingsGroup(radios(["Image", "Video"], ["image", "videocam"])), "media");
  assert.equal(classifySettingsGroup(radios(["Frames", "Ingredients"], ["crop_free", "chrome_extension"])), "videoMode");
  assert.equal(classifySettingsGroup(radios(["16:9", "4:3", "1:1", "3:4", "9:16"])), "ratio");
  assert.equal(classifySettingsGroup(radios(["x1", "x2", "x3", "x4"])), "outputs");
  assert.equal(classifySettingsGroup(radios(["4s", "6s", "8s", "10s"])), "duration");
  assert.equal(classifySettingsGroup(radios(["360p", "720p"])), "resolution");
  assert.equal(classifySettingsGroup(radios(["Grid", "Batch"])), "unknown");
});

test("extracts the credit cost line and cleans new icon words", () => {
  assert.equal(creditEstimateFrom("x1\nx2\nGenerating will use 0 credits"), "Generating will use 0 credits");
  assert.equal(creditEstimateFrom("A geração vai usar 20 créditos"), "A geração vai usar 20 créditos");
  assert.equal(creditEstimateFrom("Image\nVideo"), undefined);
  assert.equal(normalizeCapabilityId("volume_up Veo 3.1 - Fast"), "veo-3-1-fast");
});

test("parses the account credit balance", () => {
  assert.equal(parseCreditBalance("movie_filter_auto 1,009 Google Flow credits Resets Nov 17"), 1009);
  assert.equal(parseCreditBalance("250 créditos do Google Flow"), 250);
  assert.equal(parseCreditBalance("1.009 Google Flow credits"), 1009);
  assert.equal(parseCreditBalance("Upgrade"), undefined);
});
