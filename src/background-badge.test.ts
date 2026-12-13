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
  let installed!: Parameters<typeof chrome.runtime.onInstalled.addListener>[0];
  let startup!: Parameters<typeof chrome.runtime.onStartup.addListener>[0];
  let activated!: Parameters<typeof chrome.tabs.onActivated.addListener>[0];
  let focused!: Parameters<typeof chrome.windows.onFocusChanged.addListener>[0];
  const ignored = { addListener: () => {} };
  installChrome(t, {
    runtime: {
      onMessage: ignored,
      onInstalled: { addListener: (fn: typeof installed) => { installed = fn; } },
      onStartup: { addListener: (fn: typeof startup) => { startup = fn; } }
    },
    tabs: { onActivated: { addListener: (fn: typeof activated) => { activated = fn; } }, onUpdated: { addListener: (fn: typeof updated) => { updated = fn; } } },
    windows: { onFocusChanged: { addListener: (fn: typeof focused) => { focused = fn; } } },
    storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } }
  });
  // This file runs in its own node:test process. Import once after installing mocks;
  // retain the actual listeners for all sequential subtests despite module caching.
  await import("./background");
  assert.equal(typeof updated, "function");
  assert.equal(typeof changed, "function");
  for (const listener of [installed, startup, activated, focused]) assert.equal(typeof listener, "function");

  function setup(t: TestContext, scripts = [saved], tabs = [tab]) {
    const action = {
      setBadgeText: t.mock.fn(async (_details: chrome.action.BadgeTextDetails) => {}),
      setBadgeBackgroundColor: t.mock.fn(async (_details: Parameters<typeof chrome.action.setBadgeBackgroundColor>[0]) => {}),
      setTitle: t.mock.fn(async (_details: chrome.action.TitleDetails) => {})
    };
    const query = t.mock.fn(async (_query: chrome.tabs.QueryInfo) => tabs);
    const get = t.mock.fn(async () => ({ savedScripts: scripts }));
    installChrome(t, { windows: { WINDOW_ID_NONE: -1 }, action, tabs: { query }, storage: { local: { get } } });
    return { action, query, get };
  }
  // All mocked APIs resolve immediately. An event-loop barrier drains their promise
  // continuations, including unexpected work in negative cases, without timing sleeps.
  const settle = () => setImmediate();
  function calls(fn: ReturnType<typeof setup>["action"]["setBadgeText"]) {
    return fn.mock.calls.map((call) => call.arguments[0]);
  }

  for (const [name, fire] of [
    ["installation", () => installed({ reason: "install" })],
    ["startup", () => startup()]
  ] as const) {
    await t.test(`${name} refreshes matching and nonmatching tabs`, async (t) => {
      const { action, query } = setup(t, [saved], [tab, { ...tab, id: 94, url: "https://other.test/" }]);
      fire();
      await settle();
      assert.deepEqual(query.mock.calls.map(c => c.arguments), [[{}]]);
      assert.deepEqual(calls(action.setBadgeText).sort((a, b) => a.tabId! - b.tabId!), [
        { tabId: 73, text: "1" }, { tabId: 94, text: "" }
      ]);
      assert.deepEqual(action.setBadgeBackgroundColor.mock.calls.map(c => c.arguments[0]), [{ tabId: 73, color: "#945b25" }]);
      assert.deepEqual(action.setTitle.mock.calls.map(c => c.arguments[0]).sort((a, b) => a.tabId! - b.tabId!), [
        { tabId: 73, title: "Script Vault: 1 matching script" }, { tabId: 94, title: "Script Vault" }
      ]);
    });
  }
  for (const [name, fire] of [
    ["activation", () => activated({ tabId: 73, windowId: 12 })],
    ["window focus", () => focused(12)]
  ] as const) {
    for (const tabs of [[tab], []]) {
      await t.test(`${name} queries the active tab (${tabs.length} results)`, async (t) => {
        const { action, query } = setup(t, [saved], tabs);
        fire();
        await settle();
        assert.deepEqual(query.mock.calls.map(c => c.arguments), [[{ active: true, currentWindow: true }]]);
        assert.deepEqual(calls(action.setBadgeText), tabs.length ? [{ tabId: 73, text: "1" }] : []);
        assert.deepEqual(action.setBadgeBackgroundColor.mock.calls.map(c => c.arguments[0]), tabs.length ? [{ tabId: 73, color: "#945b25" }] : []);
        assert.deepEqual(action.setTitle.mock.calls.map(c => c.arguments[0]), tabs.length ? [{ tabId: 73, title: "Script Vault: 1 matching script" }] : []);
      });
    }
  }
  await t.test("WINDOW_ID_NONE makes no query or action calls", async (t) => {
    const { action, query } = setup(t);
    focused(chrome.windows.WINDOW_ID_NONE);
    await settle();
    assert.equal(query.mock.callCount(), 0);
    for (const fn of Object.values(action)) assert.equal(fn.mock.callCount(), 0);
  });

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
