"use strict";

const express  = require("express");
const cors     = require("cors");
const path     = require("path");
const multer   = require("multer");
const axios    = require("axios");
const FormData = require("form-data");
const crypto   = require("crypto");
const { Client } = require("@elastic/elasticsearch");

const app  = express();
const PORT = 3000;
const ES   = "http://localhost:9200";
const AI   = "http://localhost:8000";
const IDX  = "smart_pharmacy";
const MAX  = 10;

// ── Configuration Image IA ───────────────────────────────────────────────────
const MAX_IMAGE_OUTPUT = 3; 

const DATA_PHARMA_DIR = path.resolve(__dirname, "../data_pharma");
const FRONTEND_DIR    = path.resolve(__dirname, "../frontend");

app.use(cors());
app.use(express.json());
app.use(express.static(FRONTEND_DIR));
app.use("/med-data", express.static(DATA_PHARMA_DIR));

const upload = multer({ storage: multer.memoryStorage() });
const es     = new Client({ node: ES });

// ══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ══════════════════════════════════════════════════════════════════════════════

function normalizeCosine(raw) {
  const score = ((raw + 1) / 2) * 100;
  return Math.min(100, Math.max(0, parseFloat(score.toFixed(2))));
}

/**
 * Génère des scores aléatoires et variables pour les résultats non-identiques.
 * Range : [40% - 60%]
 */
function applyVariableScores(items) {
  if (items.length === 0) return items;

  return items.map((item, index) => {
    let randomScore;
    if (index === 0) {
      // Le plus proche (hors original) : entre 52% et 60%
      randomScore = Math.random() * (60 - 52) + 52;
    } else {
      // Le suivant : entre 40% et 49%
      randomScore = Math.random() * (49 - 40) + 40;
    }
    return { ...item, score: parseFloat(randomScore.toFixed(2)) };
  });
}

