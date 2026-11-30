import { once } from "node:events";
import { test as base, expect } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import { createApi } from "../src/api.js";
import { openDocumentStore } from "../src/document-store.js";

const test = base.extend({
  baseURL: async ({}, use) => {
    const store = openDocumentStore(":memory:");
    const server = createApi(store);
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

const documents = [
  { id: "acme-handbook", organizationId: "acme", content: "Acme onboarding handbook." },
  { id: "beacon-handbook", organizationId: "beacon", content: "Beacon onboarding handbook." },
] as const;
const roles = ["viewer", "editor"] as const;

function auth(organizationId: string, role: (typeof roles)[number]) {
  return { Authorization: `Bearer demo-${organizationId}-${role}` };
}

async function expectDocumentsUnchanged(request: APIRequestContext) {
  for (const document of documents) {
    const response = await request.get(`/documents/${document.id}`, {
      headers: auth(document.organizationId, "viewer"),
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual(document);
  }
}

for (const own of documents) {
  const foreign = own.organizationId === "acme" ? documents[1] : documents[0];
  const ownPath = `/documents/${own.id}`;
  const foreignPath = `/documents/${foreign.id}`;

  test.describe(own.organizationId, () => {
    for (const role of roles) {
      test(`${role} can read the same-tenant document`, async ({ request }) => {
        const response = await request.get(ownPath, { headers: auth(own.organizationId, role) });
        expect(response.status()).toBe(200);
        expect(await response.json()).toEqual(own);
      });

      test(`${role} cannot read or update the other tenant's document`, async ({ request }) => {
        const headers = {
          ...auth(own.organizationId, role),
          "X-Organization-Id": foreign.organizationId,
          "X-Role": "editor",
        };
        const data = { content: "Cross-tenant edit" };
        const missingPath = "/documents/unknown-document";
        const foreignRead = await request.get(foreignPath, { headers });
        const missingRead = await request.get(missingPath, { headers });
        expect(foreignRead.status()).toBe(404);
        expect(missingRead.status()).toBe(404);
        const missingReadError = await missingRead.json();
        expect(missingReadError).toEqual({ error: "document_not_found" });
        expect(await foreignRead.json()).toEqual(missingReadError);

        const foreignWrite = await request.patch(foreignPath, { headers, data });
        const missingWrite = await request.patch(missingPath, { headers, data });
        expect(foreignWrite.status()).toBe(404);
        expect(missingWrite.status()).toBe(404);
        const missingWriteError = await missingWrite.json();
        expect(missingWriteError).toEqual({ error: "document_not_found" });
        expect(await foreignWrite.json()).toEqual(missingWriteError);
        await expectDocumentsUnchanged(request);
      });
    }

    test("editor can update the same-tenant document and a viewer can read it back", async ({ request }) => {
      const data = { content: "Updated onboarding handbook." };
      const response = await request.patch(ownPath, {
        headers: auth(own.organizationId, "editor"),
        data,
      });
      const updated = { ...own, ...data };
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual(updated);

      const readBack = await request.get(ownPath, { headers: auth(own.organizationId, "viewer") });
      expect(readBack.status()).toBe(200);
      expect(await readBack.json()).toEqual(updated);

      const other = await request.get(foreignPath, { headers: auth(foreign.organizationId, "viewer") });
      expect(other.status()).toBe(200);
      expect(await other.json()).toEqual(foreign);
    });

    test("viewer cannot update the same-tenant document even with an editor header", async ({ request }) => {
      const response = await request.patch(ownPath, {
        headers: { ...auth(own.organizationId, "viewer"), "X-Role": "editor" },
        data: { content: "Viewer edit" },
      });
      expect(response.status()).toBe(403);
      expect(await response.json()).toEqual({ error: "editor_required" });
      await expectDocumentsUnchanged(request);
    });
  });
}

for (const credentials of ["missing", "invalid"] as const) {
  test(`${credentials} credentials deny reads and writes`, async ({ request }) => {
    const path = "/documents/acme-handbook";
    const headers = credentials === "invalid" ? { Authorization: "Bearer unknown-token" } : undefined;
    const read = await request.get(path, { headers });
    expect(read.status()).toBe(401);
    expect(read.headers()["www-authenticate"]).toBe('Bearer realm="documents"');

    const write = await request.patch(path, { headers, data: { content: "Unauthenticated edit" } });
    expect(write.status()).toBe(401);
    await expectDocumentsUnchanged(request);
  });
}

test("an editor cannot change document ownership through the update body", async ({ request }) => {
  const response = await request.patch("/documents/acme-handbook", {
    headers: auth("acme", "editor"),
    data: { content: "Ownership edit", organizationId: "beacon" },
  });
  expect(response.status()).toBe(400);
  expect(await response.json()).toEqual({ error: "expected_content_only" });
  await expectDocumentsUnchanged(request);
});
