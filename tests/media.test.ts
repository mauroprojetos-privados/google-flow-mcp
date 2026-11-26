import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { generatedImageMismatch, imageDimensions, mediaExtension, probeMedia } from "../src/media.js";

function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webpVp8x(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(22, 4);
  buffer.write("WEBPVP8X", 8, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

test("image headers give the pixel size without decoding", () => {
  assert.deepEqual(imageDimensions(png(1024, 1024)), { format: "png", width: 1024, height: 1024 });
  assert.deepEqual(imageDimensions(jpeg(768, 1376)), { format: "jpeg", width: 768, height: 1376 });
  assert.deepEqual(imageDimensions(webpVp8x(512, 512)), { format: "webp", width: 512, height: 512 });
  assert.equal(imageDimensions(Buffer.from("<html>not an image</html>")), null);
});

test("a downloaded image that cannot be the requested generation is rejected", () => {
  // The real incident: a 512 px gallery thumbnail of another item, and a 1:1 image for a 9:16 job.
  assert.match(generatedImageMismatch(imageDimensions(webpVp8x(512, 512)), "1:1") ?? "", /thumbnail/);
  assert.match(generatedImageMismatch(imageDimensions(jpeg(1024, 1024)), "9:16") ?? "", /asked for 9:16/);
  assert.match(generatedImageMismatch(null, "1:1") ?? "", /not a readable/);
  assert.equal(generatedImageMismatch(imageDimensions(jpeg(1024, 1024)), "1:1"), null);
  assert.equal(generatedImageMismatch(imageDimensions(jpeg(768, 1376)), "9:16"), null);
  assert.equal(generatedImageMismatch(imageDimensions(jpeg(1376, 768)), "16:9"), null);
  assert.equal(generatedImageMismatch(imageDimensions(png(2048, 2048)), undefined), null);
});

test("media extensions are derived structurally from content types", () => {
  assert.equal(mediaExtension("video/mp4", "video"), ".mp4");
  assert.equal(mediaExtension("image/jpeg; charset=binary", "image"), ".jpg");
  assert.equal(mediaExtension("application/octet-stream", "video"), ".mp4");
});

test("media probing always returns size and sha256", async (context) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "flow-mcp-media-"));
  context.after(async () => rm(temporary, { recursive: true, force: true }));
  const file = path.join(temporary, "sample.bin");
  await writeFile(file, "flow-mcp");

  const probe = await probeMedia(file);
  assert.equal(probe.sizeBytes, 8);
  assert.match(probe.sha256, /^[a-f0-9]{64}$/);
});
