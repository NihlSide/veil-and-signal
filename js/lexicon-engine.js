// Pure Living Lexicon engine:
// - 6x6 (36-cell) deterministic phase-signature vectors with guaranteed uniqueness via deterministic collision resolution
// - Cosine distance / cosine similarity for question-to-cluster and return-to-word mapping
// - Multi-channel coincidence detector across available iPhone Safari channels:
//     1) cameraMotion (front camera motion field)
//     2) cameraLuminance (camera-derived luminance delta, or AmbientLightSensor where supported)
//     3) deviceMotion (DeviceMotionEvent acceleration delta)
//     4) compassDrift (DeviceOrientationEvent webkitCompassHeading/alpha drift, or Magnetometer where supported)
// - Configurable coincidence rule (default 3 of 4 channels within 50 ms) + cycle-boundary fallback
// - Capped personal memory weighting with time decay + "frequented" strong-return tracker + 2D constellation projection
import { LEXICON_CLUSTERS } from "./lexicon-data.js";

export const GRID_SIZE = 6;
export const GRID_CELLS = GRID_SIZE * GRID_SIZE; // 36
export const PERSONAL_STORAGE_KEY = "veil_and_signal_personal_lexicon_v2";

export const WEIGHT_DEFAULTS = {
  boostPerSave: 0.12,
  maxMultiplier: 1.45, // Capped so personal lexicon never collapses to a few words
  decayHalfLifeDays: 30, // Older saves decay with 30-day half-life
  frequentedMinReturns: 2, // Repeated strong returns needed for violet "frequented" border
  frequentedMinSimilarity: 0.42,
};

export const COINCIDENCE_DEFAULTS = {
  requiredChannels: 3, // Default: 3 of 4 channels
  windowMs: 50, // Default: 50 ms coincidence window (configurable; see HARDWARE.md for timing caveats)
  zThreshold: 2.0, // Standard deviations above rolling baseline
  minAbsDeviation: 0.08, // Prevent triggers on pure zero-variance flatlines
  baselineWindow: 24, // Rolling samples per channel
};

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export function normalizeVector(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(5)));
}

export function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function cosineDistance(a, b) {
  return Number((1 - cosineSimilarity(a, b)).toFixed(5));
}

export function signatureKey(vec) {
  return vec.map((v) => Math.round(v * 10000)).join(",");
}

/**
 * Build deterministic cluster base signature over a 6x6 grid.
 * Formula: S_c(x, y) = norm(0.65 * cos(pi * (fx1*nx + fy1*ny) + p1) + 0.35 * sin(pi * (fx2*nx - fy2*ny) + p2))
 */
export function buildClusterSignature(cluster, clusterIndex) {
  const rng = seededRand(hash32(`cluster:${cluster.id}:${cluster.theme}:${clusterIndex}`));
  const fx1 = 0.45 + rng() * 1.1;
  const fy1 = 0.45 + rng() * 1.1;
  const p1 = rng() * Math.PI * 2;
  const fx2 = 0.7 + rng() * 1.4;
  const fy2 = 0.7 + rng() * 1.4;
  const p2 = rng() * Math.PI * 2;

  const vec = new Array(GRID_CELLS);
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const nx = x / (GRID_SIZE - 1);
      const ny = y / (GRID_SIZE - 1);
      const v1 = Math.cos(Math.PI * (fx1 * nx + fy1 * ny) + p1);
      const v2 = Math.sin(Math.PI * (fx2 * nx - fy2 * ny) + p2);
      vec[y * GRID_SIZE + x] = 0.65 * v1 + 0.35 * v2;
    }
  }
  return normalizeVector(vec);
}

/**
 * Build deterministic word phase signature closely related to its cluster base signature.
 * Includes a deterministic nonce parameter for collision resolution.
 */
export function buildWordSignature(clusterBaseSig, clusterId, word, wordIndex, collisionNonce = 0) {
  const rng = seededRand(hash32(`word:${clusterId}:${word}:${wordIndex}:n${collisionNonce}`));
  const vec = new Array(GRID_CELLS);
  for (let i = 0; i < GRID_CELLS; i++) {
    const delta = (rng() * 2 - 1) * 0.28;
    vec[i] = clusterBaseSig[i] + delta;
  }
  return normalizeVector(vec);
}

