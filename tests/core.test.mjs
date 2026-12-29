import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { computeLunarPhase } from "../js/lunar.js";
import {
  MIRROR_DEFAULTS,
  createAttentionState,
  stepAttentionState,
  analyzeFrameMotion,
  evaluateMirrorTimeline,
  evaluateBreathGuide,
} from "../js/attention.js";
import {
  getMorphingFormants,
  computeRoomCalibration,
  detectSpectralAnomaly,
} from "../js/anomaly.js";
import {
  createSession,
  appendSessionEvent,
  closeSession,
  filterSessions,
  exportSessionsJson,
  parseImportedSessionsJson,
  SessionStore,
} from "../js/sessions.js";
import {
  buildSignedLogBundle,
  verifySignedLogBundle,
} from "../js/crypto-log.js";
import {
  getCompiledLexicon,
  resolveSignatureCollision,
  signatureKey,
  cosineSimilarity,
  mapQuestionToClusters,
  extractCameraFeatures,
  MultiChannelCoincidenceDetector,
  classifyReturnToWord,
  computeDecayedPersonalMultiplier,
  PersonalLexiconStore,
} from "../js/lexicon-engine.js";

test("lunar phase: known new moon and full moon dates", () => {
  const nm = computeLunarPhase("2000-01-06T18:14:00Z");
  assert.equal(nm.phaseName, "New Moon");
  assert.ok(nm.illumination < 0.02);

  const fm = computeLunarPhase("2000-01-21T12:36:00Z");
  assert.equal(fm.phaseName, "Full Moon");
  assert.ok(fm.illumination > 0.98);
});

test("attention state machine: 300ms baseline -> 5s lock -> 1000ms -> break snaps to 0ms", () => {
  let st = createAttentionState();
  assert.equal(st.targetDelayMs, 300);

  // Hold steady for 5 seconds in 500ms steps
  for (let i = 0; i < 10; i++) {
    st = stepAttentionState(st, { dtMs: 500, isAttentive: true });
  }
  assert.equal(st.mode, "locked");
  assert.equal(st.targetDelayMs, 1000);
  assert.equal(st.ghostEnabled, true);
  assert.equal(st.justLocked, true);

  // Break attention past grace window -> snaps to 0ms
  st = stepAttentionState(st, { dtMs: 400, isAttentive: false });
  assert.equal(st.mode, "locked"); // still in grace
  st = stepAttentionState(st, { dtMs: 400, isAttentive: false });
  assert.equal(st.mode, "snapped");
  assert.equal(st.targetDelayMs, 0);
  assert.equal(st.ghostEnabled, false);
  assert.equal(st.justBroke, true);

  // Manual hold fallback locks without camera attentiveness
  let m = createAttentionState();
  for (let i = 0; i < 10; i++) {
    m = stepAttentionState(m, { dtMs: 500, isAttentive: false, manualHold: true });
  }
  assert.equal(m.mode, "locked");
});

test("mirror timeline & breath guide: 12-min phases and frequencies", () => {
  const start = evaluateMirrorTimeline(0);
  assert.equal(start.phase, "descent");
  assert.equal(start.droneHz, 200);

  const thresh = evaluateMirrorTimeline(300);
  assert.equal(thresh.phase, "threshold");
  assert.equal(thresh.droneHz, 90);
  assert.equal(thresh.chimeWindow, true);

  const midReturn = evaluateMirrorTimeline(540);
  assert.equal(midReturn.phase, "return");
  assert.ok(midReturn.droneHz > 140 && midReturn.droneHz < 150);

  const done = evaluateMirrorTimeline(720);
  assert.equal(done.phase, "complete");

  const b = evaluateBreathGuide(2.5);
  assert.equal(b.cue, "Inhale slowly");
  assert.ok(b.gentlePulse >= 0.85 && b.gentlePulse <= 1.0);
});

test("frame motion analysis detects shift and stillness", () => {
  const w = 20, h = 20;
  const f1 = new Uint8Array(w * h).fill(80);
  const f2 = new Uint8Array(w * h).fill(80);
  const still = analyzeFrameMotion(f1, f2, w, h);
  assert.equal(still.meanDiff, 0);
  assert.equal(still.hasPresence, true);

  f2.fill(140);
  const moved = analyzeFrameMotion(f1, f2, w, h);
  assert.equal(moved.meanDiff, 60);
});

