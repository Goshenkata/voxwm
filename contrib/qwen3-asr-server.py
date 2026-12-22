#!/usr/bin/env python3
"""
Local HTTP speech-to-text server for Qwen3-ASR, wire-compatible with voxwm's
whisper-server client (`POST /inference` with multipart `file`, `language`, `prompt`).

Runs the CUDA model inside a spawned worker process so that after `--idle-timeout`
seconds of inactivity (default 1800s = 30m) the worker exits and releases 100% of
GPU VRAM (including the CUDA driver context) and model RAM back to the OS.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import logging
import multiprocessing
import time
from contextlib import asynccontextmanager
from multiprocessing.connection import Connection
from typing import Any, Optional

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile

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


def _worker_main(
    conn: Connection,
    model_id: str,
    device: str,
    quant: str,
    max_new_tokens: int,
) -> None:
    """Isolated CUDA worker process: exiting releases 100% of VRAM and host RAM."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    wlog = logging.getLogger("qwen3-asr-worker")
    try:
        import os

        import torch
        from huggingface_hub import snapshot_download
        from qwen_asr import Qwen3ASRModel
        from transformers import BitsAndBytesConfig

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
        # Resolve the cached local snapshot path so both AutoModel and AutoProcessor load strictly
        # offline without stalling on Hugging Face Hub HTTP checks.
        try:
            source = snapshot_download(model_id, local_files_only=True)
            os.environ["HF_HUB_OFFLINE"] = "1"
            model = Qwen3ASRModel.from_pretrained(source, local_files_only=True, **kwargs)
        except Exception:
            os.environ.pop("HF_HUB_OFFLINE", None)
            model = Qwen3ASRModel.from_pretrained(model_id, **kwargs)
        if device.startswith("cuda"):
            torch.cuda.synchronize()
            alloc_mb = round(torch.cuda.memory_allocated() / 1048576)
            wlog.info(
                "Loaded %s (%s on %s) in %.1fs (%d MiB allocated)",
                model_id,
                quant,
                device,
                time.perf_counter() - t0,
                alloc_mb,
            )
        else:
            wlog.info("Loaded %s (cpu) in %.1fs", model_id, time.perf_counter() - t0)

        # Warm up CUDA kernels so the first spoken command has low latency.
        silence = np.zeros(8000, dtype=np.float32)
        _ = model.transcribe(audio=(silence, 16000), language="English", context="")
        if device.startswith("cuda"):
            torch.cuda.synchronize()
        load_ms = round((time.perf_counter() - t0) * 1000)
        wlog.info("Warmup complete (%dms total)", load_ms)
        conn.send(("ready", load_ms))
    except Exception as exc:
        conn.send(("init_error", str(exc)))
        conn.close()
        return

    try:
        while True:
            try:
                msg = conn.recv()
            except EOFError:
                break
            if not isinstance(msg, tuple) or not msg:
                continue
            kind = msg[0]
            if kind == "stop":
                break
            if kind == "transcribe":
                _, samples_bytes, sr, lang, ctx = msg
                try:
                    samples = np.frombuffer(samples_bytes, dtype=np.float32).copy()
                    res = model.transcribe(audio=(samples, int(sr)), language=lang, context=ctx)
                    if device.startswith("cuda"):
                        torch.cuda.synchronize()
                    item = res[0] if isinstance(res, list) else res
                    conn.send(("ok", (item.text or "").strip()))
                except Exception as exc:
                    conn.send(("error", str(exc)))
    finally:
        conn.close()


