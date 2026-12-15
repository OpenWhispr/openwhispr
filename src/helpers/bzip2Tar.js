const fs = require("node:fs");
const { PassThrough } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const tar = require("tar");
const unbzip2 = require("unbzip2-stream");

async function readBzip2Tar(archivePath, read, { onBytesRead } = {}) {
  const source = fs.createReadStream(archivePath);
  if (onBytesRead) source.on("data", (chunk) => onBytesRead(chunk.length));
  await pipeline(source, unbzip2(), new PassThrough(), async (archive) => {
    // tar stops at its end marker. Keep the stream open and drain any padding so
    // the pipeline can finish checking the bzip2 trailer and closing the file.
    await read(archive.iterator({ destroyOnReturn: false }));
    archive.resume();
  });
}

function extractBzip2Tar(archivePath, cwd) {
  return readBzip2Tar(archivePath, (input) => tar.extract({ input, cwd }));
}

module.exports = { readBzip2Tar, extractBzip2Tar };
