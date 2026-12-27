/**
 * A captured page as a PDF image, packed here instead of by jsPDF.
 *
 * jsPDF takes a PNG, decodes it in JavaScript and compresses the pixels again on its fastest
 * setting: over half a second a page, for a bigger file. A PDF image is PNG-style rows in a
 * deflate stream, so the canvas's own pixels go into one directly. Nothing is lost: the pixels
 * in the file are the pixels on the canvas.
 */

import type { jsPDF as JsPdf } from "jspdf";

/** Deflated RGB rows, each with its PNG filter byte. */
export type PackedPage = Uint8Array & { width: number; height: number };

/** The largest step between neighbouring pixels that counts as shading, not as the edge of a letter. */
const SOFT_STEP = 16;

/**
 * Text packs best as it is: the same letter is the same run of bytes. A row that is mostly soft
 * shading (a photo, a gradient) hardly repeats, and packs best as the difference from its
 * neighbours (PNG's Paeth filter). Null when a pixel is see-through, which these rows cannot hold.
 */
function pngRows(pixels: Uint8ClampedArray, width: number, height: number): Uint8Array<ArrayBuffer> | null {
  const rows = new Uint8Array(height * (width * 3 + 1));
  // Whole pixels: most of a page is one colour, and a pixel like the one before needs no closer look.
  const colours = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
  const line = width * 4;
  let to = 0;
  for (let start = 0, first = 0; start < line * height; start += line, first += width) {
    if (pixels[start + 3] !== 255) return null;
    let soft = 0;
    let hard = 0;
    for (let index = first + 1; index < first + width; index++) {
      if (colours[index] === colours[index - 1]) continue;
      const at = index * 4;
      if (pixels[at + 3] !== 255) return null;
      const step = Math.max(Math.abs(pixels[at]! - pixels[at - 4]!), Math.abs(pixels[at + 1]! - pixels[at - 3]!),
        Math.abs(pixels[at + 2]! - pixels[at - 2]!));
      if (step > SOFT_STEP) hard++;
      else soft++;
    }
    const shaded = soft > hard && soft > width / 20;
    rows[to++] = shaded ? 4 : 0;
    if (!shaded) {
      for (let at = start; at < start + line; at += 4) {
        rows[to++] = pixels[at]!;
        rows[to++] = pixels[at + 1]!;
        rows[to++] = pixels[at + 2]!;
      }
      continue;
    }
    for (let at = start; at < start + line; at++) {
      if (at % 4 === 3) continue;
      const left = at - start >= 4 ? pixels[at - 4]! : 0;
      const up = start ? pixels[at - line]! : 0;
      const corner = start && at - start >= 4 ? pixels[at - line - 4]! : 0;
      const toLeft = Math.abs(up - corner);
      const toUp = Math.abs(left - corner);
      const toCorner = Math.abs(left + up - 2 * corner);
      rows[to++] = pixels[at]! - (toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner);
    }
  }
  return rows;
}

/** The canvas packed for `addPackedPage`, or null where only jsPDF's own way works. */
export async function packPage(canvas: HTMLCanvasElement): Promise<PackedPage | null> {
  const { width, height } = canvas;
  const context = typeof CompressionStream === "undefined" ? null : canvas.getContext("2d");
  const rows = context && pngRows(context.getImageData(0, 0, width, height).data, width, height);
  if (!rows) return null;
  const deflate = new CompressionStream("deflate");
  const writer = deflate.writable.getWriter();
  const [stream] = await Promise.all([new Response(deflate.readable).arrayBuffer(), writer.write(rows), writer.close()]);
  return Object.assign(new Uint8Array(stream), { width, height });
}

/**
 * Hand the stream to jsPDF through its image plugin hook (`process<format>`). Each page needs its own
 * `alias`: without one jsPDF hashes the data, and shows one image for any two pages whose hashes agree.
 */
export function addPackedPage(jsPDF: typeof JsPdf, pdf: JsPdf, page: PackedPage, alias: string, w: number, h: number): void {
  const plugin = {
    processPNGROWS: (data: PackedPage, index: number) => ({
      alias,
      index,
      data: Array.from({ length: Math.ceil(data.length / 8192) }, (_, i) =>
        String.fromCharCode(...data.subarray(i * 8192, (i + 1) * 8192))).join(""),
      width: data.width,
      height: data.height,
      colorSpace: "DeviceRGB",
      bitsPerComponent: 8,
      filter: "FlateDecode",
      decodeParameters: `/Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${data.width}`,
    }),
  };
  // jsPDF looks a format up on the class and calls it on the document, which copied the class's plugins when made.
  Object.assign(jsPDF.API, plugin);
  Object.assign(pdf, plugin);
  pdf.addImage(page, "PNGROWS", 0, 0, w, h, alias);
}
