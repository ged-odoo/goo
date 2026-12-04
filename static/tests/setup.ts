// Runs static/lib/owl.js (a classic non-ESM <script>, exactly as static/index.html
// loads it) so `globalThis.owl` exists before any test module imports "@odoo/owl" —
// the vitest.config.js alias resolves that import to vendor/owl-orm/owl-global.ts,
// which does `const owl = globalThis.owl` at import time. Vitest runs setupFiles
// (and awaits them) before a test file's own imports are evaluated, so this
// ordering is safe.
//
// Uses vm.runInThisContext (Script semantics), NOT `new Function` (its body is its
// own function scope — a top-level `var` there never reaches globalThis) and NOT
// indirect eval (owl.js is "use strict", and strict-mode eval code gets its own
// scope for var/function declarations too). Script semantics are the only one of
// the three where a top-level `var` under "use strict" still lands on the global
// object — the same reason the plain <script> tag in static/index.html already
// works today.
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, vi } from "vitest";

const owlPath = path.join(process.cwd(), "static/lib/owl.js");
const owlSrc = readFileSync(owlPath, "utf8");
vm.runInThisContext(owlSrc, { filename: owlPath });

if (typeof globalThis.owl?.Plugin !== "function") {
  throw new Error("static/tests/setup.ts: globalThis.owl did not populate as expected");
}

// jsdom has no EventSource. Only static/src/core/server_plugin.ts constructs one
// (`new EventSource("/api/events")`) — stub it so importing/constructing that
// plugin doesn't throw. Live SSE wiring itself is out of scope for unit tests
// (see CLAUDE.md's Gotchas — same precedent as excluding the backend PTY subsystem).
type Listener = (ev: MessageEvent) => void;

class FakeEventSource {
  url: string;
  listeners: Record<string, Listener[]>;
  constructor(url: string) {
    this.url = url;
    this.listeners = {};
  }

  addEventListener(type: string, cb: Listener) {
    (this.listeners[type] ??= []).push(cb);
  }

  removeEventListener(type: string, cb: Listener) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== cb);
  }

  close() {}
}
// implements only the members goo's code touches (no readyState/CONNECTING/…)
globalThis.EventSource ??= FakeEventSource as unknown as typeof EventSource;

// jsdom has no IndexedDB: a minimal in-memory one with only what
// static/src/core/idb.ts uses (open + upgrade, one store's get/put), emptied
// between tests like localStorage. Requests answer asynchronously, as real ones do.
const idbData = new Map<IDBValidKey, unknown>();

function fakeRequest(answer: () => unknown) {
  const req: { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void } = {};
  queueMicrotask(() => {
    req.result = answer();
    req.onupgradeneeded?.();
    req.onsuccess?.();
  });
  return req;
}

const fakeStore = {
  get: (key: IDBValidKey) => fakeRequest(() => structuredClone(idbData.get(key))),
  put: (value: unknown, key: IDBValidKey) =>
    fakeRequest(() => idbData.set(key, structuredClone(value)) && key),
};
const fakeDb = {
  createObjectStore: () => fakeStore,
  transaction: () => ({ objectStore: () => fakeStore }),
};
globalThis.indexedDB ??= { open: () => fakeRequest(() => fakeDb) } as unknown as IDBFactory;

// vitest's jsdom has a real (~60fps) requestAnimationFrame; this is only a fallback
// for an environment without one.
globalThis.requestAnimationFrame ??= (cb) => setTimeout(cb, 0);

afterEach(() => {
  localStorage.clear();
  idbData.clear();
  vi.unstubAllGlobals();
});
