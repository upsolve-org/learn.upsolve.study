import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginBackendContext, PluginCodeBlockRenderer, PluginFrontendContext, PluginNotification, PluginSettingsSchema } from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { checkSource, checkSvgSize, DEFAULT_SETTINGS, type Language } from "../src/contract.ts";
import { sanitizeSvg } from "../src/svg.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

interface FakeAttr {
  name: string;
  localName: string;
  namespaceURI: string | null;
  value: string;
}

class FakeNode {
  readonly nodeType: number;
  textContent: string | null;
  readonly childNodes: FakeNode[] = [];
  parentElement: FakeElement | null = null;
  constructor(nodeType: number, textContent: string | null = null) {
    this.nodeType = nodeType;
    this.textContent = textContent;
  }
}

class FakeElement extends FakeNode {
  readonly namespaceURI: string | null;
  readonly localName: string;
  readonly attributes: FakeAttr[] = [];
  readonly style = {
    width: "",
    getPropertyValue: () => "",
    setProperty: () => {},
  };
  constructor(namespaceURI: string | null, localName: string) {
    super(1, null);
    this.namespaceURI = namespaceURI;
    this.localName = localName;
  }
  get id(): string { return this.getAttribute("id") ?? ""; }
  setAttribute(name: string, value: string): void {
    const existing = this.attributes.find(attr => attr.name === name);
    if (existing) existing.value = String(value);
    else this.attributes.push({ name, localName: name.includes(":") ? name.split(":")[1]! : name, namespaceURI: name.startsWith("xlink:") ? XLINK_NS : null, value: String(value) });
  }
  getAttribute(name: string): string | null {
    return this.attributes.find(attr => attr.name === name || attr.localName === name)?.value ?? null;
  }
  hasAttribute(name: string): boolean { return this.getAttribute(name) !== null; }
  removeAttribute(name: string): void {
    const index = this.attributes.findIndex(attr => attr.name === name);
    if (index >= 0) this.attributes.splice(index, 1);
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (selector === "*" || (selector === "[id]" && child.hasAttribute("id")) || child.localName === selector) {
            results.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** Minimal strict XML parser for unit-testing sanitizeSvg in Node without browser globals. */
function parseSimpleSvg(source: string): { documentElement: FakeElement; querySelector(sel: string): FakeElement | null; querySelectorAll(sel: string): FakeElement[] } {
  const stack: FakeElement[] = [];
  let root: FakeElement | undefined;
  let cursor = 0;
  const tagRegex = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(source)) !== null) {
    if (match.index > cursor && stack.length) {
      const text = source.slice(cursor, match.index);
      if (text) stack.at(-1)!.append(new FakeNode(3, text));
    }
    cursor = tagRegex.lastIndex;
    const [, closing, tagName, rawAttrs, selfClosing] = match;
    if (closing) {
      stack.pop();
      continue;
    }
    const parentNs = stack.at(-1)?.namespaceURI ?? null;
    const attrs: FakeAttr[] = [];
    let ns = parentNs;
    for (const attrMatch of rawAttrs!.matchAll(attrRegex)) {
      const name = attrMatch[1]!;
      const value = attrMatch[2] ?? attrMatch[3] ?? "";
      if (name === "xmlns") { ns = value; continue; }
      if (name.startsWith("xmlns:")) continue;
      const localName = name.includes(":") ? name.split(":")[1]! : name;
      const namespaceURI = name.startsWith("xlink:") ? XLINK_NS : null;
      attrs.push({ name, localName, namespaceURI, value });
    }
    const element = new FakeElement(ns, tagName!.includes(":") ? tagName!.split(":")[1]! : tagName!);
    for (const attr of attrs) element.attributes.push(attr);
    if (!root) root = element;
    else stack.at(-1)?.append(element);
    if (!selfClosing) stack.push(element);
  }
  const documentElement = root ?? new FakeElement(null, "parsererror");
  return {
    documentElement,
    querySelector(sel: string) { return documentElement.localName === sel ? documentElement : documentElement.querySelector(sel); },
    querySelectorAll(sel: string) {
      const list = documentElement.querySelectorAll(sel);
      if (sel === "[id]" && documentElement.hasAttribute("id")) list.unshift(documentElement);
      return list;
    },
  };
}

function withFakeSvgDom<T>(fn: () => T): T {
  const previous = {
    DOMParser: globalThis.DOMParser,
    document: globalThis.document,
    Node: globalThis.Node,
  };
  (globalThis as Record<string, unknown>).DOMParser = class {
    parseFromString(source: string) { return parseSimpleSvg(source); }
  };
  (globalThis as Record<string, unknown>).document = {
    createElementNS: (ns: string, tag: string) => new FakeElement(ns, tag),
    createElement: (tag: string) => new FakeElement(null, tag),
    createTextNode: (text: string) => new FakeNode(3, text),
  };
  (globalThis as Record<string, unknown>).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  try { return fn(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(globalThis, key);
      else (globalThis as Record<string, unknown>)[key] = value;
    }
  }
}

test("backend isolates per-owner settings via ownerDirectory, guards global instructions, and refuses disposed calls", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-tenant-"));
  const sharedDir = path.join(root, "shared");
  const ownerA = path.join(root, "owner-a");
  const ownerB = path.join(root, "owner-b");
  let activeOwner = ownerA;
  const controller = new AbortController();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const instructions = new Set<{ agents: string[]; text: string }>();
  const ctx = {
    manifest: { id: "rich-code-blocks" },
    dataDirectory: sharedDir,
    ownerDirectory: () => activeOwner,
    signal: controller.signal,
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
    registerInstructions(value: { agents: string[]; text: string }) { instructions.add(value); return () => { instructions.delete(value); }; },
    events: { emit() {} },
  } as unknown as PluginBackendContext;
  const dispose = activateBackend(ctx);
  try {
    activeOwner = ownerA;
    const savedA = handlers.get("set-family")!({ family: "chemicalStructures", enabled: true });
    assert.deepEqual(savedA, { ...DEFAULT_SETTINGS, revision: 1, chemicalStructures: true });
    assert.equal(instructions.size, 0, "tenant-scoped toggle must not mutate global prompt instructions for other tenants");

    activeOwner = ownerB;
    assert.deepEqual(handlers.get("get-settings")!(undefined), DEFAULT_SETTINGS);
    assert.equal(fs.existsSync(sharedDir), false);
    assert.ok(fs.existsSync(path.join(ownerA, "settings.json")));
    assert.equal(fs.existsSync(path.join(ownerB, "settings.json")), false);

    // Captured handlers reject after dispose() even before ctx.signal aborts.
    const capturedGet = handlers.get("get-settings")!;
    dispose();
    assert.throws(() => capturedGet(undefined), /disabled/);
  } finally {
    dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("frontend ignores settings-changed notifications emitted by other plugins", async () => {
  const controller = new AbortController();
  const renderers = new Map<string, PluginCodeBlockRenderer>();
  const notifications = new Set<(event: PluginNotification) => void>();
  let schema: PluginSettingsSchema | undefined;
  const ctx = {
    manifest: { id: "rich-code-blocks" },
    signal: controller.signal,
    cleanup() {},
    async call() { return { ...DEFAULT_SETTINGS }; },
    registerCodeBlock(value: PluginCodeBlockRenderer) { renderers.set(value.language, value); return () => { renderers.delete(value.language); }; },
    registerSettings(value: PluginSettingsSchema) { schema = value; return { update(next: PluginSettingsSchema) { schema = next; }, dispose() { schema = undefined; } }; },
    onNotification(fn: (event: PluginNotification) => void) { notifications.add(fn); return () => { notifications.delete(fn); }; },
    onResync() { return () => {}; },
  } as unknown as PluginFrontendContext;

  const dispose = await activateFrontend(ctx);
  try {
    // Another plugin (e.g. drawing-pad) broadcasting settings-changed must not throw or alter rich-code-blocks.
    assert.doesNotThrow(() => {
      for (const listener of notifications) {
        listener({
          pluginId: "drawing-pad",
          topic: "settings-changed",
          data: { revision: 9, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 50 },
        });
      }
    });
    assert.equal(renderers.size, 0);
    assert.equal(schema?.rows.every(r => r.value === false), true);
  } finally {
    dispose();
  }
});

test("checkSource rejects unknown/prototype languages and non-strings; checkSvgSize rejects non-strings", () => {
  for (const badLanguage of ["", "javascript", "__proto__", "constructor", "toString"] as unknown as Language[]) {
    assert.throws(() => checkSource(badLanguage, "x"), /Unsupported code-block language/);
  }
  assert.throws(() => checkSource("smiles", null as unknown as string), /Invalid smiles source/);
  assert.throws(() => checkSvgSize(null as unknown as string), /valid SVG/);
});

test("sanitizeSvg blocks XSS payloads, XML processing instructions, deep nesting DoS, and non-use reference cycles", () => {
  withFakeSvgDom(() => {
    // XML processing instructions and DTD declarations are rejected.
    assert.throws(() => sanitizeSvg('<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>', "PI"), /processing instructions/);
    assert.throws(() => sanitizeSvg('<!ELEMENT svg ANY><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>', "DTD"), /declarations/);

    // Deep nesting DoS is rejected before stack overflow.
    const deep = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">${"<g>".repeat(140)}${"</g>".repeat(140)}</svg>`;
    assert.throws(() => sanitizeSvg(deep, "Deep"), /nesting depth/);

    // Cyclic pattern / mask / clipPath / gradient references are rejected.
    for (const cyclic of [
      `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><defs><pattern id="p"><rect width="5" height="5" fill="url(#p)"/></pattern></defs><rect width="10" height="10" fill="url(#p)"/></svg>`,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><defs><mask id="m"><rect width="5" height="5" mask="url(#m)"/></mask></defs><rect width="10" height="10" mask="url(#m)"/></svg>`,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><defs><clipPath id="c" clip-path="url(#c)"><rect width="5" height="5"/></clipPath></defs><rect width="10" height="10" clip-path="url(#c)"/></svg>`,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><defs><linearGradient id="g" href="#g"/></defs><rect width="10" height="10" fill="url(#g)"/></svg>`,
    ]) {
      assert.throws(() => sanitizeSvg(cyclic, "Cycle"), /Cyclic SVG references/);
    }

    // XSS elements, event handlers, and disallowed href on non-reference elements are stripped.
    const hostile = `<svg xmlns="${SVG_NS}" viewBox="0 0 20 20" onload="alert(1)"><script>alert(1)</script><foreignObject><div>xss</div></foreignObject><g id="keep" href="#keep" onclick="alert(2)"><path d="M0 0L10 10" onmouseover="alert(3)"/></g></svg>`;
    const clean = sanitizeSvg(hostile, "Clean") as unknown as FakeElement;
    assert.equal(clean.querySelector("script"), null);
    assert.equal(clean.querySelector("foreignObject"), null);
    assert.equal(clean.getAttribute("onload"), null);
    const group = clean.querySelector("g")!;
    assert.equal(group.getAttribute("onclick"), null);
    assert.equal(group.getAttribute("href"), null, "href is stripped from non-reference elements like <g>");
    assert.equal(clean.querySelector("path")!.getAttribute("onmouseover"), null);
  });
});
