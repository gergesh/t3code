import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keyed by project and path, not by thread: a render is reviewed across many threads, and a
  // re-render under the same path keeps its comments, told apart by `fingerprint`.
  yield* sql`
    CREATE TABLE IF NOT EXISTS media_comments (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      path TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER,
      region_json TEXT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sent_at TEXT,
      PRIMARY KEY (project_id, id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_media_comments_project_path
    ON media_comments (project_id, path, start_ms)
  `;
});
