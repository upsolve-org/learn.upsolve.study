'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function refuseSymlink(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Refusing to access symbolic link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
function atomicWrite(file, content) {
  refuseSymlink(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd;
  let failed = false;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    refuseSymlink(file);
    fs.renameSync(temporary, file);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* preserve primary failure */ } }
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT' && !failed) throw error; }
  }
}
// Keep retry receipts separate from card text so deletion can be physical.
function migrate(state) {
  let changed = false;
  for (const [key, p] of Object.entries(state.propositions)) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || !Array.isArray(p.cues)) continue;
    for (const cue of p.cues) if (cue && typeof cue === 'object' && cue.creation) {
      state.creationReceipts ??= [];
      if (!state.creationReceipts.some(r => r.requestId === cue.creation.requestId)) state.creationReceipts.push({ ...cue.creation, propositionId: p.id, cueId: cue.id });
      delete cue.creation; changed = true;
    }
    const active = p.cues.filter(c => c && typeof c === 'object' && !c.deleted);
    if (active.length !== p.cues.length || !active.length) {
      changed = true;
      if (active.length) {
        p.cues = active; p.version++;
        if (!active.some(c => c.id === p.learningCueId)) p.learningCueId = null;
      } else {
        delete state.propositions[key];
        for (const d of state.decks) if (d && Array.isArray(d.propositionIds)) d.propositionIds = d.propositionIds.filter(id => id !== p.id);
      }
    }
  }
  // Older deck-only deletion could leave an upload record that recreated the
  // deleted deck. Source assets now belong strictly to an existing deck.
  for (const [key, source] of Object.entries(state.fileSources ?? {})) if (source && typeof source === 'object' && !state.decks.some(d => d && d.id === source.deckId)) {
    delete state.fileSources[key];
    state.pendingSourceRemovals ??= [];
    if (!state.pendingSourceRemovals.includes(source.id)) state.pendingSourceRemovals.push(source.id);
    changed = true;
  }
  // Ratings/timing/schedule snapshots suffice for statistics and retry receipts.
  for (const r of state.reviews) if (r && typeof r === 'object') for (const key of ['question', 'answer']) if (Object.hasOwn(r, key)) { delete r[key]; changed = true; }
  return changed;
}
const defaults = () => ({ retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null });
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function openStore(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'flashcards.json');
  let state;
  try { refuseSymlink(file); state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not read Flashcards data: ${error.message}`);
    state = { version: 1, revision: 0, settings: defaults(), decks: [], propositions: {}, reviews: [], batches: [] };
  }
  if (!isPlainObject(state) || state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.decks) || !Array.isArray(state.reviews) || !Array.isArray(state.batches) || !isPlainObject(state.propositions) || !isPlainObject(state.settings)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  const migrated = structuredClone(state);
  if (migrate(migrated)) {
    migrated.revision++;
    atomicWrite(file, JSON.stringify(migrated));
    state = migrated;
  }
  const sourceFile = id => {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid file source ID.');
    return path.join(directory, 'sources', `${id}.md`);
  };
  return {
    get: () => state,
    writeSource(id, markdown) { const target = sourceFile(id); const dir = path.dirname(target); refuseSymlink(dir); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); atomicWrite(target, markdown); },
    readSource(id) { const target = sourceFile(id); refuseSymlink(path.dirname(target)); refuseSymlink(target); return fs.readFileSync(target, 'utf8'); },
    removeSource(id) { const target = sourceFile(id); refuseSymlink(path.dirname(target)); refuseSymlink(target); try { fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; } },
    change(update) {
      const next = structuredClone(state);
      const result = update(next);
      next.revision++;
      atomicWrite(file, JSON.stringify(next));
      state = next;
      return result;
    },
  };
}
module.exports = { openStore, defaults };
