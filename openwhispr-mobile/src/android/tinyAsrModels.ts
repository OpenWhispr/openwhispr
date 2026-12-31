const SOURCE =
  'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models';

// Apache-2.0; see docs/android/tinyasr.md. The native engine unpacks the files and picks the pack.
export const TINYASR_MODELS = {
  tinyasr: {
    title: 'TinyASR',
    kind: 'speech',
    bytes: 70291291,
    unpackedBytes: 80584060,
    files: [
      {
        name: 'en-es-it-pt.tzf.gz',
        bytes: 32201841,
        sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
        url: `${SOURCE}/en-es-it-pt.tzf.gz`,
      },
      {
        name: 'fr-de.tzf.gz',
        bytes: 32274593,
        sha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226',
        url: `${SOURCE}/fr-de.tzf.gz`,
      },
      {
        name: 'silero_vad.onnx.gz',
        bytes: 1936861,
        sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13',
        url: `${SOURCE}/silero_vad.onnx.gz`,
      },
      {
        name: 'tinylid.bin.gz',
        bytes: 3877996,
        sha256: '40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876',
        url: `${SOURCE}/tinylid.bin.gz`,
      },
    ],
  },
} as const;
