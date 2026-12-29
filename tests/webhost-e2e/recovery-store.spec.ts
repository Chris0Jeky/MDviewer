import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { build } from "vite";
import type { RecoveryHost, RecoveryStatus } from "../../src/desktop/native";

/**
 * The browser recovery store (#197, `src/desktop/hosts/web-recovery.ts`) in real browsers: real
 * IndexedDB, real Web Locks, one page per tab. Nothing in the app uses it here; the module is
 * bundled on its own and put on an empty page of the same origin.
 */
declare global {
  interface Window { MdvRecovery: { createWebRecovery(): RecoveryHost }; host: RecoveryHost; changes: number; rooms: number }
}
const DAY = 24 * 60 * 60 * 1000;
let bundle = "";
test.beforeAll(async () => {
  const built = await build({
    configFile: false, logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: "src/desktop/hosts/web-recovery.ts", formats: ["iife"], name: "MdvRecovery" } },
  });
  const output = Array.isArray(built) ? built[0]! : built;
  if (!("output" in output)) throw new Error("not a build");
  bundle = output.output[0].code;
});

async function emptyPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.route("**/empty", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>empty</title>" }));
  await page.goto("/empty");
  return page;
}
async function start(page: Page): Promise<RecoveryStatus> {
  await page.addScriptTag({ content: bundle });
  return page.evaluate(() => {
    window.host = window.MdvRecovery.createWebRecovery();
    window.changes = 0;
    window.rooms = 0;
    window.host.onChange!(room => { if (room) window.rooms += 1; else window.changes += 1; });
    return window.host.status();
  });
}
async function tab(context: BrowserContext): Promise<{ page: Page; status: RecoveryStatus }> {
  const page = await emptyPage(context);
  return { page, status: await start(page) };
}
/** Write one generation as the writer does; answers the last outcome. */
function write(page: Page, documents: Array<[id: string, text: string]>, carried: string[] = []): Promise<string> {
  return page.evaluate(async ({ documents, carried }) => {
    const { epoch } = await window.host.status();
    const staged = await window.host.stage(epoch, documents.map(([id, text]) => ({ id, name: `${id}.md`, snapshotMs: Date.now(), text })), carried);
    if (staged.outcome !== "staged") return staged.outcome === "refused" ? staged.code : staged.outcome;
    return (await window.host.commit(staged.stage, true)).outcome;
  }, { documents, carried });
}
const discard = (page: Page, ...ids: string[]) => page.evaluate(ids => window.host.discard!(ids, false), ids);
const read = (page: Page, id: string) => page.evaluate(id => window.host.read(id), id);
const ids = (status: RecoveryStatus): string[] => status.entries.map(entry => entry.id).sort();
/** Everything in the database, read without the store. */
function raw(page: Page): Promise<{ copies: Array<Record<string, unknown>>; texts: unknown[]; settings: unknown[] }> {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open("mdviewer.recovery.v1");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(["copies", "texts", "settings"]);
      const [copies, texts, settings] = ["copies", "texts", "settings"].map(name => tx.objectStore(name).getAll());
      tx.oncomplete = () => { open.result.close(); resolve({ copies: copies!.result, texts: texts!.result, settings: settings!.result }); };
    };
  }));
}