class ModelWorker:
    """Manages an on-demand spawned worker process with automatic idle unloading."""

    def __init__(
        self,
        model_id: str,
        device: str,
        quant: str,
        max_new_tokens: int,
        idle_timeout_s: int,
    ) -> None:
        self.model_id = model_id
        self.device = device
        self.quant = quant
        self.max_new_tokens = max_new_tokens
        self.idle_timeout_s = max(0, idle_timeout_s)
        self._ctx = multiprocessing.get_context("spawn")
        self._proc: Optional[Any] = None
        self._conn: Optional[Connection] = None
        self._last_used: Optional[float] = None

    @property
    def loaded(self) -> bool:
        return self._proc is not None and self._proc.is_alive() and self._conn is not None

    @property
    def idle_seconds(self) -> Optional[float]:
        if not self.loaded or self._last_used is None:
            return None
        return round(max(0.0, time.monotonic() - self._last_used), 1)

    def ensure_loaded(self) -> int:
        if self.loaded:
            self._last_used = time.monotonic()
            return 0
        self.unload("restarting dead worker")
        parent_conn, child_conn = self._ctx.Pipe(duplex=True)
        proc = self._ctx.Process(
            target=_worker_main,
            args=(child_conn, self.model_id, self.device, self.quant, self.max_new_tokens),
            daemon=True,
        )
        proc.start()
        child_conn.close()
        try:
            reply = parent_conn.recv()
        except EOFError as exc:
            proc.join(timeout=2)
            parent_conn.close()
            raise RuntimeError("worker exited during startup") from exc
        if reply[0] != "ready":
            proc.join(timeout=2)
            parent_conn.close()
            raise RuntimeError(f"worker failed to load model: {reply[1]}")
        self._proc = proc
        self._conn = parent_conn
        self._last_used = time.monotonic()
        return int(reply[1])

    def transcribe(self, samples: np.ndarray, sr: int, lang: Optional[str], ctx: str) -> str:
        self.ensure_loaded()
        assert self._conn is not None
        payload = np.ascontiguousarray(samples, dtype=np.float32).tobytes()
        try:
            self._conn.send(("transcribe", payload, int(sr), lang, ctx))
            status, value = self._conn.recv()
        except (EOFError, BrokenPipeError, OSError) as exc:
            self.unload("worker pipe failed")
            raise RuntimeError(f"worker crashed during inference: {exc}") from exc
        self._last_used = time.monotonic()
        if status != "ok":
            raise RuntimeError(value)
        return str(value)

    def unload(self, reason: str = "idle") -> bool:
        proc = self._proc
        conn = self._conn
        self._proc = None
        self._conn = None
        self._last_used = None
        if proc is None and conn is None:
            return False
        if conn is not None:
            try:
                conn.send(("stop",))
            except OSError:
                pass
            try:
                conn.close()
            except OSError:
                pass
        if proc is not None and proc.is_alive():
            proc.join(timeout=5)
            if proc.is_alive():
                proc.terminate()
                proc.join(timeout=3)
            if proc.is_alive():
                proc.kill()
                proc.join(timeout=2)
        log.info("Unloaded %s (%s) — GPU VRAM freed", self.model_id, reason)
        return True


def build_app(
    worker: ModelWorker,
    default_lang: Optional[str],
    lazy: bool,
) -> FastAPI:
    infer_lock = asyncio.Lock()

    async def _idle_reaper() -> None:
        if worker.idle_timeout_s <= 0:
            return
        poll_s = max(1.0, min(15.0, worker.idle_timeout_s / 4.0))
        while True:
            await asyncio.sleep(poll_s)
            if not worker.loaded:
                continue
            idle = worker.idle_seconds
            if idle is not None and idle >= worker.idle_timeout_s:
                async with infer_lock:
                    idle_now = worker.idle_seconds
                    if worker.loaded and idle_now is not None and idle_now >= worker.idle_timeout_s:
                        await asyncio.to_thread(
                            worker.unload, f"idle for {int(idle_now)}s"
                        )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if not lazy:
            async with infer_lock:
                await asyncio.to_thread(worker.ensure_loaded)
        reaper = asyncio.create_task(_idle_reaper())
        try:
            yield
        finally:
            reaper.cancel()
            try:
                await reaper
            except asyncio.CancelledError:
                pass
            await asyncio.to_thread(worker.unload, "shutdown")

    app = FastAPI(title="voxwm Qwen3-ASR Server", lifespan=lifespan)

    @app.get("/")
    @app.get("/health")
    async def health():
        return {
            "status": "ok",
            "model": worker.model_id,
            "device": worker.device,
            "quant": worker.quant,
            "loaded": worker.loaded,
            "idle_timeout_s": worker.idle_timeout_s,
            "idle_s": worker.idle_seconds,
        }

    @app.post("/warmup")
    async def warmup():
        async with infer_lock:
            load_ms = await asyncio.to_thread(worker.ensure_loaded)
            return {"status": "ok", "loaded": worker.loaded, "load_ms": load_ms}

    @app.post("/unload")
    async def unload():
        async with infer_lock:
            unloaded = await asyncio.to_thread(worker.unload, "requested")
            return {"status": "ok", "loaded": worker.loaded, "unloaded": unloaded}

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
            try:
                text = await asyncio.to_thread(worker.transcribe, samples, int(sr), lang, ctx)
            except Exception as exc:
                log.exception("inference failed")
                raise HTTPException(status_code=500, detail=str(exc)) from exc
            ms = round((time.perf_counter() - t0) * 1000)
            log.info(
                "transcribed %dms audio in %dms (lang=%s ctx=%d): %r",
                round(len(samples) * 1000 / sr),
                ms,
                lang,
                len(ctx),
                text,
            )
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
    parser.add_argument(
        "--idle-timeout",
        type=int,
        default=1800,
        help="Unload model and free GPU VRAM after N seconds of inactivity (0 disables, default 1800 = 30m)",
    )
    parser.add_argument(
        "--lazy",
        action="store_true",
        help="Start with 0 MiB VRAM and load the model on the first /warmup or /inference request",
    )
    args = parser.parse_args()

    default_lang = resolve_language(args.language, None)
    worker = ModelWorker(
        model_id=args.model,
        device=args.device,
        quant=args.quant,
        max_new_tokens=args.max_new_tokens,
        idle_timeout_s=args.idle_timeout,
    )
    app = build_app(worker, default_lang, lazy=args.lazy)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
