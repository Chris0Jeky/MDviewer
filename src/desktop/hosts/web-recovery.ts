import type { RecoveryEntryMeta, RecoveryHost, RecoveryStageDocument, RecoveryStatus } from "../native";
import { RECOVERY_BOUNDS } from "../recovery/policy";
import { randomId, utf8Length } from "../recovery/writer";

/**
 * Recovery copies of unsaved text in this browser (#197, docs/design/WEB_RECOVERY.md): the
 * `RecoveryHost` contract over one IndexedDB database. It keeps the text and the display name of a
 * document with unsaved edits, and nothing else about it: no file handle, no path.
 *
 * Every tab is an owner with a random id. It holds a Web Lock of that name for as long as it lives,
 * and the browser releases the lock when the tab closes, reloads or crashes. A copy whose owner
 * holds no lock was left behind, and is offered. A tab never touches the copies of another live tab.
 *
 * Every change is one transaction that reads the setting first, so nothing is written after any tab
 * turned recovery off, and a full disk leaves the previous copies as they were.
 */
export const RECOVERY_DB = "mdviewer.recovery.v1";
/** The format of everything in it: raise this for any change, so an older MDviewer cannot open what it would misread. */
const DB_VERSION = 1;
const COPIES = "copies";
const TEXTS = "texts";
const SETTINGS = "settings";
const SETTINGS_KEY = "settings";
const LOCK_PREFIX = "mdviewer.recovery.tab.";

/** A copy left behind is deleted this long after its tab was last open. */
export const RECOVERY_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
/** An open tab says this often that it is still there, so its copies do not age while it is open. */
const KEEP_ALIVE_MS = 5 * 60 * 1000;
/** How often it looks whether that is due: timers stand still while the PC sleeps, the clock does not. */
const KEEP_ALIVE_LOOK_MS = 60 * 1000;
/** A reloaded page can start before the browser has released the lock of the page it replaces. */
const HANDOVER_MS = 1_500;
/** Right after a browser crash its storage may never answer at all: then recovery pauses and says so. */
const ANSWER_MS = 10_000;
/** The same for a whole change, which can hold 25 MB. */
const CHANGE_MS = 30_000;
/** All tabs together, as the Windows folder. */
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;

interface Copy {
  id: string;
  owner: string;
  name: string;
  bytes: number;
  /** When the text was copied. */
  snapshotMs: number;
  /** When its tab was last known to be open. */
  keptMs: number;
}
/** `turns` counts how often any tab turned recovery on or off: what was staged before that is not written after it. */
interface Settings { off: boolean; noticeSeen: boolean; turns: number }
interface Staged {
  id: number;
  documents: RecoveryStageDocument[];
  sizes: number[];
  carried: ReadonlySet<string>;
}
interface Stores { copies: IDBObjectStore; texts: IDBObjectStore; settings: IDBObjectStore }

function validCopy(raw: unknown): raw is Copy {
  const copy = raw as Partial<Copy> | null;
  return !!copy && typeof copy === "object" && typeof copy.id === "string" && typeof copy.owner === "string"
    && typeof copy.name === "string" && Number.isFinite(copy.bytes) && Number.isFinite(copy.snapshotMs) && Number.isFinite(copy.keptMs);
}

function readSettings(raw: unknown): Settings {
  const settings = raw as Partial<Settings> | undefined;
  return {
    off: settings?.off === true,
    noticeSeen: settings?.noticeSeen === true,
    turns: Number.isSafeInteger(settings?.turns) ? settings!.turns! : 0,
  };
}

const done = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("The recovery copies could not be read."));
});

/** `work`, or an error when it takes longer than `ms`; `late` then ends it. */
function within<T>(ms: number, work: Promise<T>, late: () => void = () => undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { late(); reject(new Error("The browser's storage does not answer.")); }, ms);
    work.then(resolve, reject).finally(() => { clearTimeout(timer); });
  });
}