test("a closed tab's text is offered, restored once and kept until it is saved", async ({ context }) => {
  const first = await tab(context);
  expect(first.status).toMatchObject({ enabled: true, state: "ready", noticeSeen: false, entries: [] });
  expect(await write(first.page, [["a", "typed \u00e9 \ud83d\ude00"], ["b", "second"]])).toBe("published");
  // Only what the contract names is stored.
  expect((await raw(first.page)).copies.map(copy => Object.keys(copy).sort())[0]).toEqual(["bytes", "id", "keptMs", "name", "owner", "snapshotMs"]);

  const second = await tab(context);
  expect(ids(second.status), "an open tab's copies are not offered").toEqual([]);
  await first.page.close();
  const third = await tab(context);
  expect(ids(third.status)).toEqual(["a", "b"]);
  expect(third.status.entries.find(entry => entry.id === "a")).toMatchObject({ name: "a.md", bytes: 13 });
  expect(await read(third.page, "a")).toEqual({ name: "a.md", text: "typed \u00e9 \ud83d\ude00" });
  // Restored, then edited: kept under the same id. Undecided ones are carried.
  expect(await write(third.page, [["a", "typed more"]], ["b"])).toBe("published");
  expect((await raw(third.page)).texts.sort()).toEqual(["second", "typed more"]);
  // Saved: its copy goes. What was only offered goes when it is discarded, and never by a write.
  expect(await write(third.page, [])).toBe("published");
  expect((await raw(third.page)).texts).toEqual(["second"]);
  expect(await discard(third.page, "b")).toBe(true);
  expect(await raw(third.page)).toMatchObject({ copies: [], texts: [] });
});

test("a reload offers the page's own text, every time", async ({ context }) => {
  const { page } = await tab(context);
  for (let round = 0; round < 8; round += 1) {
    expect(await write(page, [[`r${round}`, "text"]])).toBe("published");
    await page.reload();
    expect(ids(await start(page)), `round ${round}`).toEqual([`r${round}`]);
    expect(await discard(page, `r${round}`)).toBe(true);
  }
});

test("a tab that was just closed is gone at once: its copies are offered to the next one", async ({ context }) => {
  const other = await tab(context);
  for (let round = 0; round < 8; round += 1) {
    const { page } = await tab(context);
    expect(await write(page, [[`r${round}`, "text"]], [])).toBe("published");
    await page.close();
    // Not after a while: Chromium can take seconds to release it by itself.
    expect(await other.page.evaluate(async () => (await navigator.locks.query()).held!.length), `round ${round}`).toBe(1);
    expect(ids(await other.page.evaluate(() => window.host.status())), `round ${round}`).toContain(`r${round}`);
  }
});

test("a write that was staged before a copy was restored here does not delete it", async ({ context }) => {
  const gone = await tab(context);
  expect(await write(gone.page, [["left", "to restore"]])).toBe("published");
  await gone.page.close();
  const { page, status } = await tab(context);
  const outcome = await page.evaluate(async epoch => {
    const staged = await window.host.stage(epoch, [{ id: "mine", name: "mine.md", snapshotMs: Date.now(), text: "mine" }], []);
    const text = (await window.host.read("left"))?.text;
    return staged.outcome === "staged" ? `${text} ${(await window.host.commit(staged.stage, true)).outcome}` : staged.outcome;
  }, status.epoch);
  expect(outcome).toBe("to restore published");
  expect((await raw(page)).texts.sort()).toEqual(["mine", "to restore"]);
});

test("a write that was staged before a copy was found does not delete it", async ({ context }) => {
  const page = await emptyPage(context);
  const { epoch } = await start(page);
  const other = await tab(context);
  expect(await write(other.page, [["left", "found later"]])).toBe("published");
  await other.page.close();
  // The look and the write overlap: the write starts when the look has begun and ends after it.
  const outcome = await page.evaluate(async epoch => {
    const looking = window.host.status();
    const staging = window.host.stage(epoch, [{ id: "mine", name: "mine.md", snapshotMs: Date.now(), text: "mine" }], []);
    const found = await looking;
    const staged = await staging;
    if (staged.outcome !== "staged") return staged.outcome;
    return `${found.entries.map(entry => entry.id).join()} ${(await window.host.commit(staged.stage, true)).outcome}`;
  }, epoch);
  expect(outcome).toBe("left published");
  expect((await raw(page)).texts.sort()).toEqual(["found later", "mine"]);
});

