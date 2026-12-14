// The Postgres half of the synchronous bridge.
//
// better-sqlite3 is synchronous, and database.js is written that way from top
// to bottom: 770 prepared statements whose results are read on the next line.
// node-postgres is asynchronous and cannot be made otherwise, so the client
// lives here, on its own thread, and the calling thread blocks on an
// Atomics.wait until this thread writes the answer back into shared memory.
// The caller blocks either way; that is what better-sqlite3 does too.

const { parentPort, workerData } = require("node:worker_threads");
const v8 = require("node:v8");

const control = new Int32Array(workerData.control);
const buffer = new Uint8Array(workerData.data);
const capacity = buffer.length;

const STATE_IDLE = 0;
const STATE_CHUNK = 1;
const STATE_FINAL = 2;

// Hand one value back to the blocked thread, in capacity-sized pieces. The
// reader flips the state back to idle when it has copied a piece out.
function respond(value) {
  let payload;
  try {
    payload = v8.serialize(value);
  } catch (error) {
    payload = v8.serialize({ error: { message: String(error && error.message) } });
  }
  let offset = 0;
  for (;;) {
    const length = Math.min(capacity, payload.length - offset);
    buffer.set(payload.subarray(offset, offset + length), 0);
    offset += length;
    const final = offset >= payload.length;
    Atomics.store(control, 1, length);
    Atomics.store(control, 0, final ? STATE_FINAL : STATE_CHUNK);
    Atomics.notify(control, 0);
    if (final) return;
    while (Atomics.load(control, 0) !== STATE_IDLE) Atomics.wait(control, 0, STATE_CHUNK);
  }
}

let client = null;

// SQLite hands back text for dates and JSON, numbers for integers, Buffers for
// blobs, and 0/1 for booleans. Match that here so the app sees the same shapes
// whichever backend it is on.
function configureTypes(pgTypes) {
  const asText = (value) => value;
  const asNumber = (value) => (value === null ? null : Number(value));
  pgTypes.setTypeParser(20, asNumber); // int8
  pgTypes.setTypeParser(1700, asNumber); // numeric
  pgTypes.setTypeParser(16, (value) => (value === "t" ? 1 : 0)); // bool
  pgTypes.setTypeParser(114, asText); // json
  pgTypes.setTypeParser(3802, asText); // jsonb
  pgTypes.setTypeParser(1082, asText); // date
  pgTypes.setTypeParser(1114, asText); // timestamp
  pgTypes.setTypeParser(1184, asText); // timestamptz
}

// Only what the caller needs to rebuild a SQLite-shaped error; the catalog
// lookups that would name a constraint's columns live on the calling side,
// because a statement that failed inside a transaction leaves this connection
// unable to answer anything else.
function describeError(error) {
  return {
    message: error && error.message ? error.message : String(error),
    code: error && error.code,
    constraint: error && error.constraint,
    table: error && error.table,
    column: error && error.column,
    detail: error && error.detail,
  };
}

async function handle(message) {
  switch (message.op) {
    case "query": {
      const result = await client.query({
        text: message.text,
        values: message.values,
      });
      const results = Array.isArray(result) ? result : [result];
      const last = results[results.length - 1];
      return {
        rows: last.rows || [],
        rowCount: results.reduce((total, one) => total + (one.rowCount || 0), 0),
        fields: (last.fields || []).map((field) => ({
          name: field.name,
          dataTypeID: field.dataTypeID,
        })),
      };
    }
    case "close":
      if (client) await client.end();
      client = null;
      return { closed: true };
    default:
      throw new Error(`unknown database operation: ${message.op}`);
  }
}

async function connect() {
  const pg = require("pg");
  configureTypes(pg.types);
  client = new pg.Client(workerData.connection);
  await client.connect();
  // Everything the app creates lands in one schema, so a Postgres database can
  // host other things alongside it.
  const schema = workerData.schema;
  if (schema && schema !== "public") {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema.replace(/"/g, '""')}"`);
  }
  await client.query(`SET search_path TO "${String(schema).replace(/"/g, '""')}", public`);
  // SQLite's 'localtime' modifier follows the process; Postgres follows the
  // session, which defaults to the server's zone. Point the session at the
  // app's zone so a day boundary falls where the user sees it.
  if (workerData.timeZone) {
    try {
      await client.query(`SET TIME ZONE '${String(workerData.timeZone).replace(/'/g, "''")}'`);
    } catch {
      // An unrecognised zone leaves the server's default in place.
    }
  }
  if (workerData.statementTimeoutMs) {
    await client.query(`SET statement_timeout TO ${Number(workerData.statementTimeoutMs)}`);
  }
  return { connected: true, backendPid: client.processID };
}

parentPort.on("message", (message) => {
  const run = message.op === "connect" ? connect() : handle(message);
  run.then(
    (value) => respond({ value }),
    (error) => respond({ error: describeError(error) })
  );
});
