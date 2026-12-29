// Pure Mirror-Gate attention state machine, frame-motion analysis, and 12-minute session timeline.
// Note: iOS Safari lacks a native eye-gaze API. This module uses a stillness + presence proxy
// (plus manual hold/tap fallback) and is explicitly labeled as an attention proxy.

export const MIRROR_DEFAULTS = {
  baselineDelayMs: 300,
  lockedDelayMs: 1000,
  breakDelayMs: 0,
  lockDurationMs: 5000,
  stillnessThreshold: 14, // Mean abs grayscale diff (0-255) below which user is considered still
  breakGraceMs: 650, // Brief grace before breaking lock to avoid single-frame camera noise
  recoveryToBaselineMs: 1400, // After snapping to 0ms on break, ease back to 300ms baseline
  totalDurationSec: 720, // 12 minutes
  descentEndSec: 300, // 0-5 min: 200Hz -> 90Hz
  thresholdHoldEndSec: 360, // 5-6 min: 90Hz hold after 440Hz threshold chime
  // 6-12 min (360s): 6-minute return ramp 90Hz -> 200Hz
  startFreqHz: 200,
  deepFreqHz: 90,
  chimeFreqHz: 440,
  breathCycleSec: 12, // 5s inhale, 1s hold, 6s exhale (well under 1 Hz, no flicker)
};

export function createAttentionState() {
  return {
    mode: "baseline", // "baseline" | "acquiring" | "locked" | "snapped"
    holdMs: 0,
    unsteadyMs: 0,
    snappedMs: 0,
    sigilOpacity: 0.14,
    targetDelayMs: MIRROR_DEFAULTS.baselineDelayMs,
    ghostEnabled: false,
    justLocked: false,
    justBroke: false,
  };
}

/**
 * Step the attention state machine.
 * @param {object} prev Previous state
 * @param {object} input { dtMs, isAttentive, manualHold }
 * @param {object} cfg Optional config overrides
 */
export function stepAttentionState(prev, { dtMs, isAttentive, manualHold = false }, cfg = MIRROR_DEFAULTS) {
  const dt = Math.max(0, Math.min(dtMs, 500));
  const engaged = Boolean(manualHold || isAttentive);
  const next = {
    ...prev,
    justLocked: false,
    justBroke: false,
  };

  if (prev.mode === "snapped") {
    next.snappedMs = prev.snappedMs + dt;
    next.targetDelayMs = cfg.breakDelayMs;
    next.ghostEnabled = false;
    next.sigilOpacity = 0.08;
    if (next.snappedMs >= cfg.recoveryToBaselineMs) {
      next.mode = "baseline";
      next.snappedMs = 0;
      next.holdMs = 0;
      next.unsteadyMs = 0;
      next.targetDelayMs = cfg.baselineDelayMs;
      next.sigilOpacity = 0.14;
    }
    return next;
  }

  if (engaged) {
    next.unsteadyMs = 0;
    if (prev.mode === "locked") {
      next.mode = "locked";
      next.holdMs = cfg.lockDurationMs;
      next.targetDelayMs = cfg.lockedDelayMs;
      next.ghostEnabled = true;
      next.sigilOpacity = 0.92;
    } else {
      next.holdMs = Math.min(cfg.lockDurationMs, prev.holdMs + dt);
      const progress = next.holdMs / cfg.lockDurationMs;
      if (next.holdMs >= cfg.lockDurationMs) {
        next.mode = "locked";
        next.targetDelayMs = cfg.lockedDelayMs;
        next.ghostEnabled = true;
        next.sigilOpacity = 0.92;
        next.justLocked = true;
      } else {
        next.mode = "acquiring";
        next.targetDelayMs = cfg.baselineDelayMs;
        next.ghostEnabled = false;
        next.sigilOpacity = Number((0.14 + progress * 0.72).toFixed(3));
      }
    }
    return next;
  }

  // Not engaged
  if (prev.mode === "locked") {
    next.unsteadyMs = prev.unsteadyMs + dt;
    if (next.unsteadyMs >= cfg.breakGraceMs) {
      next.mode = "snapped";
      next.holdMs = 0;
      next.unsteadyMs = 0;
      next.snappedMs = 0;
      next.targetDelayMs = cfg.breakDelayMs;
      next.ghostEnabled = false;
      next.sigilOpacity = 0.08;
      next.justBroke = true;
    }
    return next;
  }

  // Baseline or acquiring, lost steadiness
  next.mode = "baseline";
  next.holdMs = Math.max(0, prev.holdMs - dt * 2.5);
  next.unsteadyMs = 0;
  next.targetDelayMs = cfg.baselineDelayMs;
  next.ghostEnabled = false;
  next.sigilOpacity = Number((0.14 + (next.holdMs / cfg.lockDurationMs) * 0.4).toFixed(3));
  return next;
}

/**
 * Compute grayscale motion & approximate motion-centroid offset between two RGBA/grayscale frames.
 * Used both for stillness proxy (central region) and motion-extrapolated ghost vector.
 */
