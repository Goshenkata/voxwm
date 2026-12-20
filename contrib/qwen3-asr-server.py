#!/usr/bin/env python3
"""
Local HTTP speech-to-text server for Qwen3-ASR, wire-compatible with voxwm's
whisper-server client (`POST /inference` with multipart `file`, `language`, `prompt`).

Keeps everything in memory (zero temp files on disk) and warms CUDA kernels on startup.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import logging
import time
from typing import Optional

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from qwen_asr import Qwen3ASRModel
from transformers import BitsAndBytesConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("qwen3-asr-server")

LANG_MAP: dict[str, Optional[str]] = {
    "": None,
    "auto": None,
    "en": "English",
    "zh": "Chinese",
    "yue": "Cantonese",
    "ar": "Arabic",
    "de": "German",
    "fr": "French",
    "es": "Spanish",
    "pt": "Portuguese",
    "id": "Indonesian",
    "it": "Italian",
    "ko": "Korean",
    "ru": "Russian",
    "th": "Thai",
    "vi": "Vietnamese",
    "ja": "Japanese",
    "tr": "Turkish",
    "hi": "Hindi",
    "ms": "Malay",
    "nl": "Dutch",
    "sv": "Swedish",
    "da": "Danish",
    "fi": "Finnish",
    "pl": "Polish",
    "cs": "Czech",
    "fil": "Filipino",
    "fa": "Persian",
    "el": "Greek",
    "ro": "Romanian",
    "hu": "Hungarian",
    "mk": "Macedonian",
}


def resolve_language(raw: Optional[str], default_lang: Optional[str]) -> Optional[str]:
    if raw is None:
        return default_lang
    key = raw.strip()
    if not key:
        return default_lang
    lower = key.lower()
    if lower in LANG_MAP:
        return LANG_MAP[lower]
    return key


def load_model(model_id: str, device: str, quant: str, max_new_tokens: int) -> Qwen3ASRModel:
    kwargs: dict[str, object] = {
        "device_map": device,
        "dtype": torch.bfloat16,
        "max_new_tokens": max_new_tokens,
    }
    if device.startswith("cuda"):
        if quant == "nf4":
            kwargs["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_compute_dtype=torch.bfloat16,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_use_double_quant=True,
            )
        elif quant == "int8":
            kwargs["quantization_config"] = BitsAndBytesConfig(load_in_8bit=True)
        elif quant != "bf16":
            raise ValueError(f"Unsupported --quant value: {quant}")

    t0 = time.perf_counter()
    try:
        model = Qwen3ASRModel.from_pretrained(model_id, local_files_only=True, **kwargs)
    except OSError:
        model = Qwen3ASRModel.from_pretrained(model_id, **kwargs)
    if device.startswith("cuda"):
        torch.cuda.synchronize()
        alloc_mb = round(torch.cuda.memory_allocated() / 1048576)
        log.info("Loaded %s (%s on %s) in %.1fs (%d MiB VRAM)", model_id, quant, device, time.perf_counter() - t0, alloc_mb)
    else:
        log.info("Loaded %s (cpu) in %.1fs", model_id, time.perf_counter() - t0)

    # Warm up CUDA kernels so the first spoken command has low latency.
    silence = np.zeros(8000, dtype=np.float32)
    _ = model.transcribe(audio=(silence, 16000), language="English", context="")
    if device.startswith("cuda"):
        torch.cuda.synchronize()
    log.info("Warmup complete")
    return model


def build_app(model: Qwen3ASRModel, model_id: str, device: str, quant: str, default_lang: Optional[str]) -> FastAPI:
    app = FastAPI(title="voxwm Qwen3-ASR Server")
    infer_lock = asyncio.Lock()

    @app.get("/")
    @app.get("/health")
    async def health():
        return {"status": "ok", "model": model_id, "device": device, "quant": quant}

    @app.post("/inference")
    async def inference(
        file: UploadFile = File(...),
        language: Optional[str] = Form(default=None),
        prompt: Optional[str] = Form(default=None),
        context: Optional[str] = Form(default=None),
    ):
        raw = await file.read()
        if not raw:
            raise HTTPException(status_code=400, detail="empty audio file")
        try:
            samples, sr = sf.read(io.BytesIO(raw), dtype="float32")
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"invalid audio: {exc}") from exc
        if samples.ndim > 1:
            samples = samples.mean(axis=1)

        lang = resolve_language(language, default_lang)
        ctx = (context if context is not None else (prompt or "")).strip()

        async with infer_lock:
            t0 = time.perf_counter()

            def _run() -> str:
                res = model.transcribe(audio=(samples, int(sr)), language=lang, context=ctx)
                if device.startswith("cuda"):
                    torch.cuda.synchronize()
                item = res[0] if isinstance(res, list) else res
                return (item.text or "").strip()

            text = await asyncio.to_thread(_run)
            ms = round((time.perf_counter() - t0) * 1000)
            log.info("transcribed %dms audio in %dms (lang=%s ctx=%d): %r", round(len(samples) * 1000 / sr), ms, lang, len(ctx), text)
            return {"text": text}

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Qwen3-ASR HTTP server for voxwm")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8178)
    parser.add_argument("--model", default="Qwen/Qwen3-ASR-1.7B")
    parser.add_argument("--device", default="cuda:0")
    parser.add_argument("--quant", choices=["nf4", "int8", "bf16"], default="nf4")
    parser.add_argument("--language", default="English")
    parser.add_argument("--max-new-tokens", type=int, default=128)
    args = parser.parse_args()

    default_lang = resolve_language(args.language, None)
    model = load_model(args.model, args.device, args.quant, args.max_new_tokens)
    app = build_app(model, args.model, args.device, args.quant, default_lang)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
