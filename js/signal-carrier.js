// Tool 2: Signal Carrier — vocal-formant ambient carrier + room spectrum & acoustic anomaly review.
// Audible range only (no infrasound). No claims of supernatural effect.
import {
  ANOMALY_DEFAULTS,
  getMorphingFormants,
  computeRoomCalibration,
  detectSpectralAnomaly,
} from "./anomaly.js";
import {
  createSession,
  appendSessionEvent,
  closeSession,
  saveAudioClip,
  loadAudioClip,
} from "./sessions.js";

export class SignalCarrierController {
  constructor({ store, getSharedMeta, onSessionsChanged }) {
    this.store = store;
    this.getSharedMeta = getSharedMeta;
    this.onSessionsChanged = onSessionsChanged;

    this.active = false;
    this.calibrating = false;
    this.session = null;
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.rafId = null;

    // Carrier audio nodes
    this.carrierMasterGain = null;
    this.formantFilters = [];
    this.noiseSrc = null;
    this.glottalOsc = null;

    // Room calibration & anomaly state
    this.roomFloorDb = -75;
    this.baseSuggestedGain = 0.14;
    this.offsetDb = -3;
    this.iosTrim = 1.0;
    this.sensitivity = ANOMALY_DEFAULTS.sensitivity;
    this.cooldownMs = ANOMALY_DEFAULTS.cooldownMs;
    this.lastFlagMs = -Infinity;
    this.lastAnomalyPeaks = [];
    this.currentFormants = [730, 1090, 2440, 3200];
    this.startTimeMs = 0;

    // Optional short local clip recording on anomaly
    this.recordClips = false;
    this.isRecordingClip = false;

    this._bindDom();
  }

  _bindDom() {
    this.canvas = document.getElementById("signal-spectrum");
    this.ctx = this.canvas.getContext("2d");
    this.startBtn = document.getElementById("signal-start-btn");
    this.calibrateBtn = document.getElementById("signal-calibrate-btn");
    this.stopBtn = document.getElementById("signal-stop-btn");
    this.offsetSlider = document.getElementById("signal-offset");
    this.offsetVal = document.getElementById("signal-offset-val");
    this.trimSlider = document.getElementById("signal-trim");
    this.trimVal = document.getElementById("signal-trim-val");
    this.sensSlider = document.getElementById("signal-sensitivity");
    this.sensVal = document.getElementById("signal-sensitivity-val");
    this.cooldownSlider = document.getElementById("signal-cooldown");
    this.cooldownVal = document.getElementById("signal-cooldown-val");
    this.recordClipsToggle = document.getElementById("signal-record-clips");

    this.statusEl = document.getElementById("signal-status");
    this.floorEl = document.getElementById("signal-floor");
    this.formantsEl = document.getElementById("signal-formants");
    this.micFlagsEl = document.getElementById("signal-mic-flags");
    this.anomalyListEl = document.getElementById("signal-anomaly-list");
    this.errorEl = document.getElementById("signal-error");

    this.startBtn.addEventListener("click", () => this.start());
    this.calibrateBtn.addEventListener("click", () => this.calibrateRoom());
    this.stopBtn.addEventListener("click", () => this.stop());

    this.offsetSlider.addEventListener("input", () => {
      this.offsetDb = Number(this.offsetSlider.value);
      this.offsetVal.textContent = `${this.offsetDb > 0 ? "+" : ""}${this.offsetDb} dB`;
      this._applyCarrierGain();
    });

    this.trimSlider.addEventListener("input", () => {
      this.iosTrim = Number(this.trimSlider.value);
      this.trimVal.textContent = `${Math.round(this.iosTrim * 100)}%`;
      this._applyCarrierGain();
    });

    this.sensSlider.addEventListener("input", () => {
      this.sensitivity = Number(this.sensSlider.value);
      this.sensVal.textContent = `${Math.round(this.sensitivity * 100)}%`;
    });

    this.cooldownSlider.addEventListener("input", () => {
      this.cooldownMs = Number(this.cooldownSlider.value) * 1000;
      this.cooldownVal.textContent = `${this.cooldownSlider.value}s`;
    });

    this.recordClipsToggle.addEventListener("change", () => {
      this.recordClips = this.recordClipsToggle.checked;
    });
  }

  _setError(msg) {
    this.errorEl.textContent = msg || "";
    this.errorEl.hidden = !msg;
  }

