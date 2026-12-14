import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { SavedScript } from "./types";

// Only the DOM surface used to render the popup; events use Node's EventTarget.
class Element extends EventTarget {
  children: Element[] = [];
  textContent = "";
  className = "";
  value = "";
  type = "";
  constructor(readonly tagName: string) { super(); }
  append(...children: Element[]) { this.children.push(...children); }
  appendChild(child: Element) { this.append(child); return child; }
  replaceChildren(...children: Element[]) { this.children = children; }
}

function installGlobal(t: TestContext, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}

const saved: SavedScript[] = [
  { id: "a", name: "Alpha common", urlPattern: "https://example.com/*", code: "console.log('first')", createdAt: 1, updatedAt: 10 },
  { id: "b", name: "Beta common", urlPattern: "https://other.test/*", code: "console.log('second')", createdAt: 1, updatedAt: 40 },
  { id: "c", name: "Gamma common", urlPattern: "https://example.com/path*", code: "console.log('CodeNeedle')", createdAt: 1, updatedAt: 20 },
  { id: "d", name: "Delta common", urlPattern: "https://UrlNeedle.test/*", code: "console.log('fourth')", createdAt: 1, updatedAt: 30 }
];

for (const available of [true, false]) {
  test(`popup search and ordering with active URL ${available ? "available" : "unavailable"}`, async (t) => {
    const search = new Element("input");
    const list = new Element("div");
    const elements = new Map([
      ["#search", search], ["#script-list", list],
      ["#status", new Element("p")], ["#active-url", new Element("p")],
      ["#open-options", new Element("button")]
    ]);
    installGlobal(t, "document", {
      querySelector: (selector: string) => elements.get(selector) ?? null,
      createElement: (tag: string) => new Element(tag)
    });
    installGlobal(t, "chrome", {
      storage: { local: { get: async (key: string) => {
        assert.equal(key, "savedScripts");
        return { savedScripts: structuredClone(saved) };
      } } },
      runtime: { sendMessage: async (message: unknown) => {
        assert.deepEqual(message, { type: "get-active-tab-url" });
        return available ? { ok: true, url: "https://example.com/path" } : { ok: false, message: "No active tab URL" };
      } }
    });
    // Distinct module instances capture each fixture, without cached popup state.
    await import(`./popup.ts?active-url=${available}`);
    await setImmediate();
    const names = () => list.children.filter((child) => child.tagName === "article")
      .map((card) => card.children[0].children[0].textContent);
    const expected = available
      ? ["Gamma common", "Alpha common", "Beta common", "Delta common"]
      : ["Beta common", "Delta common", "Gamma common", "Alpha common"];
    assert.deepEqual(names(), expected);
    const query = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event("input"));
    };
    for (const [value, result] of [
      ["  aLPHa  ", ["Alpha common"]],
      ["  uRLnEEDLE  ", ["Delta common"]],
      ["  cODEnEEDLE  ", ["Gamma common"]],
      [" COMMON ", expected],
      ["no-such-script", []],
      ["", expected],
      [" \t  ", expected]
    ] as const) {
      await t.test(`search ${JSON.stringify(value)}`, () => {
        query(value);
        assert.deepEqual(names(), result);
        if (result.length === 0) {
          assert.equal(list.children.length, 1);
          assert.equal(list.children[0].className, "empty");
          assert.equal(list.children[0].textContent, "No scripts found.");
        }
      });
    }
  });
}
