// Shared Session Log UI: target/tool filtering, event timeline, tamper-evident SHA-256 hash-chain export & verification.
import { computeLunarPhase } from "./lunar.js";
import {
  filterSessions,
  listUniqueTargets,
  loadAudioClip,
  parseImportedSessionsJson,
  mergeSessions,
} from "./sessions.js";
import { buildSignedLogBundle, verifySignedLogBundle } from "./crypto-log.js";

const TOOL_LABELS = {
  "mirror-gate": "Mirror-Gate",
  "signal-carrier": "Signal Carrier",
  "living-lexicon": "Living Lexicon",
};

export class SessionLogController {
  constructor({ store }) {
    this.store = store;
    this._bindDom();
    this.refreshLunarBadge();
    this.render();
  }

  _bindDom() {
    this.targetInput = document.getElementById("shared-target");
    this.notesInput = document.getElementById("shared-notes");
    this.lunarBadge = document.getElementById("shared-lunar-badge");

    this.filterTarget = document.getElementById("log-filter-target");
    this.filterTool = document.getElementById("log-filter-tool");
    this.filterQuery = document.getElementById("log-filter-query");
    this.listEl = document.getElementById("log-list");
    this.countEl = document.getElementById("log-count");
    this.passphraseInput = document.getElementById("log-hmac-passphrase");
    this.exportBtn = document.getElementById("log-export-btn");
    this.importInput = document.getElementById("log-import-input");
    this.verifyBtn = document.getElementById("log-verify-btn");
    this.verifyStatusEl = document.getElementById("log-verify-status");

    this.filterTarget.addEventListener("change", () => this.render());
    this.filterTool.addEventListener("change", () => this.render());
    this.filterQuery.addEventListener("input", () => this.render());

    this.exportBtn.addEventListener("click", () => this.exportSignedJson());
    this.verifyBtn.addEventListener("click", () => this.verifyCurrentStore());
    this.importInput.addEventListener("change", (e) => this.handleImport(e));
  }

  getSharedMeta() {
    return {
      entityTarget: this.targetInput.value.trim(),
      notes: this.notesInput.value.trim(),
    };
  }

  refreshLunarBadge() {
    const lunar = computeLunarPhase(new Date());
    this.lunarBadge.textContent = lunar.label;
  }

  async exportSignedJson() {
    const sessions = this.store.loadAll();
    const pass = this.passphraseInput.value || "";
    try {
      const bundle = await buildSignedLogBundle(sessions, pass);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `veil-and-signal-log-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.verifyStatusEl.textContent = `Exported ${sessions.length} session(s) with SHA-256 chain (head ${bundle.headHash.slice(0, 12)}…)${bundle.hmac ? " + HMAC" : ""}.`;
    } catch (err) {
      this.verifyStatusEl.textContent = `Export error: ${err.message}`;
    }
  }

  async verifyCurrentStore() {
    const sessions = this.store.loadAll();
    const pass = this.passphraseInput.value || "";
    try {
      const bundle = await buildSignedLogBundle(sessions, pass);
      const res = await verifySignedLogBundle(bundle, pass);
      this.verifyStatusEl.textContent = res.valid
        ? `✓ ${res.reason} (head ${bundle.headHash.slice(0, 12)}…)`
        : `✗ ${res.reason}`;
    } catch (err) {
      this.verifyStatusEl.textContent = `Verification unavailable: ${err.message}`;
    }
  }

  async handleImport(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      let verifyNote = "";
      if (parsed && Array.isArray(parsed.entries)) {
        const pass = this.passphraseInput.value || "";
        const v = await verifySignedLogBundle(parsed, pass);
        verifyNote = v.valid ? `Hash chain OK (${v.reason}). ` : `WARNING: ${v.reason} `;
      }
      const incoming = parseImportedSessionsJson(text);
      const merged = mergeSessions(this.store.loadAll(), incoming);
      this.store.saveAll(merged);
      this.verifyStatusEl.textContent = `${verifyNote}Imported ${incoming.length} session(s); total ${merged.length}.`;
      this.render();
    } catch (err) {
      this.verifyStatusEl.textContent = `Import failed: ${err.message}`;
    } finally {
      e.target.value = "";
    }
  }

  render() {
    const all = this.store.loadAll();
    const targets = listUniqueTargets(all);
    const prevTarget = this.filterTarget.value;
    this.filterTarget.innerHTML =
      '<option value="">All targets</option>' +
      targets.map((t) => `<option value="${t.replace(/"/g, "&quot;")}">${t}</option>`).join("");
    if (targets.includes(prevTarget)) this.filterTarget.value = prevTarget;

    const filtered = filterSessions(all, {
      target: this.filterTarget.value,
      tool: this.filterTool.value,
      query: this.filterQuery.value,
    });

    this.countEl.textContent = `${filtered.length} of ${all.length} session(s)`;
    if (filtered.length === 0) {
      this.listEl.innerHTML = '<div class="card muted">No logged sessions match the current filter.</div>';
      return;
    }

    this.listEl.innerHTML = "";
    for (const s of filtered) {
      const card = document.createElement("article");
      card.className = "card session-card";
      const startStr = new Date(s.startTime).toLocaleString();
      const endStr = s.endTime ? new Date(s.endTime).toLocaleTimeString() : "in progress";
      const toolLabel = TOOL_LABELS[s.tool] || s.tool;
      const eventsHtml = (s.events || [])
        .map((ev) => {
          const t = new Date(ev.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
          const clipBtn = ev.data?.clipId
            ? ` <button type="button" class="btn-secondary small-btn" data-play-clip="${ev.data.clipId}">Play clip</button>`
            : "";
          return `<li><span class="mono muted">${t}</span> ${ev.summary}${clipBtn}</li>`;
        })
        .join("");

      card.innerHTML = `
        <div class="session-head">
          <div>
            <span class="pill">${toolLabel}</span>
            <strong>${s.entityTarget || "Untitled Target"}</strong>
          </div>
          <button type="button" class="btn-ghost small-btn" data-del-id="${s.id}">Delete</button>
        </div>
        <div class="muted small">${startStr} → ${endStr} · ${s.lunarPhase?.label || ""}</div>
        ${s.notes ? `<p class="session-notes">${s.notes}</p>` : ""}
        ${eventsHtml ? `<ul class="event-list">${eventsHtml}</ul>` : '<div class="muted small">No events recorded.</div>'}
      `;

      card.querySelector("[data-del-id]")?.addEventListener("click", () => {
        this.store.remove(s.id);
        this.render();
      });

      card.querySelectorAll("[data-play-clip]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const rec = await loadAudioClip(btn.dataset.playClip);
          if (!rec || !rec.blob) return;
          const url = URL.createObjectURL(rec.blob);
          const audio = new Audio(url);
          audio.onended = () => URL.revokeObjectURL(url);
          audio.play().catch(() => {});
        });
      });

      this.listEl.appendChild(card);
    }
  }
}
