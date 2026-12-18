import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { deleteScript, exportScripts, getScripts, importScripts, saveScript } from "./storage";
import type { SavedScript } from "./types";

const valid: SavedScript = {
  id: "imported", name: " \tExample\n", urlPattern: " https://example.com/*\t",
  code: " \nconsole.log('preserve whitespace');\n ", createdAt: 10, updatedAt: 20
};

function storageMock(t: TestContext) {
  const initial = { savedScripts: [{ ...valid, id: "previous" }], unrelated: "keep" };
  const data: Record<string, unknown> = structuredClone(initial);
  const get = t.mock.fn(async (key: string) => structuredClone({ [key]: data[key] }));
  const set = t.mock.fn(async (values: Record<string, unknown>) => {
    Object.assign(data, structuredClone(values));
  });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { storage: { local: {
      get, set
    } } }
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "chrome", descriptor);
    else Reflect.deleteProperty(globalThis, "chrome");
  });
  return { initial, data, get, set };
}

const rejected: [string, string, string][] = [
  ["malformed JSON", "[", "Import must be valid JSON."],
  ...[{}, null, true, 42, "text"].map((value): [string, string, string] =>
    [`non-array ${JSON.stringify(value)}`, JSON.stringify(value), "Import must be a JSON array."]),
  ...[null, true, 42, "text"].map((value): [string, string, string] =>
    [`primitive entry ${JSON.stringify(value)}`, JSON.stringify([value]), "Script at index 0 must be an object."]),
  ["duplicate IDs", JSON.stringify([valid, { ...valid, name: "Different" }]), `Duplicate script id found: ${valid.id}`],
  ["valid then invalid", JSON.stringify([valid, { ...valid, id: "second", code: null }]), "Script at index 1 is missing required fields."]
];

for (const field of Object.keys(valid) as (keyof SavedScript)[]) {
  const missing: Partial<SavedScript> = { ...valid };
  delete missing[field];
  rejected.push([`missing ${field}`, JSON.stringify([missing]), "Script at index 0 is missing required fields."]);
  for (const value of [null, typeof valid[field] === "string" ? 123 : "123", false, {}, []]) {
    rejected.push([`invalid ${field}: ${JSON.stringify(value)}`, JSON.stringify([{ ...valid, [field]: value }]), "Script at index 0 is missing required fields."]);
  }
}

for (const [name, json, message] of rejected) {
  test(`importScripts rejects ${name} without changing storage`, async (t) => {
    const { initial, data, set } = storageMock(t);
    await assert.rejects(importScripts(json), { name: "Error", message });
    assert.equal(set.mock.callCount(), 0);
    assert.deepEqual(data, initial);
  });
}

test("importScripts replaces, normalizes, and sorts the full collection", async (t) => {
  const { data, set } = storageMock(t);
  const newest = { ...valid, id: "newest", updatedAt: 50 };
  const middle = { ...valid, id: "middle", updatedAt: 30 };
  await importScripts(JSON.stringify([valid, newest, middle]));
  const expected = [newest, middle, valid].map((item) => ({
    ...item, name: "Example", urlPattern: "https://example.com/*"
  }));
  assert.equal(set.mock.callCount(), 1);
  assert.deepEqual(set.mock.calls[0].arguments, [{ savedScripts: expected }]);
  assert.deepEqual(data, { savedScripts: expected, unrelated: "keep" });
});

test("importScripts accepts an empty array to clear the collection", async (t) => {
  const { data, set } = storageMock(t);
  await importScripts("[]");
  assert.equal(set.mock.callCount(), 1);
  assert.deepEqual(data, { savedScripts: [], unrelated: "keep" });
});

for (const replacing of [false, true]) {
  test(`saveScript ${replacing ? "replaces an existing ID without duplicates" : "inserts a new ID"} and preserves other data`, async (t) => {
    const { data } = storageMock(t);
    const oldest = { ...valid, id: "oldest", updatedAt: 5 };
    const newest = { ...valid, id: "newest", updatedAt: 50 };
    const existing = { ...valid, id: "target", updatedAt: 15 };
    data.savedScripts = replacing ? [oldest, existing, newest] : [oldest, newest];
    const saved = {
      ...valid, id: "target", name: " \tEdited\n", urlPattern: " \nhttps://edited.example/*\t",
      code: " \n  console.log('edited');\n\t", createdAt: 12, updatedAt: 30
    };

    await saveScript(saved);

    assert.deepEqual(data, {
      savedScripts: [newest, { ...saved, name: "Edited", urlPattern: "https://edited.example/*" }, oldest],
      unrelated: "keep"
    });
  });
}

