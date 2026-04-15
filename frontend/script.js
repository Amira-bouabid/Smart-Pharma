"use strict";

const API_BASE = "http://localhost:3000";

let currentMode   = "classic";
let currentTab    = "text";
let currentQuery  = "";
let selectedImage = null;
let mediaRecorder = null;
let audioChunks   = [];
let isRecording   = false;

// ─── DOM ──────────────────────────────────────────────────────────────────────
const statusBadge      = document.getElementById("status-badge");
const modeBtns         = document.querySelectorAll(".mode-btn");
const modeDesc         = document.getElementById("mode-desc");
const inputTabs        = document.getElementById("input-tabs");
const tabBtns          = document.querySelectorAll(".tab-btn");
const zoneText         = document.getElementById("zone-text");
const zoneImage        = document.getElementById("zone-image");
const zoneAudio        = document.getElementById("zone-audio");
const textInput        = document.getElementById("text-input");
const btnSearchText    = document.getElementById("btn-search-text");
const dropZone         = document.getElementById("drop-zone");
const imageInput       = document.getElementById("image-input");
const imagePreviewWrap = document.getElementById("image-preview-wrap");
const imagePreview     = document.getElementById("image-preview");
const btnClearImg      = document.getElementById("btn-clear-img");
const btnSearchImage   = document.getElementById("btn-search-image");
const btnRecord        = document.getElementById("btn-record");
const recordLabel      = document.getElementById("record-label");
const waveBars         = document.getElementById("wave-bars");
const audioStatusText  = document.getElementById("audio-status-text");
const audioPreview     = document.getElementById("audio-preview");
const transcriptZone   = document.getElementById("transcript-zone");
const transcriptText   = document.getElementById("transcript-text");
const loader           = document.getElementById("loader");
const errorBox         = document.getElementById("error-box");
const errorText_el     = document.getElementById("error-text");
const emptyBox         = document.getElementById("empty-box");
const resultsMeta      = document.getElementById("results-meta");
const resultsCount     = document.getElementById("results-count");
const resultsModeBadge = document.getElementById("results-mode-badge");
const resultsGrid      = document.getElementById("results-grid");
const modalOverlay     = document.getElementById("modal-overlay");
const modalClose       = document.getElementById("modal-close");
const modalImg         = document.getElementById("modal-img");
const modalFamille     = document.getElementById("modal-famille");
const modalTitle       = document.getElementById("modal-title");
const modalDesc        = document.getElementById("modal-desc");
const modalSymptoms    = document.getElementById("modal-symptoms");
const modalAudioWrap   = document.getElementById("modal-audio-wrap");
const modalAudio       = document.getElementById("modal-audio");

// ─── URL absolue images ───────────────────────────────────────────────────────
function absoluteImageUrl(imageUrl) {
  if (!imageUrl) return null;
  if (imageUrl.startsWith("http")) return imageUrl;
  return `${API_BASE}${imageUrl}`;
}

// ─── Highlight jaune (mode classique uniquement) ──────────────────────────────
function highlightText(text, terms) {
  if (!text || !terms || terms.length === 0) return esc(text);
  let escaped = esc(text);
  terms.forEach((term) => {
    if (term.length < 2) return;
    const safeTerm = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex    = new RegExp(`(${safeTerm})`, "gi");
    escaped = escaped.replace(
      regex,
      `<mark style="background:#FFE500;color:#1a1a1a;border-radius:2px;padding:0 2px;">$1</mark>`
    );
  });
  return escaped;
}

// ─── Health ───────────────────────────────────────────────────────────────────
async function checkHealth() {
  try {
    const res  = await fetch(`${API_BASE}/api/health`);
    const data = await res.json();
    if (data.server === "ok" && (data.es === "green" || data.es === "yellow")) {
      statusBadge.textContent = "Systèmes opérationnels";
      statusBadge.className   = "header-badge ok";
    } else {
      statusBadge.textContent = `ES : ${data.es || "?"}`;
      statusBadge.className   = "header-badge";
    }
  } catch {
    statusBadge.textContent = "Service hors-ligne";
    statusBadge.className   = "header-badge err";
  }
}
checkHealth();
setInterval(checkHealth, 30000);

// ─── Descriptions des modes ───────────────────────────────────────────────────
const modeDescriptions = {
  classic: "",
  ai: ""
};
// ─── Mode switch ──────────────────────────────────────────────────────────────
// MODIFIÉ : les onglets text/image/audio sont TOUJOURS visibles dans les 2 modes
modeBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    currentMode = btn.dataset.mode;
    modeBtns.forEach((b) => {
      b.classList.toggle("active", b === btn);
      b.setAttribute("aria-pressed", String(b === btn));
    });
    modeDesc.innerHTML = modeDescriptions[currentMode];
    clearResults();
    // Pas de changement d'onglet : on reste sur le tab courant
  });
});

