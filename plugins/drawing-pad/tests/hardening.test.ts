import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import type { PluginBackendContext, PluginFrontendContext, PluginSubmission } from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { boundedCaptureSize, MAX_CAPTURE_DIMENSION, MAX_REFERENCE_DIMENSION } from "../src/capture.ts";
import { mountReference, type Reference } from "../src/reference.ts";
import { Sheets } from "../src/state.ts";
import { MAX_POINTS_PER_STROKE, MAX_STROKES, strokeWidth, validateStrokeHistory, visibleStrokes, type Stroke } from "../src/strokes.ts";
import { appendDrawing, MAX_SUBMISSION_IMAGE_BASE64_BYTES } from "../src/submission.ts";

it("backend isolates preferences per owner via ownerDirectory and bounds sessionId length", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawing-pad-tenant-"));
  const sharedDir = path.join(root, "shared");
  const ownerA = path.join(root, "owner-a");
  const ownerB = path.join(root, "owner-b");
  let activeOwner = ownerA;
  const handlers = new Map<string, (input: unknown) => unknown>();
  const controller = new AbortController();
  const off = activate({
    manifest: { id: "drawing-pad" },
    dataDirectory: sharedDir,
    ownerDirectory: () => activeOwner,
    signal: controller.signal,
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
    events: { emit() {} },
    learning: { getSession: async () => null },
  } as unknown as PluginBackendContext);
  try {
    activeOwner = ownerA;
    handlers.get("set-ink-color")!({ darkInkColor: "#112233" });
    handlers.get("set-image-scale")!({ imageScale: 75 });

    activeOwner = ownerB;
    assert.deepEqual(handlers.get("get-settings")!(undefined), { revision: 0, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 50 });
    handlers.get("set-ink-color")!({ lightInkColor: "#abcdef" });

    activeOwner = ownerA;
    assert.deepEqual(handlers.get("get-settings")!(undefined), { revision: 2, darkInkColor: "#112233", lightInkColor: "#000000", imageScale: 75 });
    assert.equal(fs.existsSync(sharedDir), false, "shared directory stays untouched in multi-tenant mode");
    assert.ok(fs.existsSync(path.join(ownerA, "settings.json")));
    assert.ok(fs.existsSync(path.join(ownerB, "settings.json")));

    await assert.rejects(async () => await handlers.get("get-session-poses")!({ sessionId: "a".repeat(129) }), /valid sessionId/);
  } finally {
    off();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("stroke and capture bounds prevent OOM and sanitize non-finite inputs", () => {
  // Pressure clamping keeps strokeWidth finite and bounded.
  assert.equal(strokeWidth({ x: 0, y: 0, pressure: NaN }, { x: 1, y: 1, pressure: Infinity }), 3);
  assert.equal(strokeWidth({ x: 0, y: 0, pressure: -10 }, { x: 1, y: 1, pressure: -10 }), 1.5);
  assert.equal(strokeWidth({ x: 0, y: 0, pressure: 99 }, { x: 1, y: 1, pressure: 99 }), 4.5);

  // visibleStrokes ignores non-finite coordinates without crashing.
  const badStroke: Stroke = { tool: "pen", points: [{ x: NaN, y: 0, pressure: 0.5 }] };
  assert.deepEqual(visibleStrokes([badStroke]), []);

  // validateStrokeHistory and Sheets.update reject oversize arrays and NaN points.
  const point = { x: 1, y: 2, pressure: 0.5 };
  assert.throws(() => validateStrokeHistory(Array.from({ length: MAX_STROKES + 1 }, () => ({ tool: "pen", points: [point] }))), /stroke limit/);
  assert.throws(() => validateStrokeHistory([{ tool: "pen", points: Array.from({ length: MAX_POINTS_PER_STROKE + 1 }, () => point) }]), /point limit/);
  assert.throws(() => validateStrokeHistory([badStroke]), /non-finite/);

  const sheets = new Sheets(() => {}, () => {});
  const state = sheets.session("s1", "teaching");
  sheets.create(state, { background: "", backgroundColor: "#000000", width: 100, height: 100, pixelRatio: 1 });
  assert.throws(() => sheets.update(state, [badStroke]), /non-finite/);
  assert.equal(state.draft!.strokes.length, 0);

  // boundedCaptureSize scales down large references to prevent canvas OOM and rejects extreme sizes.
  const capped = boundedCaptureSize(3000, 6000, 2);
  assert.ok(capped.width <= MAX_CAPTURE_DIMENSION && capped.height <= MAX_CAPTURE_DIMENSION);
  assert.throws(() => boundedCaptureSize(MAX_REFERENCE_DIMENSION + 1, 100, 1), /too large/);
  assert.throws(() => boundedCaptureSize(NaN, 100, 1), /not visible/);
});

it("appendDrawing validates image payload shape, characters, and base64 size cap", () => {
  const input: PluginSubmission = { type: "text", content: { text: "hi", images: [] } };
  for (const invalid of [
    null,
    { type: "image", mimeType: "image/svg+xml", data: "AAAA" },
    { type: "image", mimeType: "image/png", data: "" },
    { type: "image", mimeType: "image/png", data: "<script>" },
    { type: "image", mimeType: "image/png", data: "A".repeat(MAX_SUBMISSION_IMAGE_BASE64_BYTES + 1) },
  ]) {
    assert.throws(() => appendDrawing(input, invalid as never), /Invalid drawing image/);
  }
});

it("mountReference disposes previously mounted handles if a later markdown mount throws", () => {
  let disposed = 0;
  let calls = 0;
  const children: unknown[] = [];
  const fakeElement = () => ({
    className: "",
    textContent: "",
    dataset: {} as Record<string, string>,
    append(...nodes: unknown[]) { children.push(...nodes); },
    replaceChildren() { children.length = 0; },
  });
  const previousDocument = globalThis.document;
  (globalThis as unknown as { document: unknown }).document = { createElement: fakeElement };
  try {
    const root = fakeElement() as unknown as HTMLElement;
    const reference: Reference = { label: "Quiz", question: "Q1", context: "C1", options: [], multiple: false };
    const ctx = {
      ui: {
        mountMarkdown() {
          if (++calls === 2) throw new Error("Simulated markdown failure");
          return { dispose() { disposed++; }, update() {} };
        },
      },
    } as unknown as PluginFrontendContext;
    assert.throws(() => mountReference(root, ctx, reference, new AbortController().signal), /Simulated markdown failure/);
    assert.equal(disposed, 1, "first mounted markdown handle is cleaned up on error");
    assert.equal(children.length, 0);
  } finally {
    if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document: unknown }).document = previousDocument;
  }
});
