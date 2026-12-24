import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { CommonError } from "./util.ts";

export interface ImageComparison {
  width: number;
  height: number;
  changedPixels: number;
  changedPercent: number;
  /** PNG with the differences marked. */
  image: Buffer;
}

export function compareImages(before: Buffer, after: Buffer, threshold = 0.1): ImageComparison {
  const decode = (data: Buffer, name: string) => {
    try {
      return PNG.sync.read(data);
    } catch {
      throw new CommonError("invalid_image", `The ${name} image is not a PNG file`);
    }
  };
  const first = decode(before, "first");
  const second = decode(after, "second");
  if (first.width !== second.width || first.height !== second.height) {
    throw new CommonError("size_mismatch", `The images have different sizes: ${first.width}x${first.height} and ${second.width}x${second.height}`, "Capture both with the same window size.");
  }
  const { width, height } = first;
  const output = new PNG({ width, height });
  const changedPixels = pixelmatch(first.data, second.data, output.data, width, height, { threshold });
  return { width, height, changedPixels, changedPercent: Math.round((changedPixels / (width * height)) * 10_000) / 100, image: PNG.sync.write(output) };
}