// ─── Onglets (toujours visibles) ──────────────────────────────────────────────
// MODIFIÉ : switchTab ne cache plus les zones selon le mode
function switchTab(tab) {
  currentTab = tab;
  tabBtns.forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
    b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  });
  zoneText.style.display  = tab === "text"  ? "block" : "none";
  zoneImage.style.display = tab === "image" ? "block" : "none";
  zoneAudio.style.display = tab === "audio" ? "block" : "none";
  clearResults();
}
tabBtns.forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));

// ─── RECHERCHE TEXTE ──────────────────────────────────────────────────────────
btnSearchText.addEventListener("click", runTextSearch);
textInput.addEventListener("keydown", (e) => { if (e.key === "Enter") runTextSearch(); });

async function runTextSearch() {
  const query = textInput.value.trim();
  if (!query) { textInput.focus(); return; }
  currentQuery = (currentMode === "classic") ? query : "";
  showLoader();
  try {
    const res = await fetch(`${API_BASE}/api/search/text`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ query, mode: currentMode, size: 10 }),
    });
    if (!res.ok) throw new Error(`Erreur ${res.status} : ${await res.text()}`);
    const data = await res.json();
    renderResults(data.results, data.mode);
  } catch (e) {
    showError(e.message);
  }
}

// ─── RECHERCHE IMAGE ──────────────────────────────────────────────────────────
// Comportement selon mode :
//   classic → hash MD5 exact → 100% ou message "aucun match"
//   ai      → OCR + couleur → CAT A (100%) + CAT B (98%) + CAT C (couleur < 79%)
dropZone.addEventListener("dragover",  (e) => { e.preventDefault(); dropZone.classList.add("drag-over"); });
dropZone.addEventListener("dragleave", ()  => dropZone.classList.remove("drag-over"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("drag-over");
  const file = e.dataTransfer.files[0];
  if (file && file.type.startsWith("image/")) setImageFile(file);
});
imageInput.addEventListener("change", () => {
  if (imageInput.files[0]) setImageFile(imageInput.files[0]);
});

function setImageFile(file) {
  selectedImage                  = file;
  imagePreview.src               = URL.createObjectURL(file);
  imagePreview.alt               = file.name;
  imagePreviewWrap.style.display = "inline-block";
  dropZone.style.display         = "none";
  btnSearchImage.style.display   = "flex";
}

btnClearImg.addEventListener("click", () => {
  selectedImage                  = null;
  imagePreview.src               = "";
  imagePreviewWrap.style.display = "none";
  dropZone.style.display         = "flex";
  btnSearchImage.style.display   = "none";
  imageInput.value               = "";
  currentQuery                   = "";
  clearResults();
});

btnSearchImage.addEventListener("click", async () => {
  if (!selectedImage) return;
  currentQuery = "";
  showLoader();
  try {
    const form = new FormData();
    form.append("image", selectedImage);
    form.append("mode",  currentMode);
    const res = await fetch(`${API_BASE}/api/search/image`, { method: "POST", body: form });
    if (!res.ok) throw new Error(`Erreur ${res.status} : ${await res.text()}`);
    const data = await res.json();

    if (currentMode === "classic" && (!data.results || data.results.length === 0)) {
      showError("Aucune image identique trouvée dans la base. La recherche classique exige une correspondance exacte (même fichier).");
      return;
    }

    renderResults(data.results, data.mode, data.warning);
  } catch (e) {
    showError(e.message);
  }
});

// ─── RECHERCHE AUDIO ──────────────────────────────────────────────────────────
// classic → Whisper → BM25 phrase (highlight sur transcript)
// ai      → Whisper → CLIP sémantique + MFCC reranking
btnRecord.addEventListener("click", async () => {
  if (!isRecording) await startRecording();
  else stopRecording();
});

async function startRecording() {
  try {
    const stream  = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks   = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType: getSupportedMimeType() });
    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data); };
    mediaRecorder.onstop          = handleAudioStop;
    mediaRecorder.start(250);
    isRecording = true;
    btnRecord.classList.add("recording");
    recordLabel.textContent      = "Arrêter";
    waveBars.style.display       = "flex";
    audioStatusText.textContent  = "Enregistrement en cours…";
    audioPreview.style.display   = "none";
    transcriptZone.style.display = "none";
  } catch (e) {
    showError("Microphone inaccessible : " + e.message);
  }
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
    mediaRecorder.stream.getTracks().forEach((t) => t.stop());
  }
  isRecording = false;
  btnRecord.classList.remove("recording");
  recordLabel.textContent     = "Enregistrer";
  waveBars.style.display      = "none";
  audioStatusText.textContent = "Traitement…";
}

