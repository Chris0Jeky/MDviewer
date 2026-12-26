import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { setDownloadDestination } from "../src/export/destination";
import { readRasterPdf, rasterPixels } from "./helpers/rasterPdf";
import { simulateRasterCapture } from "./helpers/rasterCapture";

const capture = vi.hoisted(() => vi.fn());
vi.mock("html2canvas-pro", () => ({ default: capture }));
import { exportPaginatedToPdf } from "../src/export/download";

const WIDTH = 300;
const HEIGHT = 420;
type Pixel = (x: number, y: number) => readonly [number, number, number, number?];

const toDataURL = vi.fn(() => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");

function canvas(pixel: Pixel) {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0, at = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++, at += 4) {
      const [r, g, b, a = 255] = pixel(x, y);
      data.set([r, g, b, a], at);
    }
  }
  return { width: WIDTH, height: HEIGHT, toDataURL, getContext: () => ({ getImageData: () => ({ data }) }), data };
}

/** Lines of ragged letter-like marks in one dark colour, with softened edges, on white. */
const text: Pixel = (x, y) => {
  if (y % 24 > 11 || (x * 7 + (y >> 3)) % 13 > 4) return [255, 255, 255];
  const soft = ((x * 31 + (y % 24) * 17) % 5) * 40;
  return [31 + soft, 41 + soft, 55 + soft];
};
/** Smooth colour with a little grain, as in a photo. */
const photo: Pixel = (x, y) => {
  const grain = (x * 7919 + y * 104729) % 7;
  return [(x >> 1) + 40 + grain, (y >> 2) + 60 + grain, ((x + y) >> 2) + 30 + grain];
};

/** What the canvas used to hand to jsPDF. */
function rgbPng(rgb: Buffer): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length, 0);
    ends.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  const rows = Array.from({ length: HEIGHT }, (_, y) => [Buffer.from([0]), rgb.subarray(y * WIDTH * 3, (y + 1) * WIDTH * 3)]);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows.flat()))), chunk("IEND", Buffer.alloc(0))]));
}

async function exported(...pages: Pixel[]) {
  const host = document.createElement("div");
  host.innerHTML = '<div class="pagedjs_page"></div>'.repeat(pages.length);
  document.body.append(host);
  const canvases = pages.map(canvas);
  let next = 0;
  capture.mockImplementation(async (page: HTMLElement, options: unknown) => {
    await simulateRasterCapture(page, options);
    return canvases[next++];
  });
  let pdf!: Buffer;
  setDownloadDestination(async (blob) => {
    pdf = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(Buffer.from(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error!);
      reader.readAsArrayBuffer(blob);
    });
  });
  const originals = canvases.map(({ data }) => Buffer.from(data.filter((_, at) => at % 4 !== 3)));
  await exportPaginatedToPdf(host, DEFAULT_SETTINGS);
  expect(canvases.map(({ width, height }) => [width, height]), "bitmaps are let go").toEqual(pages.map(() => [0, 0]));
  return { pdf, originals };
}

beforeEach(() => { capture.mockReset(); toDataURL.mockClear(); });
afterEach(() => { setDownloadDestination(null); document.body.replaceChildren(); vi.unstubAllGlobals(); });

it("saves each page's exact pixels, text and picture alike, without a PNG round trip", async () => {
  const half: Pixel = (x, y) => (y < 200 && x > 90 ? photo(x, y) : text(x, y));
  const { pdf, originals } = await exported(text, half, photo, text);
  const pages = readRasterPdf(pdf);
  expect(pages.map(({ width, height }) => [width, height])).toEqual(Array(4).fill([WIDTH, HEIGHT]));
  pages.forEach((page, i) => expect(rasterPixels(page).equals(originals[i]!), `page ${i + 1}`).toBe(true));
  expect(toDataURL).not.toHaveBeenCalled();
});

it("makes a smaller file than jsPDF makes of the same pixels", async () => {
  const { jsPDF } = await import("jspdf");
  for (const [name, pixel] of [["text", text], ["photo", photo]] as const) {
    const { pdf, originals } = await exported(pixel);
    const own = new jsPDF({ unit: "mm", format: "a4" });
    own.addImage(rgbPng(originals[0]!), "PNG", 0, 0, 210, 297, undefined, "FAST");
    expect(pdf.length, name).toBeLessThan(own.output("arraybuffer").byteLength * 0.9);
  }
});

it.each([
  ["the browser has no CompressionStream", () => vi.stubGlobal("CompressionStream", undefined), text],
  ["a pixel is see-through", () => undefined, ((x, y) => [0, 0, 0, x === 5 && y === 9 ? 254 : 255]) as Pixel],
])("leaves the page to jsPDF when %s", async (_name, arrange, pixel) => {
  arrange();
  const { pdf } = await exported(pixel);
  expect(toDataURL).toHaveBeenCalledExactlyOnceWith("image/png");
  expect(pdf.toString("latin1")).toMatch(/\/Subtype \/Image/);
});