test("a copy discarded while the store looks again is deleted and not offered again", async ({ context }) => {
  const open = await tab(context);
  expect(await write(open.page, [["live", "still open"]])).toBe("published");
  const gone = await tab(context);
  expect(await write(gone.page, [["left", "to discard"]])).toBe("published");
  await gone.page.close();
  const { page, status } = await tab(context);
  expect(ids(status)).toEqual(["left"]);
  const after = await page.evaluate(async () => {
    // The open tab's copy makes this look wait for a moment.
    const looking = window.host.status();
    return { discarded: await window.host.discard!(["left"], false), offered: (await looking).entries.length };
  });
  expect(after).toEqual({ discarded: true, offered: 0 });
  expect((await raw(page)).texts).toEqual(["still open"]);
});

test("what was staged before another tab turned recovery off and on again is not written", async ({ context }) => {
  const one = await tab(context);
  const two = await tab(context);
  const stage = await one.page.evaluate(async epoch => {
    const staged = await window.host.stage(epoch, [{ id: "one", name: "one.md", snapshotMs: Date.now(), text: "before" }], []);
    return staged.outcome === "staged" ? staged.stage : -1;
  }, one.status.epoch);
  await two.page.evaluate(async () => { await window.host.set(false); await window.host.set(true); });
  expect((await one.page.evaluate(stage => window.host.commit(stage, true), stage)).outcome).toBe("stale");
  expect((await raw(one.page)).texts).toEqual([]);
  // The next look says so with a new epoch, and then writing goes on.
  const again = await one.page.evaluate(() => window.host.status());
  expect(again).toMatchObject({ enabled: true, state: "ready" });
  expect(again.epoch).not.toBe(one.status.epoch);
  expect(await write(one.page, [["one", "after"]])).toBe("published");
});

test("Discard during a Restore that is still reading deletes the copy", async ({ context }) => {
  const gone = await tab(context);
  expect(await write(gone.page, [["left", "to discard"]])).toBe("published");
  await gone.page.close();
  const { page } = await tab(context);
  await page.evaluate(async () => { await Promise.all([window.host.read("left"), window.host.discard!(["left"], false)]); });
  expect(await raw(page)).toMatchObject({ copies: [], texts: [] });
});

test("a tab can delete one of its own copies at once, and not one of another open tab", async ({ context }) => {
  const one = await tab(context);
  const two = await tab(context);
  expect(await write(one.page, [["saved", "saved"], ["open", "open"]])).toBe("published");
  await discard(two.page, "saved", "open");
  expect((await raw(two.page)).texts.sort()).toEqual(["open", "saved"]);
  expect(await discard(one.page, "saved")).toBe(true);
  expect((await raw(one.page)).texts).toEqual(["open"]);
});

test("a tab that opens while another turns recovery off sees it off", async ({ context }) => {
  const one = await tab(context);
  expect(await write(one.page, [["one", "text"]])).toBe("published");
  const page = await emptyPage(context);
  // The open tab's copy makes the first look wait for a moment, and the switch turns meanwhile.
  const [status] = await Promise.all([
    start(page),
    new Promise(resolve => setTimeout(resolve, 600)).then(() => one.page.evaluate(() => window.host.set(false))),
  ]);
  expect(status).toMatchObject({ enabled: false, state: "off" });
});

test("a Turn off that could not be stored holds in its tab, also when a look was under way", async ({ context }) => {
  const other = await tab(context);
  expect(await write(other.page, [["other", "text"]])).toBe("published");
  const { page } = await tab(context);
  const result = await page.evaluate(async () => {
    const looking = window.host.status(); // Waits a moment for the other tab's lock.
    await new Promise(resolve => setTimeout(resolve, 300));
    const clear = IDBObjectStore.prototype.clear;
    IDBObjectStore.prototype.clear = () => { throw new Error("no"); };
    const set = await window.host.set(false);
    IDBObjectStore.prototype.clear = clear;
    const looked = await looking;
    const staged = await window.host.stage(looked.epoch, [{ id: "new", name: "new.md", snapshotMs: Date.now(), text: "new" }], []);
    return { set: set.state, looked: looked.enabled, staged: staged.outcome };
  });
  expect(result).toEqual({ set: "deletion-failed", looked: false, staged: "refused" });
});

