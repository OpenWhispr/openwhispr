#!/usr/bin/env python3
"""Convert OpenWhispr recordings to WAV for a local MERaLiON-3-ASR sidecar."""

from __future__ import annotations

import http.client
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

from shim_template import PORT, ShimHandler

SIDECAR_PORT = 8000


class MeralionShimHandler(ShimHandler):
    def transcribe(
        self, audio_path: str, model: str, language: str | None, prompt: str | None
    ) -> str:
        # MERaLiON selects the model, language and prompt on the server.
        boundary = uuid4().hex
        part_header = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n'
            "Content-Type: audio/wav\r\n\r\n"
        ).encode("ascii")
        closing_boundary = f"\r\n--{boundary}--\r\n".encode("ascii")
        body = part_header + Path(audio_path).read_bytes() + closing_boundary

        connection = http.client.HTTPConnection("127.0.0.1", SIDECAR_PORT, timeout=120)
        try:
            connection.request(
                "POST",
                "/v1/audio/transcriptions",
                body=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError(f"MERaLiON sidecar returned HTTP {response.status}")
            payload = json.load(response)
        except (OSError, http.client.HTTPException) as exc:
            raise RuntimeError(f"Could not reach MERaLiON on 127.0.0.1:{SIDECAR_PORT}") from exc
        except ValueError as exc:
            raise RuntimeError("MERaLiON sidecar returned invalid JSON") from exc
        finally:
            connection.close()

        text = payload.get("text") if isinstance(payload, dict) else None
        if not isinstance(text, str):
            raise RuntimeError("MERaLiON sidecar response is missing a text string")
        return text


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", PORT), MeralionShimHandler) as server:
        print(f"Set OpenWhispr's Self-Hosted Server URL to http://127.0.0.1:{PORT}")
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
