// Which database the app opens, and how to reach it.
//
// SQLite stays the default: it needs no server and it is what a desktop
// install expects. Postgres is opt-in, either through the environment or
// through a database.json next to the rest of the app's data, so a user can
// point the app at a server they already run without rebuilding it.

const fs = require("node:fs");
const path = require("node:path");

const CONFIG_FILE = "database.json";
const DEFAULT_SCHEMA = "openwhispr";

function readConfigFile(userDataPath) {
  if (!userDataPath) return {};
  try {
    const raw = fs.readFileSync(path.join(userDataPath, CONFIG_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // No file, unreadable file, or malformed JSON: SQLite as usual.
    return {};
  }
}

function connectionFromUrl(url) {
  // node-postgres parses a connection string itself; passing it through keeps
  // sslmode, socket paths and every other option working as documented.
  return { connectionString: url };
}

/**
 * Resolve the backend for this run.
 *
 * Order of precedence: environment, then database.json, then SQLite. Setting
 * OPENWHISPR_DATABASE_URL is enough on its own — naming a connection is a
 * clear enough statement of intent.
 */
function resolveDatabaseConfig({ userDataPath, env = process.env } = {}) {
  const file = readConfigFile(userDataPath);
  const url = env.OPENWHISPR_DATABASE_URL || file.url || file.connectionString || null;
  const requested = (env.OPENWHISPR_DB_BACKEND || file.backend || "").toLowerCase();

  const backend =
    requested === "postgres" || requested === "postgresql"
      ? "postgres"
      : requested === "sqlite"
        ? "sqlite"
        : url
          ? "postgres"
          : "sqlite";

  if (backend !== "postgres") return { backend: "sqlite" };

  if (!url && !file.connection) {
    throw new Error(
      "The Postgres backend is selected but no connection was given. Set " +
        "OPENWHISPR_DATABASE_URL, or add a url to database.json in the app's data folder."
    );
  }

  const development = env.NODE_ENV === "development";
  const baseSchema = env.OPENWHISPR_DB_SCHEMA || file.schema || DEFAULT_SCHEMA;
  return {
    backend: "postgres",
    connection: url ? connectionFromUrl(url) : file.connection,
    schema: development ? `${baseSchema}_dev` : baseSchema,
    connectTimeoutMs:
      Number(env.OPENWHISPR_DB_CONNECT_TIMEOUT_MS || file.connectTimeoutMs || 0) || undefined,
    queryTimeoutMs:
      Number(env.OPENWHISPR_DB_QUERY_TIMEOUT_MS || file.queryTimeoutMs || 0) || undefined,
    statementTimeoutMs:
      Number(env.OPENWHISPR_DB_STATEMENT_TIMEOUT_MS || file.statementTimeoutMs || 0) || undefined,
    bufferBytes: Number(env.OPENWHISPR_DB_BUFFER_BYTES || file.bufferBytes || 0) || undefined,
  };
}

module.exports = { CONFIG_FILE, DEFAULT_SCHEMA, resolveDatabaseConfig };