test("all tabs together stay under the limit, and a copy that is replaced does not count twice", async ({ context }) => {
  test.slow();
  const big = (page: Page, id: string, megabytes: number) => page.evaluate(async ({ id, megabytes }) => {
    const { epoch } = await window.host.status();
    const staged = await window.host.stage(epoch, [{ id, name: id, snapshotMs: Date.now(), text: "x".repeat(megabytes * 1024 * 1024) }], []);
    return staged.outcome === "staged" ? staged.stage : staged.outcome;
  }, { id, megabytes });
  const commit = (page: Page, stage: number | string) => page.evaluate(async stage => (await window.host.commit(stage as number, true)).outcome, stage);
  const tabs = [await tab(context), await tab(context), await tab(context), await tab(context)].map(each => each.page);
  for (const page of tabs.slice(0, 3)) expect(await commit(page, await big(page, `${tabs.indexOf(page)}`, 23))).toBe("published");
  // 69 MiB are in use. Another document in place of 23 of them fits.
  expect(await commit(tabs[0]!, await big(tabs[0]!, "instead", 23))).toBe("published");
  expect(await big(tabs[3]!, "too big", 12)).toBe("refused");
  // Two that fit alone and not together: the second is not written.
  const [a, b] = [await big(tabs[3]!, "a", 10), await big(tabs[0]!, "b", 23 + 10)];
  expect(b).toBe("refused"); // Over 25,000,000 bytes for one tab.
  const c = await big(tabs[1]!, "c", 23.5);
  expect(await commit(tabs[3]!, a)).toBe("published");
  expect(await commit(tabs[1]!, c)).toBe("published");
  const d = await big(tabs[2]!, "d", 23.5);
  expect(typeof d).toBe("number");
  expect(await commit(tabs[0]!, await big(tabs[0]!, "e", 23.5))).toBe("published");
  expect(await commit(tabs[2]!, d)).toBe("full");
  expect((await raw(tabs[2]!)).copies.map(copy => copy.id).sort()).toEqual(["2", "a", "c", "e"]);
});

for (const what of ["the database", "the locks", "a transaction"] as const) {
  test(`${what} never answering pauses recovery instead of waiting for ever`, async ({ context }) => {
    test.slow();
    const page = await emptyPage(context);
    await page.evaluate(what => {
      const never = () => new Promise<never>(() => undefined);
      if (what === "the database") indexedDB.open = () => ({}) as IDBOpenDBRequest;
      else if (what === "the locks") navigator.locks.query = never;
      else IDBObjectStore.prototype.getAll = () => ({}) as IDBRequest<unknown[]>;
    }, what);
    expect(await start(page)).toMatchObject({ state: "unavailable", entries: [] });
  });
}

test("two tabs with the same file keep their own copies, and only one can restore each", async ({ context }) => {
  const one = await tab(context);
  const two = await tab(context);
  expect(await write(one.page, [["one", "same file, first tab"]])).toBe("published");
  expect(await write(two.page, [["two", "same file, second tab"]])).toBe("published");
  expect(await write(one.page, [["one", "same file, first tab, more"]])).toBe("published");
  expect((await raw(one.page)).texts.sort()).toEqual(["same file, first tab, more", "same file, second tab"]);
  await one.page.close();
  await two.page.close();

  const left = await tab(context);
  const right = await tab(context);
  expect(ids(left.status)).toEqual(["one", "two"]);
  expect(ids(right.status)).toEqual(["one", "two"]);
  const both = await Promise.all([read(left.page, "one"), read(right.page, "one")]);
  expect(both.filter(Boolean)).toHaveLength(1);
  // The tab that lost cannot delete it either, and what it does not know of stays.
  const [winner, loser] = both[0] ? [left.page, right.page] : [right.page, left.page];
  expect(await write(loser, [], ["two"])).toBe("published");
  expect(await discard(loser, "one")).toBe(true);
  expect(ids(await loser.evaluate(() => window.host.status()))).toEqual(["two"]);
  await expect.poll(() => loser.evaluate(() => window.changes)).toBeGreaterThan(0);
  // A Restore that was refused after reading keeps its offer in that tab.
  expect(ids(await winner.evaluate(() => window.host.status()))).toEqual(["one", "two"]);
  await winner.close();
  expect(ids(await loser.evaluate(() => window.host.status()))).toEqual(["one", "two"]);
});

