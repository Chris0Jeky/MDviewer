/** The images that a document's folder may give: src/desktop/localImages.ts reads them, sanitize.ts chooses among them. */
const LOCAL_IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};

/** The image type a reference names by its extension, or undefined for anything else. */
export function localImageType(src: string): string | undefined {
  return LOCAL_IMAGE_TYPES[src.split(/[?#]/, 1)[0]!.split(".").pop()?.toLowerCase() ?? ""];
}
