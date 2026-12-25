import os
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.dirname(__file__))
import fonadalabs_shim as shim


class FonadaShimTests(unittest.TestCase):
    def test_wav_chunks_are_under_upload_cap_and_valid_wav(self):
        fd, path = tempfile.mkstemp(suffix=".wav")
        os.close(fd)
        try:
            with wave.open(path, "wb") as audio:
                audio.setnchannels(1)
                audio.setsampwidth(2)
                audio.setframerate(16000)
                audio.writeframes(b"\0\0" * (16000 * 12))
            chunks = list(shim.wav_chunks(path))
            self.assertGreaterEqual(len(chunks), 1)
            self.assertTrue(all(len(chunk) <= shim.MAX_REQUEST_BYTES for chunk in chunks))
            with wave.open(__import__("io").BytesIO(chunks[0]), "rb") as first:
                self.assertEqual(first.getframerate(), 16000)
                self.assertEqual(first.getnchannels(), 1)
        finally:
            os.remove(path)

    def test_fonada_endpoint_is_v3(self):
        self.assertEqual(shim.ENDPOINT, "https://api.fonada.ai/v3/asr/transcribe")


if __name__ == "__main__":
    unittest.main()