test("signal carrier: audible formants only, room calibration, anomaly detection & cooldown", () => {
  for (let t = 0; t < 30; t += 3) {
    const m = getMorphingFormants(t);
    assert.equal(m.formants.length, 4);
    for (const f of m.formants) {
      assert.ok(f >= 250 && f <= 3600, `Formant ${f} Hz must stay in audible range`);
    }
  }

  const cal = computeRoomCalibration([new Float32Array(64).fill(-70), new Float32Array(64).fill(-68)], -3);
  assert.ok(cal.floorDb <= -68 && cal.floorDb >= -70);
  assert.ok(cal.suggestedGain > 0 && cal.suggestedGain < 0.5);

  // Build synthetic FFT spectrum (sampleRate 48000, fftSize 2048 -> binHz = 23.4375)
  const sampleRate = 48000;
  const fftSize = 2048;
  const binHz = sampleRate / fftSize;
  const mags = new Float32Array(fftSize / 2).fill(-75);
  const carrier = [730, 1090, 2440, 3200];

  // Inject peaks ONLY at carrier formants -> must NOT trigger anomaly
  for (const cf of carrier) {
    mags[Math.round(cf / binHz)] = -35;
  }
  const ignored = detectSpectralAnomaly({
    magnitudesDb: mags,
    sampleRate,
    fftSize,
    carrierFormants: carrier,
    roomFloorDb: -75,
    nowMs: 10000,
    lastFlagMs: 0,
  });
  assert.equal(ignored, null);

  // Inject 2 unexplained narrow-band peaks at 500 Hz and 1650 Hz -> MUST trigger
  mags[Math.round(500 / binHz)] = -38;
  mags[Math.round(1650 / binHz)] = -40;
  const flagged = detectSpectralAnomaly({
    magnitudesDb: mags,
    sampleRate,
    fftSize,
    carrierFormants: carrier,
    roomFloorDb: -75,
    nowMs: 10000,
    lastFlagMs: 0,
  });
  assert.ok(flagged !== null);
  assert.equal(flagged.frequencies.length, 2);

  // Cooldown suppresses immediate repeat
  const cooled = detectSpectralAnomaly({
    magnitudesDb: mags,
    sampleRate,
    fftSize,
    carrierFormants: carrier,
    roomFloorDb: -75,
    nowMs: 11000,
    lastFlagMs: 10000,
  });
  assert.equal(cooled, null);
});

test("shared sessions: all 3 tools, filtering, export/import, and SHA-256 hash chain + HMAC", async () => {
  const store = new SessionStore();
  let s1 = createSession({ tool: "mirror-gate", entityTarget: "Alpha", notes: "Dim room" });
  s1 = appendSessionEvent(s1, { type: "attention_lock", summary: "Locked" });
  s1 = closeSession(s1);
  const s2 = closeSession(createSession({ tool: "living-lexicon", entityTarget: "Beta", notes: "Test" }));
  const s3 = closeSession(createSession({ tool: "signal-carrier", entityTarget: "Alpha" }));

  store.upsert(s1);
  store.upsert(s2);
  store.upsert(s3);

  assert.equal(filterSessions(store.loadAll(), { target: "Alpha" }).length, 2);
  assert.equal(filterSessions(store.loadAll(), { tool: "living-lexicon" }).length, 1);

  const exported = exportSessionsJson(store.loadAll());
  const parsed = parseImportedSessionsJson(exported);
  assert.equal(parsed.length, 3);

  // Tamper-evident hash chain + PBKDF2-HMAC-SHA256
  const bundle = await buildSignedLogBundle(store.loadAll(), "secret-ritual-pass");
  const ok = await verifySignedLogBundle(bundle, "secret-ritual-pass");
  assert.equal(ok.valid, true);
  assert.equal(ok.hmacValid, true);

  const badPass = await verifySignedLogBundle(bundle, "wrong-pass");
  assert.equal(badPass.valid, false);
  assert.equal(badPass.hmacValid, false);

  // Tamper with a session note -> hash chain catches it
  const tampered = structuredClone(bundle);
  tampered.entries[0].session.notes = "EDITED";
  const caught = await verifySignedLogBundle(tampered, "secret-ritual-pass");
  assert.equal(caught.valid, false);
  assert.match(caught.reason, /Hash mismatch|tampering/i);
});

