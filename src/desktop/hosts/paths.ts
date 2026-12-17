/**
 * The folder rules of the browser host (web parity W4), one pure module. It mirrors the native
 * policy in `src-tauri/src/assets.rs` (relative references, Markdown-only link targets, image
 * types and sizes) and `src-tauri/src/library.rs` (the bounded project scan, agent files and
 * templates), with one rule the native host does not need: a reference resolves lexically inside
 * the folder the user granted and never climbs above that folder's root.
 *
 * Known limit: the File System Access API exposes no lstat or reparse-point query, so a symlink
 * or junction inside a granted folder cannot be detected here (native rejects redirecting reparse
 * points in `assets::without_new_links`, `library::scan` and `library::read_template`). Confinement
 * is lexical relative to the granted handles, not a physical filesystem guarantee; see
 * `docs/design/WEB_HOST.md`.
 */
import { DOCUMENT_EXTENSIONS } from "./codec";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TEMPLATE_BYTES = 1_000_000;
export const SCAN_DEPTH = 8;
export const SCAN_FILES = 5_000;
/** Directories one scan may read, and how long it may run (`library.rs` `SCAN_DIRS`, `SCAN_TIME`). */
export const SCAN_DIRS = 10_000;
export const SCAN_TIME_MS = 5_000;
/** `library.rs` `SCAN_TIME`, expressed in milliseconds. */
export const SCAN_TIME = SCAN_TIME_MS;
const SKIPPED = ["node_modules", ".git", "target", "dist", "build", ".venv"];
const AGENT_FOLDERS = [".claude", ".codex", ".agent-harness"];
const SECRETS = ["auth.json", ".credentials.json", "credentials.json"];
const MARKDOWN = ["md", "markdown"];

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const hexValue = (byte: number): number =>
  byte >= 0x30 && byte <= 0x39 ? byte - 0x30
    : byte >= 0x41 && byte <= 0x46 ? byte - 0x37
      : byte >= 0x61 && byte <= 0x66 ? byte - 0x57
        : -1;

/** `percent_encoding::percent_decode_str` followed by strict UTF-8: valid `%XX` decodes, other `%` stays literal. */
function percentDecode(text: string): string | null {
  const input = new TextEncoder().encode(text);
  const bytes = new Uint8Array(input.length);
  let length = 0;
  for (let index = 0; index < input.length; index++) {
    const byte = input[index]!;
    if (byte === 0x25 && index + 2 < input.length) {
      const high = hexValue(input[index + 1]!);
      const low = hexValue(input[index + 2]!);
      if (high >= 0 && low >= 0) {
        bytes[length++] = high * 16 + low;
        index += 2;
        continue;
      }
    }
    bytes[length++] = byte;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } catch {
    return null;
  }
}

