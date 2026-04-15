"""
Smart Pharma — AI Service (FastAPI, Port 8000)
"""

import io
import os
import json
import base64
import tempfile
import logging

import numpy as np
import torch
import clip
import whisper
import librosa
import cv2
import easyocr  # pip install easyocr
from gtts import gTTS
from PIL import Image
from fastapi import FastAPI, HTTPException, UploadFile, File
from fastapi.responses import StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import uvicorn

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("smart-pharma-ai")

app = FastAPI(title="Smart Pharma AI Service")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── Chargement modèles ───────────────────────────────────────────────────────
device = "cuda" if torch.cuda.is_available() else "cpu"
logger.info(f"Chargement CLIP sur {device}…")
clip_model, clip_preprocess = clip.load("ViT-B/32", device=device)
clip_model.eval()

logger.info("Chargement Whisper base…")
whisper_model = whisper.load_model("base")

logger.info("Chargement EasyOCR…")
ocr_reader = easyocr.Reader(["fr", "en"], gpu=torch.cuda.is_available())

logger.info("Modèles prêts.")

# ─── Schémas ──────────────────────────────────────────────────────────────────
class TextEmbedRequest(BaseModel):
    text: str

class TTSRequest(BaseModel):
    text: str
    lang: str = "fr"

class MFCCCompareRequest(BaseModel):
    audio_query_b64: str
    audio_ref_b64:   str

# ─── Utilitaires ─────────────────────────────────────────────────────────────
def _cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))

def _normalize_score(raw: float, low=-1.0, high=1.0) -> float:
    score = (raw - low) / (high - low) * 100.0
    return round(float(np.clip(score, 0.0, 100.0)), 2)

def _encode_text_clip(text: str) -> np.ndarray:
    tokens = clip.tokenize([text], truncate=True).to(device)
    with torch.no_grad():
        f = clip_model.encode_text(tokens)
        f = f / f.norm(dim=-1, keepdim=True)
    return f.cpu().numpy()[0]

def _encode_image_clip(image: Image.Image) -> np.ndarray:
    tensor = clip_preprocess(image).unsqueeze(0).to(device)
    with torch.no_grad():
        f = clip_model.encode_image(tensor)
        f = f / f.norm(dim=-1, keepdim=True)
    return f.cpu().numpy()[0]

def _compute_mfcc(audio_bytes: bytes, sr=22050, n_mfcc=40) -> np.ndarray:
    with tempfile.NamedTemporaryFile(suffix=".audio", delete=False) as f:
        f.write(audio_bytes)
        tmp = f.name
    try:
        y, _ = librosa.load(tmp, sr=sr, mono=True)
        mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=n_mfcc)
        return np.mean(mfcc, axis=1)
    finally:
        os.unlink(tmp)

def _compute_color_vector(img_bgr: np.ndarray) -> np.ndarray:
    """Histogramme HSV 96 dims normalisé L2."""
    img = cv2.resize(img_bgr, (224, 224))
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    h_hist = cv2.calcHist([hsv], [0], None, [32], [0, 180]).flatten()
    s_hist = cv2.calcHist([hsv], [1], None, [32], [0, 256]).flatten()
    v_hist = cv2.calcHist([hsv], [2], None, [32], [0, 256]).flatten()
    vec  = np.concatenate([h_hist, s_hist, v_hist])
    norm = np.linalg.norm(vec)
    return (vec / norm) if norm > 0 else vec

def _extract_dominant_color_name(img_bgr: np.ndarray) -> str:
    """Retourne la couleur dominante en HSV sous forme de nom simple."""
    img   = cv2.resize(img_bgr, (100, 100))
    hsv   = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    h_avg = float(np.mean(hsv[:, :, 0]))
    s_avg = float(np.mean(hsv[:, :, 1]))
    v_avg = float(np.mean(hsv[:, :, 2]))

    if s_avg < 40:
        if v_avg > 200: return "blanc"
        if v_avg < 60:  return "noir"
        return "gris"
    if h_avg < 15 or h_avg >= 165: return "rouge"
    if h_avg < 30:  return "orange"
    if h_avg < 45:  return "jaune"
    if h_avg < 75:  return "vert_jaune"
    if h_avg < 100: return "vert"
    if h_avg < 130: return "cyan"
    if h_avg < 145: return "bleu"
    if h_avg < 165: return "violet"
    return "inconnu"

