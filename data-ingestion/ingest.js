"use strict";

const fs       = require("fs");
const path     = require("path");
const axios    = require("axios");
const FormData = require("form-data");
const crypto   = require("crypto");

const DATA_PHARMA = process.env.DATA_PHARMA || path.join(__dirname, "..", "data_pharma");
const ES_URL      = process.env.ES_URL      || "http://localhost:9200";
const AI_URL      = process.env.AI_URL      || "http://localhost:8000";
const ES_INDEX    = "smart_pharmacy";
const DIMS        = 512;
const COLOR_DIMS  = 96;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = {
  info: (...a) => console.log("\x1b[36m[INFO]\x1b[0m", ...a),
  ok:   (...a) => console.log("\x1b[32m[ OK ]\x1b[0m", ...a),
  warn: (...a) => console.log("\x1b[33m[WARN]\x1b[0m", ...a),
  err:  (...a) => console.error("\x1b[31m[ERR ]\x1b[0m", ...a),
};

// ── Elasticsearch ─────────────────────────────────────────────────────────────
async function esRequest(method, endpoint, body = null) {
  const res = await axios({
    method,
    url:            `${ES_URL}${endpoint}`,
    headers:        { "Content-Type": "application/json" },
    data:           body || undefined,
    validateStatus: () => true,
  });
  return res.data;
}

async function createIndex() {
  // Suppression forcée si l'index existe déjà
  const existing = await esRequest("GET", `/${ES_INDEX}`);
  if (!existing.error) {
    await esRequest("DELETE", `/${ES_INDEX}`);
    log.info(`Index "${ES_INDEX}" supprimé.`);
  }

  const result = await esRequest("PUT", `/${ES_INDEX}`, {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: {
      properties: {
        name:         { type: "text"},
        description:  { type: "text"},
        symptoms:     { type: "text" },
        family:       { type: "keyword" },
        image_url:    { type: "keyword", index: false },
        image_hash:   { type: "keyword" },
        mp3_b64:      { type: "binary" },
        clip_vector: {
          type:       "dense_vector",
          dims:       DIMS,
          index:      true,
          similarity: "cosine",
        },
        color_vector: {
          type:       "dense_vector",
          dims:       COLOR_DIMS,
          index:      true,
          similarity: "cosine",
        },
      },
    },
  });

  if (result.error) {
    log.err("Création index échouée :", JSON.stringify(result.error));
    process.exit(1);
  }

  log.ok(`Index "${ES_INDEX}" créé — clip: ${DIMS}D | color: ${COLOR_DIMS}D | hash: keyword`);
}

// ── AI Service ────────────────────────────────────────────────────────────────
async function embedText(text) {
  const { data } = await axios.post(
    `${AI_URL}/embed/text`,
    { text },
    { timeout: 30000 }
  );
  return data.vector;
}

async function embedImage(buffer, filename) {
  const form = new FormData();
  form.append("file", buffer, { filename, contentType: "image/jpeg" });
  const { data } = await axios.post(`${AI_URL}/embed/image`, form, {
    headers: form.getHeaders(), timeout: 30000,
  });
  return data.vector;
}

async function embedColor(buffer, filename) {
  const form = new FormData();
  form.append("file", buffer, { filename, contentType: "image/jpeg" });
  const { data } = await axios.post(`${AI_URL}/embed/color`, form, {
    headers: form.getHeaders(), timeout: 30000,
  });
  return data.vector;
}

async function generateTTS(text) {
  const { data } = await axios.post(
    `${AI_URL}/tts/b64`,
    { text, lang: "fr" },
    { timeout: 30000 }
  );
  return data.mp3_b64;
}

function fuseVectors(textVec, imageVec) {
  if (!imageVec) return textVec;
  const fused = textVec.map((v, i) => 0.4 * v + 0.6 * imageVec[i]);
  const norm  = Math.sqrt(fused.reduce((s, v) => s + v * v, 0)) || 1;
  return fused.map((v) => v / norm);
}

