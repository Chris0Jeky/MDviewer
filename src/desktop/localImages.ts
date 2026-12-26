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

/** Say why an image is not shown; one that a reload lost still points at the old picture. */
function missing(image: HTMLImageElement, reason?: string): void {
  image.removeAttribute("src");
  markMissing(image, reason);
}

async function sameBytes(blob: Blob, bytes: ArrayBuffer): Promise<boolean> {
  if (blob.size !== bytes.byteLength) return false;
  const held = new Uint8Array(await blob.arrayBuffer());
  const read = new Uint8Array(bytes);
  for (let at = 0; at < held.length; at++) if (held[at] !== read[at]) return false;
  return true;
}

/**
 * Loaded local images as blob URLs, keyed by document token and reference. A failed read is
 * remembered (as null) until `forgetFailures` or `release`, so one render asks the host once.
 */
export class LocalImages {
  private readonly urls = new Map<string, { url: string; blob: Blob } | null>();
  /** URLs a reload replaced: a page or an export may still draw from them until it is drawn again. */
  private retired: string[] = [];
  private bytesHeld = 0;

  constructor(private readonly read: ReadAsset, private readonly maxImages = MAX_LOCAL_IMAGES,
    private readonly maxBytes = MAX_LOCAL_IMAGE_BYTES) {}

  /**
   * Point every `img[data-local-src]` under `root` at its loaded blob URL, reading what is not
   * loaded yet. Stops without touching `root` further once `stale()` turns true.
   */
  async fill(root: ParentNode, token: string, stale: () => boolean = () => false): Promise<void> {
    for (const image of root.querySelectorAll<HTMLImageElement>("img[data-local-src]")) {
      const src = image.dataset.localSrc!;
      const type = localImageType(src);
      if (!type) { markMissing(image, "is not a type of image shown here"); continue; }
      const key = token + "\n" + src;
      // Kept from an earlier fill, already loaded; after a reload it may show the file as it was.
      if (image.src === this.urls.get(key)?.url) continue;
      if (!this.urls.has(key)) {
        if (this.urls.size >= this.maxImages || this.bytesHeld >= this.maxBytes) {
          missing(image, "was not loaded: this document shows too many local images");
          continue;
        }
        let bytes: ArrayBuffer;
        try {
          bytes = await this.read(token, src);
        } catch {
          if (stale()) return;
          this.urls.set(key, null);
          missing(image);
          continue;
        }
        if (stale()) return; // A newer render owns the DOM now.
        if (bytes.byteLength > this.maxBytes - this.bytesHeld) {
          // Held bytes never pass the budget, not even by the last image (up to 20 MB).
          missing(image, "was not loaded: this document shows too many local images");
          continue;
        }
        this.hold(key, new Blob([bytes], { type }));
      }
      const url = this.urls.get(key)?.url;
      if (!url) { missing(image); continue; }
      image.src = url;
      unmarkMissing(image);
    }
  }

  private hold(key: string, blob: Blob): void {
    this.bytesHeld += blob.size;
    this.urls.set(key, { url: URL.createObjectURL(blob), blob });
  }

  /** Let go of what a reload replaced, once nothing shows it. */
  dropReplaced(): void {
    for (const url of this.retired.splice(0)) URL.revokeObjectURL(url);
  }

  /**
   * Read a document's images again, for an explicit Reload: `changed` when any file did, and the next fill
   * then shows it. An image whose file is the same keeps its URL, so it does not flicker. One that cannot be
   * read now (a program is writing it, say) stays too and is named in `unread`, unless its file is gone.
   */
  async reload(token: string): Promise<{ changed: boolean; unread: string[] }> {
    this.dropReplaced();
    let changed = false;
    const unread: string[] = [];
    for (const [key, held] of [...this.urls]) {
      if (!key.startsWith(token + "\n")) continue;
      const src = key.slice(token.length + 1);
      let gone = false;
      const bytes = await this.read(token, src).catch((error: unknown) => { gone = /\bmissing$/.test(String(error)); return null; });
      if (!bytes && held && !gone) { unread.push(src); continue; }
      if (bytes ? held && await sameBytes(held.blob, bytes) : !held) continue;
      if (this.urls.get(key) !== held) continue; // released, or read by another reload, meanwhile
      changed = true;
      if (held) {
        this.retired.push(held.url);
        this.bytesHeld -= held.blob.size;
      }
      if (!bytes) this.urls.set(key, null);
      else if (bytes.byteLength > this.maxBytes - this.bytesHeld) this.urls.delete(key); // the fill says so
      else this.hold(key, new Blob([bytes], { type: localImageType(src)! }));
    }
    return { changed, unread };
  }

  /** Whether any image under `root` is still waiting for its file. */
  static hasUnloaded(root: ParentNode): boolean {
    return [...root.querySelectorAll<HTMLImageElement>("img[data-local-src]")].some(image => !image.src.startsWith("blob:"));
  }

  /** Let the next fill retry images that failed (after a folder grant, say). */
  forgetFailures(): void {
    for (const [key, held] of this.urls) if (!held) this.urls.delete(key);
  }

  /** Revoke every blob URL. Pages still showing them lose their images, so call this only when none do. */
  release(): void {
    for (const held of this.urls.values()) if (held) URL.revokeObjectURL(held.url);
    this.dropReplaced();
    this.urls.clear();
    this.bytesHeld = 0;
  }
}
