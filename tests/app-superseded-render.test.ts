import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { createRenderScheduler, DocStore, type RenderReason } from "../src/app/state";
import { DEFAULT_SETTINGS } from "../src/app/settings";

// #242: renders are serialized, so a render that is still paginating can only learn of a
// newer request from the scheduler. This drives the real App pipeline and scheduler; only
// the layout engine and the render steps around it are stand-ins.
const mocks = vi.hoisted(() => {
  class PaginationSupersededError extends Error {}
  return {
    PaginationSupersededError,
    paginate: vi.fn(),
  };
});
vi.mock("../src/render/highlight", () => ({ getHighlighter: async () => ({}), ensureLang: async () => {} }));
vi.mock("../src/render/markdown", () => ({
  createMarkdown: () => ({ parse: (src: string) => [src] }),
  installMarkdownHighlighter: () => {},
  parsedFenceLanguages: () => [],
  renderMarkdownTokens: (_md: unknown, tokens: string[]) => ({ html: tokens.join(""), warnings: [] }),
}));
vi.mock("../src/render/buildSource", () => ({
  buildPaginationSource: (html: string) => { const f = document.createDocumentFragment(); f.append(document.createTextNode(html)); return f; },
  awaitFontsAndImages: async () => {}, stampAtomicBlocks: () => 0,
}));
vi.mock("../src/render/mermaid", () => ({ renderAllMermaid: async () => ({ failed: 0 }) }));
vi.mock("../src/paginate/cssBuilder", () => ({ buildStylesheet: () => "" }));
vi.mock("../src/paginate/handler", () => ({ registerHandlersOnce: async () => {}, setPaginationProgress: () => {} }));
vi.mock("../src/paginate/paginate", () => ({
  paginate: mocks.paginate,
  teardownPagination: (host: HTMLElement) => host.replaceChildren(),
  PaginationIncompleteError: class extends Error {},
  PaginationSupersededError: mocks.PaginationSupersededError,
}));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function fixture() {
  const host = document.createElement("div");
  const store = new DocStore();
  const doc = store.add("Plan.md", "First text");
  const app = Object.create(App.prototype) as App;
  const pipeline = app as unknown as {
    runPipeline(reason: RenderReason, input: undefined, superseded: () => boolean): Promise<void>;
  };
  const scheduler = createRenderScheduler((reason, superseded) => pipeline.runPipeline(reason, undefined, superseded));
  const canvas = { host, setBusy: vi.fn(), setPaginating: vi.fn(), setProgress: vi.fn(), setPageCount: vi.fn(),
    capturePosition: () => null, restorePosition: vi.fn() };
  const banner = { fatal: vi.fn(), clear: vi.fn(), clearFatal: vi.fn(), warn: vi.fn(), offer: vi.fn() };
  Object.assign(app, {
    store, workspaceEl: document.createElement("div"), settings: { ...DEFAULT_SETTINGS }, scheduler,
    renderedSnapshot: null, exportBusy: false, exportListeners: new Set(), renderToken: 0, hasGoodRender: false,
    canvas, banner, emptyEl: document.createElement("div"),
  });
  return { host, store, doc, scheduler, canvas, banner };
}

describe("a render superseded while it paginates", () => {
  it("stops recovering, reports no failure, and the newer request paints", async () => {
    const t = fixture();
    const entered = gate();
    const slow = gate();
    const seen: boolean[] = [];
    mocks.paginate.mockImplementation(
      async (source: DocumentFragment, _css: string, host: HTMLElement, stale: () => boolean) => {
        if (mocks.paginate.mock.calls.length === 1) {
          entered.release();
          // The first layout needs recovery; the reader types before it finishes.
          await slow.promise;
          seen.push(stale());
          if (stale()) throw new mocks.PaginationSupersededError();
        }
        host.replaceChildren(source);
        return { total: 1 };
      },
    );

    t.scheduler.schedule("content");
    const first = t.scheduler.flush();
    await entered.promise;
    t.store.updateText(t.doc.id, "Newer text");
    t.scheduler.schedule("content");
    slow.release();
    await first;
    expect(seen, "the running render sees the queued request").toEqual([true]);
    expect(t.banner.fatal, "being replaced is not a failure").not.toHaveBeenCalled();
    expect(t.canvas.setPaginating, "the overlay stays up for the newer render").not.toHaveBeenLastCalledWith(false);

    await t.scheduler.flush();
    expect(mocks.paginate).toHaveBeenCalledTimes(2);
    expect(t.host.textContent).toBe("Newer text");
    expect(t.canvas.setPaginating).toHaveBeenLastCalledWith(false);
    expect(t.banner.fatal).not.toHaveBeenCalled();
  });
});