/** True for a name Win32 maps to a device (`file_policy.rs` `is_device_name`). */
export function isDeviceName(name: string): boolean {
  const first = name.split(".", 1)[0] ?? "";
  const stem = first.replace(/ +$/, "").replace(/[a-z]/g, char => char.toUpperCase());
  if (["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].includes(stem)) return true;
  const chars = Array.from(stem);
  const port = chars.slice(0, 3).join("");
  const rest = chars.slice(3);
  return (port === "COM" || port === "LPT") && rest.length === 1 && /^[0-9\u00b9\u00b2\u00b3]$/.test(rest[0]!);
}

/**
 * Resolve a reference written in the document at `from` (its segments, file name last) to segments
 * under the granted root, as `assets::resolve` does: a leading `@` (imports), `/` or `\` separators,
 * percent-encoding (valid `%XX` decoded, invalid escapes literal, invalid UTF-8 refused),
 * `./` and `../`; `#fragment` and `?query` dropped. Refuses URLs, anything with a colon, rooted
 * forms, control characters (including C1), device names and any path that climbs above the root.
 */
export function resolveReference(from: readonly string[], reference: string): string[] | null {
  let text = reference.trim();
  if (text.startsWith("@")) text = text.slice(1);
  text = text.split(/[#?]/, 1)[0]!;
  if (!text || text.includes(":") || /^[/\\]/.test(text)) return null;
  const decoded = percentDecode(text);
  // eslint-disable-next-line no-control-regex
  if (decoded === null || decoded.includes(":") || /^[/\\]/.test(decoded) || /[\u0000-\u001f\u007f-\u009f]/.test(decoded)) return null;
  const resolved = from.slice(0, -1);
  for (const part of decoded.split(/[/\\]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!resolved.length) return null; // never above the granted folder
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  if (!resolved.length || resolved.some(isDeviceName)) return null;
  return resolved;
}

/** `[[name]]` → `name.md` (`with_markdown_extension`). */
/** True when Rust `Path::extension()` is `Some`, including the empty extension after a trailing dot (`"foo."`). */
const hasExtension = (name: string): boolean => name.lastIndexOf(".") > 0;

export function withMarkdownExtension(segments: readonly string[]): string[] {
  const last = segments.at(-1) ?? "";
  return hasExtension(last) ? [...segments] : [...segments.slice(0, -1), `${last}.md`];
}

/** A link opens another Markdown document only (`is_markdown_target`). */
export const isMarkdownName = (name: string): boolean => MARKDOWN.includes(extensionOf(name));

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};
/** The image types the reader shows from a local file (`image_type`); null otherwise. */
export const imageType = (name: string): string | null => IMAGE_TYPES[extensionOf(name)] ?? null;

/**
 * A folder the scan never enters: build output, dependencies, and the checkouts under
 * `.claude/worktrees`. `rootName` is the granted folder's name, so a grant rooted at `.claude`
 * still skips its `worktrees` child as native `is_nested_checkouts` does.
 */
export function isSkippedFolder(segments: readonly string[], rootName = ""): boolean {
  const name = segments.at(-1)?.toLowerCase() ?? "";
  const parent = segments.length >= 2 ? segments.at(-2) : rootName;
  return SKIPPED.includes(name) || (name === "worktrees" && parent?.toLowerCase() === ".claude");
}

/** A readable file the Library lists (`is_agent_data`): any document extension (data, text, HTML, source code, diff, XML or subtitle) in an agent folder, or the root `.mcp.json`; never a credential store. */
export function isAgentData(segments: readonly string[]): boolean {
  const name = segments.at(-1) ?? "";
  const data = DOCUMENT_EXTENSIONS.includes(extensionOf(name) as (typeof DOCUMENT_EXTENSIONS)[number]) && !MARKDOWN.includes(extensionOf(name));
  const inAgentFolder = segments.slice(0, -1).some(part => AGENT_FOLDERS.includes(part.toLowerCase()));
  const secret = SECRETS.includes(name.toLowerCase());
  return data && !secret && (inAgentFolder || (segments.length === 1 && name.toLowerCase() === ".mcp.json"));
}

/** What an agentic-development reader cares about in a project (`is_agent_file`). */
export function isAgentFile(segments: readonly string[]): boolean {
  const name = segments.at(-1)?.toLowerCase() ?? "";
  const parent = segments.at(-2)?.toLowerCase() ?? "";
  const grandparent = segments.at(-3)?.toLowerCase() ?? "";
  return ["claude.md", "agents.md", "skill.md", "memory.md", "human_todo.md", "action_items.md", "orchestrator.md"].includes(name)
    || (parent === "agents" && grandparent === ".claude") || parent === "memory";
}

/** The scan lists Markdown files and agent data files (`scan`). */
export const isScanned = (segments: readonly string[]): boolean => isMarkdownName(segments.at(-1) ?? "") || isAgentData(segments);

/** A template is a Markdown file directly inside the project's `templates/` folder (`template_project`). */
export const isTemplate = (segments: readonly string[]): boolean =>
  segments.length === 2 && segments[0]!.toLowerCase() === "templates" && isMarkdownName(segments[1]!);