def _ocr_image(img_bgr: np.ndarray) -> str:
    """Extrait le texte de la boîte via EasyOCR. Retourne une chaîne normalisée."""
    results = ocr_reader.readtext(img_bgr, detail=0, paragraph=True)
    text    = " ".join(results).lower().strip()
    logger.info(f"OCR extrait : '{text}'")
    return text

# ─── Endpoints ────────────────────────────────────────────────────────────────
@app.get("/")
def home():
    return {"message": "Smart Pharma AI Service", "port": 8000}

@app.get("/health")
def health():
    return {"status": "ok", "device": device}

@app.post("/embed/text")
def embed_text(req: TextEmbedRequest):
    return {"vector": _encode_text_clip(req.text).tolist()}

@app.post("/embed/image")
async def embed_image(file: UploadFile = File(...)):
    data  = await file.read()
    image = Image.open(io.BytesIO(data)).convert("RGB")
    return {"vector": _encode_image_clip(image).tolist()}

@app.post("/embed/color")
async def embed_color(file: UploadFile = File(...)):
    """Histogramme couleur HSV 96 dims."""
    data      = await file.read()
    img_array = np.frombuffer(data, np.uint8)
    img       = cv2.imdecode(img_array, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="Image illisible")
    vec = _compute_color_vector(img)
    return {"vector": vec.tolist()}

@app.post("/analyze/image")
async def analyze_image(file: UploadFile = File(...)):
    """
    Analyse complète d'une image de boîte :
    - OCR → texte extrait (nom du médicament probable)
    - Couleur dominante HSV → nom de couleur
    - Vecteur couleur 96 dims pour kNN
    Retourne tout en une seule requête.
    """
    data      = await file.read()
    img_array = np.frombuffer(data, np.uint8)
    img_bgr   = cv2.imdecode(img_array, cv2.IMREAD_COLOR)
    if img_bgr is None:
        raise HTTPException(status_code=400, detail="Image illisible")

    # OCR
    ocr_text = _ocr_image(img_bgr)

    # Couleur dominante
    dominant_color = _extract_dominant_color_name(img_bgr)

    # Vecteur couleur
    color_vector = _compute_color_vector(img_bgr)

    logger.info(f"Analyse image → OCR: '{ocr_text}' | couleur: {dominant_color}")

    return {
        "ocr_text":      ocr_text,
        "dominant_color": dominant_color,
        "color_vector":  color_vector.tolist(),
    }

@app.post("/embed/image_b64")
def embed_image_b64(payload: dict):
    try:
        img_bytes = base64.b64decode(payload["image_b64"])
        image     = Image.open(io.BytesIO(img_bytes)).convert("RGB")
        return {"vector": _encode_image_clip(image).tolist()}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

@app.post("/similarity/cosine")
def cosine_sim(payload: dict):
    a   = np.array(payload["vector_a"])
    b   = np.array(payload["vector_b"])
    raw = _cosine_similarity(a, b)
    return {"score": _normalize_score(raw), "raw": raw}

@app.post("/transcribe")
async def transcribe(file: UploadFile = File(...)):
    data = await file.read()
    with tempfile.NamedTemporaryFile(suffix=".audio", delete=False) as f:
        f.write(data)
        tmp = f.name
    try:
        result = whisper_model.transcribe(tmp, language="fr")
        return {"text": result["text"].strip()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(tmp)

@app.post("/similarity/audio")
def audio_similarity(req: MFCCCompareRequest):
    try:
        q   = base64.b64decode(req.audio_query_b64)
        r   = base64.b64decode(req.audio_ref_b64)
        mq  = _compute_mfcc(q)
        mr  = _compute_mfcc(r)
        raw = _cosine_similarity(mq, mr)
        return {"score": _normalize_score(raw), "raw": raw}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/tts")
def text_to_speech(req: TTSRequest):
    try:
        tts = gTTS(text=req.text, lang=req.lang, slow=False)
        buf = io.BytesIO()
        tts.write_to_fp(buf)
        buf.seek(0)
        return StreamingResponse(buf, media_type="audio/mpeg",
            headers={"Content-Disposition": "inline; filename=description.mp3"})
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/tts/b64")
def tts_b64(req: TTSRequest):
    try:
        tts = gTTS(text=req.text, lang=req.lang, slow=False)
        buf = io.BytesIO()
        tts.write_to_fp(buf)
        return {"mp3_b64": base64.b64encode(buf.getvalue()).decode()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

if __name__ == "__main__":
    uvicorn.run("app:app", host="0.0.0.0", port=8000, reload=False)