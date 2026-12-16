import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type {
  JsonValue,
  PluginBackendContext,
  PluginProblemProcessingContext,
  PluginProblemTypeDefinition,
  PluginQuestionGradingContext,
  PluginQuestionTypeDefinition,
} from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { readTests, type CodingPayload, type CodingQuestionPayload } from "../src/contract.ts";
import { runTests } from "../src/runner.ts";
import { readTestResult } from "../src/test-result.ts";

test("backend isolates test-run workspaces per owner via ownerDirectory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "coding-tenant-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sharedDir = path.join(root, "shared");
  const ownerA = path.join(root, "owner-a");
  const ownerB = path.join(root, "owner-b");
  let activeOwner = ownerA;
  let grade!: (context: PluginQuestionGradingContext<CodingQuestionPayload, string>) => JsonValue | Promise<JsonValue>;
  let processSubmission!: (context: PluginProblemProcessingContext<CodingPayload, string>) => JsonValue | Promise<JsonValue>;

  const cleanup = activate({
    manifest: { id: "coding-questions" },
    dataDirectory: sharedDir,
    ownerDirectory: () => activeOwner,
    registerQuestionType(value: PluginQuestionTypeDefinition) { grade = value.gradeAnswer!; return () => {}; },
    registerProblemType(value: PluginProblemTypeDefinition) { processSubmission = value.processSubmission!; return () => {}; },
    registerInstructions() { return () => {}; },
  } as unknown as PluginBackendContext);
  t.after(cleanup);

  const printCwd = "console.log(process.cwd());";
  const payload: CodingQuestionPayload = {
    language: "JavaScript",
    modelSolution: "```js\n1\n```",
    tests: { program: process.execPath, args: ["-"], code: printCwd },
  };
  const signal = new AbortController().signal;

  activeOwner = ownerA;
  const resA = readTestResult(await grade({
    chatId: "c1", questionId: "q-shared", variant: "teach", contractVersion: 1,
    input: { type: "predict", nodeId: "n1", question: "Q", payload },
    answer: "a", signal,
  }));
  assert.equal(resA?.status, "passed");
  assert.ok(resA!.stdout.includes(path.join("owner-a", "test-runs", "q-shared")));

  activeOwner = ownerB;
  const resB = readTestResult(await processSubmission({
    chatId: "c2", problemId: "p-shared", contractVersion: 1,
    input: { statement: "S", mode: "composition", modelSolution: "```js\n1\n```", payload },
    submission: "b", thinking: "", signal,
  }));
  assert.equal(resB?.status, "passed");
  assert.ok(resB!.stdout.includes(path.join("owner-b", "test-runs", "p-shared")));

  await assert.rejects(access(sharedDir), "shared activation directory stays untouched when ownerDirectory is scoped");
  assert.deepEqual(await readdir(path.join(ownerA, "test-runs", "q-shared")), []);
  assert.deepEqual(await readdir(path.join(ownerB, "test-runs", "p-shared")), []);
});

test("runner scrubs server secrets from child environment while keeping PATH and HOME", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "coding-env-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = ["DATABASE_URL", "BETTER_AUTH_SECRET", "OPENAI_API_KEY", "LH_AUTH_FILE", "CUSTOM_API_TOKEN"];
  const previous = new Map(keys.map(k => [k, process.env[k]]));
  for (const key of keys) process.env[key] = `secret-value-${key}`;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const result = await runTests({
    dataDirectory: path.join(root, "data"),
    questionId: "env-check",
    answer: "ok",
    tests: {
      program: process.execPath,
      args: ["-e", `console.log(JSON.stringify({ keys: ${JSON.stringify(keys)}.map(k => [k, process.env[k] ?? null]), hasPath: Boolean(process.env.PATH) }))`],
      code: "",
    },
  });
  assert.equal(result.status, "passed");
  const observed = JSON.parse(result.stdout) as { keys: [string, string | null][]; hasPath: boolean };
  assert.equal(observed.hasPath, true);
  for (const [key, value] of observed.keys) {
    assert.equal(value, null, `Sensitive env var ${key} must not leak to test runner child`);
  }
});

test("runner rejects Windows-unsafe questionIds and oversized answer/code before filesystem writes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "coding-bounds-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = path.join(root, "data");
  const validTests = { program: process.execPath, args: ["-e", ""], code: "" };

  for (const badId of ["CON", "nul", "PRN.txt", "COM1", "LPT9", "foo:bar", "bad*id", "trail.", "trail ", "ctrl\x07id", "x".repeat(129)]) {
    await assert.rejects(
      runTests({ dataDirectory, questionId: badId, answer: "ok", tests: validTests }),
      /safe path segment/,
      badId,
    );
  }
  await assert.rejects(
    runTests({ dataDirectory, questionId: "valid", answer: "a".repeat(1 * 1024 * 1024 + 1), tests: validTests }),
    /1 MiB limit/,
  );
  await assert.rejects(
    runTests({ dataDirectory, questionId: "valid", answer: "ok", tests: { ...validTests, code: "a".repeat(8 * 1024 * 1024 + 1) } }),
    /8 MiB limit/,
  );
  await assert.rejects(access(dataDirectory), "rejected calls must not touch filesystem");
});

test("readTests rejects null bytes, excessive argument counts, and oversized test recipes", () => {
  for (const recipe of [
    { program: "node\0evil", args: [], code: "1" },
    { program: "p".repeat(1025), args: [], code: "1" },
    { program: "node", args: ["ok", "bad\0arg"], code: "1" },
    { program: "node", args: Array(257).fill("-"), code: "1" },
    { program: "node", args: ["a".repeat(32 * 1024 + 1)], code: "1" },
    { program: "node", args: ["-"], code: "a".repeat(8 * 1024 * 1024 + 1) },
  ]) {
    assert.throws(() => readTests({ language: "js", tests: recipe }), /invalid/);
  }
});

test("launch error messages redact internal workspace paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "coding-redact-secret-marker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = path.join(root, "data");
  const missingInsideData = path.join(dataDirectory, "missing-bin");
  const result = await runTests({
    dataDirectory,
    questionId: "redact-test",
    answer: "ok",
    tests: { program: missingInsideData, args: [], code: "" },
  });
  assert.equal(result.status, "error");
  assert.match(result.message!, /launch/i);
  assert.equal(result.message!.includes(dataDirectory), false);
});
