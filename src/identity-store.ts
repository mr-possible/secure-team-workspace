import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { members } from "./fixtures.js";

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function openIdentityStore(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS memberships (
      organization_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
      can_manage INTEGER NOT NULL CHECK (can_manage IN (0, 1)),
      removed_at INTEGER,
      PRIMARY KEY (organization_id, user_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sessions (
      token_digest TEXT PRIMARY KEY NOT NULL,
      organization_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (organization_id, user_id) REFERENCES memberships (organization_id, user_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS sessions_by_membership ON sessions (organization_id, user_id);

    CREATE TABLE IF NOT EXISTS membership_audit (
      id INTEGER PRIMARY KEY,
      event_type TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    ) STRICT;
  `);

  const seed = database.prepare(`
    INSERT INTO memberships (organization_id, user_id, role, can_manage)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (organization_id, user_id) DO NOTHING
  `);
  for (const member of members) {
    seed.run(member.organizationId, member.userId, member.role, Number(member.canManage));
  }

  const selectMembership = database.prepare(`
    SELECT role, can_manage AS canManage
    FROM memberships
    WHERE organization_id = ? AND user_id = ? AND removed_at IS NULL
  `);
  const insertSession = database.prepare(`
    INSERT INTO sessions (token_digest, organization_id, user_id, expires_at)
    VALUES (?, ?, ?, ?)
  `);
  const selectSession = database.prepare(`
    SELECT user_id AS userId, organization_id AS organizationId
    FROM sessions
    WHERE token_digest = ? AND expires_at > ?
  `);
  const removeMember = database.prepare(`
    UPDATE memberships SET removed_at = ?
    WHERE organization_id = ? AND user_id = ? AND removed_at IS NULL
  `);
  const revokeSessions = database.prepare(`
    DELETE FROM sessions WHERE organization_id = ? AND user_id = ?
  `);
  const recordRemoval = database.prepare(`
    INSERT INTO membership_audit (event_type, organization_id, target_user_id, actor_user_id, occurred_at)
    VALUES ('membership.removed', ?, ?, ?, ?)
  `);

  return {
    membership(organizationId: string, userId: string) {
      const row = selectMembership.get(organizationId, userId);
      if (row?.role === "viewer" || row?.role === "editor") {
        return { role: row.role, canManage: row.canManage === 1 };
      }
    },
    createSession(organizationId: string, userId: string, expiresAt: number) {
      const token = `session-${randomBytes(32).toString("base64url")}`;
      insertSession.run(digest(token), organizationId, userId, expiresAt);
      return { token, expiresAt };
    },
    session(token: string, now: number) {
      const row = selectSession.get(digest(token), now);
      if (typeof row?.userId === "string" && typeof row.organizationId === "string") {
        return { userId: row.userId, organizationId: row.organizationId };
      }
    },
    removeMembership(organizationId: string, userId: string, actorUserId: string, now: number) {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = removeMember.run(now, organizationId, userId);
        if (result.changes !== 0) {
          revokeSessions.run(organizationId, userId);
          recordRemoval.run(organizationId, userId, actorUserId, now);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