export function analyzeFrameMotion(prevGray, currGray, width, height) {
  if (!prevGray || !currGray || prevGray.length !== currGray.length || width <= 0 || height <= 0) {
    return { meanDiff: 0, centerDiff: 0, dx: 0, dy: 0, hasPresence: false };
  }

  const x0 = Math.floor(width * 0.25);
  const x1 = Math.floor(width * 0.75);
  const y0 = Math.floor(height * 0.15);
  const y1 = Math.floor(height * 0.85);

  let totalDiff = 0;
  let centerDiffSum = 0;
  let centerCount = 0;
  let centerBrightnessSum = 0;

  let prevCx = 0, prevCy = 0, prevMass = 0;
  let currCx = 0, currCy = 0, currMass = 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const p = prevGray[idx];
      const c = currGray[idx];
      const d = Math.abs(c - p);
      totalDiff += d;

      if (x >= x0 && x < x1 && y >= y0 && y < y1) {
        centerDiffSum += d;
        centerCount++;
        centerBrightnessSum += c;
      }

      if (d > 10) {
        prevCx += x * p;
        prevCy += y * p;
        prevMass += p;
        currCx += x * c;
        currCy += y * c;
        currMass += c;
      }
    }
  }

  const meanDiff = totalDiff / currGray.length;
  const centerDiff = centerCount > 0 ? centerDiffSum / centerCount : meanDiff;
  const avgCenterLuma = centerCount > 0 ? centerBrightnessSum / centerCount : 0;

  let dx = 0;
  let dy = 0;
  if (prevMass > 0 && currMass > 0) {
    dx = currCx / currMass - prevCx / prevMass;
    dy = currCy / currMass - prevCy / prevMass;
  }

  // Basic presence check: camera isn't completely covered/pitch black (avg luma > 6)
  const hasPresence = avgCenterLuma > 6;

  return {
    meanDiff: Number(meanDiff.toFixed(2)),
    centerDiff: Number(centerDiff.toFixed(2)),
    dx: Number(dx.toFixed(2)),
    dy: Number(dy.toFixed(2)),
    hasPresence,
  };
}

/**
 * Evaluate the ~12-minute Mirror-Gate audio/visual timeline at elapsedSec.
 */
export function evaluateMirrorTimeline(elapsedSec, cfg = MIRROR_DEFAULTS) {
  const t = Math.max(0, elapsedSec);
  if (t >= cfg.totalDurationSec) {
    return {
      phase: "complete",
      phaseLabel: "Session Complete",
      droneHz: cfg.startFreqHz,
      gainScale: 0,
      chimeWindow: false,
      progress: 1,
      remainingSec: 0,
    };
  }

  const remainingSec = Math.max(0, cfg.totalDurationSec - t);
  const progress = t / cfg.totalDurationSec;

  if (t < cfg.descentEndSec) {
    const frac = t / cfg.descentEndSec;
    const droneHz = cfg.startFreqHz + (cfg.deepFreqHz - cfg.startFreqHz) * frac;
    return {
      phase: "descent",
      phaseLabel: "Phase 1 — Descent",
      droneHz: Number(droneHz.toFixed(2)),
      gainScale: Math.min(1, t / 8), // gentle 8s fade-in
      chimeWindow: false,
      progress: Number(progress.toFixed(4)),
      remainingSec,
    };
  }

  if (t < cfg.thresholdHoldEndSec) {
    return {
      phase: "threshold",
      phaseLabel: "Phase 2 — Threshold",
      droneHz: cfg.deepFreqHz,
      gainScale: 1,
      chimeWindow: t >= cfg.descentEndSec && t < cfg.descentEndSec + 1.5,
      progress: Number(progress.toFixed(4)),
      remainingSec,
    };
  }

  // Phase 3: 6-minute return ramp (360s -> 720s)
  const returnDuration = cfg.totalDurationSec - cfg.thresholdHoldEndSec;
  const frac = (t - cfg.thresholdHoldEndSec) / returnDuration;
  const droneHz = cfg.deepFreqHz + (cfg.startFreqHz - cfg.deepFreqHz) * frac;
  const fadeOut = remainingSec < 15 ? remainingSec / 15 : 1;
  return {
    phase: "return",
    phaseLabel: "Phase 3 — Return Ramp",
    droneHz: Number(droneHz.toFixed(2)),
    gainScale: Number(Math.max(0, fadeOut).toFixed(3)),
    chimeWindow: false,
    progress: Number(progress.toFixed(4)),
    remainingSec,
  };
}

/**
 * Slow breathing guide (12s cycle: 5s inhale, 1s hold, 6s exhale).
 * Also provides a very slow, low-contrast sigil pulse (< 0.1 Hz, zero flicker).
 */
export function evaluateBreathGuide(elapsedSec, cycleSec = MIRROR_DEFAULTS.breathCycleSec) {
  const pos = ((elapsedSec % cycleSec) + cycleSec) % cycleSec;
  const inhaleEnd = cycleSec * (5 / 12);
  const holdEnd = cycleSec * (6 / 12);

  let cue;
  let expansion;
  if (pos < inhaleEnd) {
    cue = "Inhale slowly";
    expansion = 0.5 - 0.5 * Math.cos(Math.PI * (pos / inhaleEnd));
  } else if (pos < holdEnd) {
    cue = "Hold";
    expansion = 1;
  } else {
    cue = "Exhale slowly";
    const exFrac = (pos - holdEnd) / (cycleSec - holdEnd);
    expansion = 0.5 + 0.5 * Math.cos(Math.PI * exFrac);
  }

  // Ultra-slow gentle glow wave (~0.083 Hz, well under 1 Hz)
  const gentlePulse = 0.85 + 0.15 * expansion;
  return {
    cue,
    expansion: Number(expansion.toFixed(3)),
    gentlePulse: Number(gentlePulse.toFixed(3)),
  };
}