export function createWebRecovery(): RecoveryHost {
  const owner = randomId();
  let opening: Promise<IDBDatabase> | null = null;
  let present: Promise<void> | null = null;
  let epoch = 0;
  let nextStage = 0;
  let staged: Staged | null = null;
  let off = false;
  /** {@link Settings.turns} at the last look. */
  let turns: number | null = null;
  /** Turned off, but the browser could not store that: it holds for this tab. */
  let offHere = false;
  const listeners = new Set<() => void>();
  /** The owner each offered copy had: only a copy that still has it is this tab's to decide on. This tab
   * itself once Restore read it, until the restored document is written. */
  let offered: ReadonlyMap<string, string> = new Map();
  const offer = (id: string, from: string | null): void => {
    const next = new Map(offered);
    if (from === null) next.delete(id); else next.set(id, from);
    offered = next;
  };
  /** The last stage there was when Restore took a copy over: an older one does not know of it. */
  const claims = new Map<string, number>();
  /**
   * Whether publishing `next` deletes this copy: only this tab's own go this way, when their document was saved or closed.
   * What a closed tab left is deleted by `discard` alone.
   */
  const dropped = (copy: Copy, next: Staged): boolean => copy.owner === owner && !next.carried.has(copy.id)
    && !next.documents.some(doc => doc.id === copy.id) && (claims.get(copy.id) ?? 0) < next.id;
  /** The size of everything once `next` is published. */
  const sizeWith = (records: unknown[], next: Staged): number => {
    const ids = new Set(next.documents.map(doc => doc.id));
    return records.reduce<number>((sum, raw) => validCopy(raw) && !ids.has(raw.id) && !dropped(raw, next) ? sum + raw.bytes : sum,
      next.sizes.reduce((sum, bytes) => sum + bytes, 0));
  };
  /** Copies found unreadable in this run. They can never be opened, so they are deleted when they are counted. */
  let damaged = 0;
  /** The text this tab last stored for each copy, so an unchanged document is not written again. */
  const written = new Map<string, string>();

  function open(): Promise<IDBDatabase> {
    if (opening) return opening;
    let tooLate = false;
    const attempt = within(ANSWER_MS, new Promise<IDBDatabase>((resolve, reject) => {
      // Reading the property throws where the browser blocks storage.
      const request = indexedDB.open(RECOVERY_DB, DB_VERSION);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(COPIES, { keyPath: "id" });
        request.result.createObjectStore(TEXTS);
        request.result.createObjectStore(SETTINGS);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (tooLate) { db.close(); return; }
        const forget = (): void => { if (opening === attempt) opening = null; };
        // A newer MDviewer in another tab changes the format: let it, and pause here.
        db.onversionchange = () => { db.close(); forget(); };
        db.onclose = forget;
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("The recovery copies could not be opened."));
      request.onblocked = () => reject(new Error("The recovery copies are held by another tab."));
    }), () => { tooLate = true; });
    opening = attempt;
    attempt.catch(() => { if (opening === attempt) opening = null; });
    return attempt;
  }

  /** Run `act` in one transaction: all of it is stored, or (it throws, storage is full) none of it. */
  async function inOne<T>(mode: IDBTransactionMode, act: (stores: Stores) => Promise<T>): Promise<T> {
    const db = await open();
    const tx = db.transaction([COPIES, TEXTS, SETTINGS], mode, { durability: "strict" });
    const finished = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("The recovery copies could not be changed."));
    });
    finished.catch(() => undefined); // Reported below, after `act`.
    const stop = (): void => { try { tx.abort(); } catch { /* It ended by itself. */ } };
    return within(CHANGE_MS, (async () => {
      let result: T;
      try {
        result = await act({ copies: tx.objectStore(COPIES), texts: tx.objectStore(TEXTS), settings: tx.objectStore(SETTINGS) });
      } catch (error) {
        stop();
        throw error;
      }
      await finished;
      return result;
    })(), stop);
  }

  /** Hold this tab's lock until the page goes away. Resolves once it is held. */
  function announce(): Promise<void> {
    if (present) return present;
    const attempt = within(ANSWER_MS, new Promise<void>((resolve, reject) => {
      navigator.locks.request(LOCK_PREFIX + owner, { signal: AbortSignal.timeout(ANSWER_MS) }, () => {
        resolve();
        let kept = Date.now();
        setInterval(() => {
          if (Math.abs(Date.now() - kept) < KEEP_ALIVE_MS) return;
          kept = Date.now();
          void keepAlive();
        }, KEEP_ALIVE_LOOK_MS);
        return new Promise<void>(release => {
          // Chromium can hold a closed tab's lock for seconds, and its copies would not be offered meanwhile.
          // A page the browser may still bring back (`persisted`) keeps its lock.
          addEventListener("pagehide", event => { if (!event.persisted) release(); });
        });
      }).catch(reject);
    }));
    present = attempt;
    attempt.catch(() => { if (present === attempt) present = null; });
    return attempt;
  }

  async function liveOwners(): Promise<Set<string>> {
    const held = (await within(ANSWER_MS, navigator.locks.query())).held ?? [];
    return new Set(held.flatMap(lock => lock.name?.startsWith(LOCK_PREFIX) ? [lock.name.slice(LOCK_PREFIX.length)] : []));
  }

  const report = (state: RecoveryStatus["state"], settings: Settings, persisted = true): RecoveryStatus =>
    ({ enabled: !settings.off, state, epoch, noticeSeen: settings.noticeSeen, persisted, entries: [], damaged: 0 });

  /** Which of `records` belong to no open tab. */
  async function leftBehind(records: unknown[]): Promise<Copy[]> {
    const until = performance.now() + HANDOVER_MS;
    for (;;) {
      const live = await liveOwners();
      const left = records.filter(raw => !live.has((raw as Partial<Copy>).owner ?? "")) as Copy[];
      const others = records.some(raw => (raw as Partial<Copy>).owner !== owner && !left.includes(raw as Copy));
      if (!others || performance.now() >= until) return left;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  /** The copies left behind, after the expired ones are deleted. */
  async function look(): Promise<RecoveryStatus> {
    await announce();
    // The copies first, then the tabs: a tab that opens in between is not taken for a closed one.
    const found = await inOne("readonly", async ({ copies, settings }) =>
      ({ records: await done(copies.getAll()) as unknown[], settings: readSettings(await done(settings.get(SETTINGS_KEY))) }));
    off = found.settings.off;
    // Turned off and on again elsewhere, perhaps unseen: a new epoch, so the caller starts over.
    if (turns !== null && turns !== found.settings.turns) epoch += 1;
    turns = found.settings.turns;
    // Read for a Restore that was then refused: still undecided, and still offered.
    const claimed = found.records.filter(raw => (raw as Copy).owner === owner && offered.get((raw as Copy).id) === owner) as Copy[];
    if (off) { offered = new Map(); damaged = 0; return report("off", found.settings); }
    const left = await leftBehind(found.records);
    const now = new Map<string, string>();
    const looked = await inOne("readwrite", async ({ copies, texts, settings }) => {
      if (readSettings(await done(settings.get(SETTINGS_KEY))).turns !== found.settings.turns) return null;
      const entries: RecoveryEntryMeta[] = [];
      let unreadable = 0;
      let expired = false;
      for (const seen of [...claimed, ...left]) {
        const raw = await done(copies.get(seen.id)) as unknown;
        // Decided on in another tab since, unless this tab read it for a Restore meanwhile.
        const restoring = (raw as Copy | undefined)?.owner === owner && offered.get(seen.id) === owner;
        if (!raw || ((raw as Copy).owner !== seen.owner && !restoring)) continue;
        if (!validCopy(raw) || await done(texts.getKey(raw.id)) === undefined) {
          copies.delete(seen.id);
          texts.delete(seen.id);
          unreadable += 1;
          continue;
        }
        const at = Date.now(); // The transaction may have waited.
        if (at - raw.keptMs > RECOVERY_EXPIRY_MS) {
          copies.delete(raw.id);
          texts.delete(raw.id);
          expired = true;
          continue;
        }
        // The clock was ahead when this was kept: count from today, or it would never expire.
        if (raw.keptMs > at) copies.put({ ...raw, keptMs: at });
        entries.push({ id: raw.id, name: raw.name, bytes: raw.bytes, snapshotMs: raw.snapshotMs });
        now.set(raw.id, raw.owner);
      }
      return { entries, unreadable, expired };
    });
    if (!looked) return look(); // Turned off or on meanwhile.
    offered = now;
    damaged += looked.unreadable;
    if (looked.expired) tell(); // Another tab may be offering it.
    return { ...report("ready", found.settings), entries: looked.entries, damaged };
  }

  async function status(): Promise<RecoveryStatus> {
    staged = null;
    try {
      if (!offHere) {
        const found = await look();
        if (!offHere) return found;
      }
      return report("deletion-failed", { off: true, noticeSeen: true, turns: 0 }, false);
    } catch {
      // No storage, no locks, or a newer MDviewer's format: nothing is written, and editing goes on.
      return report("unavailable", { off, noticeSeen: true, turns: 0 }, false);
    }
  }

  /** Keep this tab's copies from ageing, and delete the ones that expired while it was open. */
  async function keepAlive(): Promise<void> {
    if (off || offHere) return;
    try {
      const live = await liveOwners();
      const at = Date.now();
      const expired = await inOne("readwrite", async ({ copies, texts }) => {
        let any = false;
        for (const raw of await done(copies.getAll()) as unknown[]) {
          if (!validCopy(raw)) continue;
          if (raw.owner === owner) copies.put({ ...raw, keptMs: at });
          else if (!live.has(raw.owner) && at - raw.keptMs > RECOVERY_EXPIRY_MS) { copies.delete(raw.id); texts.delete(raw.id); any = true; }
        }
        return any;
      });
      if (expired) { tell(); heard(); } // This tab may be offering it too.
    } catch { /* The next time, or the next start, tries again. */ }
  }

  // Other tabs hear that the setting changed or a copy was decided on; no text or name is sent.
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(RECOVERY_DB);
  const heard = (): void => { for (const listener of listeners) listener(); };
  if (channel) channel.onmessage = heard;
  const tell = (): void => { channel?.postMessage("changed"); };

  return {
    browser: true,
    status,

    async set(enabled) {
      epoch += 1;
      staged = null;
      off = !enabled;
      offHere = false;
      if (off) { written.clear(); offered = new Map(); damaged = 0; }
      try {
        const settings = await inOne("readwrite", async stores => {
          const before = readSettings(await done(stores.settings.get(SETTINGS_KEY)));
          const next = { ...before, off: !enabled, turns: before.turns + 1 };
          stores.settings.put(next, SETTINGS_KEY);
          if (!enabled) { stores.copies.clear(); stores.texts.clear(); }
          return next;
        });
        turns = settings.turns;
        tell();
        if (enabled) return await status();
        const left = await inOne("readonly", async ({ copies, texts }) => await done(copies.count()) + await done(texts.count()));
        return report(left ? "deletion-failed" : "off", settings);
      } catch {
        // Off holds for this tab at least, and what an earlier visit left may still be there.
        offHere = !enabled;
        return report(enabled ? "unavailable" : "deletion-failed", { off, noticeSeen: true, turns: 0 }, false);
      }
    },

    async noticeSeen() {
      await inOne("readwrite", async ({ settings }) => {
        settings.put({ ...readSettings(await done(settings.get(SETTINGS_KEY))), noticeSeen: true }, SETTINGS_KEY);
      });
      tell(); // Once for the person, not once for each tab.
      return true;
    },

    async stage(forEpoch, documents, carried) {
      if (off || offHere) return { outcome: "refused", code: "off" };
      if (forEpoch !== epoch) return { outcome: "refused", code: "stale" };
      nextStage += 1;
      const next: Staged = { id: nextStage, documents, sizes: documents.map(doc => utf8Length(doc.text)), carried: new Set(carried) };
      const total = next.sizes.reduce((sum, bytes) => sum + bytes, 0);
      if (documents.length > RECOVERY_BOUNDS.maxDocuments || total > RECOVERY_BOUNDS.maxGenerationBytes) {
        return { outcome: "refused", code: "capacity" };
      }
      try {
        const found = await inOne("readonly", async ({ copies, settings }) =>
          ({ records: await done(copies.getAll()) as unknown[], settings: readSettings(await done(settings.get(SETTINGS_KEY))) }));
        if (found.settings.off || found.settings.turns !== turns) return { outcome: "refused", code: "stale" };
        if (sizeWith(found.records, next) > MAX_TOTAL_BYTES) return { outcome: "refused", code: "capacity" };
      } catch {
        return { outcome: "failed" };
      }
      if (forEpoch !== epoch) return { outcome: "refused", code: "stale" };
      staged = next;
      return { outcome: "staged", stage: next.id };
    },

    async commit(stage, publish) {
      if (staged?.id !== stage) return { outcome: "stale" };
      const next = staged;
      const { documents, sizes } = next;
      staged = null;
      if (!publish) return { outcome: "abandoned" };
      const forEpoch = epoch;
      try {
        const kept = await inOne("readwrite", async ({ copies, texts, settings }) => {
          // Turned off here or in another tab since: write nothing.
          const now = readSettings(await done(settings.get(SETTINGS_KEY)));
          if (forEpoch !== epoch || offHere || now.off || now.turns !== turns) return false;
          const records = await done(copies.getAll()) as unknown[];
          if (sizeWith(records, next) > MAX_TOTAL_BYTES) throw new Error("Other tabs filled the space meanwhile.");
          const at = Date.now();
          for (const raw of records) if (validCopy(raw) && dropped(raw, next)) { copies.delete(raw.id); texts.delete(raw.id); }
          for (const [index, doc] of documents.entries()) {
            const same = written.get(doc.id) === doc.text && await done(texts.getKey(doc.id)) !== undefined;
            if (!same) texts.put(doc.text, doc.id);
            const copy: Copy = { id: doc.id, owner, name: doc.name, bytes: sizes[index]!, snapshotMs: doc.snapshotMs, keptMs: at };
            copies.put(copy);
          }
          return true;
        });
        if (!kept) return { outcome: "stale" };
      } catch {
        return { outcome: "failed" };
      }
      written.clear();
      for (const doc of documents) { written.set(doc.id, doc.text); offer(doc.id, null); }
      return { outcome: "published", leftovers: 0 };
    },

    /** This tab's own copy, or one that still has the owner it was offered with: one that another tab restored since is
     * that tab's. */
    async discard(ids, broken) {
      if (broken) damaged = 0;
      const told = offered;
      try {
        await inOne("readwrite", async ({ copies, texts }) => {
          for (const id of ids) {
            const now = (await done(copies.get(id)) as Partial<Copy> | undefined)?.owner;
            if (now !== undefined && (now === told.get(id) || now === owner)) { copies.delete(id); texts.delete(id); }
          }
        });
      } catch {
        return false;
      }
      for (const id of ids) { offer(id, null); written.delete(id); }
      if (ids.some(id => told.has(id))) tell();
      return true;
    },

    /** Restore takes the copy over in the same step, so two tabs cannot both restore it. */
    async read(id) {
      const from = offered.get(id);
      if (off || from === undefined) return null;
      claims.set(id, nextStage);
      const read = await inOne("readwrite", async ({ copies, texts }) => {
        const raw = await done(copies.get(id)) as unknown;
        const text = await done(texts.get(id)) as unknown;
        if (!validCopy(raw) || raw.owner !== from || typeof text !== "string") return null;
        copies.put({ ...raw, owner, keptMs: Date.now() });
        return { name: raw.name, text };
      });
      if (read) { offer(id, owner); written.set(id, read.text); tell(); }
      return read;
    },

    onChange(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  };
}
