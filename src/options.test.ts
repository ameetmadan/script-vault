import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { Window, type HTMLInputElement } from "happy-dom";
import type { SavedScript } from "./types";

const now = 2000;
const id = "00000000-0000-4000-8000-000000000055";
let instance = 0;

async function setup(t: TestContext, existing?: SavedScript) {
  const window = new Window({
    url: `https://extension.test/options.html${existing ? `?edit=${existing.id}` : ""}`
  });
  window.document.body.innerHTML = await readFile(new URL("./options.html", import.meta.url), "utf8");
  const data = { savedScripts: existing ? [structuredClone(existing)] : [] as SavedScript[] };
  const set = t.mock.fn(async (values: typeof data) => {
    Object.assign(data, structuredClone(values));
  });
  const uuid = t.mock.fn(() => id);
  const globals = {
    window, document: window.document, crypto: { randomUUID: uuid },
    chrome: { storage: { local: {
      get: async () => structuredClone(data), set
    } } }
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.after(() => window.close());
  t.mock.method(Date, "now", () => now);
  // A fresh entry module isolates its module-level scripts and editingId.
  await import(`./options.ts?case=${instance++}`);
  // Storage mocks resolve immediately; the next event-loop turn drains the
  // initialization/submission promise chains without wall-clock sleeps.
  await setImmediate();
  const input = (selector: string) =>
    window.document.querySelector<HTMLInputElement>(selector)!;
  const status = () => window.document.querySelector("#status")!.textContent;
  async function submit() {
    const event = new window.Event("submit", { bubbles: true, cancelable: true });
    window.document.querySelector("#script-form")!.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    await setImmediate();
  }
  return { data, set, uuid, input, status, submit };
}

for (const [selector, message] of [
  ["#name", "Name is required."],
  ["#url-pattern", "URL pattern is required."],
  ["#code", "Code is required."]
]) {
  test(`options rejects whitespace-only ${selector}`, async (t) => {
    const page = await setup(t);
    page.input("#name").value = "Example";
    page.input("#url-pattern").value = "https://example.com/*";
    page.input("#code").value = "console.log('example');";
    page.input(selector).value = "  \t  ";
    await page.submit();
    assert.equal(page.status(), message);
    assert.equal(page.set.mock.callCount(), 0);
    assert.deepEqual(page.data.savedScripts, []);
  });
}

test("options saves a new script with normalized fields and generated metadata", async (t) => {
  const page = await setup(t);
  const code = " \n  console.log('example');\n\t";
  page.input("#name").value = "  Example\t";
  page.input("#url-pattern").value = "  https://example.com/*\t";
  page.input("#code").value = code;
  await page.submit();
  assert.deepEqual(page.data.savedScripts, [{
    id, name: "Example", urlPattern: "https://example.com/*",
    code, createdAt: now, updatedAt: now
  }]);
  assert.equal(page.uuid.mock.callCount(), 1);
  assert.equal(page.set.mock.callCount(), 1);
  assert.equal(page.status(), 'Saved "Example".');
});

test("options loads an edit query and preserves identity and creation time on save", async (t) => {
  const existing = {
    id: "existing", name: "Original", urlPattern: "https://original.test/*",
    code: "original();", createdAt: 100, updatedAt: 500
  };
  const page = await setup(t, existing);
  assert.equal(page.input("#name").value, existing.name);
  assert.equal(page.input("#url-pattern").value, existing.urlPattern);
  assert.equal(page.input("#code").value, existing.code);
  const code = " \n edited();\n ";
  page.input("#name").value = " Edited ";
  page.input("#url-pattern").value = " https://edited.test/* ";
  page.input("#code").value = code;
  await page.submit();
  assert.deepEqual(page.data.savedScripts, [{
    ...existing, name: "Edited", urlPattern: "https://edited.test/*",
    code, updatedAt: now
  }]);
  assert.ok(now > existing.updatedAt);
  assert.equal(page.uuid.mock.callCount(), 0);
  assert.equal(page.set.mock.callCount(), 1);
  assert.equal(page.status(), 'Saved "Edited".');
});
