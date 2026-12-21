#!/usr/bin/env python3
"""OpenWhispr -> FonadaLabs Kapture 3.1 compatibility shim.

OpenWhispr speaks the OpenAI ``/audio/transcriptions`` protocol while
FonadaLabs uses ``POST /v3/asr/transcribe`` with ``file`` and ``language_id``.
The shim also splits converted audio into 19 MiB-safe PCM WAV chunks, so long
imports do not exceed the provider upload cap.
"""
from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("FONADA_SHIM_PORT", "8765"))
ENDPOINT = "https://api.fonada.ai/v3/asr/transcribe"
API_KEY = os.environ.get("FONADALABS_API_KEY", "").strip()
MAX_REQUEST_BYTES = 19_000_000
MAX_BODY_BYTES = 25 * 1024 * 1024


def parse_multipart(body: bytes, content_type: str):
    import re
    match = re.search(r'boundary="?([^";]+)', content_type)
    if not match:
        raise ValueError("missing multipart boundary")
    boundary = b"--" + match.group(1).encode()
    fields, files = {}, {}
    for part in body.split(boundary):
        if not part or part.startswith(b"--"):
            continue
        part = part.strip(b"\r\n")
        if b"\r\n\r\n" not in part:
            continue
        raw, data = part.split(b"\r\n\r\n", 1)
        headers = raw.decode("utf-8", "replace")
        name = re.search(r'name="([^"]+)"', headers)
        if not name:
            continue
        filename = re.search(r'filename="([^"]*)"', headers)
        if filename:
            files[name.group(1)] = (filename.group(1), data)
        else:
            fields[name.group(1)] = data.decode("utf-8", "replace")
    return fields, files


def convert_audio(path: str) -> str:
    fd, out = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    try:
        subprocess.run(["ffmpeg", "-y", "-i", path, "-ar", "16000", "-ac", "1", "-f", "wav", out],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        if os.path.exists(out): os.remove(out)
        raise
    return out


def wav_chunks(path: str):
    with wave.open(path, "rb") as source:
        params = source.getparams()
        bytes_per_frame = params.nchannels * params.sampwidth
        frames = max(1, (MAX_REQUEST_BYTES - 4096) // bytes_per_frame)
        while True:
            data = source.readframes(frames)
            if not data:
                break
            buf = io.BytesIO()
            with wave.open(buf, "wb") as chunk:
                chunk.setparams(params)
                chunk.writeframes(data)
            yield buf.getvalue()


def _multipart(audio: bytes, language: str) -> tuple[bytes, str]:
    boundary = "----fonada-openwhispr"
    parts = []
    def field(name: str, value: str):
        parts.extend([f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode()])
    field("language_id", language)
    parts.extend([f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n".encode(), audio, b"\r\n", f"--{boundary}--\r\n".encode()])
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def transcribe(path: str, language: str | None, prompt: str | None) -> str:
    if not API_KEY:
        raise RuntimeError("FONADALABS_API_KEY is not set")
    lang = (language or "auto").strip()
    texts = []
    for audio in wav_chunks(path):
        body, content_type = _multipart(audio, lang)
        request = urllib.request.Request(ENDPOINT, data=body, method="POST",
            headers={"Authorization": f"Bearer {API_KEY}", "Content-Type": content_type})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(request, timeout=600) as response:
                    payload = json.loads(response.read().decode("utf-8"))
                texts.append(str(payload.get("text", "")))
                break
            except urllib.error.HTTPError as exc:
                if exc.code not in (429, 502, 503, 504) or attempt == 2:
                    detail = exc.read().decode("utf-8", "replace")[:500]
                    raise RuntimeError(f"FonadaLabs HTTP {exc.code}: {detail}") from exc
                delay = 5
                try: delay = max(5, min(120, int(exc.headers.get("Retry-After", "5"))))
                except ValueError: pass
                time.sleep(delay)
    return " ".join(t for t in texts if t).strip()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def send_json(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def do_POST(self):
        if self.path.rstrip("/") not in ("/audio/transcriptions", "/v1/audio/transcriptions"):
            return self.send_json(404, {"error": "not found"})
        try: length = int(self.headers.get("Content-Length", "0"))
        except ValueError: return self.send_json(400, {"error": "invalid Content-Length"})
        if length <= 0 or length > MAX_BODY_BYTES: return self.send_json(413, {"error": "request body too large or empty"})
        try:
            fields, files = parse_multipart(self.rfile.read(length), self.headers.get("Content-Type", ""))
            if "file" not in files: raise ValueError("missing file field")
            name, data = files["file"]
            fd, source = tempfile.mkstemp(suffix=os.path.splitext(name)[1] or ".webm"); os.close(fd)
            with open(source, "wb") as handle: handle.write(data)
            wav = convert_audio(source)
            text = transcribe(wav, fields.get("language"), fields.get("prompt"))
            self.send_json(200, {"text": text, "object": "transcription"})
        except Exception as exc:
            self.send_json(502 if "FonadaLabs HTTP" in str(exc) else 500, {"error": str(exc)})
        finally:
            for candidate in (locals().get("source"), locals().get("wav")):
                if candidate and os.path.exists(candidate): os.remove(candidate)


if __name__ == "__main__":
    print(f"FonadaLabs shim listening on http://localhost:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
