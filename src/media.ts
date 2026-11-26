import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MediaProbe, MediaType } from "./types.js";

const execFileAsync = promisify(execFile);

export function mediaExtension(contentType: string, type: MediaType): string {
  const normalized = contentType.toLowerCase().split(";", 1)[0]?.trim();
  const extensions: Record<string, string> = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
  };
  return extensions[normalized ?? ""] ?? (type === "video" ? ".mp4" : ".png");
}

export interface ImageDimensions {
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp" | "gif";
}

/** Reads an image's pixel size from its header (PNG, JPEG, WebP, GIF) without decoding it. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47 && buffer.toString("ascii", 12, 16) === "IHDR") {
    return { format: "png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 10 && buffer.toString("ascii", 0, 3) === "GIF") {
    return { format: "gif", width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return { format: "webp", width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    }
    if (chunk === "VP8L" && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return { format: "webp", width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    return null;
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
        offset += marker === 0xff ? 1 : 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { format: "jpeg", height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/**
 * Flow generates images of at least 768x1376 / 1024x1024; older gallery items are served as
 * 512 px thumbnails ("=s512-rw"), so a long side under this is never a fresh generation.
 */
export const MIN_GENERATED_IMAGE_LONG_SIDE = 600;
const ASPECT_TOLERANCE = 0.06;

/**
 * Explains why downloaded image bytes cannot be the requested generation, or returns null.
 * A wrong gallery item usually betrays itself by a different aspect ratio or a tiny thumbnail.
 */
export function generatedImageMismatch(dimensions: ImageDimensions | null, aspectRatio?: string): string | null {
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) return "the downloaded bytes are not a readable PNG, JPEG, WebP or GIF image";
  const { width, height } = dimensions;
  if (Math.max(width, height) < MIN_GENERATED_IMAGE_LONG_SIDE) {
    return `the image is only ${width}x${height} px, the size of a gallery thumbnail rather than a Flow generation`;
  }
  const ratio = aspectRatio?.match(/^\s*(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)\s*$/i);
  if (ratio) {
    const wanted = Number(ratio[1]) / Number(ratio[2]);
    const actual = width / height;
    if (wanted > 0 && Math.abs(actual - wanted) / wanted > ASPECT_TOLERANCE) {
      return `the image is ${width}x${height} px (ratio ${actual.toFixed(3)}), but the job asked for ${aspectRatio}`;
    }
  }
  return null;
}

async function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function probeMedia(file: string): Promise<MediaProbe> {
  const info = await stat(file);
  const base: MediaProbe = {
    sizeBytes: info.size,
    sha256: await sha256(file),
    ffprobeAvailable: false,
  };

  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
      { timeout: 20_000, maxBuffer: 2_000_000 },
    );
    const parsed = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; duration?: string }>;
    };
    const video = parsed.streams?.find((stream) => stream.codec_type === "video");
    const duration = Number(video?.duration ?? parsed.format?.duration);
    return {
      ...base,
      ffprobeAvailable: true,
      ...(parsed.format?.format_name ? { format: parsed.format.format_name } : {}),
      ...(Number.isFinite(duration) ? { durationSeconds: duration } : {}),
      ...(video?.width ? { width: video.width } : {}),
      ...(video?.height ? { height: video.height } : {}),
      ...(video?.codec_name ? { codec: video.codec_name } : {}),
    };
  } catch {
    return base;
  }
}