/**
 * Deterministic collision-resolution scheme guaranteeing every word in the lexicon
 * has a unique quantized phase signature.
 */
export function resolveSignatureCollision(seenKeys, baseSig, clusterId, word, wordIndex) {
  let nonce = 0;
  while (nonce < 64) {
    const sig = buildWordSignature(baseSig, clusterId, word, wordIndex, nonce);
    const key = signatureKey(sig);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      return { signature: sig, collisionNonce: nonce };
    }
    nonce++;
  }
  throw new Error(`Unresolvable signature collision for ${word}`);
}

let _compiledCache = null;
export function getCompiledLexicon(clusters = LEXICON_CLUSTERS) {
  if (clusters === LEXICON_CLUSTERS && _compiledCache) return _compiledCache;

  const seenKeys = new Set();
  const compiledClusters = [];
  const entries = [];
  let collisionsResolved = 0;

  // Build shared vocabulary index for cosine-distance question-to-cluster mapping
  const vocabMap = new Map();
  const addVocab = (tok) => {
    if (!vocabMap.has(tok)) vocabMap.set(tok, vocabMap.size);
    return vocabMap.get(tok);
  };

  clusters.forEach((c) => {
    c.tags.forEach((t) => addVocab(t.toLowerCase()));
    c.words.forEach((w) => addVocab(w.toLowerCase()));
    addVocab(c.theme.toLowerCase());
    c.name.toLowerCase().split(/[^a-z]+/).filter(Boolean).forEach(addVocab);
  });

  clusters.forEach((cluster, cIdx) => {
    const baseSignature = buildClusterSignature(cluster, cIdx);
    // Sparse TF-like term vector for cosine similarity with questions
    const termWeights = new Map();
    const bump = (tok, w) => {
      const idx = vocabMap.get(tok);
      if (idx !== undefined) termWeights.set(idx, (termWeights.get(idx) || 0) + w);
    };
    cluster.tags.forEach((t) => bump(t.toLowerCase(), 3.0));
    cluster.words.forEach((w) => bump(w.toLowerCase(), 1.2));
    bump(cluster.theme.toLowerCase(), 2.5);
    cluster.name.toLowerCase().split(/[^a-z]+/).filter(Boolean).forEach((t) => bump(t, 2.5));

    let normSq = 0;
    for (const v of termWeights.values()) normSq += v * v;
    const termNorm = Math.sqrt(normSq) || 1;

    const compiledCluster = {
      ...cluster,
      index: cIdx,
      baseSignature,
      termWeights,
      termNorm,
    };
    compiledClusters.push(compiledCluster);

    cluster.words.forEach((word, wIdx) => {
      const { signature, collisionNonce } = resolveSignatureCollision(
        seenKeys,
        baseSignature,
        cluster.id,
        word,
        wIdx
      );
      if (collisionNonce > 0) collisionsResolved++;
      entries.push({
        id: `${cluster.id}:${word}`,
        word,
        clusterId: cluster.id,
        clusterName: cluster.name,
        theme: cluster.theme,
        signature,
      });
    });
  });

  const result = {
    clusters: compiledClusters,
    entries,
    vocabMap,
    uniqueSignatureCount: seenKeys.size,
    collisionsResolved,
  };
  if (clusters === LEXICON_CLUSTERS) _compiledCache = result;
  return result;
}

/**
 * Map a user's spoken or typed question to nearest semantic clusters using cosine similarity / cosine distance.
 */