test("turning off in one tab deletes every copy and stops the others", async ({ context }) => {
  const one = await tab(context);
  const two = await tab(context);
  expect(await write(one.page, [["one", "first"]])).toBe("published");
  // Staged in one tab before the other turns recovery off.
  const staged = await one.page.evaluate(async () => {
    const { epoch } = await window.host.status();
    return window.host.stage(epoch, [{ id: "late", name: "late.md", snapshotMs: 1, text: "late" }], []);
  });
  expect(staged.outcome).toBe("staged");
  expect(await two.page.evaluate(() => window.host.set(false))).toMatchObject({ enabled: false, state: "off", persisted: true });
  expect(await one.page.evaluate(stage => window.host.commit(stage, true), (staged as { stage: number }).stage)).toEqual({ outcome: "stale" });
  await expect.poll(() => one.page.evaluate(() => window.changes)).toBeGreaterThan(0);
  expect(await write(one.page, [["one", "again"]])).toBe("off");
  expect(await raw(one.page)).toEqual({ copies: [], texts: [], settings: [{ off: true, noticeSeen: false, turns: 1 }] });
  // It stays off for the next visit, and turning it on again works.
  await two.page.reload();
  expect(await start(two.page)).toMatchObject({ enabled: false, state: "off" });
  await two.page.evaluate(() => window.host.noticeSeen());
  expect(await two.page.evaluate(() => window.host.set(true))).toMatchObject({ enabled: true, state: "ready", noticeSeen: true });
  expect(await write(one.page, [["one", "again"]])).toBe("published");
});

test("copies of any age stay until they are restored or discarded", async ({ context }) => {
  const clock = Date.UTC(2026, 11, 1);
  await context.clock.install({ time: clock });
  for (const id of ["first", "second", "third"]) {
    const { page } = await tab(context);
    expect(await write(page, [[id, `text of ${id}`]])).toBe("published");
    await page.close();
    await context.clock.fastForward(8 * DAY);
  }
  await context.clock.fastForward(400 * DAY);
  const { page, status } = await tab(context);
  expect(ids(status)).toEqual(["first", "second", "third"]);
  expect(status.entries.find(entry => entry.id === "first")!.snapshotMs).toBeLessThan(clock + DAY);
  // Nor does a tab that stays open delete them, whatever it writes itself.
  expect(await write(page, [["mine", "new text"]])).toBe("published");
  await context.clock.fastForward(8 * DAY);
  expect((await raw(page)).texts).toHaveLength(4);
  expect(await read(page, "first")).toEqual({ name: "first.md", text: "text of first" });
  expect(await discard(page, "second")).toBe(true);
  expect((await raw(page)).texts.sort()).toEqual(["new text", "text of first", "text of third"]);
});

/** Written by hand as version 1 stores it. Never change this: it is what earlier visits left behind. */
function seedVersion1(page: Page, kept: number, version = 1): Promise<void> {
  return page.evaluate(({ kept, version }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("mdviewer.recovery.v1", version);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("copies")) {
        db.createObjectStore("copies", { keyPath: "id" });
        db.createObjectStore("texts");
        db.createObjectStore("settings");
      }
      const tx = open.transaction!;
      const owner = "0123456789abcdef0123456789abcdef";
      tx.objectStore("copies").put({ id: "old", owner, name: "notes.md", bytes: 5, snapshotMs: kept, keptMs: kept });
      tx.objectStore("texts").put("hello", "old");
      tx.objectStore("copies").put({ id: "future", owner, name: "clock.md", bytes: 5, snapshotMs: kept + 1e12, keptMs: kept + 1e12 });
      tx.objectStore("texts").put("ahead", "future");
      tx.objectStore("copies").put({ id: "no-text", owner, name: "lost.md", bytes: 5, snapshotMs: kept, keptMs: kept });
      tx.objectStore("copies").put({ id: "odd", owner });
      tx.objectStore("settings").put({ off: false, noticeSeen: true }, "settings");
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
    open.onerror = () => reject(open.error);
  }), { kept, version });
}

