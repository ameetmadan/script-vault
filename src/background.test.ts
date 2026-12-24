import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { RunScriptResult, SavedScript } from "./types";

const saved: SavedScript = {
  id: "selected", name: "Example", urlPattern: "*://example.com/*",
  code: "throw new Error('Saved code must never be evaluated by tests');",
  createdAt: 10, updatedAt: 20
};
type Listener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];

function installChrome(t: TestContext, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "chrome", descriptor);
    else Reflect.deleteProperty(globalThis, "chrome");
  });
}

test("background messages", async (t) => {
  let listener: Listener | undefined;
  const event = { addListener: () => {} };
  installChrome(t, {
    runtime: {
      onMessage: { addListener: (callback: Listener) => { listener = callback; } },
      onInstalled: event, onStartup: event
    },
    tabs: { onActivated: event, onUpdated: event },
    windows: { onFocusChanged: event },
    storage: { onChanged: event }
  });
  // Register the real listener only after all Chrome event mocks are installed.
  await import("./background");
  assert.ok(listener);
  const onMessage = listener;

  function setup(t: TestContext, tabs: { id?: number; url?: string }[], pattern = saved.urlPattern, failure?: Error) {
    const query = t.mock.fn(async (_query: chrome.tabs.QueryInfo) => tabs);
    const executeScript = t.mock.fn(async (_injection: chrome.scripting.ScriptInjection<string[], void>) => {
      if (failure) throw failure;
      return [];
    });
    installChrome(t, {
      tabs: { query },
      storage: { local: { get: async () => ({ savedScripts: [
        { ...saved, id: "other", code: "different code", updatedAt: 30 },
        { ...saved, urlPattern: pattern }
      ] }) } },
      scripting: { executeScript }
    });
    async function run(scriptId?: string) {
      let respond!: (result: RunScriptResult) => void;
      const response = new Promise<RunScriptResult>((resolve) => { respond = resolve; });
      assert.equal(onMessage({ type: "run-script", scriptId }, {}, respond), true);
      return await response;
    }
    return { query, executeScript, run };
  }

  for (const protocol of ["http", "https"]) {
    await t.test(`injects saved code into the matching active ${protocol} tab`, async (t) => {
      const url = `${protocol}://example.com/page`;
      const { query, executeScript, run } = setup(t, [{ id: 73, url }]);
      assert.deepEqual(await run(saved.id), {
        ok: true, message: `Ran "Example" on ${url}`, matchedUrl: url
      });
      assert.equal(query.mock.callCount(), 1);
      assert.deepEqual(query.mock.calls[0].arguments, [{ active: true, currentWindow: true }]);
      assert.equal(executeScript.mock.callCount(), 1);
      const [injection] = executeScript.mock.calls[0].arguments;
      assert.deepEqual(injection.target, { tabId: 73 });
      assert.equal(injection.world, "MAIN");
      assert.ok("args" in injection);
      assert.deepEqual(injection.args, [saved.code]);
      assert.equal(typeof injection.func, "function");
      // Do not invoke injection.func: execution belongs to Chrome.
    });
  }

  const cases: { name: string; tabs: { id?: number; url?: string }[]; id?: string; pattern?: string; error: string }[] = [
    { name: "unknown script ID", tabs: [], id: "unknown", error: "Script not found." },
    { name: "omitted script ID", tabs: [], error: "Script not found." },
    { name: "no active tab", tabs: [], id: saved.id, error: "No active tab found." },
    { name: "tab without ID", tabs: [{ url: "https://example.com/" }], id: saved.id, error: "No active tab found." },
    { name: "missing URL", tabs: [{ id: 73 }], id: saved.id, error: "Active tab has no URL." },
    { name: "empty URL", tabs: [{ id: 73, url: "" }], id: saved.id, error: "Active tab has no URL." },
    { name: "malformed URL", tabs: [{ id: 73, url: "not a URL" }], id: saved.id, pattern: "*", error: "Active tab URL is invalid." },
    { name: "restricted URL even with matching pattern", tabs: [{ id: 73, url: "chrome://settings/" }], id: saved.id, pattern: "*", error: "This tab URL cannot be scripted." },
    { name: "pattern mismatch", tabs: [{ id: 73, url: "https://other.example/" }], id: saved.id, error: `Current tab does not match ${saved.urlPattern}` }
  ];
  for (const scenario of cases) {
    await t.test(`rejects ${scenario.name} without injecting`, async (t) => {
      const { executeScript, run } = setup(t, scenario.tabs, scenario.pattern);
      assert.deepEqual(await run(scenario.id), { ok: false, message: scenario.error });
      assert.equal(executeScript.mock.callCount(), 0);
    });
  }

  await t.test("returns executeScript rejection to the caller", async (t) => {
    const { executeScript, run } = setup(t, [{ id: 73, url: "https://example.com/" }],
      saved.urlPattern, new Error("Injection permission denied"));
    assert.deepEqual(await run(saved.id), { ok: false, message: "Injection permission denied" });
    assert.equal(executeScript.mock.callCount(), 1);
  });

  for (const stage of ["storage.local.get", "tabs.query"]) {
    await t.test(`returns run-script ${stage} rejection without injecting`, async (t) => {
      const error = new Error(`${stage} failed`);
      const get = t.mock.fn(async () => {
        if (stage === "storage.local.get") throw error;
        return { savedScripts: [saved] };
      });
      const query = t.mock.fn(async () => {
        if (stage === "tabs.query") throw error;
        return [{ id: 73, url: "https://example.com/page" }];
      });
      const executeScript = t.mock.fn(async () => []);
      installChrome(t, {
        tabs: { query },
        storage: { local: { get } },
        scripting: { executeScript }
      });
      const respond = t.mock.fn();
      assert.equal(onMessage({ type: "run-script", scriptId: saved.id }, {}, respond), true);
      // Let the listener's promise chain settle, including any duplicate response.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(respond.mock.callCount(), 1);
      assert.deepEqual(respond.mock.calls[0].arguments, [{ ok: false, message: error.message }]);
      assert.equal(get.mock.callCount(), 1);
      assert.equal(query.mock.callCount(), stage === "tabs.query" ? 1 : 0);
      assert.equal(executeScript.mock.callCount(), 0);
    });
  }

  const messageCases = [
    {
      name: "returns the active tab URL",
      type: "get-active-tab-url",
      tabs: [{ id: 73, url: "https://example.com/page" }],
      expected: { ok: true, url: "https://example.com/page" }
    },
    {
      name: "returns an error when no active tab exists",
      type: "get-active-tab-url",
      tabs: [],
      expected: { ok: false, message: "No active tab found." }
    },
    {
      name: "returns tabs.query rejection to the caller",
      type: "get-active-tab-url",
      tabs: [],
      failure: new Error("Tab query failed"),
      expected: { ok: false, message: "Tab query failed" }
    },
    {
      name: "rejects unsupported messages without storage access or injection",
      type: "unsupported-message",
      tabs: [],
      expected: { ok: false, message: "Unsupported message type." }
    }
  ];
  for (const scenario of messageCases) {
    await t.test(scenario.name, async (t) => {
      const query = t.mock.fn(async (_query: chrome.tabs.QueryInfo) => {
        if (scenario.failure) throw scenario.failure;
        return scenario.tabs;
      });
      const get = t.mock.fn(async () => ({ savedScripts: [] }));
      const executeScript = t.mock.fn(async () => []);
      installChrome(t, {
        tabs: { query },
        storage: { local: { get } },
        scripting: { executeScript }
      });
      const respond = t.mock.fn();
      assert.equal(onMessage({ type: scenario.type }, {}, respond), true);
      // Let the listener's promise chain settle, including any duplicate response.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(respond.mock.callCount(), 1);
      assert.deepEqual(respond.mock.calls[0].arguments, [scenario.expected]);
      assert.equal(query.mock.callCount(), scenario.type === "get-active-tab-url" ? 1 : 0);
      if (scenario.type === "get-active-tab-url") {
        assert.deepEqual(query.mock.calls[0].arguments, [{ active: true, currentWindow: true }]);
      }
      assert.equal(get.mock.callCount(), 0);
      assert.equal(executeScript.mock.callCount(), 0);
    });
  }

});
