import assert from "node:assert/strict";
import test from "node:test";
import { dedupeBy, GENERATE_LABEL, literalLabelPattern, normalizeText, SAVE_LABEL, shotCountPattern } from "../src/ui-text.js";

test("user-supplied labels are matched literally, never as regex syntax", () => {
  assert.doesNotThrow(() => literalLabelPattern("Veo 3 (fast"));
  assert.ok(literalLabelPattern("Veo 3 (fast").test("Model: Veo 3 (fast)"));
  assert.ok(!literalLabelPattern("16.9").test("1609"));
  assert.ok(literalLabelPattern("  imagen ").test("Imagen 4"));
});

test("submit labels do not match the controls that open the form or navigation", () => {
  for (const label of ["Save", "Create", " Salvar ", "Créer"]) assert.ok(SAVE_LABEL.test(label), label);
  for (const label of ["New character", "Create character", "Create scene", "Saved scenes"]) {
    assert.ok(!SAVE_LABEL.test(label), label);
  }
  assert.ok(GENERATE_LABEL.test("Generate"));
  for (const label of ["Grid Architect", "Running", "Generated media"]) assert.ok(!GENERATE_LABEL.test(label), label);
});

test("shot count matches the exact count only", () => {
  const four = shotCountPattern(4);
  for (const label of ["4", "4 shots", "4 tiles", " 4 "]) assert.ok(four.test(label), label);
  for (const label of ["40", "1:4", "14 shots"]) assert.ok(!four.test(label), label);
});

test("text normalization and dedupe", () => {
  assert.equal(normalizeText("  Hero\n\n  card  ", 80), "Hero card");
  assert.equal(normalizeText(undefined, 10), "");
  assert.deepEqual(dedupeBy([{ n: "A" }, { n: "a" }, { n: "B" }], (item) => item.n), [{ n: "A" }, { n: "B" }]);
});

test("failure signals are counted so old failed cards can be excluded", async () => {
  const { failureSignalCount } = await import("../src/ui-text.js");
  const old = "Card A\nGeneration failed\nTry again\nCard B";
  assert.equal(failureSignalCount(old), 2);
  assert.equal(failureSignalCount(`${old}\nGeneration failed\nTry again`), 4);
  assert.equal(failureSignalCount("All good"), 0);
});