  _applyCarrierGain() {
    if (!this.carrierMasterGain || !this.audioCtx) return;
    // Scale suggested gain by user offsetDb and iOS playback trim
    const offsetScale = Math.pow(10, this.offsetDb / 20);
    const target = Math.max(0.02, Math.min(0.85, this.baseSuggestedGain * offsetScale * this.iosTrim));
    this.carrierMasterGain.gain.setTargetAtTime(target, this.audioCtx.currentTime, 0.15);
  }

  async _openMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Microphone access requires HTTPS in iOS Safari (or localhost).");
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });
    } catch {
      // Fallback if browser rejects explicit constraints
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }

    const track = this.stream.getAudioTracks()[0];
    if (track && track.getSettings) {
      const s = track.getSettings();
      const flags = [
        `EC:${s.echoCancellation === false ? "off" : String(s.echoCancellation ?? "auto")}`,
        `NS:${s.noiseSuppression === false ? "off" : String(s.noiseSuppression ?? "auto")}`,
        `AGC:${s.autoGainControl === false ? "off" : String(s.autoGainControl ?? "auto")}`,
      ];
      this.micFlagsEl.textContent = `Mic settings: ${flags.join(" · ")}`;
    }
  }

  _buildAudioGraph() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio API not supported.");
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume();
    }

    const ctx = this.audioCtx;

    // 1. Mic analyzer branch (not routed to speakers to prevent direct feedback loop)
    const micSource = ctx.createMediaStreamSource(this.stream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.72;
    micSource.connect(this.analyser);

    // 2. Breathy vocal-formant carrier synthesis (F1-F4, audible range only, no infrasound)
    const bufLen = ctx.sampleRate * 3;
    const noiseBuf = ctx.createBuffer(1, bufLen, ctx.sampleRate);
    const out = noiseBuf.getChannelData(0);
    // Pink-ish breath noise
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < bufLen; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.997 * b0 + white * 0.029;
      b1 = 0.985 * b1 + white * 0.032;
      b2 = 0.950 * b2 + white * 0.048;
      out[i] = (b0 + b1 + b2 + white * 0.18) * 0.55;
    }

    this.noiseSrc = ctx.createBufferSource();
    this.noiseSrc.buffer = noiseBuf;
    this.noiseSrc.loop = true;

    // Subtle vocal-cord-like source (115 Hz sawtooth heavily softened, well above infrasound)
    this.glottalOsc = ctx.createOscillator();
    this.glottalOsc.type = "sawtooth";
    this.glottalOsc.frequency.value = 115;
    const glottalGain = ctx.createGain();
    glottalGain.gain.value = 0.09;
    this.glottalOsc.connect(glottalGain);

    // Mix bus into 4 parallel formant bandpass filters
    const sourceBus = ctx.createGain();
    sourceBus.gain.value = 1.0;
    this.noiseSrc.connect(sourceBus);
    glottalGain.connect(sourceBus);

    // High-pass at 100 Hz to ensure strictly audible output for iPhone speaker (zero infrasound)
    const speakerHpf = ctx.createBiquadFilter();
    speakerHpf.type = "highpass";
    speakerHpf.frequency.value = 100;

    this.carrierMasterGain = ctx.createGain();
    this.carrierMasterGain.gain.value = 0.0001; // Muted during initial room calibration
    speakerHpf.connect(this.carrierMasterGain);
    this.carrierMasterGain.connect(ctx.destination);

    const formantGains = [1.0, 0.72, 0.42, 0.28];
    const formantQs = [7.5, 9.5, 11.0, 12.0];
    this.formantFilters = [];
    for (let i = 0; i < 4; i++) {
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = this.currentFormants[i];
      bp.Q.value = formantQs[i];
      const fg = ctx.createGain();
      fg.gain.value = formantGains[i];
      sourceBus.connect(bp);
      bp.connect(fg);
      fg.connect(speakerHpf);
      this.formantFilters.push(bp);
    }

    this.noiseSrc.start();
    this.glottalOsc.start();
  }

  async start() {
    if (this.active) return;
    this._setError("");
    try {
      await this._openMicrophone();
      this._buildAudioGraph();
    } catch (err) {
      this._setError(err.message || String(err));
      this.stop();
      return;
    }

    const meta = this.getSharedMeta();
    this.session = createSession({
      tool: "signal-carrier",
      entityTarget: meta.entityTarget,
      notes: meta.notes,
      metadata: {
        audibleOnly: true,
        infrasoundRemoved: true,
      },
    });
    this.session = appendSessionEvent(this.session, {
      type: "session_start",
      summary: "Signal Carrier started (calibrating room floor)",
    });
    this.store.upsert(this.session);
    this.onSessionsChanged();

    this.active = true;
    this.startTimeMs = performance.now();
    this.lastFlagMs = -Infinity;
    this.lastAnomalyPeaks = [];
    this.anomalyListEl.innerHTML = "";

    this.startBtn.hidden = true;
    this.calibrateBtn.hidden = false;
    this.stopBtn.hidden = false;

    this._loop(performance.now());
    await this.calibrateRoom();
  }

  async calibrateRoom() {
    if (!this.active || !this.analyser || this.calibrating) return;
    this.calibrating = true;
    this.statusEl.textContent = "Calibrating room noise floor (3s, carrier muted)…";
    if (this.carrierMasterGain && this.audioCtx) {
      this.carrierMasterGain.gain.setTargetAtTime(0.0001, this.audioCtx.currentTime, 0.05);
    }

    const frames = [];
    const buf = new Float32Array(this.analyser.frequencyBinCount);
    const sampleCount = 24;
    for (let i = 0; i < sampleCount; i++) {
      if (!this.active) {
        this.calibrating = false;
        return;
      }
      this.analyser.getFloatFrequencyData(buf);
      frames.push(Float32Array.from(buf));
      await new Promise((r) => setTimeout(r, 120));
    }

    const cal = computeRoomCalibration(frames, this.offsetDb);
    this.roomFloorDb = cal.floorDb;
    this.baseSuggestedGain = cal.suggestedGain;
    this.floorEl.textContent = `${cal.floorDb} dB`;
    this.calibrating = false;
    this._applyCarrierGain();
    this.statusEl.textContent = `Active — carrier tuned relative to ${cal.floorDb} dB room floor`;

    if (this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "calibration",
        summary: `Room floor calibrated at ${cal.floorDb} dB (suggested gain ${cal.suggestedGain})`,
        data: cal,
      });
      this.store.upsert(this.session);
      this.onSessionsChanged();
    }
  }

  stop() {
    const wasActive = this.active;
    this.active = false;
    this.calibrating = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;

    try {
      if (this.noiseSrc) this.noiseSrc.stop();
      if (this.glottalOsc) this.glottalOsc.stop();
      if (this.audioCtx) this.audioCtx.close();
    } catch {
      // ignore
    }
    this.audioCtx = null;
    this.analyser = null;
    this.carrierMasterGain = null;
    this.formantFilters = [];

    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }

    if (wasActive && this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "session_end",
        summary: "Signal Carrier stopped",
      });
      this.session = closeSession(this.session);
      this.store.upsert(this.session);
      this.onSessionsChanged();
      this.session = null;
    }

    this.startBtn.hidden = false;
    this.calibrateBtn.hidden = true;
    this.stopBtn.hidden = true;
    this.statusEl.textContent = "Standby — tap Start to unlock audio & calibrate room.";
  }

  _captureAnomalyClip(clipId) {
    if (!this.recordClips || !this.stream || this.isRecordingClip || typeof MediaRecorder === "undefined") {
      return;
    }
    const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || "";
    try {
      this.isRecordingClip = true;
      const rec = mimeType ? new MediaRecorder(this.stream, { mimeType }) : new MediaRecorder(this.stream);
      const chunks = [];
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      rec.onstop = async () => {
        this.isRecordingClip = false;
        if (chunks.length > 0) {
          const blob = new Blob(chunks, { type: mimeType || "audio/webm" });
          try {
            await saveAudioClip(clipId, blob, blob.type);
            const btn = this.anomalyListEl.querySelector(`[data-clip-id="${clipId}"]`);
            if (btn) {
              btn.disabled = false;
              btn.textContent = "Play 4s clip";
            }
          } catch {
            // ignore IndexedDB error
          }
        }
      };
      rec.start();
      setTimeout(() => {
        if (rec.state !== "inactive") rec.stop();
      }, 4000);
    } catch {
      this.isRecordingClip = false;
    }
  }

  _appendAnomalyUi(anomaly, clipId) {
    const li = document.createElement("li");
    li.className = "anomaly-item";
    const timeStr = new Date(anomaly.timestamp).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const freqs = anomaly.frequencies.map((f) => `${f} Hz`).join(", ");
    li.innerHTML = `
      <div>
        <strong>${timeStr}</strong> · <span class="mono">${freqs}</span>
        <div class="muted small">Acoustic anomaly for review (+${anomaly.maxProminenceDb} dB local prominence)</div>
      </div>
    `;
    if (clipId) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-secondary small-btn";
      btn.dataset.clipId = clipId;
      btn.disabled = true;
      btn.textContent = "Saving clip…";
      btn.addEventListener("click", async () => {
        const rec = await loadAudioClip(clipId);
        if (!rec || !rec.blob) return;
        const url = URL.createObjectURL(rec.blob);
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        audio.play().catch(() => {});
      });
      li.appendChild(btn);
    }
    this.anomalyListEl.prepend(li);
  }

  _drawSpectrum(freqData, sampleRate, fftSize) {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.fillStyle = "#08080b";
    ctx.fillRect(0, 0, w, h);

    const maxDisplayHz = 4000;
    const binHz = sampleRate / fftSize;
    const maxBin = Math.min(freqData.length - 1, Math.ceil(maxDisplayHz / binHz));

    // Grid & room floor line
    const dbToY = (db) => {
      const norm = Math.max(0, Math.min(1, (db + 110) / 85));
      return h - norm * (h - 18) - 8;
    };

    const floorY = dbToY(this.roomFloorDb);
    ctx.strokeStyle = "rgba(154, 150, 140, 0.35)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, floorY);
    ctx.lineTo(w, floorY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Active carrier formant vertical markers (F1-F4)
    ctx.strokeStyle = "rgba(180, 165, 130, 0.38)";
    ctx.lineWidth = 1.5;
    for (const f of this.currentFormants) {
      const x = (f / maxDisplayHz) * w;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Spectrum curve
    ctx.strokeStyle = "#d8d4c8";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let b = 1; b <= maxBin; b++) {
      const x = ((b * binHz) / maxDisplayHz) * w;
      const y = dbToY(freqData[b]);
      if (b === 1) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Highlight recent unexplained anomaly peaks
    if (this.lastAnomalyPeaks.length > 0) {
      ctx.fillStyle = "#c95b5b";
      for (const p of this.lastAnomalyPeaks) {
        const x = (p.freqHz / maxDisplayHz) * w;
        const y = dbToY(p.db);
        ctx.beginPath();
        ctx.arc(x, y, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  _loop(nowMs) {
    if (!this.active || !this.analyser || !this.audioCtx) return;
    const elapsedSec = (nowMs - this.startTimeMs) / 1000;

    // 1. Slowly morph vocal formants F1-F4
    const morph = getMorphingFormants(elapsedSec);
    this.currentFormants = morph.formants;
    const t = this.audioCtx.currentTime;
    for (let i = 0; i < this.formantFilters.length; i++) {
      this.formantFilters[i].frequency.setTargetAtTime(morph.formants[i], t, 0.25);
    }
    this.formantsEl.textContent = `${morph.formants.join(" / ")} Hz (${morph.fromVowel}→${morph.toVowel})`;

    // 2. Read live FFT spectrum
    const freqData = new Float32Array(this.analyser.frequencyBinCount);
    this.analyser.getFloatFrequencyData(freqData);

    // 3. Detect unexplained narrow-band clusters when not calibrating
    if (!this.calibrating) {
      const anomaly = detectSpectralAnomaly({
        magnitudesDb: freqData,
        sampleRate: this.audioCtx.sampleRate,
        fftSize: this.analyser.fftSize,
        carrierFormants: this.currentFormants,
        roomFloorDb: this.roomFloorDb,
        nowMs: Date.now(),
        lastFlagMs: this.lastFlagMs,
        config: {
          sensitivity: this.sensitivity,
          cooldownMs: this.cooldownMs,
        },
      });

      if (anomaly) {
        this.lastFlagMs = Date.now();
        this.lastAnomalyPeaks = anomaly.peaks;
        const clipId = this.recordClips ? `clip-${Date.now().toString(36)}` : null;
        if (clipId) this._captureAnomalyClip(clipId);
        this._appendAnomalyUi(anomaly, clipId);

        if (this.session) {
          this.session = appendSessionEvent(this.session, {
            type: "acoustic_anomaly",
            summary: `Acoustic anomaly cluster: ${anomaly.frequencies.join(", ")} Hz (+${anomaly.maxProminenceDb} dB)`,
            data: { ...anomaly, clipId },
          });
          this.store.upsert(this.session);
          this.onSessionsChanged();
        }
      } else if (Date.now() - this.lastFlagMs > 2500) {
        this.lastAnomalyPeaks = [];
      }
    }

    this._drawSpectrum(freqData, this.audioCtx.sampleRate, this.analyser.fftSize);
    this.rafId = requestAnimationFrame((ts) => this._loop(ts));
  }
}
