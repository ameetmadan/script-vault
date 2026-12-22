import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { Window, type HTMLButtonElement, type HTMLInputElement } from "happy-dom";
import type { SavedScript } from "./types";

const now = 2000;
const id = "00000000-0000-4000-8000-000000000055";
let instance = 0;

async function setup(t: TestContext, existing?: SavedScript, seed = existing ? [existing] : []) {
  const window = new Window({
    url: `https://extension.test/options.html${existing ? `?edit=${existing.id}` : ""}`
  });
  window.document.body.innerHTML = await readFile(new URL("./options.html", import.meta.url), "utf8");
  const data = { savedScripts: structuredClone(seed) };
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
  async function clickTransfer(selector: "#import-json" | "#export-json") {
    window.document.querySelector<HTMLButtonElement>(selector)!.click();
    await setImmediate();
  }
  const entries = () => Array.from(window.document.querySelectorAll("#saved-list .script-item"))
    .map((item) => ({
      name: item.querySelector("strong")!.textContent,
      urlPattern: item.querySelector("p")!.textContent
    }));
  const editor = () => ({
    name: input("#name").value,
    urlPattern: input("#url-pattern").value,
    code: input("#code").value,
    title: window.document.querySelector("#form-title")!.textContent,
    deleteDisabled: window.document.querySelector<HTMLButtonElement>("#delete-script")!.disabled
  });
  return { data, set, uuid, input, status, submit, clickTransfer, entries, editor,
    listText: () => window.document.querySelector("#saved-list")!.textContent };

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

const original: SavedScript = {
  id: "original", name: "Original", urlPattern: "https://original.test/*",
  code: "original();", createdAt: 100, updatedAt: 500
};
const replacement: SavedScript = {
  id: "replacement", name: "Replacement", urlPattern: "https://replacement.test/*",
  code: "replacement();", createdAt: 200, updatedAt: 600
};

test("options exports the seeded collection without writing storage", async (t) => {
  const page = await setup(t, undefined, [original, replacement]);
  page.input("#transfer-json").value = "stale payload";
  await page.clickTransfer("#export-json");
  assert.deepEqual(JSON.parse(page.input("#transfer-json").value), [replacement, original]);
  assert.equal(page.status(), "Exported scripts to JSON.");
  assert.equal(page.set.mock.callCount(), 0);
  assert.deepEqual(page.data.savedScripts, [original, replacement]);
});

for (const collection of [[replacement], []]) {
  test(`options imports ${collection.length ? "a replacement collection" : "an empty collection"} and refreshes the list`, async (t) => {
    const page = await setup(t, undefined, [original]);
    assert.deepEqual(page.entries(), [{ name: original.name, urlPattern: original.urlPattern }]);
    page.input("#transfer-json").value = JSON.stringify(collection);
    await page.clickTransfer("#import-json");
    assert.deepEqual(page.data.savedScripts, collection);
    assert.equal(page.set.mock.callCount(), 1);
    assert.deepEqual(page.entries(), collection.map(({ name, urlPattern }) => ({ name, urlPattern })));
    if (!collection.length) assert.equal(page.listText(), "No saved scripts yet.");
    assert.equal(page.status(), "Imported scripts from JSON.");
  });
}

for (const remains of [true, false]) {
  test(`options import ${remains ? "reloads" : "resets"} the queried editor`, async (t) => {
    const page = await setup(t, original);
    assert.equal(page.editor().name, original.name);
    assert.equal(page.editor().deleteDisabled, false);
    const imported = { ...replacement, id: remains ? original.id : replacement.id };
    page.input("#transfer-json").value = JSON.stringify([imported]);
    await page.clickTransfer("#import-json");
    assert.deepEqual(page.editor(), remains ? {
      name: imported.name, urlPattern: imported.urlPattern, code: imported.code,
      title: "Edit Script", deleteDisabled: false
    } : { name: "", urlPattern: "", code: "", title: "Add Script", deleteDisabled: true });
    assert.deepEqual(page.data.savedScripts, [imported]);
    assert.deepEqual(page.entries(), [{ name: imported.name, urlPattern: imported.urlPattern }]);
    assert.equal(page.status(), "Imported scripts from JSON.");
  });
}

for (const [payload, message] of [
  ["{", "Import must be valid JSON."],
  [JSON.stringify([replacement, { id: "incomplete" }]), "Script at index 1 is missing required fields."]
]) {
  test(`options rejects invalid import: ${message}`, async (t) => {
    const page = await setup(t, original);
    const entries = page.entries();
    const editor = page.editor();
    page.input("#transfer-json").value = payload;
    await page.clickTransfer("#import-json");
    assert.equal(page.status(), message);
    assert.equal(page.set.mock.callCount(), 0);
    assert.deepEqual(page.data.savedScripts, [original]);
    assert.deepEqual(page.entries(), entries);
    assert.deepEqual(page.editor(), editor);
  });
}
