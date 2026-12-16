import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { DEFAULT_SETTINGS, FAMILIES, INSTRUCTIONS, parseChange, parseSettings, type Settings } from "./contract.ts";

function refuseSymlink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error("Refusing to access symbolic link.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const MAX_CACHED_OWNERS = 512;

export function activate(ctx: PluginBackendContext): () => void {
  const ownerDir = () => ctx.ownerDirectory?.(ctx.manifest?.id ?? "rich-code-blocks") ?? ctx.dataDirectory;
  const settingsByDir = new Map<string, Settings>();
  const cacheSettings = (directory: string, value: Settings) => {
    if (!settingsByDir.has(directory) && settingsByDir.size >= MAX_CACHED_OWNERS) {
      const oldest = settingsByDir.keys().next().value;
      if (oldest !== undefined) settingsByDir.delete(oldest);
    }
    settingsByDir.set(directory, value);
  };
  const readFor = (directory: string): Settings => {
    const cached = settingsByDir.get(directory);
    if (cached) return cached;
    const file = path.join(directory, "settings.json");
    let loaded: Settings;
    try {
      refuseSymlink(directory);
      refuseSymlink(file);
      loaded = parseSettings(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      loaded = { ...DEFAULT_SETTINGS };
    }
    cacheSettings(directory, loaded);
    return loaded;
  };
  const initial = readFor(ctx.dataDirectory);
  const instructionDisposers: (() => void)[] = [];
  const updateInstructions = (current: Settings) => {
    instructionDisposers.splice(0).forEach(dispose => dispose());
    for (const family of FAMILIES) if (current[family]) {
      instructionDisposers.push(ctx.registerInstructions({ agents: ["prober", "teacher", "practice"], text: INSTRUCTIONS[family] }));
    }
  };
  let disposed = false;
  const assertActive = () => { if (disposed || ctx.signal.aborted) throw new Error("Rich code blocks is disabled."); };
  updateInstructions(initial);
  const unregisterGet = ctx.handle("get-settings", () => { assertActive(); return { ...readFor(ownerDir()) }; });
  const nextRevision = (current: Settings) => {
    if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached.");
    return current.revision + 1;
  };
  const commit = (directory: string, next: Settings, instructionsChanged = false) => {
    refuseSymlink(directory);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "settings.json");
    refuseSymlink(file);
    const temporary = path.join(directory, `.settings-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600 });
      refuseSymlink(file);
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    cacheSettings(directory, next);
    // Global agent instructions belong to the unscoped activation only; never
    // let one tenant mutate another tenant's shared server prompt instructions.
    if (instructionsChanged && directory === ctx.dataDirectory) updateInstructions(next);
    ctx.events.emit("settings-changed", { ...next });
    return { ...next };
  };
  const unregisterSave = ctx.handle("set-family", input => {
    assertActive();
    const { family, enabled } = parseChange(input);
    const directory = ownerDir();
    const current = readFor(directory);
    if (current[family] === enabled) return { ...current };
    return commit(directory, { ...current, revision: nextRevision(current), [family]: enabled }, true);
  });
  return () => {
    if (disposed) return;
    disposed = true;
    settingsByDir.clear();
    unregisterGet(); unregisterSave();
    instructionDisposers.splice(0).forEach(dispose => dispose());
  };
}
