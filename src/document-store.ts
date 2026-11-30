import { DatabaseSync } from "node:sqlite";
import { organizations } from "./fixtures.js";
import { openIdentityStore } from "./identity-store.js";

export function openDocumentStore(path: string) {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        organization_id TEXT NOT NULL,
        id TEXT NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (organization_id, id)
      ) STRICT
    `);

    const insert = database.prepare(`
      INSERT INTO documents (organization_id, id, content)
      VALUES (?, ?, ?)
      ON CONFLICT (organization_id, id) DO NOTHING
    `);
    for (const { id, document } of organizations) {
      insert.run(id, document.id, document.content);
    }

    const select = database.prepare(`
      SELECT id, organization_id AS organizationId, content
      FROM documents
      WHERE organization_id = ? AND id = ?
    `);
    const update = database.prepare(`
      UPDATE documents
      SET content = ?
      WHERE organization_id = ? AND id = ?
      RETURNING id, organization_id AS organizationId, content
    `);

    return {
      identity: openIdentityStore(database),
      read: (organizationId: string, documentId: string) => select.get(organizationId, documentId),
      update: (organizationId: string, documentId: string, content: string) =>
        update.get(content, organizationId, documentId),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
