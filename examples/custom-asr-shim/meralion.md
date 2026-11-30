# MERaLiON-3-ASR for Singaporean English and Singlish

A*STAR's MERaLiON-3-3B-ASR transcribes Singaporean English and speech that switches between English and regional languages. OpenWhispr records WebM by default. The shim uses ffmpeg to convert recordings to 16 kHz mono WAV for the MERaLiON server. [Model card](https://huggingface.co/MERaLiON/MERaLiON-3-3B-ASR)

1. On a Linux machine with a CUDA GPU that can run the model, start the MERaLiON sidecar in a Python environment. [Server setup](https://github.com/YingxuH/MERaLiON-3-ASR#serving-openai-compatible-http)

   ```sh
   pip install meralion-3-asr
   meralion-3-asr serve --model MERaLiON/MERaLiON-3-3B-ASR --host 127.0.0.1 --port 8000
   ```

2. If the GPU is on another machine, forward the sidecar's loopback port from your OpenWhispr computer:

   ```sh
   ssh -N -L 127.0.0.1:8000:127.0.0.1:8000 user@gpu-host
   ```

3. On the computer running OpenWhispr, make sure ffmpeg is on your PATH. From the repository root, run:

   ```sh
   python3 examples/custom-asr-shim/meralion_shim.py
   ```

4. In **Settings → Transcription → Self-Hosted**, set **Server URL** to `http://127.0.0.1:8765`, leave **Model** blank, and dictate a short clip. The sidecar selects its configured model and automatically handles language mixing. It uses its own transcription prompt.

The shim runs on your computer and sends audio to the sidecar you started. With the SSH setup, audio is processed on the GPU host.

## Test the shim

With ffmpeg installed, run this from the repository root to test a WebM recording through the shim against a mock MERaLiON server.

```sh
python3 examples/custom-asr-shim/test_shim.py
```