export function mapQuestionToClusters(question, compiled = getCompiledLexicon(), topK = 3) {
  const clean = String(question || "").toLowerCase().trim();
  const tokens = clean
    .replace(/[^a-z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  // Build question term vector
  const qVec = new Map();
  for (const tok of tokens) {
    if (compiled.vocabMap.has(tok)) {
      const idx = compiled.vocabMap.get(tok);
      qVec.set(idx, (qVec.get(idx) || 0) + 1);
    } else if (tok.length >= 4) {
      // Prefix fallback for inflected forms (e.g. "mourning" -> "mourn")
      const stem = tok.slice(0, 4);
      for (const [term, idx] of compiled.vocabMap.entries()) {
        if (term.startsWith(stem)) {
          qVec.set(idx, (qVec.get(idx) || 0) + 0.5);
          break;
        }
      }
    }
  }

  let qNormSq = 0;
  for (const v of qVec.values()) qNormSq += v * v;
  const qNorm = Math.sqrt(qNormSq);

  const scored = compiled.clusters.map((cluster) => {
    let sim = 0;
    if (qNorm > 0) {
      let dot = 0;
      for (const [idx, qv] of qVec.entries()) {
        const cv = cluster.termWeights.get(idx);
        if (cv) dot += qv * cv;
      }
      sim = dot / (qNorm * cluster.termNorm);
    }
    const tie = (hash32(`${clean}::${cluster.id}`) % 1000) / 1e6;
    const similarity = Number(sim.toFixed(5));
    const distance = Number((1 - sim).toFixed(5));
    return {
      cluster,
      similarity,
      distance,
      score: Number((sim + tie).toFixed(6)),
      matched: sim > 0,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, topK));
}

/**
 * Extract coarse front-camera movement & luminance features from two downscaled grayscale frames.
 */
export function extractCameraFeatures(prevGray, currGray, width, height, timestamp = Date.now()) {
  if (!prevGray || !currGray || prevGray.length !== currGray.length || width <= 0 || height <= 0) {
    return {
      timestamp,
      motionEnergy: 0,
      stillness: 1,
      headShiftX: 0,
      headShiftY: 0,
      luminanceDelta: 0,
      distortionGrid: new Array(GRID_CELLS).fill(0),
    };
  }

  const x0 = Math.floor(width * 0.2);
  const x1 = Math.floor(width * 0.8);
  const y0 = Math.floor(height * 0.1);
  const y1 = Math.floor(height * 0.8);

  let totalDiff = 0;
  let prevLumaSum = 0;
  let currLumaSum = 0;
  let prevCx = 0, prevCy = 0, prevMass = 0;
  let currCx = 0, currCy = 0, currMass = 0;

  // 6x6 distortion map accumulating signed local change per grid cell
  const cellSums = new Float64Array(GRID_CELLS);
  const cellCounts = new Uint32Array(GRID_CELLS);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    const gy = Math.min(GRID_SIZE - 1, Math.floor((y / height) * GRID_SIZE));
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      const p = prevGray[idx];
      const c = currGray[idx];
      const signed = c - p;
      const d = Math.abs(signed);
      totalDiff += d;
      prevLumaSum += p;
      currLumaSum += c;

      const gx = Math.min(GRID_SIZE - 1, Math.floor((x / width) * GRID_SIZE));
      const cIdx = gy * GRID_SIZE + gx;
      cellSums[cIdx] += signed;
      cellCounts[cIdx]++;

      if (x >= x0 && x < x1 && y >= y0 && y < y1 && d > 6) {
        prevCx += x * p;
        prevCy += y * p;
        prevMass += p;
        currCx += x * c;
        currCy += y * c;
        currMass += c;
      }
    }
  }

  const n = currGray.length;
  const motionEnergy = Math.min(1, (totalDiff / n) / 28);
  const stillness = Math.max(0, 1 - motionEnergy);
  const luminanceDelta = Math.max(-1, Math.min(1, ((currLumaSum - prevLumaSum) / n) / 24));

  let headShiftX = 0;
  let headShiftY = 0;
  if (prevMass > 0 && currMass > 0) {
    headShiftX = Math.max(-1, Math.min(1, ((currCx / currMass) - (prevCx / prevMass)) / (width * 0.12)));
    headShiftY = Math.max(-1, Math.min(1, ((currCy / currMass) - (prevCy / prevMass)) / (height * 0.12)));
  }

  const distortionGrid = new Array(GRID_CELLS);
  for (let i = 0; i < GRID_CELLS; i++) {
    const avg = cellCounts[i] > 0 ? cellSums[i] / cellCounts[i] : 0;
    distortionGrid[i] = Number(Math.max(-1, Math.min(1, avg / 24)).toFixed(4));
  }

  return {
    timestamp,
    motionEnergy: Number(motionEnergy.toFixed(4)),
    stillness: Number(stillness.toFixed(4)),
    headShiftX: Number(headShiftX.toFixed(4)),
    headShiftY: Number(headShiftY.toFixed(4)),
    luminanceDelta: Number(luminanceDelta.toFixed(4)),
    distortionGrid,
  };
}

/**
 * Multi-channel coincidence detector across available sensor channels:
 *   cameraMotion, cameraLuminance, deviceMotion, compassDrift
 * Tracks rolling mean/std per channel and flags a coincidence when >= requiredChannels
 * deviate above zThreshold within windowMs of each other.
 */
export class MultiChannelCoincidenceDetector {
  constructor(config = {}) {
    this.cfg = { ...COINCIDENCE_DEFAULTS, ...config };
    this.channels = new Map(); // name -> { history: number[], lastDevTs: number, lastZ: number, lastVal: number }
  }

  updateConfig(partial) {
    this.cfg = { ...this.cfg, ...partial };
  }

  reset() {
    this.channels.clear();
  }

  /**
   * Push a scalar sample for a named channel at timestampMs.
   * Returns { deviated, zScore, coincidence: null | { channels, timestampMs, strength } }.
   */
  push(channelName, value, timestampMs = Date.now()) {
    if (!Number.isFinite(value)) return { deviated: false, zScore: 0, coincidence: null };

    let ch = this.channels.get(channelName);
    if (!ch) {
      ch = { history: [], lastDevTs: -Infinity, lastZ: 0, lastVal: value };
      this.channels.set(channelName, ch);
    }

    let zScore = 0;
    let deviated = false;

    if (ch.history.length >= 6) {
      const mean = ch.history.reduce((s, v) => s + v, 0) / ch.history.length;
      const variance = ch.history.reduce((s, v) => s + (v - mean) ** 2, 0) / ch.history.length;
      const std = Math.sqrt(variance);
      const absDiff = Math.abs(value - mean);
      zScore = std > 1e-5 ? absDiff / std : (absDiff >= this.cfg.minAbsDeviation ? this.cfg.zThreshold + 1 : 0);

      if (zScore >= this.cfg.zThreshold && absDiff >= this.cfg.minAbsDeviation) {
        deviated = true;
        ch.lastDevTs = timestampMs;
        ch.lastZ = Number(zScore.toFixed(2));
      }
    }

    ch.lastVal = value;
    ch.history.push(value);
    if (ch.history.length > this.cfg.baselineWindow) {
      ch.history.shift();
    }

    // Check coincidence across all channels within windowMs
    let coincidence = null;
    if (deviated) {
      const active = [];
      for (const [name, state] of this.channels.entries()) {
        if (timestampMs - state.lastDevTs <= this.cfg.windowMs) {
          active.push({ name, zScore: state.lastZ, dtMs: timestampMs - state.lastDevTs });
        }
      }
      const required = Math.max(1, Math.min(this.cfg.requiredChannels, this.channels.size));
      if (active.length >= this.cfg.requiredChannels || (this.channels.size > 0 && this.channels.size < this.cfg.requiredChannels && active.length >= required && this.cfg.allowFewerActiveChannels)) {
        const avgZ = active.reduce((s, a) => s + a.zScore, 0) / active.length;
        coincidence = {
          timestampMs,
          channels: active,
          count: active.length,
          totalChannels: this.channels.size,
          strength: Number(Math.min(1, avgZ / 5).toFixed(3)),
        };
      }
    }

    return { deviated, zScore: Number(zScore.toFixed(2)), coincidence };
  }

  getChannelStatus(nowMs = Date.now()) {
    const out = {};
    for (const [name, state] of this.channels.entries()) {
      out[name] = {
        samples: state.history.length,
        recentDeviation: nowMs - state.lastDevTs <= Math.max(400, this.cfg.windowMs * 4),
        lastZ: state.lastZ,
      };
    }
    return out;
  }
}

/**
 * Build a 6x6 probe vector combining the camera distortion map, movement features, and active cluster signature.
 */
export function buildReturnProbeVector(features, activeClusterBaseSig, cycleIndex = 0) {
  const {
    motionEnergy = 0,
    stillness = 1,
    headShiftX = 0,
    headShiftY = 0,
    luminanceDelta = 0,
    distortionGrid = null,
    accelDelta = 0,
    compassDelta = 0,
  } = features || {};

  const phaseOffset = cycleIndex * 0.73 + compassDelta * 0.05;
  const vec = new Array(GRID_CELLS);
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const idx = y * GRID_SIZE + x;
      const nx = (x / (GRID_SIZE - 1)) * 2 - 1;
      const ny = (y / (GRID_SIZE - 1)) * 2 - 1;

      const wave =
        Math.cos(Math.PI * (nx * (0.8 + headShiftX * 1.4) + ny * (0.8 + headShiftY * 1.4)) + phaseOffset) *
          (0.3 + motionEnergy * 0.55 + Math.min(0.3, accelDelta * 0.15)) +
        Math.sin(Math.PI * (nx * luminanceDelta * 2.0 - ny * stillness)) * 0.35;

      const dist = distortionGrid && Number.isFinite(distortionGrid[idx]) ? distortionGrid[idx] : 0;
      const base = activeClusterBaseSig ? activeClusterBaseSig[idx] : 0;
      vec[idx] = base * 0.52 + wave * 0.28 + dist * 0.20;
    }
  }
  return normalizeVector(vec);
}