async function handleAudioStop() {
  const mimeType = getSupportedMimeType();
  const blob     = new Blob(audioChunks, { type: mimeType });
  audioPreview.src            = URL.createObjectURL(blob);
  audioPreview.style.display  = "block";
  audioStatusText.textContent = "Audio prêt. Recherche…";
  currentQuery = "";
  showLoader();
  try {
    const ext  = mimeType.includes("ogg") ? "ogg" : mimeType.includes("mp4") ? "mp4" : "webm";
    const form = new FormData();
    form.append("audio", blob, `query.${ext}`);
    form.append("size",  "10");
    form.append("mode",  currentMode);
    const res = await fetch(`${API_BASE}/api/search/audio`, { method: "POST", body: form });
    if (!res.ok) throw new Error(`Erreur ${res.status} : ${await res.text()}`);
    const data = await res.json();

    if (data.transcript) {
      transcriptText.textContent   = data.transcript;
      transcriptZone.style.display = "block";
      // En mode classique, le transcript devient la query pour le highlight
      if (currentMode === "classic") currentQuery = data.transcript;
    }

    audioStatusText.textContent = "Appuyez pour parler";
    renderResults(data.results, data.mode);
  } catch (e) {
    audioStatusText.textContent = "Erreur. Réessayez.";
    showError(e.message);
  }
}

function getSupportedMimeType() {
  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || "audio/webm";
}

// ─── Rendu résultats ──────────────────────────────────────────────────────────
function renderResults(results, mode, warning = null) {
  hideLoader();
  clearResultsDisplay();

  if (!results || results.length === 0) {
    emptyBox.style.display = "flex";
    return;
  }

  const modeLabels = {
    knn:                "IA — Sémantique (même famille)",
    bm25_strict:        "Classique — Mots-clés exacts",
    image_knn:          "IA — Similarité visuelle",
    image_ai_ocr:       "IA — OCR + Couleur (dosages prioritaires)",
    audio_whisper_mfcc: "IA — Audio sémantique",
  };

  resultsMeta.style.display    = "flex";
  resultsCount.textContent     = `${results.length} résultat${results.length > 1 ? "s" : ""}`;
  resultsModeBadge.textContent = modeLabels[mode] || mode || "—";

  // Bandeau warning OCR si applicable
  const existingWarning = document.getElementById("search-warning");
  if (existingWarning) existingWarning.remove();
  if (warning) {
    const w = document.createElement("div");
    w.id = "search-warning";
    w.style.cssText = "background:#fff8e1;border-left:4px solid #f59e0b;padding:12px 16px;margin-bottom:16px;border-radius:6px;font-size:.85rem;color:#92400e;display:flex;align-items:center;gap:8px;grid-column:1/-1;";
    w.innerHTML = `<svg width="18" height="18" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd"/></svg><span>${warning}</span>`;
    resultsGrid.parentNode.insertBefore(w, resultsGrid);
  }

  results.forEach((med, idx) => resultsGrid.appendChild(buildMedCard(med, idx)));
}