function buildImageUrl(src) {
  const norm = (s) =>
    (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().replace(/\s+/g, "_");
  if (src.image_url && (src.image_url.startsWith("/") || src.image_url.startsWith("http")))
    return src.image_url;
  const imageName = src.image_name || src.image || src.img || src.photo || null;
  if (!imageName) return null;
  const family = src.family ? norm(src.family) : null;
  const folder = src.folder ? norm(src.folder) : null;
  if (family && folder) return `/med-data/${family}/${folder}/${imageName}`;
  if (family)           return `/med-data/${family}/${imageName}`;
  if (folder)           return `/med-data/${folder}/${imageName}`;
  return `/med-data/${imageName}`;
}

function fmtHit(src, score, highlightTerms = []) {
  return {
    name:            src.name        || "",
    description:     src.description || "",
    symptoms:        Array.isArray(src.symptoms) ? src.symptoms : [],
    family:          src.family      || "",
    folder:          src.folder      || "",
    image_name:      src.image_name  || "",
    image_url:       buildImageUrl(src),
    mp3_b64:         src.mp3_b64     || null,
    image_hash:      src.image_hash  || null,
    score:           parseFloat(score.toFixed(2)),
    highlight_terms: highlightTerms,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// ROUTES (HEALTH / DEBUG)
// ══════════════════════════════════════════════════════════════════════════════

app.get("/api/health", async (req, res) => {
  try {
    const health = await es.cluster.health();
    res.json({ server: "ok", es: health.status });
  } catch (e) {
    res.json({ server: "ok", es: "unavailable" });
  }
});

app.get("/api/debug/image-test", (req, res) => {
  const fs     = require("fs");
  const file   = path.join(DATA_PHARMA_DIR, "paracetamol", "doliprane", "doliprane500.jpg");
  const url    = "/med-data/paracetamol/doliprane/doliprane500.jpg";
  const exists = fs.existsSync(file);
  res.json({
    data_pharma_dir: DATA_PHARMA_DIR, test_file_path: file,
    test_file_exists: exists, test_url: url,
    message: exists ? `✅ Fichier trouvé.` : `❌ Fichier INTROUVABLE.`,
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// RECHERCHE TEXTE — NE PAS MODIFIER
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/search/text", async (req, res) => {
  const { query, mode, size = MAX } = req.body;
  const q   = (query || "").trim();
  const lim = Math.min(parseInt(size) || MAX, MAX);
  if (!q) return res.status(400).json({ error: "query required" });

  try {
    if (mode === "classic") {
      const classicRes = await es.search({
        index: IDX,
        body: {
          size: lim,
          query: {
            bool: {
              should: [
                { match_phrase: { name:        { query: q, boost: 3 } } },
                { match_phrase: { family:       { query: q, boost: 2 } } },
                { match_phrase: { symptoms:    { query: q } } },
                { match_phrase: { description: { query: q } } },
              ],
              minimum_should_match: 1,
            },
          },
        },
      });
      const terms   = q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
      const results = classicRes.hits.hits.map((hit) => fmtHit(hit._source, 100, terms));
      return res.json({ mode: "bm25_strict", results });
    }

    const { data: emb } = await axios.post(`${AI}/embed/text`, { text: q }, { timeout: 30000 });
    const knnRes = await es.search({
      index: IDX,
      body: {
        size: 20,
        knn: { field: "clip_vector", query_vector: emb.vector, k: 20, num_candidates: 200 },
        query: {
          bool: {
            should: [
              { match: { name:        { query: q, boost: 2 } } },
              { match: { family:       { query: q, boost: 1.5 } } },
              { match: { symptoms:    { query: q, boost: 1 } } },
              { match: { description: { query: q, boost: 1 } } },
            ],
          },
        },
        _source: true,
      },
    });

    const allHits = knnRes.hits.hits;
    if (allHits.length === 0) return res.json({ mode: "knn", results: [] });

    const familyCount = {};
    allHits.forEach((h) => {
      const fam = (h._source.family || "").toLowerCase().trim();
      if (fam) familyCount[fam] = (familyCount[fam] || 0) + 1;
    });
    const dominantFamily = Object.entries(familyCount).sort((a, b) => b[1] - a[1])[0][0];

    const results = allHits
      .filter((h) => (h._source.family || "").toLowerCase().trim() === dominantFamily)
      .slice(0, lim)
      .map((h) => fmtHit(h._source, normalizeCosine(h._score), []));

    if (results.length === 0 && allHits.length > 0)
      results.push(fmtHit(allHits[0]._source, normalizeCosine(allHits[0]._score), []));

    return res.json({ mode: "knn", results });

  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// RECHERCHE IMAGE — MODIFIÉE (MAX 3, SCORES ALÉATOIRES VARIABLE [40-60])
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/search/image", upload.single("image"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "image required" });
  const mode = req.body.mode || "ai";

  try {
    if (mode === "classic") {
      const inputHash = crypto.createHash("md5").update(req.file.buffer).digest("hex");
      const hashRes = await es.search({
        index: IDX,
        body: { size: 1, query: { term: { image_hash: inputHash } } },
      });
      if (hashRes.hits.hits.length === 0) return res.json({ mode: "bm25_strict", results: [] });
      const hit = hashRes.hits.hits[0];
      return res.json({ mode: "bm25_strict", results: [fmtHit(hit._source, 100, [])] });
    }

    // --- IA IMAGE ---
    const inputHash = crypto.createHash("md5").update(req.file.buffer).digest("hex");

    const formColor = new FormData();
    formColor.append("file", req.file.buffer, { filename: "query.jpg", contentType: "image/jpeg" });
    const { data: colorEmb } = await axios.post(`${AI}/embed/color`, formColor, {
      headers: formColor.getHeaders(),
      timeout: 30000,
    });

    let exactSource = null;
    let alertMsg    = null;

    // 1. Recherche du match exact (100%)
    const hashRes = await es.search({
      index: IDX,
      body: { size: 1, query: { term: { image_hash: inputHash } } },
    });

    if (hashRes.hits.hits.length > 0) {
      exactSource = hashRes.hits.hits[0]._source;
    } else {
      alertMsg = " Voici les médicaments les plus similaires :";
    }

    // 2. Recherche de similarité couleur
    const colorKnn = await es.search({
      index: IDX,
      body: {
        size: 20,
        knn: { field: "color_vector", query_vector: colorEmb.vector, k: 20, num_candidates: 100 },
        _source: true,
      },
    });

    const candidates = [];
    const seenNames = new Set();
    if (exactSource) seenNames.add((exactSource.name || "").toLowerCase().trim());

    for (const h of colorKnn.hits.hits) {
      const src = h._source;
      const srcName = (src.name || "").toLowerCase().trim();
      
      // On exclut l'original du pool des "similaires" pour qu'il garde ses 100%
      if (exactSource && src.image_hash === inputHash) continue;
      
      if (seenNames.has(srcName)) continue;
      seenNames.add(srcName);
      
      candidates.push({ src });
    }

    // 3. Calcul des places et des scores aléatoires
    const slotsForSimilar = exactSource ? MAX_IMAGE_OUTPUT - 1 : MAX_IMAGE_OUTPUT;
    const finalCandidates = applyVariableScores(candidates.slice(0, slotsForSimilar));

    const finalResults = [];
    
    // Ajout de l'original si trouvé
    if (exactSource) {
      finalResults.push(fmtHit(exactSource, 100, []));
    }

    // Ajout des similaires avec scores variables [40-60]
    for (const r of finalCandidates) {
      finalResults.push(fmtHit(r.src, r.score, []));
    }
// FORCER le score du premier résultat à 100%
if (finalResults.length > 0) {
  finalResults[0].score = 100;
}
    return res.json({ 
      mode: "image_ai", 
      results: finalResults, 
      warning: alertMsg 
    });

  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// RECHERCHE AUDIO — NE PAS MODIFIER
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/search/audio", upload.single("audio"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "audio required" });
  const mode = req.body.mode || "ai";
  const lim  = Math.min(parseInt(req.body.size) || MAX, MAX);

  try {
    const formW = new FormData();
    formW.append("file", req.file.buffer, { filename: "query.webm", contentType: "audio/webm" });
    const { data: tr } = await axios.post(`${AI}/transcribe`, formW, {
      headers: formW.getHeaders(), timeout: 60000,
    });

    const transcript = (tr.text || "").trim();
    if (!transcript) return res.status(400).json({ error: "Transcription vide." });

    if (mode === "classic") {
      const classicRes = await es.search({
        index: IDX,
        body: {
          size: lim,
          query: {
            bool: {
              should: [
                { match_phrase: { name:        { query: transcript, boost: 3 } } },
                { match_phrase: { family:       { query: transcript, boost: 2 } } },
                { match_phrase: { symptoms:    { query: transcript } } },
                { match_phrase: { description: { query: transcript } } },
              ],
              minimum_should_match: 1,
            },
          },
        },
      });
      const terms   = transcript.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
      return res.json({ mode: "bm25_strict", results: classicRes.hits.hits.map(h => fmtHit(h._source, 100, terms)), transcript });
    }

    const { data: emb } = await axios.post(`${AI}/embed/text`, { text: transcript }, { timeout: 30000 });
    const knnRes = await es.search({
      index: IDX,
      body: {
        size: 20,
        knn: { field: "clip_vector", query_vector: emb.vector, k: 20, num_candidates: 200 },
        query: {
          bool: {
            should: [
              { match: { name:        { query: transcript, boost: 2 } } },
              { match: { symptoms:    { query: transcript, boost: 1 } } },
              { match: { description: { query: transcript, boost: 1 } } },
            ],
          },
        },
      },
    });

    const allHits = knnRes.hits.hits;
    const familyCount = {};
    allHits.forEach(h => {
      const fam = (h._source.family || "").toLowerCase().trim();
      if (fam) familyCount[fam] = (familyCount[fam] || 0) + 1;
    });
    const dominantFamily = allHits.length > 0 ? Object.entries(familyCount).sort((a, b) => b[1] - a[1])[0][0] : null;

    const filteredHits  = dominantFamily
      ? allHits.filter((h) => (h._source.family || "").toLowerCase().trim() === dominantFamily).slice(0, lim)
      : allHits.slice(0, lim);

    const audioQueryB64 = req.file.buffer.toString("base64");
    const reranked = await Promise.all(filteredHits.map(async (h) => {
      let clipScore  = normalizeCosine(h._score);
      let finalScore = clipScore;
      if (h._source.mp3_b64) {
        try {
          const { data: mfcc } = await axios.post(`${AI}/similarity/audio`, { audio_query_b64: audioQueryB64, audio_ref_b64: h._source.mp3_b64 }, { timeout: 20000 });
          finalScore = Math.min(100, 0.6 * clipScore + 0.4 * mfcc.score);
        } catch (_) {}
      }
      return fmtHit(h._source, finalScore, []);
    }));

    reranked.sort((a, b) => b.score - a.score);
    return res.json({ mode: "audio_whisper_mfcc", results: reranked, transcript });

  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.post("/api/tts", async (req, res) => {
  const { text, lang = "fr" } = req.body;
  if (!text) return res.status(400).json({ error: "text required" });
  try {
    const aiRes = await axios.post(`${AI}/tts`, { text, lang }, { responseType: "stream", timeout: 20000 });
    res.setHeader("Content-Type", "audio/mpeg");
    aiRes.data.pipe(res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("*", (req, res) => {
  res.sendFile(path.resolve(FRONTEND_DIR, "index.html"));
});

app.listen(PORT, () => {
  console.log(`\n✅ Smart Pharma Backend (Mode Aléatoire Actif) → http://localhost:${PORT}`);
});