test("copies of version 1 are read, damaged ones counted and deleted", async ({ context }) => {
  const page = await emptyPage(context);
  const kept = Date.now() - 30 * DAY;
  await seedVersion1(page, kept);
  const status = await start(page);
  expect(status, "who answered the notice that promised 7 days is told again").toMatchObject({ enabled: true, state: "ready", noticeSeen: false, damaged: 2 });
  expect(ids(status)).toEqual(["future", "old"]);
  expect(status.entries.find(entry => entry.id === "old")).toEqual({ id: "old", name: "notes.md", bytes: 5, snapshotMs: kept });
  // The version that deleted copies after 7 days cannot open them any more, not even in a tab that still runs it.
  expect(await page.evaluate(() => new Promise(resolve => {
    const old = indexedDB.open("mdviewer.recovery.v1", 1);
    old.onsuccess = () => resolve("opened");
    old.onerror = event => { event.preventDefault(); resolve(old.error!.name); };
  }))).toBe("VersionError");
  expect(await read(page, "old")).toEqual({ name: "notes.md", text: "hello" });
  expect(await write(page, [], ["old", "future"])).toBe("published");
  expect((await raw(page)).copies.map(copy => copy.id).sort()).toEqual(["future", "old"]);
  expect((await page.evaluate(() => window.host.status())).damaged, "still counted until it was seen").toBe(2);
});

test("an older tab in the middle of a write only delays the upgrade", async ({ context }) => {
  const old = await emptyPage(context);
  await seedVersion1(old, Date.now());
  await old.evaluate(() => new Promise<void>(resolve => {
    const open = indexedDB.open("mdviewer.recovery.v1", 1);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      const copies = db.transaction("copies", "readwrite").objectStore("copies");
      const until = performance.now() + 2_000;
      const more = (): void => { if (performance.now() < until) copies.count().onsuccess = more; };
      more();
      resolve();
    };
  }));
  const { status } = await tab(context);
  expect(status.state).toBe("ready");
  expect(ids(status)).toEqual(["future", "old"]);
});

test("a full disk is named as such, also when a later request reports only the abort", async ({ context }) => {
  const { page } = await tab(context);
  expect(await write(page, [["a", "one"], ["b", "two"]])).toBe("published");
  await page.evaluate(() => {
    // As a browser that has no room: the put is accepted, then the transaction ends with the reason.
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      IDBObjectStore.prototype.put = put;
      const { transaction } = this;
      Object.defineProperty(transaction, "error", { get: () => new DOMException("full", "QuotaExceededError") });
      const request = put.apply(this, args);
      queueMicrotask(() => transaction.abort());
      return request;
    };
  });
  expect(await write(page, [["a", "one, edited"], ["b", "two"]])).toBe("full");
  expect((await raw(page)).texts.sort()).toEqual(["one", "two"]);
});

test("a newer version's copies are neither read nor changed", async ({ context }) => {
  const old = await tab(context);
  expect(await write(old.page, [["mine", "text"]])).toBe("published");
  // The newer version upgrades while this tab is open: it lets go, then pauses.
  const newer = await emptyPage(context);
  await seedVersion1(newer, Date.now(), 3);
  const before = await raw(newer);
  expect(await old.page.evaluate(() => window.host.status())).toMatchObject({ enabled: true, state: "unavailable", entries: [] });
  expect(await write(old.page, [["mine", "more"]])).toBe("failed");
  expect(await raw(newer)).toEqual(before);
});

