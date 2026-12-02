const { parentPort, workerData } = require("node:worker_threads");
const tar = require("tar");
const { extractBzip2Tar, readBzip2Tar } = require("../helpers/bzip2Tar");
const { assertSafeModelArchiveEntry } = require("../helpers/modelArchiveIntegrity");

async function processArchive({ operation, archivePath, expectedRoot, extractDir, maxBytes }) {
  if (operation === "extract") {
    await extractBzip2Tar(archivePath, extractDir);
    return;
  }
  if (operation !== "validate") throw new Error("Unknown model archive operation");
  let count = 0;
  let size = 0;
  const names = new Map();
  // Checking a large archive takes minutes, so report how much of the file has been read.
  let read = 0;
  let reported = 0;
  const onBytesRead = (bytes) => {
    read += bytes;
    if (read - reported >= 8 * 1024 * 1024) {
      reported = read;
      parentPort.postMessage({ bytesRead: read });
    }
  };
  await readBzip2Tar(
    archivePath,
    (input) =>
      tar.list({
        input,
        strict: true,
        // A throw here stops the read and rejects the listing.
        onEntry(entry) {
          const key = assertSafeModelArchiveEntry(entry, expectedRoot);
          // An exact repeat (a tar append) is fine; a case variant or a file/directory
          // swap would overwrite another entry on macOS and Windows.
          const seen = names.get(key);
          if (seen && (seen.path !== entry.path || seen.type !== entry.type))
            throw new Error("Model archive entries collide by case or type");
          names.set(key, { path: entry.path, type: entry.type });
          count += 1;
          size += entry.size;
          if (count > 100000 || size > maxBytes) throw new Error("Model archive exceeds limits");
        },
      }),
    { onBytesRead }
  );
  if (!count) throw new Error("Empty model archive");
}

processArchive(workerData).then(
  () => parentPort.postMessage({ success: true }),
  (error) => parentPort.postMessage({ error: error.message })
);