/**
 * Compute capped personal weight multiplier with exponential time decay (half-life = 30 days by default).
 */
export function computeDecayedPersonalMultiplier(saveTimestamps, nowMs = Date.now(), cfg = WEIGHT_DEFAULTS) {
  if (!Array.isArray(saveTimestamps) || saveTimestamps.length === 0) return 1.0;
  const halfLifeMs = cfg.decayHalfLifeDays * 86_400_000;
  let effectiveSaves = 0;
  for (const ts of saveTimestamps) {
    const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
    if (Number.isNaN(ms)) continue;
    const ageMs = Math.max(0, nowMs - ms);
    const decay = halfLifeMs > 0 ? Math.pow(0.5, ageMs / halfLifeMs) : 1;
    effectiveSaves += decay;
  }
  return Number(Math.min(cfg.maxMultiplier, 1 + effectiveSaves * cfg.boostPerSave).toFixed(4));
}

/**
 * Classify return features against lexicon signatures using cosine distance / cosine similarity.
 * Applies capped decayed personal weighting and suppresses recently surfaced words.
 */
export function classifyReturnToWord({
  features,
  activeClusters,
  compiled = getCompiledLexicon(),
  personalSaveTimestamps = {}, // { [word]: string[] }
  recentWordIds = [],
  cycleIndex = 0,
  nowMs = Date.now(),
  source = "fallback", // "coincidence" | "fallback"
  signalStrength = 0.35,
  weightCfg = WEIGHT_DEFAULTS,
}) {
  const primaryCluster = activeClusters && activeClusters.length > 0
    ? activeClusters[0].cluster
    : compiled.clusters[0];
  const activeIds = new Set((activeClusters || []).map((c) => c.cluster.id));
  const recentSet = new Set(recentWordIds || []);

  const probe = buildReturnProbeVector(features, primaryCluster.baseSignature, cycleIndex);

  let best = null;
  let bestScore = -Infinity;

  for (const entry of compiled.entries) {
    if (recentSet.has(entry.id)) continue;

    const sim = cosineSimilarity(probe, entry.signature);
    const dist = 1 - sim;
    const positiveSim = sim + 1.0;

    const clusterBoost = entry.clusterId === primaryCluster.id
      ? 1.18
      : activeIds.has(entry.clusterId)
        ? 1.08
        : 1.0;

    const personalMult = computeDecayedPersonalMultiplier(
      personalSaveTimestamps[entry.word],
      nowMs,
      weightCfg
    );

    const score = positiveSim * clusterBoost * personalMult;
    if (score > bestScore) {
      bestScore = score;
      best = {
        entry,
        similarityScore: Number(sim.toFixed(4)),
        cosineDistance: Number(dist.toFixed(4)),
        personalMultiplier: personalMult,
        weightedScore: Number(score.toFixed(4)),
        source,
        signalStrength: Number(Math.max(0.25, Math.min(1, signalStrength)).toFixed(3)),
        distortionMap: features?.distortionGrid || new Array(GRID_CELLS).fill(0),
        probe,
      };
    }
  }

  return best;
}

