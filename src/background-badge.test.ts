import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { SavedScript } from "./types";

function installChrome(t: TestContext, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "chrome", descriptor);
    else Reflect.deleteProperty(globalThis, "chrome");
  });
}

const saved: SavedScript = {
  id: "one", name: "One", urlPattern: "https://example.com/*", code: "",
  createdAt: 1, updatedAt: 1
};
const tab = { id: 73, url: "https://example.com/page" } as chrome.tabs.Tab;

test("background badge counts and refresh events", async (t) => {
  let updated!: Parameters<typeof chrome.tabs.onUpdated.addListener>[0];
  let changed!: Parameters<typeof chrome.storage.onChanged.addListener>[0];
  const ignored = { addListener: () => {} };
  installChrome(t, {
    runtime: { onMessage: ignored, onInstalled: ignored, onStartup: ignored },
    tabs: { onActivated: ignored, onUpdated: { addListener: (fn: typeof updated) => { updated = fn; } } },
    windows: { onFocusChanged: ignored },
    storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } }
  });
  // This file runs in its own node:test process. Import once after installing mocks;
  // retain the actual listeners for all sequential subtests despite module caching.
  await import("./background");
  assert.equal(typeof updated, "function");
  assert.equal(typeof changed, "function");

  function setup(t: TestContext, scripts = [saved], tabs = [tab]) {
    const action = {
      setBadgeText: t.mock.fn(async (_details: chrome.action.BadgeTextDetails) => {}),
      setBadgeBackgroundColor: t.mock.fn(async (_details: Parameters<typeof chrome.action.setBadgeBackgroundColor>[0]) => {}),
      setTitle: t.mock.fn(async (_details: chrome.action.TitleDetails) => {})
    };
    const query = t.mock.fn(async (_query: chrome.tabs.QueryInfo) => tabs);
    const get = t.mock.fn(async () => ({ savedScripts: scripts }));
    installChrome(t, { action, tabs: { query }, storage: { local: { get } } });
    return { action, query, get };
  }
  // All mocked APIs resolve immediately. An event-loop barrier drains their promise
  // continuations, including unexpected work in negative cases, without timing sleeps.
  const settle = () => setImmediate();
  function calls(fn: ReturnType<typeof setup>["action"]["setBadgeText"]) {
    return fn.mock.calls.map((call) => call.arguments[0]);
  }

  for (const count of [1, 2]) {
    await t.test(`${count} matches set per-tab count, color and title`, async (t) => {
      const scripts = Array.from({ length: count }, (_, i) => ({ ...saved, id: String(i) }));
      const { action } = setup(t, [...scripts, { ...saved, id: "unmatched", urlPattern: "https://other.test/*" }]);
      updated(tab.id!, { url: tab.url }, tab);
      await settle();
      assert.deepEqual(calls(action.setBadgeText), [{ tabId: 73, text: String(count) }]);
      assert.deepEqual(action.setBadgeBackgroundColor.mock.calls.map(c => c.arguments[0]), [{ tabId: 73, color: "#945b25" }]);
      assert.deepEqual(action.setTitle.mock.calls.map(c => c.arguments[0]), [{ tabId: 73, title: `Script Vault: ${count} matching script${count === 1 ? "" : "s"}` }]);
    });
  }
  for (const url of ["https://other.test/", "chrome://settings/", undefined]) {
    await t.test(`clears badge for ${url ?? "missing URL"}`, async (t) => {
      const { action } = setup(t);
      updated(73, { status: "complete" }, { ...tab, url });
      await settle();
      assert.deepEqual(calls(action.setBadgeText), [{ tabId: 73, text: "" }]);
      assert.deepEqual(action.setTitle.mock.calls.map(c => c.arguments[0]), [{ tabId: 73, title: "Script Vault" }]);
      assert.equal(action.setBadgeBackgroundColor.mock.callCount(), 0);
    });
  }
  await t.test("tab without ID makes no action calls", async (t) => {
    const { action } = setup(t);
    updated(73, { status: "complete" }, { ...tab, id: undefined });
    await settle();
    for (const fn of Object.values(action)) assert.equal(fn.mock.callCount(), 0);
  });
  for (const change of [{ url: tab.url }, { status: "complete" }, { status: "loading" }, { title: "Changed" }, {}] as Parameters<typeof updated>[1][]) {
    await t.test(`tab update guard: ${JSON.stringify(change)}`, async (t) => {
      const { action, get, query } = setup(t);
      updated(73, change, tab);
      await settle();
      const refresh = change.url !== undefined || change.status === "complete";
      assert.deepEqual(calls(action.setBadgeText), refresh ? [{ tabId: 73, text: "1" }] : []);
      assert.equal(get.mock.callCount(), refresh ? 1 : 0);
      assert.equal(query.mock.callCount(), 0);
      if (!refresh) for (const fn of Object.values(action)) assert.equal(fn.mock.callCount(), 0);
    });
  }
  for (const area of ["local", "sync", "session"] as const) {
    for (const key of ["savedScripts", "unrelated"]) {
      await t.test(`storage guard: ${area}.${key}`, async (t) => {
        const { action, query, get } = setup(t, [saved], [tab, { ...tab, id: 94, url: "https://other.test/" }]);
        changed({ [key]: { newValue: [] } }, area);
        await settle();
        const refresh = area === "local" && key === "savedScripts";
        assert.deepEqual(query.mock.calls.map(c => c.arguments), refresh ? [[{}]] : []);
        assert.equal(get.mock.callCount(), refresh ? 2 : 0);
        assert.deepEqual(calls(action.setBadgeText).sort((a, b) => a.tabId! - b.tabId!), refresh ? [{ tabId: 73, text: "1" }, { tabId: 94, text: "" }] : []);
        if (!refresh) for (const fn of Object.values(action)) assert.equal(fn.mock.callCount(), 0);
      });
    }
  }
});
