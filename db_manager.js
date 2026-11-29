import Database from "better-sqlite3";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DB_PATH = path.join(__dirname, "robots_data.db");

let activeManager = null;

function initSchema(db) {
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      rank INTEGER
    );
  `);

  const columns = db.pragma("table_info(sites)");
  const rankColumnExists = columns.some((col) => col.name === "rank");
  if (!rankColumnExists) {
    db.exec("ALTER TABLE sites ADD COLUMN rank INTEGER");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS blocked_agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL,
      user_agent TEXT NOT NULL,
      FOREIGN KEY(site_id) REFERENCES sites(id) ON DELETE CASCADE
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_user_agent ON blocked_agents (user_agent);
  `);
}

export function createDbManager(
  customDbPath = DEFAULT_DB_PATH,
  { verbose = false } = {}
) {
  const dbOptions = verbose ? { verbose: console.log } : {};
  const db = new Database(customDbPath, dbOptions);

  const prepareStatements = () => ({
    insertSiteStmt: db.prepare(
      "INSERT OR IGNORE INTO sites (url, rank) VALUES (?, ?)"
    ),
    updateSiteRankStmt: db.prepare(
      "UPDATE sites SET rank = COALESCE(?, rank) WHERE id = ?"
    ),
    deleteAgentsStmt: db.prepare(
      "DELETE FROM blocked_agents WHERE site_id = ?"
    ),
    insertAgentStmt: db.prepare(
      "INSERT INTO blocked_agents (site_id, user_agent) VALUES (?, ?)"
    ),
    findSiteIdStmt: db.prepare("SELECT id FROM sites WHERE url = ?"),
  });

  initSchema(db);
  let stmts = prepareStatements();

  const addScanResult = db.transaction((siteUrl, blockedAgents = [], rank = null) => {
    const siteInfo = stmts.findSiteIdStmt.get(siteUrl);
    let siteId;
    if (!siteInfo) {
      const info = stmts.insertSiteStmt.run(siteUrl, rank);
      siteId = info.lastInsertRowid;
      if (!siteId && info.changes === 0) {
        const existingSite = stmts.findSiteIdStmt.get(siteUrl);
        if (!existingSite) {
          console.error(
            `Failed to find existing site ID for ${siteUrl} after IGNORE.`
          );
          return;
        }
        siteId = existingSite.id;
      }
    } else {
      siteId = siteInfo.id;
      if (rank !== null && rank !== undefined) {
        stmts.updateSiteRankStmt.run(rank, siteId);
      }
    }

    if (siteId) {
      stmts.deleteAgentsStmt.run(siteId);
      const uniqueAgents = new Set(blockedAgents);
      for (const agent of uniqueAgents) {
        if (typeof agent === "string" && agent.length > 0 && agent.length < 512) {
          stmts.insertAgentStmt.run(siteId, agent);
        } else {
          console.warn(
            `Skipping potentially invalid or long agent for site ID ${siteId}: ${String(
              agent
            ).substring(0, 100)}...`
          );
        }
      }
    }
  });

  const queryBlockedAgentsReport = () => {
    const stmt = db.prepare(`
      SELECT user_agent, COUNT(*) as block_count
      FROM blocked_agents
      GROUP BY user_agent
      ORDER BY block_count DESC, user_agent ASC
    `);
    return stmt.all();
  };

  const querySitesWithNoBlockedAgentsCount = () => {
    const stmt = db.prepare(`
      SELECT COUNT(s.id) as count
      FROM sites s
      LEFT JOIN blocked_agents ba ON s.id = ba.site_id
      WHERE ba.site_id IS NULL
    `);
    return stmt.get();
  };

  const reset = () => {
    db.exec("DROP TABLE IF EXISTS blocked_agents;");
    db.exec("DROP TABLE IF EXISTS sites;");
    initSchema(db);
    stmts = prepareStatements();
  };

  const close = () => {
    if (db.open) {
      db.close();
    }
  };

  return {
    db,
    dbPath: customDbPath,
    addScanResult,
    queryBlockedAgentsReport,
    querySitesWithNoBlockedAgentsCount,
    resetDb: reset,
    close,
  };
}

export function initDb(customDbPath = DEFAULT_DB_PATH, options = {}) {
  if (
    activeManager &&
    activeManager.db.open &&
    activeManager.dbPath === customDbPath
  ) {
    return activeManager;
  }

  if (activeManager && activeManager.db.open) {
    activeManager.close();
  }

  activeManager = createDbManager(customDbPath, options);
  return activeManager;
}

export function resetDb(customDbPath = DEFAULT_DB_PATH) {
  const manager = initDb(customDbPath);
  manager.resetDb();
  return manager;
}

export function closeDb() {
  if (activeManager) {
    activeManager.close();
    activeManager = null;
  }
}

process.on("exit", closeDb);
