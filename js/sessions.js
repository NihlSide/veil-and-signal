// Shared session framework for Mirror-Gate and Signal Carrier.
// Pure data operations + pluggable storage adapter (localStorage in browser, in-memory in tests).
import { computeLunarPhase } from "./lunar.js";

export const STORAGE_KEY = "veil_and_signal_sessions_v1";
export const SCHEMA_VERSION = 1;

export function createSessionId(nowMs = Date.now()) {
  const rand = Math.floor(Math.random() * 0xfffff).toString(16).padStart(5, "0");
  return `vs-${nowMs.toString(36)}-${rand}`;
}

export function createSession({
  tool,
  entityTarget = "",
  notes = "",
  startTime = new Date().toISOString(),
  metadata = {},
} = {}) {
  const VALID_TOOLS = new Set(["mirror-gate", "signal-carrier", "living-lexicon"]);
  if (!tool || !VALID_TOOLS.has(tool)) {
    throw new Error(`Invalid tool: ${tool}`);
  }
  const startDate = new Date(startTime);
  const lunar = computeLunarPhase(startDate);
  return {
    id: createSessionId(startDate.getTime()),
    tool,
    startTime: startDate.toISOString(),
    endTime: null,
    lunarPhase: lunar,
    entityTarget: String(entityTarget || "").trim(),
    notes: String(notes || "").trim(),
    events: [],
    metadata: { ...metadata },
  };
}

export function appendSessionEvent(session, event) {
  const normalized = {
    timestamp: event.timestamp || new Date().toISOString(),
    type: String(event.type || "note"),
    summary: String(event.summary || ""),
    data: event.data ? { ...event.data } : undefined,
  };
  return {
    ...session,
    events: [...session.events, normalized],
  };
}

export function closeSession(session, endTime = new Date().toISOString(), extraNotes = "") {
  const combinedNotes = extraNotes && extraNotes.trim()
    ? (session.notes ? `${session.notes}\n${extraNotes.trim()}` : extraNotes.trim())
    : session.notes;
  return {
    ...session,
    endTime: new Date(endTime).toISOString(),
    notes: combinedNotes,
  };
}

export function filterSessions(sessions, { target = "", tool = "all", query = "" } = {}) {
  const targetNorm = String(target || "").trim().toLowerCase();
  const queryNorm = String(query || "").trim().toLowerCase();
  return sessions.filter((s) => {
    if (tool && tool !== "all" && s.tool !== tool) return false;
    if (targetNorm) {
      if ((s.entityTarget || "").toLowerCase() !== targetNorm) return false;
    }
    if (queryNorm) {
      const hay = [
        s.entityTarget || "",
        s.notes || "",
        s.lunarPhase?.phaseName || "",
        ...(s.events || []).map((e) => e.summary || ""),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(queryNorm)) return false;
    }
    return true;
  });
}

export function listUniqueTargets(sessions) {
  const set = new Set();
  for (const s of sessions) {
    const t = (s.entityTarget || "").trim();
    if (t) set.add(t);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function exportSessionsJson(sessions) {
  return JSON.stringify(
    {
      app: "veil-and-signal",
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      sessions,
    },
    null,
    2
  );
}

export function parseImportedSessionsJson(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Invalid JSON file.");
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.sessions;
  if (!Array.isArray(list)) {
    throw new Error("JSON does not contain a sessions array.");
  }
  const validated = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.tool !== "mirror-gate" && item.tool !== "signal-carrier" && item.tool !== "living-lexicon") continue;
    if (!item.id || !item.startTime) continue;
    const startDate = new Date(item.startTime);
    if (Number.isNaN(startDate.getTime())) continue;
    validated.push({
      id: String(item.id),
      tool: item.tool,
      startTime: startDate.toISOString(),
      endTime: item.endTime ? new Date(item.endTime).toISOString() : null,
      lunarPhase: item.lunarPhase?.phaseName ? item.lunarPhase : computeLunarPhase(startDate),
      entityTarget: String(item.entityTarget || "").trim(),
      notes: String(item.notes || "").trim(),
      events: Array.isArray(item.events) ? item.events : [],
      metadata: item.metadata && typeof item.metadata === "object" ? item.metadata : {},
    });
  }
  return validated;
}

export function mergeSessions(existing, incoming) {
  const byId = new Map();
  for (const s of existing) byId.set(s.id, s);
  for (const s of incoming) byId.set(s.id, s);
  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime()
  );
}

export class SessionStore {
  constructor(storage = null) {
    this.storage = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    this._memory = [];
  }

  loadAll() {
    if (!this.storage) return [...this._memory];
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  saveAll(sessions) {
    const sorted = [...sessions].sort(
      (a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime()
    );
    this._memory = sorted;
    if (this.storage) {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(sorted));
    }
    return sorted;
  }

  upsert(session) {
    const all = this.loadAll();
    const idx = all.findIndex((s) => s.id === session.id);
    if (idx >= 0) all[idx] = session;
    else all.unshift(session);
    return this.saveAll(all);
  }

  remove(sessionId) {
    const all = this.loadAll().filter((s) => s.id !== sessionId);
    return this.saveAll(all);
  }

  importJson(jsonText) {
    const incoming = parseImportedSessionsJson(jsonText);
    const merged = mergeSessions(this.loadAll(), incoming);
    this.saveAll(merged);
    return { importedCount: incoming.length, totalCount: merged.length };
  }
}

// Optional IndexedDB store for short local acoustic anomaly clips (browser only).
const CLIP_DB_NAME = "veil_and_signal_clips_v1";
const CLIP_STORE_NAME = "clips";

function openClipDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(CLIP_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CLIP_STORE_NAME)) {
        db.createObjectStore(CLIP_STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveAudioClip(id, blob, mimeType = "audio/webm") {
  const db = await openClipDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE_NAME, "readwrite");
    tx.objectStore(CLIP_STORE_NAME).put({ id, blob, mimeType, savedAt: Date.now() });
    tx.oncomplete = () => resolve(id);
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAudioClip(id) {
  const db = await openClipDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE_NAME, "readonly");
    const req = tx.objectStore(CLIP_STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioClip(id) {
  const db = await openClipDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE_NAME, "readwrite");
    tx.objectStore(CLIP_STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