// ─── Card médicament ──────────────────────────────────────────────────────────
function buildMedCard(med, idx) {
  const card = document.createElement("article");
  card.className = "med-card";
  card.style.animationDelay = `${idx * 40}ms`;

  const score      = typeof med.score === "number" ? med.score : 0;
  const nom        = med.name        || "Sans nom";
  const famille    = med.family      || "";
  const desc       = med.description || "";
  const symptoms   = Array.isArray(med.symptoms) ? med.symptoms.slice(0, 3) : [];
  const imgSrc     = absoluteImageUrl(med.image_url);
  const terms      = Array.isArray(med.highlight_terms) ? med.highlight_terms : [];
  const scoreClass = score >= 70 ? "score-high" : score >= 40 ? "score-medium" : "score-low";

  // Badge spécial pour score 100% (match exact OCR ou classique)
  const is100 = score >= 100;

  card.innerHTML = `
    <div class="card-img-wrap">
      ${imgSrc
        ? `<img class="card-img" src="${imgSrc}" alt="${esc(nom)}" loading="lazy"
             onerror="this.parentElement.innerHTML='<div class=\'card-img-placeholder\'></div>'" />`
        : `<div class="card-img-placeholder"></div>`}
      <span class="score-badge ${scoreClass}" ${is100 ? 'title="Correspondance exacte"' : ''}>
        ${score.toFixed(0)}%${is100 ? " ✓" : ""}
      </span>
    </div>
    <div class="card-body">
      <p class="card-famille">${highlightText(famille, terms)}</p>
      <h3 class="card-nom">${highlightText(nom, terms)}</h3>
      <p class="card-desc">${highlightText(desc, terms)}</p>
      ${symptoms.length
        ? `<div class="card-symptoms">${symptoms.map((s) => `<span class="symptom-pill">${highlightText(s, terms)}</span>`).join("")}</div>`
        : ""}
    </div>
    ${med.mp3_b64
      ? `<div class="card-footer">
           <div class="mini-player">
             <button class="btn-play" aria-label="Lire la description audio">
               <svg viewBox="0 0 16 16" fill="currentColor"><path d="M4 2l10 6-10 6z"/></svg>
             </button>
             <div style="flex:1">
               <p class="player-label">Description audio</p>
               <div class="player-bar"><div class="player-progress"></div></div>
             </div>
           </div>
         </div>`
      : ""}
  `;

  // Mini-player audio
  if (med.mp3_b64) {
    const btnPlay  = card.querySelector(".btn-play");
    const progress = card.querySelector(".player-progress");
    let audio = null;
    btnPlay.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!audio) {
        audio = new Audio(`data:audio/mpeg;base64,${med.mp3_b64}`);
        audio.addEventListener("timeupdate", () => {
          if (audio.duration) progress.style.width = `${(audio.currentTime / audio.duration) * 100}%`;
        });
        audio.addEventListener("ended", () => {
          progress.style.width = "0%";
          btnPlay.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4 2l10 6-10 6z"/></svg>`;
        });
      }
      if (audio.paused) {
        audio.play();
        btnPlay.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><rect x="3" y="2" width="4" height="12" rx="1"/><rect x="9" y="2" width="4" height="12" rx="1"/></svg>`;
      } else {
        audio.pause();
        btnPlay.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4 2l10 6-10 6z"/></svg>`;
      }
    });
  }

  card.addEventListener("click", () => openModal(med));
  return card;
}

// ─── Modal ────────────────────────────────────────────────────────────────────
function openModal(med) {
  const terms  = Array.isArray(med.highlight_terms) ? med.highlight_terms : [];
  const imgSrc = absoluteImageUrl(med.image_url);

  modalFamille.textContent = med.family || "";
  modalTitle.textContent   = med.name   || "";
  modalDesc.innerHTML      = highlightText(med.description || "", terms);

  modalImg.src           = imgSrc || "";
  modalImg.alt           = med.name || "";
  modalImg.style.display = imgSrc ? "block" : "none";

  if (modalSymptoms) {
    modalSymptoms.innerHTML = (Array.isArray(med.symptoms) ? med.symptoms : [])
      .map((s) => `<span class="symptom-pill">${highlightText(s, terms)}</span>`)
      .join("");
  }

  if (med.mp3_b64) {
    modalAudio.src               = `data:audio/mpeg;base64,${med.mp3_b64}`;
    modalAudioWrap.style.display = "block";
  } else {
    modalAudio.src               = "";
    modalAudioWrap.style.display = "none";
  }

  modalOverlay.style.display   = "flex";
  document.body.style.overflow = "hidden";
  modalClose.focus();
}

function closeModal() {
  modalOverlay.style.display   = "none";
  document.body.style.overflow = "";
  if (modalAudio) modalAudio.pause();
}

modalClose.addEventListener("click", closeModal);
modalOverlay.addEventListener("click", (e) => { if (e.target === modalOverlay) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// ─── UI helpers ───────────────────────────────────────────────────────────────
function showLoader()  { clearResultsDisplay(); loader.style.display = "flex"; }
function hideLoader()  { loader.style.display = "none"; }

function showError(msg) {
  hideLoader();
  clearResultsDisplay();
  errorText_el.textContent = msg || "Une erreur est survenue.";
  errorBox.style.display   = "flex";
}

function clearResultsDisplay() {
  loader.style.display      = "none";
  errorBox.style.display    = "none";
  emptyBox.style.display    = "none";
  resultsMeta.style.display = "none";
  resultsGrid.innerHTML     = "";
  const w = document.getElementById("search-warning");
  if (w) w.remove();
}

function clearResults() { clearResultsDisplay(); }

function esc(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}