import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { openDocumentStore } from "./document-store.js";
import { bearerToken, resolveFixtureIdentity } from "./identity-adapter.js";

const MAX_BODY_BYTES = 16 * 1024;
const SESSION_TTL_MS = 15 * 60 * 1000;
const documentNotFound = { error: "document_not_found" };

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function unauthorized(response: ServerResponse): void {
  response.setHeader("WWW-Authenticate", 'Bearer realm="documents"');
  json(response, 401, { error: "authentication_required" });
}

function methodAllowed(request: IncomingMessage, response: ServerResponse, ...methods: string[]): boolean {
  if (request.method !== undefined && methods.includes(request.method)) return true;
  response.setHeader("Allow", methods.join(", "));
  json(response, 405, { error: "method_not_allowed" });
  return false;
}

async function readJson(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
  const mediaType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    json(response, 415, { error: "expected_json" });
    return;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      response.setHeader("Connection", "close");
      json(response, 413, { error: "body_too_large" });
      return;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    json(response, 400, { error: "invalid_json" });
  }
}

function singleStringField(payload: unknown, field: string): string | undefined {
  if (typeof payload !== "object" || payload === null || Object.keys(payload).length !== 1 ||
      !Object.hasOwn(payload, field)) return;
  const value = (payload as Record<string, unknown>)[field];
  if (typeof value === "string") return value;
}

export function createApi(store: ReturnType<typeof openDocumentStore>, now: () => number = Date.now) {
  function sessionActor(token: string) {
    const session = store.identity.session(token, now());
    if (session === undefined) return;
    const membership = store.identity.membership(session.organizationId, session.userId);
    if (membership !== undefined) return { ...session, ...membership };
  }

  function documentActor(token: string | undefined, response: ServerResponse) {
    if (token === undefined) {
      unauthorized(response);
      return;
    }

    const identity = resolveFixtureIdentity(token);
    if (identity !== undefined) {
      const organizationId = identity.defaultOrganizationId;
      const membership = store.identity.membership(organizationId, identity.userId);
      if (membership !== undefined) return { organizationId, ...membership };
      json(response, 403, { error: "membership_required" });
      return;
    }

    const actor = sessionActor(token);
    if (actor !== undefined) return actor;
    unauthorized(response);
  }

  async function signIn(request: IncomingMessage, response: ServerResponse, token: string | undefined) {
    if (!methodAllowed(request, response, "POST")) return;
    const identity = token === undefined ? undefined : resolveFixtureIdentity(token);
    if (identity === undefined) {
      unauthorized(response);
      return;
    }

    const payload = await readJson(request, response);
    if (payload === undefined) return;
    const organizationId = singleStringField(payload, "organizationId");
    if (organizationId === undefined || organizationId.length === 0) {
      json(response, 400, { error: "expected_organization_id_only" });
      return;
    }

    if (store.identity.membership(organizationId, identity.userId) === undefined) {
      json(response, 403, { error: "membership_required" });
      return;
    }
    const session = store.identity.createSession(organizationId, identity.userId, now() + SESSION_TTL_MS);
    json(response, 201, session);
  }

  function removeMembership(
    request: IncomingMessage,
    response: ServerResponse,
    token: string | undefined,
    organizationId: string,
    targetUserId: string,
  ) {
    if (!methodAllowed(request, response, "DELETE")) return;
    const actor = token === undefined ? undefined : sessionActor(token);
    if (actor === undefined) {
      unauthorized(response);
      return;
    }
    if (actor.organizationId !== organizationId || !actor.canManage) {
      json(response, 403, { error: "membership_management_forbidden" });
      return;
    }

    store.identity.removeMembership(organizationId, targetUserId, actor.userId, now());
    response.writeHead(204, { "Cache-Control": "no-store" }).end();
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?")[0] ?? "";
    const token = bearerToken(request.headers.authorization);
    if (path === "/sessions") {
      await signIn(request, response, token);
      return;
    }
    const membershipRoute = /^\/organizations\/([a-z0-9-]+)\/members\/([a-z0-9-]+)$/.exec(path);
    if (membershipRoute !== null) {
      removeMembership(request, response, token, membershipRoute[1], membershipRoute[2]);
      return;
    }

    const documentId = /^\/documents\/([a-z0-9-]+)$/.exec(path)?.[1];
    if (documentId === undefined) {
      json(response, 404, { error: "route_not_found" });
      return;
    }
    if (!methodAllowed(request, response, "GET", "PATCH")) return;

    const actor = documentActor(token, response);
    if (actor === undefined) return;
    const document = store.read(actor.organizationId, documentId);
    if (document === undefined) {
      json(response, 404, documentNotFound);
      return;
    }
    if (request.method === "GET") {
      json(response, 200, document);
      return;
    }
    if (actor.role !== "editor") {
      json(response, 403, { error: "editor_required" });
      return;
    }

    const payload = await readJson(request, response);
    if (payload === undefined) return;
    const content = singleStringField(payload, "content");
    if (content === undefined) {
      json(response, 400, { error: "expected_content_only" });
      return;
    }

    // Reading the body yields to other requests, including membership removal.
    const currentActor = documentActor(token, response);
    if (currentActor === undefined) return;
    if (currentActor.role !== "editor") {
      json(response, 403, { error: "editor_required" });
      return;
    }
    const updated = store.update(currentActor.organizationId, documentId, content);
    if (updated === undefined) {
      json(response, 404, documentNotFound);
      return;
    }
    json(response, 200, updated);
  }

  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      console.error("Document API request failed", error);
      if (response.headersSent) {
        response.destroy();
      } else {
        json(response, 500, { error: "internal_error" });
      }
    });
  });
}