test("living lexicon: unique signatures, collision resolution, cluster coherence, cosine mapping, coincidence, decay & frequented", () => {
  const compiled = getCompiledLexicon();
  assert.ok(compiled.entries.length >= 2000, `Expected >= 2000 real words, got ${compiled.entries.length}`);
  assert.equal(compiled.uniqueSignatureCount, compiled.entries.length);

  // Verify precomputed data/lexicon.json matches compiled count
  const jsonDisk = JSON.parse(fs.readFileSync(new URL("../data/lexicon.json", import.meta.url), "utf8"));
  assert.equal(jsonDisk.wordCount, compiled.entries.length);
  assert.equal(jsonDisk.uniqueSignatureCount, compiled.entries.length);

  // Test deterministic collision resolution directly by pre-seeding seenKeys with nonce=0 key
  const sampleCluster = compiled.clusters[0];
  const sampleEntry = compiled.entries[0];
  const forcedSeen = new Set([signatureKey(sampleEntry.signature)]);
  const resolved = resolveSignatureCollision(forcedSeen, sampleCluster.baseSignature, sampleCluster.id, sampleEntry.word, 0);
  assert.equal(resolved.collisionNonce, 1);
  assert.notEqual(signatureKey(resolved.signature), signatureKey(sampleEntry.signature));

  // Cluster coherence: average intra-cluster similarity > inter-cluster similarity
  const c0Words = compiled.entries.filter((e) => e.clusterId === compiled.clusters[0].id).slice(0, 15);
  const c1Words = compiled.entries.filter((e) => e.clusterId === compiled.clusters[1].id).slice(0, 15);
  let intra = 0, inter = 0;
  for (let i = 0; i < 15; i++) {
    intra += cosineSimilarity(c0Words[i].signature, compiled.clusters[0].baseSignature);
    inter += cosineSimilarity(c1Words[i].signature, compiled.clusters[0].baseSignature);
  }
  assert.ok(intra / 15 > inter / 15 + 0.35, "Intra-cluster similarity must strongly exceed inter-cluster similarity");

  // Cosine question-to-cluster mapping
  const qRes = mapQuestionToClusters("What lies beyond the bone crypt and skull ossuary?", compiled, 3);
  assert.equal(qRes[0].cluster.id, "necro-ossuary");
  assert.ok(qRes[0].similarity > 0);

  // Multi-channel coincidence detector: 3 of 4 within 50ms triggers
  const det = new MultiChannelCoincidenceDetector({ requiredChannels: 3, windowMs: 50, zThreshold: 2.0 });
  for (let i = 0; i < 10; i++) {
    det.push("cameraMotion", 0.05 + (i % 2) * 0.005, i * 100);
    det.push("cameraLuminance", 0.02 + (i % 2) * 0.003, i * 100);
    det.push("deviceMotion", 0.04 + (i % 2) * 0.004, i * 100);
    det.push("compassDrift", 0.01 + (i % 2) * 0.002, i * 100);
  }
  const r1 = det.push("cameraMotion", 0.85, 2000);
  assert.equal(r1.deviated, true);
  assert.equal(r1.coincidence, null);
  const r2 = det.push("deviceMotion", 0.90, 2020);
  assert.equal(r2.coincidence, null);
  const r3 = det.push("compassDrift", 0.95, 2040);
  assert.ok(r3.coincidence !== null);
  assert.equal(r3.coincidence.count, 3);

  // Outside 50ms window does NOT trigger
  const rLate = det.push("cameraLuminance", 0.95, 2200);
  assert.equal(rLate.coincidence, null);

  // Capped decayed personal weighting
  const now = Date.UTC(2026, 11, 29);
  const freshMany = Array.from({ length: 20 }, () => new Date(now).toISOString());
  assert.equal(computeDecayedPersonalMultiplier(freshMany, now), 1.45); // Capped at 1.45x
  const oldOne = [new Date(now - 30 * 86_400_000).toISOString()];
  const multOld = computeDecayedPersonalMultiplier(oldOne, now);
  assert.ok(multOld > 1.05 && multOld < 1.07, `Expected ~1.06 after 1 half-life, got ${multOld}`);

  // Personal lexicon frequented marker + return classification
  const pStore = new PersonalLexiconStore();
  assert.equal(pStore.isFrequented("ossuary"), false);
  pStore.recordStrongReturn("ossuary", 0.65);
  pStore.recordStrongReturn("ossuary", 0.72);
  assert.equal(pStore.isFrequented("ossuary"), true);

  const camFeat = extractCameraFeatures(new Uint8Array(64).fill(50), new Uint8Array(64).fill(75), 8, 8, now);
  const surfaced = classifyReturnToWord({
    features: camFeat,
    activeClusters: qRes,
    compiled,
    personalSaveTimestamps: pStore.getSaveTimestampsMap(),
    recentWordIds: [],
    cycleIndex: 1,
    nowMs: now,
    source: "coincidence",
    signalStrength: 0.8,
  });
  assert.ok(surfaced && surfaced.entry.word.length > 0);
  assert.equal(surfaced.source, "coincidence");
});
