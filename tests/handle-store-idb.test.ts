import { describe, expect, it } from "vitest";
import { emptyState, indexedDbStore, type StoredState } from "../src/desktop/hosts/handle-store";

/**
 * `indexedDbStore` against a minimal in-memory IndexedDB: lazy open, blocked upgrade retry,
 * revision compare-and-swap, sanitized writes and aborted transaction errors. Real IndexedDB
 * with File System Access handles is covered by tests/webhost-e2e/library.spec.ts.
 */
interface FakeRecord { revision: number; state: unknown }
interface FakeRequest {
  result?: unknown;
  error?: unknown;
  onsuccess?: (() => void) | null;
  onerror?: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
  onblocked?: (() => void) | null;
}

class FakeBacking {
  record: FakeRecord | undefined;
  opens = 0;
  blocked = false;
  abort = false;
}

function fakeFactory(backing: FakeBacking): IDBFactory {
  const stores = new Set<string>();
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => { stores.add(name); return {}; },
    transaction: (_name: string, _mode: string) => {
      const tx: { oncomplete?: (() => void) | null; onerror?: (() => void) | null; onabort?: (() => void) | null; objectStore: (name: string) => unknown } = {
        oncomplete: null, onerror: null, onabort: null,
        objectStore: () => ({
          get: (key: string) => {
            const request: FakeRequest = {};
            queueMicrotask(() => {
              if (backing.abort) { request.onerror?.(); tx.onerror?.(); tx.onabort?.(); return; }
              const record = backing.record;
              request.result = record && key === "library" ? record : undefined;
              request.onsuccess?.();
              if (tx.oncomplete) queueMicrotask(() => tx.oncomplete?.());
            });
            return request;
          },
          put: (value: unknown, key: string) => {
            const request: FakeRequest = {};
            queueMicrotask(() => {
              if (backing.abort) { request.onerror?.(); tx.onerror?.(); tx.onabort?.(); return; }
              if (key === "library") backing.record = value as FakeRecord;
              request.onsuccess?.();
              if (tx.oncomplete) queueMicrotask(() => tx.oncomplete?.());
            });
            return request;
          },
        }),
      };
      return tx;
    },
  };
  return {
    open: () => {
      backing.opens += 1;
      const request: FakeRequest = {};
      queueMicrotask(() => {
        if (backing.blocked) { request.onblocked?.(); return; }
        request.result = db;
        if (!backing.record) request.onupgradeneeded?.();
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    },
  } as unknown as IDBFactory;
}

const handle = (name: string): FileSystemFileHandle => ({ kind: "file", name, getFile: async () => ({}) } as unknown as FileSystemFileHandle);
const stateWith = (name: string): StoredState => ({
  ...emptyState(),
  recent: [{ id: "id1", handle: handle(name), name, dir: "", path: name, at: 5 }],
});

describe("indexedDbStore (W5 handle store)", () => {
  it("is unavailable without a factory and never calls open", async () => {
    const store = indexedDbStore(undefined);
    expect(store.persistent).toBe(false);
    await expect(store.read()).rejects.toThrow("IndexedDB is not available.");
    await expect(store.write(0, emptyState())).rejects.toThrow("IndexedDB is not available.");
  });

  it("reads an empty state, writes with revision CAS and sanitizes stored state", async () => {
    const backing = new FakeBacking();
    const store = indexedDbStore(fakeFactory(backing));
    expect(store.persistent).toBe(true);
    expect(backing.opens).toBe(0); // lazy: nothing opens until a call
    await expect(store.read()).resolves.toEqual({ state: emptyState(), revision: 0 });
    expect(backing.opens).toBe(1);
    expect(await store.write(0, stateWith("a.md"))).toBe(true);
    expect(backing.record?.revision).toBe(1);
    const read = await store.read();
    expect(read.revision).toBe(1);
    expect(read.state.recent.map(entry => entry.name)).toEqual(["a.md"]);

    // A stale expected revision writes nothing and reports false.
    const hostile = { ...stateWith("b.md"), extra: "SECRET", recent: [{ ...stateWith("b.md").recent[0]!, text: "SECRET" }] };
    expect(await store.write(0, hostile)).toBe(false);
    expect((await store.read()).revision).toBe(1);
    expect((await store.read()).state.recent.map(entry => entry.name)).toEqual(["a.md"]);

    // A matching revision stores only sanitized known fields.
    expect(await store.write(1, hostile)).toBe(true);
    const stored = backing.record as { revision: number; state: Record<string, unknown> };
    expect(stored.revision).toBe(2);
    expect(Object.keys(stored.state).sort()).toEqual(["clearEpoch", "pinned", "projects", "recent", "restoreOff", "seen", "session", "sessionEpoch", "version"]);
    const recent = stored.state.recent as Array<Record<string, unknown>>;
    expect(recent[0]).not.toHaveProperty("text");
  });

  it("rejects a blocked upgrade, then retries the open on the next call", async () => {
    const backing = new FakeBacking();
    backing.blocked = true;
    const store = indexedDbStore(fakeFactory(backing));
    await expect(store.read()).rejects.toThrow("blocked by another tab");
    expect(backing.opens).toBe(1);
    backing.blocked = false;
    await expect(store.read()).resolves.toMatchObject({ revision: 0 });
    expect(backing.opens).toBe(2);
  });

  it("reports aborted read and write transactions as store errors", async () => {
    const backing = new FakeBacking();
    const store = indexedDbStore(fakeFactory(backing));
    backing.record = { revision: 1, state: emptyState() };
    backing.abort = true;
    await expect(store.read()).rejects.toThrow("The library could not be read.");
    await expect(store.write(1, emptyState())).rejects.toThrow("The library could not be saved.");
  });
});
