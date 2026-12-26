/**
 * Local images (S6): the sanitizer keeps a relative image `src` inert as `data-local-src`, and the
 * host reads it through `native.readAsset(token, src)`: typed image files only, 20 MB each, resolved
 * against that document's own folder, never through a new folder shortcut. The reader and the
 * paginated workspace both fill images through this one loader, so they share the same scope rules,
 * type list and limits; neither has any other route to a file.
 */

import { markMissing, unmarkMissing } from "../render/missingImage";

export const LOCAL_IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};

/** The image type a reference names by its extension, or undefined for anything else. */
export function localImageType(src: string): string | undefined {
  return LOCAL_IMAGE_TYPES[src.split(/[?#]/, 1)[0]!.split(".").pop()?.toLowerCase() ?? ""];
}

// Bound what one owner (the reader, or one workspace) can hold: distinct images and bytes.
export const MAX_LOCAL_IMAGES = 100;
export const MAX_LOCAL_IMAGE_BYTES = 200 * 1024 * 1024;

export type ReadAsset = (token: string, src: string) => Promise<ArrayBuffer>;

/**
 * Loaded local images as blob URLs, keyed by document token and reference. A failed read is
 * remembered (as null) until `forgetFailures` or `release`, so one render asks the host once.
 */
export class LocalImages {
  private readonly urls = new Map<string, string | null>();
  private bytesHeld = 0;

  constructor(private readonly read: ReadAsset, private readonly maxImages = MAX_LOCAL_IMAGES,
    private readonly maxBytes = MAX_LOCAL_IMAGE_BYTES) {}

  /**
   * Point every `img[data-local-src]` under `root` at its loaded blob URL, reading what is not
   * loaded yet. Stops without touching `root` further once `stale()` turns true.
   */
  async fill(root: ParentNode, token: string, stale: () => boolean = () => false): Promise<void> {
    for (const image of root.querySelectorAll<HTMLImageElement>("img[data-local-src]")) {
      if (image.src.startsWith("blob:")) continue; // kept from an earlier fill, already loaded
      const src = image.dataset.localSrc!;
      const type = localImageType(src);
      if (!type) { markMissing(image, "is not a type of image shown here"); continue; }
      const key = token + "\n" + src;
      if (!this.urls.has(key)) {
        if (this.urls.size >= this.maxImages || this.bytesHeld >= this.maxBytes) {
          markMissing(image, "was not loaded: this document shows too many local images");
          continue;
        }
        let bytes: ArrayBuffer;
        try {
          bytes = await this.read(token, src);
        } catch {
          if (stale()) return;
          this.urls.set(key, null);
          markMissing(image);
          continue;
        }
        if (stale()) return; // A newer render owns the DOM now.
        if (bytes.byteLength > this.maxBytes - this.bytesHeld) {
          // Held bytes never pass the budget, not even by the last image (up to 20 MB).
          markMissing(image, "was not loaded: this document shows too many local images");
          continue;
        }
        this.bytesHeld += bytes.byteLength;
        this.urls.set(key, URL.createObjectURL(new Blob([bytes], { type })));
      }
      const url = this.urls.get(key);
      if (!url) { markMissing(image); continue; }
      image.src = url;
      unmarkMissing(image);
    }
  }

  /** Whether any image under `root` is still waiting for its file. */
  static hasUnloaded(root: ParentNode): boolean {
    return [...root.querySelectorAll<HTMLImageElement>("img[data-local-src]")].some(image => !image.src.startsWith("blob:"));
  }

  /** Let the next fill retry images that failed (after a folder grant, say). */
  forgetFailures(): void {
    for (const [key, url] of this.urls) if (!url) this.urls.delete(key);
  }

  /** Revoke every blob URL. Pages still showing them lose their images, so call this only when none do. */
  release(): void {
    for (const url of this.urls.values()) if (url) URL.revokeObjectURL(url);
    this.urls.clear();
    this.bytesHeld = 0;
  }
}
