/**
 * Sanitize markdown-rendered HTML before it reaches the live document.
 *
 * Markdown-it intentionally accepts raw HTML, and paste/file inputs may be untrusted.
 * DOMPurify removes executable markup and event handlers; the second pass enforces the
 * stricter local-first contract by stripping attributes that can fetch remote resources.
 * User-initiated links remain usable, but media can only use embedded raster data URLs.
 */

import DOMPurify from "dompurify";
import { CLASSES } from "../app/dom";
import { localImageType } from "./localImageType";

export interface SanitizedHtml {
  html: string;
  removedCount: number;
}

const FORBID_TAGS = [
  "script",
  "style",
  "link",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "base",
  "meta",
  "form",
  "button",
  "textarea",
  "select",
  "option",
  "video",
  "audio",
  "track",
] as const;

const FORBID_ATTR = ["srcdoc", "ping", "formaction", "action", "autofocus"] as const;
const AUTOLOAD_ATTRS = ["srcset", "poster", "background", "data"] as const;
const UNSAFE_CSS_FUNCTION =
  /(?:@import|expression\s*\(|(?:-webkit-)?image-set\s*\(|cross-fade\s*\(|element\s*\(|paint\s*\()/i;
const CSS_URL = /url\s*\(\s*(["']?)(.*?)\1\s*\)/gi;
const CSS_OBFUSCATION = /\\|\/\*/;
// Any url( whose target is not a fragment, including an unterminated one (CSS still fetches it).
const CSS_ANY_URL = /url\s*\(\s*["']?(?![\s"']*#)/i;
// A document must not place content over the app's own controls (inline styles only).
const CSS_OVERLAY = /position\s*:\s*(?:fixed|sticky)/i;
const SVG_RESOURCE_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "color-profile",
]);
/** What a property of `document` or of a form is called; see `keptHeadingId`. */
const PROPERTY_NAME = /^\w+$/;
const SAFE_EMBEDDED_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i;

/** A reference that loads nothing by itself: the host may read a relative one from the document's folder. */
const isRemote = (url: string): boolean => /^[a-z][a-z0-9+.-]*:|^[\\/]/i.test(url) && !SAFE_EMBEDDED_IMAGE.test(url);

/** The addresses of a `srcset`, in order, or with the widest first where it gives widths. One that ends in a comma has no size. */
function srcsetUrls(srcset: string | null): string[] {
  return Array.from((srcset ?? "").matchAll(/([^\s,]\S*),(?=\s|$)|([^\s,]\S*)([^,]*)/g), (match) =>
    ({ url: (match[1] ?? match[2]!).replace(/,+$/, ""), width: Number(/^\s+(\d+)w\s*$/.exec(match[3] ?? "")?.[1] ?? 0) }))
    .sort((a, b) => b.width - a.width).map(({ url }) => url);
}

type PictureTheme = "light" | "dark";
const THEME_CLASS: Record<PictureTheme, string> = { light: CLASSES.themeLightOnly, dark: CLASSES.themeDarkOnly };
const THEME = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/i;

/** The theme a source is for, and whether it is for narrow windows only. A list or a negation is not read. */
function sourceTheme(media: string): { theme: PictureTheme; narrow: boolean } | undefined {
  const found = /,|\bnot\b|\bor\b/i.test(media) ? null : THEME.exec(media);
  return found ? { theme: found[1]!.toLowerCase() as PictureTheme, narrow: /max-|</i.test(media) } : undefined;
}

/** Mark an image for one theme, with the link around it when that holds nothing else. */
function markTheme(image: HTMLImageElement, theme: PictureTheme): void {
  image.classList.add(THEME_CLASS[theme]);
  // The stylesheet hides it with !important, which must not meet another one.
  if (image.style.getPropertyPriority("display")) image.style.setProperty("display", image.style.display);
  const link = image.parentElement;
  if (link?.localName === "a" && link.children.length === 1 && !link.textContent!.trim()) link.classList.add(THEME_CLASS[theme]);
}

/**
 * A README's logo often comes in two: `<picture>` with a `<source>` for `prefers-color-scheme: dark`, or two images
 * whose addresses end in GitHub's `#gh-dark-mode-only` and `#gh-light-mode-only`. Each image that is for one theme gets
 * a class that hides it on the other (document.css), so a change of theme needs no new render. The app's theme decides,
 * not the system's, which is why the `<source>` itself goes. Returns how many remote sources were dropped.
 */
function settlePictures(root: DocumentFragment): number {
  let remote = 0;
  for (const picture of root.querySelectorAll("picture")) {
    const image = picture.querySelector("img");
    const themed: Partial<Record<PictureTheme, string>> = {};
    let narrowDark: string | undefined;
    for (const source of picture.querySelectorAll("source")) {
      const urls = srcsetUrls(source.getAttribute("srcset"));
      const url = urls.find(localImageType); // the first one in a format shown here, as a browser picks
      const found = sourceTheme(source.getAttribute("media") ?? "");
      source.remove();
      if (urls.some(isRemote)) remote += 1;
      else if (!found || !url) continue;
      else if (!found.narrow) themed[found.theme] ??= url;
      else if (found.theme === "dark") narrowDark ??= url;
    }
    // The image itself is for the theme that no source names, before a source for a phone. Without another dark one
    // that source is the dark one, unless the image differs from the light source and so is dark itself.
    if (!themed.light || themed.light === image?.getAttribute("src")) themed.dark ??= narrowDark;
    if (!image || (!themed.dark && !themed.light)) continue;
    if (image.id && !picture.id) picture.id = image.id; // it shows in both themes, so a link to it works
    image.removeAttribute("id");
    for (const theme of ["dark", "light"] as const) {
      const variant = image.cloneNode() as HTMLImageElement;
      if (themed[theme]) { variant.setAttribute("src", themed[theme]); variant.removeAttribute("srcset"); }
      image.after(variant);
      markTheme(variant, theme);
    }
    image.remove();
  }
  for (const image of root.querySelectorAll("img")) {
    const theme = /#gh-(light|dark)-mode-only$/i.exec(image.getAttribute("src") ?? "")?.[1]?.toLowerCase() as PictureTheme | undefined;
    if (theme) markTheme(image, theme);
  }
  return remote;
}

function serialize(fragment: DocumentFragment): string {
  const template = document.createElement("template");
  template.content.append(fragment);
  return template.innerHTML;
}

/** Allow SVG-local fragment references such as url(#marker), never network URLs. */
function hasUnsafeCssResource(value: string): boolean {
  // CSS escapes/comments can synthesize tokens such as u\72l or u/**/rl.
  // Generated Mermaid CSS does not need either construct, so fail closed.
  if (CSS_OBFUSCATION.test(value)) return true;
  if (UNSAFE_CSS_FUNCTION.test(value)) return true;
  if (CSS_ANY_URL.test(value)) return true;
  CSS_URL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_URL.exec(value)) !== null) {
    if (!(match[2] ?? "").trim().startsWith("#")) return true;
  }
  return false;
}

/**
 * DOMPurify drops an id that is also a property name of `document` or of a form ("links", "title",
 * "method"), because a form, image or field with that id or name could stand in for the property. A heading
 * cannot (named access on both covers only those elements), and without its id a "Links" section has no
 * contents entry and no working link. So an HTML heading gets its id back; every other element, and `name`
 * on a heading, stays stripped.
 */
function keptHeadingId(attribute: Attr | null, from: Node): boolean {
  if (attribute?.name !== "id" || !PROPERTY_NAME.test(attribute.value)) return false;
  if (!(from instanceof HTMLHeadingElement)) return false;
  from.id = attribute.value;
  return true;
}

/**
 * Return safe HTML plus the number of removed elements/attributes/resources.
 * The count is only used to tell the user that content was blocked; it is not a
 * security decision (the sanitized output itself is the security boundary).
 */
function sanitizeHtml(html: string, allowSvgStyles: boolean): SanitizedHtml {
  // The <br> puts the parser in the body from the start, and comes out again below. Otherwise a <script> or
  // <style> that opens the document goes to the head, which nobody counts, and a <frameset> replaces the body.
  const fragment = DOMPurify.sanitize(`<br>${html}`, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: FORBID_TAGS.filter((tag) => !allowSvgStyles || tag !== "style"),
    FORBID_ATTR: [...FORBID_ATTR],
    ...(allowSvgStyles ? { ADD_TAGS: ["style"] } : {}),
  }) as DocumentFragment;
  fragment.firstChild?.remove();

  let removedCount = 0;
  for (const item of DOMPurify.removed) {
    // A comment is no unsafe item: authors write them, and so do the notebook and HTML views.
    const harmless = "from" in item ? keptHeadingId(item.attribute, item.from) : item.element.nodeType === Node.COMMENT_NODE;
    if (!harmless) removedCount += 1;
  }

  removedCount += settlePictures(fragment);

  for (const element of Array.from(fragment.querySelectorAll("*"))) {
    if (element.localName === "source") {
      element.remove(); // of a video or audio element, which is gone
      removedCount += 1;
      continue;
    }
    if (element.localName === "style" && hasUnsafeCssResource(element.textContent ?? "")) {
      element.remove();
      removedCount += 1;
      continue;
    }

    if (element.localName === "img" && element.hasAttribute("srcset")) {
      // Other sizes of the same picture. Relative ones are not blocked, only not needed.
      const urls = srcsetUrls(element.getAttribute("srcset"));
      if (!urls.some(isRemote)) {
        element.removeAttribute("srcset");
        const url = urls.find(localImageType) ?? urls[0];
        if (!element.hasAttribute("src") && url) element.setAttribute("src", url);
      }
    }
    for (const attr of AUTOLOAD_ATTRS) {
      if (element.hasAttribute(attr)) {
        element.removeAttribute(attr);
        removedCount += 1;
      }
    }

    const style = element.getAttribute("style");
    if (style && (hasUnsafeCssResource(style) || CSS_OVERLAY.test(style))) {
      element.removeAttribute("style");
      removedCount += 1;
    }

    if (element.localName === "img") {
      const src = element.getAttribute("src");
      if (src && !SAFE_EMBEDDED_IMAGE.test(src.trim())) {
        const trimmed = src.trim();
        element.removeAttribute("src");
        // A relative reference loads nothing here; the Windows reader may resolve
        // it natively against the document's folder (desktop main.ts, S6). It is
        // kept, not blocked, so it must not inflate removedCount (the warning in
        // markdown.ts reports only what was actually removed). A scheme or
        // leading-slash reference is a real removal and is counted once.
        if (!isRemote(trimmed)) {
          element.setAttribute("data-local-src", trimmed);
        } else {
          removedCount += 1;
        }
      }
    } else if (element.hasAttribute("src")) {
      element.removeAttribute("src");
      removedCount += 1;
    }

    // Raw HTML may include inputs. Preserve markdown-it task-list checkboxes, but
    // force every surviving input into the same inert, disabled shape.
    if (element.localName === "input") {
      const keepChecked = element.hasAttribute("checked");
      for (const attr of Array.from(element.attributes)) element.removeAttribute(attr.name);
      element.setAttribute("type", "checkbox");
      element.setAttribute("disabled", "");
      element.setAttribute("class", "task-list-item-checkbox");
      if (keepChecked) element.setAttribute("checked", "");
    }

    // SVG <image>/<use> hrefs can load external resources. Fragment-only references
    // are safe for inline SVG; ordinary HTML anchors remain user-navigable.
    if (element.namespaceURI === "http://www.w3.org/2000/svg") {
      for (const attr of ["href", "xlink:href"] as const) {
        const value = element.getAttribute(attr);
        if (value && !value.startsWith("#")) {
          element.removeAttribute(attr);
          removedCount += 1;
        }
      }
      for (const attribute of Array.from(element.attributes)) {
        if (SVG_RESOURCE_ATTRS.has(attribute.name) && hasUnsafeCssResource(attribute.value)) {
          element.removeAttribute(attribute.name);
          removedCount += 1;
        }
      }
    }

    if (element.localName === "a" && element.getAttribute("target") === "_blank") {
      element.setAttribute("rel", "noopener noreferrer");
    }
  }

  return { html: serialize(fragment), removedCount };
}

export function sanitizeRenderedHtml(html: string): SanitizedHtml {
  return sanitizeHtml(html, false);
}

/**
 * Mermaid output needs its generated SVG stylesheet for readable nodes and edges.
 * This narrower policy keeps safe SVG <style> blocks while applying the same
 * remote-resource, attribute, and CSS fetch restrictions as raw Markdown HTML.
 */
export function sanitizeMermaidSvg(svg: string): SanitizedHtml {
  return sanitizeHtml(svg, true);
}
