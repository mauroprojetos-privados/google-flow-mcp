import assert from "node:assert/strict";
import test from "node:test";
import { canonicalFlowProjectUrl, flowProjectId, flowSectionUrl, isFlowUrl } from "../src/navigation.js";

test("project sub-pages return to their project workspace", () => {
  assert.equal(
    canonicalFlowProjectUrl("https://flow.google.com/project/4f45/tool/598d?mode=APP#x"),
    "https://flow.google.com/project/4f45",
  );
  assert.equal(canonicalFlowProjectUrl("https://flow.google.com/project/4f45/character"), "https://flow.google.com/project/4f45");
  assert.equal(canonicalFlowProjectUrl("https://flow.google.com/"), "https://flow.google.com/");
});

test("legacy labs.google URLs keep their language-preserving project workspace", () => {
  assert.equal(
    canonicalFlowProjectUrl("https://labs.google/fx/es/tools/flow/project/project-1/edit/asset-2?view=full#clip"),
    "https://labs.google/fx/es/tools/flow/project/project-1",
  );
});

test("recognizes the current and legacy Flow origins only", () => {
  assert.equal(isFlowUrl("https://flow.google.com/about"), true);
  assert.equal(isFlowUrl("https://labs.google/fx/tools/flow"), true);
  assert.equal(isFlowUrl("https://labs.google/fx/pt/tools/flow/project/1"), true);
  assert.equal(isFlowUrl("https://labs.google/fx/tools/whisk"), false);
  assert.equal(isFlowUrl("https://accounts.google.com/AccountChooser"), false);
  assert.equal(isFlowUrl("https://flow.google.com.evil.example/"), false);
});

test("sections are resolved inside the open project", () => {
  assert.equal(flowProjectId("https://flow.google.com/project/abc/tools"), "abc");
  assert.equal(flowProjectId("https://flow.google.com/"), undefined);
  assert.equal(flowSectionUrl("main"), "https://flow.google.com/");
  assert.equal(flowSectionUrl("tools", "https://flow.google.com/project/abc/character"), "https://flow.google.com/project/abc/tools");
  assert.equal(flowSectionUrl("newCharacter", "https://flow.google.com/project/abc"), "https://flow.google.com/project/abc/character");
  assert.equal(flowSectionUrl("characters", "https://flow.google.com/project/abc/tools"), "https://flow.google.com/project/abc");
  assert.throws(() => flowSectionUrl("tools"), /requires an open project/);
});