test("a write that does not fit leaves the earlier copies, and the limits hold", async ({ context }) => {
  const { page } = await tab(context);
  expect(await write(page, [["a", "kept"]])).toBe("published");
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    let calls = 0;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      calls += 1;
      if (calls === 3) throw new DOMException("full", "QuotaExceededError");
      return put.apply(this, args);
    };
  });
  expect(await write(page, [["a", "replaced"], ["b", "second"]])).toBe("full");
  expect((await raw(page)).texts).toEqual(["kept"]);
  expect(await write(page, [["a", "replaced"], ["b", "second"]])).toBe("published");
  expect((await raw(page)).texts.sort()).toEqual(["replaced", "second"]);

  expect(await write(page, Array.from({ length: 33 }, (_, index) => [`n${index}`, ""]))).toBe("capacity");
  expect(await page.evaluate(async () => {
    const { epoch } = await window.host.status();
    return window.host.stage(epoch, [{ id: "big", name: "big.md", snapshotMs: 1, text: "x".repeat(25_000_001) }], []);
  })).toEqual({ outcome: "refused", code: "capacity" });
  // All tabs together: three that hold 25 MB each leave no room for a fourth.
  const pages = [page];
  for (let index = 0; index < 3; index += 1) {
    const other = (await tab(context)).page;
    pages.push(other);
    expect(await other.evaluate(async index => {
      const { epoch } = await window.host.status();
      const staged = await window.host.stage(epoch, [{ id: `big${index}`, name: "big.md", snapshotMs: 1, text: "x".repeat(25_000_000) }], []);
      return staged.outcome === "staged" ? (await window.host.commit(staged.stage, true)).outcome : staged.outcome;
    }, index)).toBe("published");
  }
  expect(await page.evaluate(async () => {
    const { epoch } = await window.host.status();
    return window.host.stage(epoch, [{ id: "big", name: "big.md", snapshotMs: 1, text: "x".repeat(10_000_000) }], []);
  })).toEqual({ outcome: "refused", code: "full" });
  // Left behind they still count: none is dropped to make room, and a discarded one makes some.
  for (const other of pages.slice(1)) await other.close();
  const large = () => write(page, [["a", "x".repeat(10_000_000)]]);
  expect(await large()).toBe("full");
  expect((await raw(page)).copies).toHaveLength(5);
  expect(await discard(page, "big0")).toBe(true);
  expect(await large()).toBe("published");
});

test("a tab that ends its own copy tells the others there is room", async ({ context }) => {
  const [one, two] = [(await tab(context)).page, (await tab(context)).page];
  expect(await write(one, [["a", "text"]])).toBe("published");
  expect(await discard(one, "a")).toBe(true);
  await expect.poll(() => two.evaluate(() => window.rooms)).toBe(1);
  expect(await discard(one, "a"), "nothing was there any more").toBe(true);
  expect(await two.evaluate(() => [window.rooms, window.changes])).toEqual([1, 0]);
  // A write that stores less than before says so too: a shorter text, or a document it leaves out.
  for (const [documents, rooms] of [[[["b", "a long text"], ["c", "text"]], 1], [[["b", "short"], ["c", "text"]], 2], [[["b", "short"]], 3], [[["b", "a long text"]], 3]] as const) {
    expect(await write(one, documents.map(([id, text]) => [id, text]))).toBe("published");
    await expect.poll(() => two.evaluate(() => window.rooms)).toBe(rooms);
  }
});

for (const [what, block] of [
  ["blocked storage", () => { Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("no", "SecurityError"); } }); }],
  ["no Web Locks", () => { Object.defineProperty(navigator, "locks", { value: undefined }); }],
] as const) {
  test(`${what}: it says so, and nothing throws`, async ({ context }) => {
    await context.addInitScript(block);
    const { page, status } = await tab(context);
    expect(status).toMatchObject({ enabled: true, state: "unavailable", noticeSeen: true, persisted: false, entries: [] });
    expect(await read(page, "a")).toBeNull();
    expect(await page.evaluate(() => window.host.set(false))).toMatchObject({ enabled: false });
    expect(await write(page, [["a", "text"]])).toBe("off");
  });
}
