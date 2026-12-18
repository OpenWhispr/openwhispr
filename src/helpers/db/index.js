// One place that opens a database, whichever backend is configured.
//
// Callers keep writing better-sqlite3 code; what comes back is either a real
// better-sqlite3 handle or the Postgres stand-in, which answers the same
// calls. The SQLite module is required lazily so a Postgres install never
// needs its native binding built.

const { resolveDatabaseConfig } = require("./config");

// Each logical SQLite file becomes its own Postgres schema, so the main
// database and the activation bookkeeping stay as separate as their files are.
function schemaFor(config, role) {
  return role && role !== "main" ? `${config.schema}_${role}` : config.schema;
}

/**
 * Open a database.
 *
 * @param {object} options
 * @param {string} options.filePath Where SQLite would keep this database.
 * @param {string} [options.role]   Which of the app's databases this is.
 * @param {string} [options.userDataPath] Folder holding database.json.
 */
function openDatabase({ filePath, role = "main", userDataPath, env } = {}) {
  const config = resolveDatabaseConfig({ userDataPath, env });
  if (config.backend === "sqlite") {
    const Database = require("better-sqlite3");
    return new Database(filePath);
  }
  const { PgDatabase } = require("./pgDatabase");
  return new PgDatabase({ ...config, schema: schemaFor(config, role), label: filePath });
}

function describeBackend({ userDataPath, env } = {}) {
  try {
    const config = resolveDatabaseConfig({ userDataPath, env });
    return config.backend;
  } catch {
    return "sqlite";
  }
}

module.exports = { describeBackend, openDatabase, resolveDatabaseConfig };
