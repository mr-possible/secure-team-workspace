import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { openDocumentStore } from "./document-store.js";
import { authenticate } from "./fixtures.js";

const MAX_BODY_BYTES = 16 * 1024;
const documentNotFound = { error: "document_not_found" };

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function readUpdate(request: IncomingMessage, response: ServerResponse): Promise<string | undefined> {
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

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    json(response, 400, { error: "invalid_json" });
    return;
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    !Object.hasOwn(payload, "content") ||
    !("content" in payload) ||
    typeof payload.content !== "string" ||
    Object.keys(payload).length !== 1
  ) {
    json(response, 400, { error: "expected_content_only" });
    return;
  }
  return payload.content;
}

export function createApi(store: ReturnType<typeof openDocumentStore>) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?")[0];
    const documentId = /^\/documents\/([a-z0-9-]+)$/.exec(path ?? "")?.[1];
    if (documentId === undefined) {
      json(response, 404, { error: "route_not_found" });
      return;
    }
    if (request.method !== "GET" && request.method !== "PATCH") {
      response.setHeader("Allow", "GET, PATCH");
      json(response, 405, { error: "method_not_allowed" });
      return;
    }

    const actor = authenticate(request.headers.authorization);
    if (actor === undefined) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="documents"');
      json(response, 401, { error: "authentication_required" });
      return;
    }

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

    const content = await readUpdate(request, response);
    if (content === undefined) return;
    const updated = store.update(actor.organizationId, documentId, content);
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
