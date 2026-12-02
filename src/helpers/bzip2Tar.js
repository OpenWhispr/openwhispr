const fs = require("node:fs");
const { PassThrough } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const tar = require("tar");
const unbzip2 = require("unbzip2-stream");

// tar reads web streams and async iterables, and unbzip2-stream is a legacy stream that is
// neither, so the decompressed archive goes through a PassThrough, which `read` gets as tar's
// `input`. The promise settles once the file is closed.
async function readBzip2Tar(archivePath, read, { onBytesRead } = {}) {
  const source = fs.createReadStream(archivePath);
  if (onBytesRead) source.on("data", (chunk) => onBytesRead(chunk.length));
  const archive = new PassThrough();
  // A read or decompression error reaches tar: pipeline destroys `archive` with it. The
  // pipeline's own rejection is handled at once, because tar ends its read by destroying
  // `archive` while it may still be writing files, and an unhandled rejection is fatal.
  const closed = pipeline(source, unbzip2(), archive).catch(() => {});
  try {
    await read(archive);
  } finally {
    archive.destroy();
    await closed;
  }
}

function extractBzip2Tar(archivePath, cwd) {
  return readBzip2Tar(archivePath, (input) => tar.extract({ input, cwd }));
}

module.exports = { readBzip2Tar, extractBzip2Tar };