/**
 * Deterministic 2D projection of a 36-cell phase signature for the Constellation view.
 */
export function projectSignature2D(sig) {
  let x = 0;
  let y = 0;
  for (let i = 0; i < sig.length; i++) {
    const angle = (i / sig.length) * Math.PI * 2;
    x += sig[i] * Math.cos(angle);
    y += sig[i] * Math.sin(angle * 2);
  }
  return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
}

/**
 * Personal lexicon store: saved words (with timestamps for decay) + strong-return counter for "frequented" violet markers.
 */
export class PersonalLexiconStore {
  constructor(storage = null) {
    this.storage = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    this._memory = { saved: [], strongReturns: {} };
  }

  load() {
    if (!this.storage) {
      return {
        saved: [...this._memory.saved],
        strongReturns: { ...this._memory.strongReturns },
      };
    }
    try {
      const raw = this.storage.getItem(PERSONAL_STORAGE_KEY);
      if (!raw) return { saved: [], strongReturns: {} };
      const parsed = JSON.parse(raw);
      return {
        saved: Array.isArray(parsed?.saved) ? parsed.saved : [],
        strongReturns: parsed?.strongReturns && typeof parsed.strongReturns === "object"
          ? parsed.strongReturns
          : {},
      };
    } catch {
      return { saved: [], strongReturns: {} };
    }
  }

