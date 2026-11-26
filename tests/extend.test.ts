import assert from "node:assert/strict";
import test from "node:test";
import { clipEditorUrl, extendKeySeconds, extendModelKey, extendModelLabel, grewInPlace, mediaIdFromEditorUrl } from "../src/extend.js";

const PROJECT = "https://flow.google.com/project/95763401-aaaa-bbbb-cccc-1234567890ab";
const MEDIA = "648d2a96-1111-2222-3333-444455556666";

test("builds and reads the clip editor URL", () => {
  assert.equal(clipEditorUrl(PROJECT, MEDIA), `${PROJECT}/edit/${MEDIA}`);
  assert.equal(clipEditorUrl(`${PROJECT}/scene/xyz`, MEDIA), `${PROJECT}/edit/${MEDIA}`);
  assert.equal(clipEditorUrl("https://flow.google.com/", MEDIA), undefined);
  assert.equal(mediaIdFromEditorUrl(`${PROJECT}/edit/${MEDIA}`), MEDIA);
  assert.equal(mediaIdFromEditorUrl(`${PROJECT}/edit/${MEDIA}?x=1`), MEDIA);
  assert.equal(mediaIdFromEditorUrl(`${PROJECT}/scene/${MEDIA}`), undefined);
  assert.equal(mediaIdFromEditorUrl("not a url"), undefined);
});

test("reads the extend model key from Flow's request", () => {
  assert.equal(extendModelKey('[["x",null,"macaron_cookie_extend_4s",1]]'), "macaron_cookie_extend_4s");
  assert.equal(extendModelKey('..."veo_3_1_extension_lite",2...'), "veo_3_1_extension_lite");
  assert.equal(extendModelKey("veo_3_1_t2v_lite"), undefined);
  assert.equal(extendModelKey(undefined), undefined);
  assert.equal(extendKeySeconds("macaron_cookie_extend_4s"), 4);
  assert.equal(extendKeySeconds("veo_3_1_extension_lite"), undefined);
});

test("reads the extend chip without icon ligatures", () => {
  assert.equal(extendModelLabel("close\nExtend (Veo 3.1 - Lite)\nWhat happens next?\narrow_forward"), "Extend (Veo 3.1 - Lite)");
  assert.equal(extendModelLabel("Estender (Omni) close"), "Estender (Omni)");
  assert.equal(extendModelLabel("Describe the scene"), undefined);
});

test("an in-place extend counts only when the clip is clearly longer", () => {
  assert.equal(grewInPlace(7.93, 11.83), true);
  assert.equal(grewInPlace(4, 4.4), false);
  assert.equal(grewInPlace(undefined, 11), false);
  assert.equal(grewInPlace(4, undefined), false);
});
