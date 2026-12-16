import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { DEFAULT_SETTINGS, parseColorChange, parseImageScaleChange, parseSettings, type Settings } from "./settings.ts";
import { acceptedPoseKeys } from "./poses.ts";

const MAX_SESSION_ID_LENGTH = 128;
const MAX_CACHED_OWNERS = 512;

function refuseSymlink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error("Refusing to access symbolic link.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** The backend stores preferences only. Editable drawings never leave window memory. */
export function activate(ctx: PluginBackendContext): () => void {
  const ownerDir = () => ctx.ownerDirectory?.(ctx.manifest?.id ?? "drawing-pad") ?? ctx.dataDirectory;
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
  readFor(ctx.dataDirectory);
  let disposed = false;
  const assertActive = () => {
    if (disposed || ctx.signal.aborted) throw new Error("Drawing Pad is disabled.");
  };
  const get = ctx.handle("get-settings", () => { assertActive(); return { ...readFor(ownerDir()) }; });
  const poses = ctx.handle("get-session-poses", async input => {
    assertActive();
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 ||
      !("sessionId" in input) || typeof input.sessionId !== "string" || input.sessionId.length > MAX_SESSION_ID_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(input.sessionId))
      throw new Error("Expected a valid sessionId.");
    const record = await ctx.learning.getSession(input.sessionId);
    return { sessionId: input.sessionId, poses: record?.kind === "practice" ? acceptedPoseKeys(record.messages) : [] };
  });
  const persist = (change: Partial<Pick<Settings, "darkInkColor" | "lightInkColor" | "imageScale">>) => {
    assertActive();
    const directory = ownerDir();
    const current = readFor(directory);
    const next = { ...current, ...change, revision: current.revision + 1 };
    if (next.darkInkColor === current.darkInkColor && next.lightInkColor === current.lightInkColor &&
      next.imageScale === current.imageScale) return { ...current };
    if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached.");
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
    ctx.events.emit("settings-changed", { ...next });
    return { ...next };
  };
  const set = ctx.handle("set-ink-color", input => { assertActive(); return persist(parseColorChange(input)); });
  const scale = ctx.handle("set-image-scale", input => { assertActive(); return persist({ imageScale: parseImageScaleChange(input) }); });
  return () => {
    if (disposed) return;
    disposed = true;
    settingsByDir.clear();
    get(); set(); scale(); poses();
  };
}