for (const id of ["target", "unknown"]) {
  test(`deleteScript handles ${id} without deleting unrelated scripts`, async (t) => {
    const { data } = storageMock(t);
    const oldest = { ...valid, id: "oldest", updatedAt: 5 };
    const target = { ...valid, id: "target", updatedAt: 30 };
    const newest = { ...valid, id: "newest", updatedAt: 50 };
    data.savedScripts = [oldest, target, newest];

    await deleteScript(id);

    assert.deepEqual(data, {
      savedScripts: id === "target" ? [newest, oldest] : [newest, target, oldest],
      unrelated: "keep"
    });
  });
}

test("getScripts returns an empty array when the storage key is missing", async (t) => {
  const { data, set } = storageMock(t);
  delete data.savedScripts;
  assert.deepEqual(await getScripts(), []);
  assert.deepEqual(data, { unrelated: "keep" });
  assert.equal(set.mock.callCount(), 0);
});

for (const value of [null, true, 42, "text", {}]) {
  test(`getScripts returns an empty array for non-array ${JSON.stringify(value)}`, async (t) => {
    const { data, set } = storageMock(t);
    data.savedScripts = value;
    assert.deepEqual(await getScripts(), []);
    assert.deepEqual(data, { savedScripts: value, unrelated: "keep" });
    assert.equal(set.mock.callCount(), 0);
  });
}


test("exportScripts preserves every field in descending updatedAt order without writing", async (t) => {
  const { data, set } = storageMock(t);
  const oldest = { ...valid, id: "oldest", updatedAt: 5 };
  const newest = {
    ...valid, id: "newest", name: "Newest", urlPattern: "https://*.example.org/*",
    code: " \n\tconsole.log(\"quoted\", 'C:\\scripts');\n ", createdAt: 25, updatedAt: 50
  };
  const middle = { ...valid, id: "middle", updatedAt: 30 };
  data.savedScripts = [oldest, newest, middle];
  const before = structuredClone(data);

  assert.deepEqual(JSON.parse(await exportScripts()), [newest, middle, oldest]);
  assert.equal(set.mock.callCount(), 0);
  assert.deepEqual(data, before);
});

for (const missing of [false, true]) {
  test(`exportScripts exports an empty array for a ${missing ? "missing" : "empty"} collection`, async (t) => {
    const { data, set } = storageMock(t);
    if (missing) delete data.savedScripts;
    else data.savedScripts = [];
    const before = structuredClone(data);

    assert.deepEqual(JSON.parse(await exportScripts()), []);
    assert.equal(set.mock.callCount(), 0);
    assert.deepEqual(data, before);
  });
}

test("exportScripts and importScripts restore the complete normalized collection", async (t) => {
  const { data, set } = storageMock(t);
  const oldest = {
    ...valid, id: "oldest", name: "Example", urlPattern: "https://example.com/*",
    code: " \n\tconsole.log(\"quoted\", 'C:\\scripts');\n "
  };
  const newest = {
    ...oldest, id: "newest", name: "Other", urlPattern: "*://localhost:3000/*",
    code: "\n  console.log('other');\n\t", createdAt: 30, updatedAt: 50
  };
  data.savedScripts = [oldest, newest];
  const expected = structuredClone({ savedScripts: [newest, oldest], unrelated: "keep" });

  const backup = await exportScripts();
  data.savedScripts = [];
  await importScripts(backup);

  assert.equal(set.mock.callCount(), 1);
  assert.deepEqual(data, expected);
});

for (const [name, operation] of [
  ["getScripts", () => getScripts()],
  ["exportScripts", () => exportScripts()],
  ["saveScript", () => saveScript(valid)],
  ["deleteScript", () => deleteScript("previous")]
] as const) {
  test(`${name} propagates a failed read without writing`, async (t) => {
    const { initial, data, get, set } = storageMock(t);
    const error = new Error("Storage read failed");
    get.mock.mockImplementation(async () => { throw error; });

    await assert.rejects(operation(), (caught) => caught === error);

    assert.equal(set.mock.callCount(), 0);
    assert.deepEqual(data, initial);
  });
}

for (const [name, operation] of [
  ["saveScript", () => saveScript(valid)],
  ["deleteScript", () => deleteScript("previous")],
  ["importScripts", () => importScripts(JSON.stringify([valid]))]
] as const) {
  test(`${name} propagates a failed write without changing storage`, async (t) => {
    const { initial, data, set } = storageMock(t);
    const error = new Error("Storage write failed");
    set.mock.mockImplementation(async () => { throw error; });

    await assert.rejects(operation(), (caught) => caught === error);

    assert.equal(set.mock.callCount(), 1);
    assert.deepEqual(data, initial);
  });
}
