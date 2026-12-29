// Pure Signal Carrier formant definitions, room floor calibration, and narrow-band anomaly detector.
// Strictly audible range (no infrasound; iPhone speakers cannot reproduce < 20 Hz).

// Average adult vocal tract formant frequencies (F1-F4 in Hz) — all comfortably audible.
export const VOWEL_FORMANTS = [
  { name: "ah", f: [730, 1090, 2440, 3200] },
  { name: "oh", f: [570, 840, 2410, 3150] },
  { name: "oo", f: [300, 870, 2240, 3050] },
  { name: "eh", f: [530, 1840, 2480, 3300] },
  { name: "ee", f: [270, 2290, 3010, 3450] },
];

export const ANOMALY_DEFAULTS = {
  minFreqHz: 260,
  maxFreqHz: 3400,
  carrierExclusionHz: 110, // Ignore peaks within ±110 Hz of active carrier formants
  minClusterPeaks: 2, // Require at least 2 distinct narrow-band peaks (voice-like cluster)
  minPeakSpacingHz: 140, // Peaks must be separated to count as distinct formants
  sensitivity: 0.55, // 0.0 (strict) to 1.0 (sensitive)
  cooldownMs: 4500,
  morphPeriodSec: 28, // Full cycle through vowels
};

/**
 * Smoothly interpolate F1-F4 formants across the vowel table at time tSec.
 */
export function getMorphingFormants(tSec, periodSec = ANOMALY_DEFAULTS.morphPeriodSec) {
  const n = VOWEL_FORMANTS.length;
  const pos = (((tSec % periodSec) + periodSec) % periodSec) / periodSec * n;
  const i0 = Math.floor(pos) % n;
  const i1 = (i0 + 1) % n;
  const frac = pos - Math.floor(pos);
  // Smoothstep interpolation
  const s = frac * frac * (3 - 2 * frac);

  const a = VOWEL_FORMANTS[i0].f;
  const b = VOWEL_FORMANTS[i1].f;
  const formants = a.map((fa, k) => Math.round(fa + (b[k] - fa) * s));
  return {
    formants,
    fromVowel: VOWEL_FORMANTS[i0].name,
    toVowel: VOWEL_FORMANTS[i1].name,
    blend: Number(s.toFixed(3)),
  };
}

/**
 * Estimate room ambient noise floor (dB) from a list of FFT dB frames,
 * and suggest a linear carrier gain to sit near/below the ambient floor.
 */
export function computeRoomCalibration(dbFrames, targetOffsetDb = -3) {
  if (!Array.isArray(dbFrames) || dbFrames.length === 0) {
    return { floorDb: -75, targetDb: -78, suggestedGain: 0.14 };
  }
  const frameMeans = [];
  for (const frame of dbFrames) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i];
      if (Number.isFinite(v) && v > -140) {
        sum += v;
        count++;
      }
    }
    if (count > 0) frameMeans.push(sum / count);
  }
  if (frameMeans.length === 0) {
    return { floorDb: -75, targetDb: -78, suggestedGain: 0.14 };
  }
  frameMeans.sort((a, b) => a - b);
  const medianFloorDb = frameMeans[Math.floor(frameMeans.length / 2)];
  const targetDb = medianFloorDb + targetOffsetDb;

  // Map typical room floor (-85 dB quiet to -40 dB noisy) to gentle Web Audio gain (0.06 to 0.42)
  const normalized = Math.max(0, Math.min(1, (targetDb + 88) / 48));
  const suggestedGain = Number((0.06 + normalized * 0.36).toFixed(3));

  return {
    floorDb: Number(medianFloorDb.toFixed(1)),
    targetDb: Number(targetDb.toFixed(1)),
    suggestedGain,
  };
}

/**
 * Detect unexplained narrow-band voice-like peak clusters in an FFT dB magnitude array.
 * Returns null if no anomaly or still within cooldown; otherwise returns anomaly details.
 */
export function detectSpectralAnomaly({
  magnitudesDb,
  sampleRate,
  fftSize,
  carrierFormants,
  roomFloorDb = -75,
  nowMs = Date.now(),
  lastFlagMs = -Infinity,
  config = {},
}) {
  const cfg = { ...ANOMALY_DEFAULTS, ...config };
  if (nowMs - lastFlagMs < cfg.cooldownMs) {
    return null;
  }
  if (!magnitudesDb || magnitudesDb.length < 16 || !sampleRate || !fftSize) {
    return null;
  }

  const binHz = sampleRate / fftSize;
  const minBin = Math.max(3, Math.floor(cfg.minFreqHz / binHz));
  const maxBin = Math.min(magnitudesDb.length - 4, Math.ceil(cfg.maxFreqHz / binHz));
  if (maxBin <= minBin) return null;

  // Sensitivity maps prominence threshold: strict (0) -> 18 dB, sensitive (1) -> 8 dB
  const sens = Math.max(0, Math.min(1, cfg.sensitivity));
  const minProminenceDb = 18 - sens * 10;
  const minAbsoluteDb = Math.max(-78, roomFloorDb + (12 - sens * 6));

  const candidates = [];
  for (let b = minBin; b <= maxBin; b++) {
    const val = magnitudesDb[b];
    if (!Number.isFinite(val) || val < minAbsoluteDb) continue;
    // Must be a local maximum
    if (val <= magnitudesDb[b - 1] || val < magnitudesDb[b + 1]) continue;

    // Local background average excluding immediate ±1 neighbors (narrow-band check)
    let bgSum = 0;
    let bgCount = 0;
    for (let k = -5; k <= 5; k++) {
      if (Math.abs(k) <= 1) continue;
      const idx = b + k;
      if (idx >= 0 && idx < magnitudesDb.length && Number.isFinite(magnitudesDb[idx])) {
        bgSum += magnitudesDb[idx];
        bgCount++;
      }
    }
    const localBg = bgCount > 0 ? bgSum / bgCount : roomFloorDb;
    const prominence = val - localBg;
    if (prominence < minProminenceDb) continue;

    const freqHz = Math.round(b * binHz);
    // Exclude peaks near the active carrier formants
    const nearCarrier = (carrierFormants || []).some(
      (cf) => Math.abs(freqHz - cf) <= cfg.carrierExclusionHz
    );
    if (nearCarrier) continue;

    candidates.push({
      bin: b,
      freqHz,
      db: Number(val.toFixed(1)),
      prominenceDb: Number(prominence.toFixed(1)),
    });
  }

  if (candidates.length < cfg.minClusterPeaks) return null;

  // Select strongest well-spaced peaks
  candidates.sort((a, b) => b.prominenceDb - a.prominenceDb);
  const selected = [];
  for (const c of candidates) {
    if (selected.every((s) => Math.abs(s.freqHz - c.freqHz) >= cfg.minPeakSpacingHz)) {
      selected.push(c);
    }
    if (selected.length >= 4) break;
  }

  if (selected.length < cfg.minClusterPeaks) return null;

  selected.sort((a, b) => a.freqHz - b.freqHz);
  return {
    timestamp: new Date(nowMs).toISOString(),
    frequencies: selected.map((s) => s.freqHz),
    peaks: selected,
    maxProminenceDb: Math.max(...selected.map((s) => s.prominenceDb)),
    carrierFormants: [...(carrierFormants || [])],
  };
}