  saveWord({ word, clusterId, clusterName, theme, question, entityTarget, lunarPhase, similarityScore, source, timestamp = new Date().toISOString() }) {
    const data = this.load();
    const w = String(word).toLowerCase();
    const record = {
      id: `pw-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`,
      word: w,
      clusterId,
      clusterName,
      theme,
      question: String(question || "").trim(),
      entityTarget: String(entityTarget || "").trim(),
      lunarPhase,
      similarityScore,
      source: source || "fallback",
      timestamp,
    };
    data.saved.unshift(record);
    this._persist(data);
    return record;
  }

  recordStrongReturn(word, similarityScore, cfg = WEIGHT_DEFAULTS) {
    if (similarityScore < cfg.frequentedMinSimilarity) return false;
    const data = this.load();
    const w = String(word).toLowerCase();
    data.strongReturns[w] = (data.strongReturns[w] || 0) + 1;
    this._persist(data);
    return data.strongReturns[w] >= cfg.frequentedMinReturns;
  }

  isFrequented(word, cfg = WEIGHT_DEFAULTS) {
    const data = this.load();
    const w = String(word).toLowerCase();
    const strongCount = data.strongReturns[w] || 0;
    const saveCount = data.saved.filter((s) => s.word === w).length;
    return strongCount >= cfg.frequentedMinReturns || saveCount >= cfg.frequentedMinReturns;
  }

  getSaveTimestampsMap() {
    const map = {};
    for (const item of this.load().saved) {
      if (!map[item.word]) map[item.word] = [];
      map[item.word].push(item.timestamp);
    }
    return map;
  }

  reset() {
    this._persist({ saved: [], strongReturns: {} });
  }

  _persist(data) {
    this._memory = data;
    if (this.storage) {
      this.storage.setItem(PERSONAL_STORAGE_KEY, JSON.stringify(data));
    }
  }
}
