import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as base, expect } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import { createApi } from "../src/api.js";
import { openDocumentStore } from "../src/document-store.js";

const START_TIME = 1_900_000_000_000;
const SESSION_DURATION = 15 * 60 * 1000;
const ACME_DOCUMENT = "/documents/acme-handbook";
const BEACON_DOCUMENT = "/documents/beacon-handbook";
const ACME_MEMBERSHIP = "/organizations/acme/members/shared-editor";

type Workspace = { databasePath: string; clock: { now: number } };

const test = base.extend<{ workspace: Workspace }>({
  workspace: async ({}, use) => {
    const directory = mkdtempSync(join(tmpdir(), "workspace-lifecycle-"));
    try {
      await use({
        databasePath: join(directory, "documents.sqlite"),
        clock: { now: START_TIME },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  baseURL: async ({ workspace }, use) => {
    const store = openDocumentStore(workspace.databasePath);
    const server = createApi(store, () => workspace.clock.now);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected the test server to listen on a TCP port");
      }
      await use(`http://127.0.0.1:${address.port}`);
    } finally {
      try {
        if (server.listening) await server[Symbol.asyncDispose]();
      } finally {
        store.close();
      }
    }
  },
});

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function signIn(request: APIRequestContext, credential: string, organizationId: string) {
  return request.post("/sessions", {
    headers: bearer(credential),
    data: { organizationId },
  });
}

async function session(request: APIRequestContext, credential: string, organizationId: string) {
  const response = await signIn(request, credential, organizationId);
  expect(response.status()).toBe(201);
  const result = await response.json();
  expect(typeof result.token).toBe("string");
  return result as { token: string; expiresAt: number };
}

function auditEvents(workspace: Workspace) {
  const connection = new DatabaseSync(workspace.databasePath, { readOnly: true });
  try {
    return connection.prepare(`
      SELECT event_type, organization_id, target_user_id, actor_user_id, occurred_at
      FROM membership_audit
      ORDER BY id
    `).all();
  } finally {
    connection.close();
  }
}

test("offboarding revokes Acme access immediately and preserves Beacon access", async ({ request, workspace }) => {
  const acme = await session(request, "demo-acme-editor", "acme");
  const beacon = await session(request, "demo-acme-editor", "beacon");
  const manager = await session(request, "demo-acme-manager", "acme");
  const acmeHeaders = bearer(acme.token);
  const beaconHeaders = bearer(beacon.token);

  const before = await request.patch(ACME_DOCUMENT, {
    headers: acmeHeaders,
    data: { content: "Edited before removal" },
  });
  expect(before.status()).toBe(200);
  const beforeDocument = await before.json();
  expect((await request.get(ACME_DOCUMENT, { headers: acmeHeaders })).status()).toBe(200);
  expect((await request.get(BEACON_DOCUMENT, { headers: beaconHeaders })).status()).toBe(200);
  expect((await request.get(BEACON_DOCUMENT, { headers: acmeHeaders })).status()).toBe(404);

  const remove = () => request.delete(ACME_MEMBERSHIP, { headers: bearer(manager.token) });
  expect((await remove()).status()).toBe(204);
  expect((await remove()).status()).toBe(204);

  expect((await request.get(ACME_DOCUMENT, { headers: acmeHeaders })).status()).toBe(401);
  expect((await request.patch(ACME_DOCUMENT, {
    headers: acmeHeaders,
    data: { content: "Edit with revoked session" },
  })).status()).toBe(401);
  for (const credential of ["demo-acme-editor", "demo-beacon-editor"]) {
    const freshSignIn = await signIn(request, credential, "acme");
    expect(freshSignIn.status()).toBe(403);
    expect(await freshSignIn.json()).toEqual({ error: "membership_required" });
  }
  const freshLegacyRequest = await request.patch(ACME_DOCUMENT, {
    headers: bearer("demo-acme-editor"),
    data: { content: "Edit with old fixture credential" },
  });
  expect(freshLegacyRequest.status()).toBe(403);
  expect(await freshLegacyRequest.json()).toEqual({ error: "membership_required" });

  const acmeViewer = await session(request, "demo-acme-viewer", "acme");
  const retained = await request.get(ACME_DOCUMENT, { headers: bearer(acmeViewer.token) });
  expect(retained.status()).toBe(200);
  expect(await retained.json()).toEqual(beforeDocument);
  const beaconWrite = await request.patch(BEACON_DOCUMENT, {
    headers: beaconHeaders,
    data: { content: "Beacon access survived" },
  });
  expect(beaconWrite.status()).toBe(200);
  const freshBeacon = await session(request, "demo-acme-editor", "beacon");
  const beaconRead = await request.get(BEACON_DOCUMENT, { headers: bearer(freshBeacon.token) });
  expect(beaconRead.status()).toBe(200);
  expect(await beaconRead.json()).toEqual(await beaconWrite.json());
  expect(auditEvents(workspace)).toEqual([{
    event_type: "membership.removed",
    organization_id: "acme",
    target_user_id: "shared-editor",
    actor_user_id: "acme-manager",
    occurred_at: START_TIME,
  }]);
});

test("sign-in derives tenant membership and document role on the server", async ({ request }) => {
  expect((await signIn(request, "invalid", "acme")).status()).toBe(401);
  expect((await signIn(request, "demo-acme-viewer", "beacon")).status()).toBe(403);
  const viewer = await session(request, "demo-acme-viewer", "acme");
  const headers = { ...bearer(viewer.token), "X-Role": "editor", "X-Organization-Id": "beacon" };
  expect((await request.get(ACME_DOCUMENT, { headers })).status()).toBe(200);
  expect((await request.get(BEACON_DOCUMENT, { headers })).status()).toBe(404);
  expect((await request.patch(ACME_DOCUMENT, { headers, data: { content: "Viewer edit" } })).status()).toBe(403);
});

test("offboarding requires a live manager session in the target organization", async ({ request, workspace }) => {
  const editor = await session(request, "demo-acme-editor", "acme");
  const foreignManager = await session(request, "demo-beacon-manager", "beacon");
  expect((await request.delete(ACME_MEMBERSHIP, { headers: bearer("demo-acme-manager") })).status()).toBe(401);
  expect((await request.delete(ACME_MEMBERSHIP, { headers: bearer(editor.token) })).status()).toBe(403);
  expect((await request.delete(ACME_MEMBERSHIP, { headers: bearer(foreignManager.token) })).status()).toBe(403);
  expect((await request.get(ACME_DOCUMENT, { headers: bearer(editor.token) })).status()).toBe(200);
  expect(auditEvents(workspace)).toEqual([]);
});

test("a session is valid before expiration and denied at the exact boundary", async ({ request, workspace }) => {
  const active = await session(request, "demo-acme-editor", "acme");
  expect(active.expiresAt).toBe(START_TIME + SESSION_DURATION);
  const headers = bearer(active.token);
  workspace.clock.now = active.expiresAt - 1;
  expect((await request.get(ACME_DOCUMENT, { headers })).status()).toBe(200);
  workspace.clock.now = active.expiresAt;
  expect((await request.get(ACME_DOCUMENT, { headers })).status()).toBe(401);
  expect((await request.patch(ACME_DOCUMENT, { headers, data: { content: "Expired edit" } })).status()).toBe(401);
  const fresh = await session(request, "demo-acme-editor", "acme");
  const read = await request.get(ACME_DOCUMENT, { headers: bearer(fresh.token) });
  expect(read.status()).toBe(200);
  expect(await read.json()).toEqual({
    id: "acme-handbook",
    organizationId: "acme",
    content: "Acme onboarding handbook.",
  });
});