// ── Ingestion famille ─────────────────────────────────────────────────────────
async function ingestFamily(familyDir, familyName) {
  const jsonPath = path.join(familyDir, `${familyName}.json`);
  if (!fs.existsSync(jsonPath)) {
    log.warn(`JSON introuvable : ${jsonPath}`);
    return { ok: 0, fail: 0 };
  }

  let entries;
  try {
    entries = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
  } catch (e) {
    log.err(`JSON invalide : ${jsonPath} — ${e.message}`);
    return { ok: 0, fail: 0 };
  }

  if (!Array.isArray(entries)) {
    log.warn(`${jsonPath} doit être un tableau JSON.`);
    return { ok: 0, fail: 0 };
  }

  let ok = 0, fail = 0;

  for (const entry of entries) {
    const { name, description, symptoms = [], folder, image_name } = entry;

    if (!name || !description) {
      log.warn(`Entrée sans nom/description — ignorée.`);
      fail++;
      continue;
    }

    try {
      log.info(`  [${familyName}] "${name}"…`);

      // ── Embedding texte ───────────────────────────────────────────────────
      const combinedText = [
        name,
        description,
        ...(Array.isArray(symptoms) ? symptoms : [symptoms]),
      ].join(". ");

      const textVec = await embedText(combinedText);

      // ── Traitement image ──────────────────────────────────────────────────
      let imageVec    = null;
      let imageUrl    = null;
      let imageHash   = null;
      // Fallback : vecteur zéros si pas d'image
      let colorVector = new Array(COLOR_DIMS).fill(0);

      if (folder && image_name) {
        const imgPath = path.join(familyDir, folder, image_name);

        if (fs.existsSync(imgPath)) {
          const imgBuffer = fs.readFileSync(imgPath);

          // Hash MD5 pour recherche classique exacte
          imageHash = crypto.createHash("md5").update(imgBuffer).digest("hex");
          imageUrl  = `/med-data/${familyName}/${folder}/${image_name}`;

          // Vecteur CLIP image (pour fusion sémantique clip_vector)
          try {
            imageVec = await embedImage(imgBuffer, image_name);
            log.info(`    clip image  : ✓`);
          } catch (e) {
            log.warn(`    clip image échoué : ${e.message}`);
          }

          // Vecteur couleur HSV (pour recherche image IA par couleur)
          try {
            colorVector = await embedColor(imgBuffer, image_name);
            log.info(`    color HSV   : ✓ (${colorVector.length} dims)`);
          } catch (e) {
            log.warn(`    color HSV échoué : ${e.message} — fallback zéros`);
          }

          log.info(`    hash MD5    : ${imageHash}`);
        } else {
          log.warn(`    Image introuvable : ${imgPath}`);
        }
      }

      // clip_vector = fusion texte+image (sémantique, pour texte/audio)
      const clipVector = fuseVectors(textVec, imageVec);

      // ── TTS ───────────────────────────────────────────────────────────────
      const ttsText = `${name}. ${description}. Symptômes traités : ${
        Array.isArray(symptoms) ? symptoms.join(", ") : symptoms
      }.`;
      const mp3B64 = await generateTTS(ttsText);

      // ── Indexation ES ─────────────────────────────────────────────────────
      const docResult = await esRequest("POST", `/${ES_INDEX}/_doc`, {
        name,
        description,
        symptoms:     Array.isArray(symptoms) ? symptoms : [symptoms],
        family:       familyName,
        image_url:    imageUrl,
        image_hash:   imageHash,
        mp3_b64:      mp3B64,
        clip_vector:  clipVector,
        color_vector: colorVector,
      });

      if (docResult.error) {
        log.err(`    Indexation ES échouée : ${JSON.stringify(docResult.error)}`);
        fail++;
        continue;
      }

      ok++;
      log.ok(`    ✔ "${name}" | img: ${imageVec ? "✓" : "✗"} | color: ${colorVector.some(v => v !== 0) ? "✓" : "✗"} | hash: ${imageHash ? "✓" : "✗"} | MP3: ✓`);
      await sleep(150);

    } catch (e) {
      log.err(`    ✘ "${name}" : ${e.message}`);
      fail++;
    }
  }

  return { ok, fail };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function run() {
  console.log("\n══════════════════════════════════════");
  console.log("  Smart Pharma — Ingestion");
  console.log("══════════════════════════════════════\n");

  // Vérification AI Service
  try {
    const h = await axios.get(`${AI_URL}/health`, { timeout: 5000 });
    log.ok(`AI Service : ${JSON.stringify(h.data)}`);
  } catch (e) {
    log.err("AI Service inaccessible :", e.message);
    process.exit(1);
  }

  // Vérification endpoint /embed/color
  try {
    log.info("Vérification endpoint /embed/color…");
    await axios.get(`${AI_URL}/health`, { timeout: 5000 });
    log.ok("/embed/color sera testé au premier document.");
  } catch (e) {
    log.warn("Impossible de vérifier /embed/color");
  }

  // Vérification Elasticsearch
  try {
    const h = await esRequest("GET", "/_cluster/health");
    log.ok(`Elasticsearch : ${h.cluster_name} (${h.status})`);
  } catch (e) {
    log.err("Elasticsearch inaccessible :", e.message);
    process.exit(1);
  }

  // Création index avec bon mapping
  await createIndex();

  if (!fs.existsSync(DATA_PHARMA)) {
    log.err(`data_pharma introuvable : ${DATA_PHARMA}`);
    process.exit(1);
  }

  const families = fs.readdirSync(DATA_PHARMA, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  log.info(`${families.length} famille(s) : ${families.join(", ")}\n`);

  let totalOk = 0, totalFail = 0;

  for (const family of families) {
    log.info(`━━ Famille : ${family}`);
    const { ok, fail } = await ingestFamily(
      path.join(DATA_PHARMA, family),
      family
    );
    totalOk   += ok;
    totalFail += fail;
    console.log();
  }

  await esRequest("POST", `/${ES_INDEX}/_refresh`);

  console.log("══════════════════════════════════════");
  console.log(`  ✔ Indexés : ${totalOk}`);
  console.log(`  ✘ Échoués : ${totalFail}`);
  console.log("══════════════════════════════════════\n");

  if (totalFail > 0) {
    log.warn(`${totalFail} document(s) échoué(s) — vérifiez les logs ci-dessus.`);
  }
}

run().catch((e) => {
  log.err("Erreur fatale :", e.message);
  process.exit(1);
});