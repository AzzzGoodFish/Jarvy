import type { DatabaseSync } from "node:sqlite";

/** Schema v39: allows `auth_type = 'cli'` on `provider_connections` for official CLI-backed providers (e.g. `agy`). */
export function migrateCliProviders(db: DatabaseSync): void {
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version >= 39) return;
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE provider_connections_next (
        id TEXT PRIMARY KEY,
        provider_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('builtin','custom')),
        auth_type TEXT NOT NULL DEFAULT 'api_key' CHECK(auth_type IN ('api_key','oauth','cli')),
        base_url TEXT NOT NULL,
        api TEXT NOT NULL,
        headers_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        owner_id TEXT REFERENCES members(id)
      );
      INSERT INTO provider_connections_next(id,provider_name,display_name,kind,auth_type,base_url,api,headers_json,created_at,updated_at,owner_id)
        SELECT id,provider_name,display_name,kind,auth_type,base_url,api,headers_json,created_at,updated_at,owner_id
        FROM provider_connections;
      DROP TABLE provider_connections;
      ALTER TABLE provider_connections_next RENAME TO provider_connections;
      PRAGMA user_version=39;
    `);
    if (db.prepare("PRAGMA foreign_key_check").all().length) {
      throw new Error("CLI provider migration left invalid foreign-key references");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
