# Secure Multitenant Document API

This API-only milestone supports reading and updating one document per organization. Each organization has a viewer and an editor. The application uses synthetic fixtures and a local SQLite database.

## Trust boundary

HTTP inputs are untrusted. The client supplies a synthetic bearer token, a document ID, and, for updates, JSON content. The server resolves each recognized token to a fixture identity with a fixed organization and role. The document ID selects a resource within that identity's organization. Client-supplied tenant and role headers have no effect, and the update body accepts only the `content` field.

The API process owns the policy and the database connection. Fixture tokens and the local SQLite file are for a trusted development machine. Local users with access to the database file can read and modify it outside the API.

## Permission matrix

The matrix applies in both directions, from Acme to Beacon and from Beacon to Acme.

| Actor | Resource | Read via GET | Update via PATCH |
| --- | --- | --- | --- |
| Viewer | Document in actor’s organization | 200 | 403 |
| Editor | Document in actor’s organization | 200 | 200 |
| Viewer | Document in another organization | 404 | 404 |
| Editor | Document in another organization | 404 | 404 |
| Viewer or editor | Unknown document ID | 404 | 404 |
| Unauthenticated caller | Any document ID | 401 | 401 |

The server checks authentication, then tenant-scoped existence, then the role. An out-of-scope document has the same status and response body as an unknown document.

## Local setup

From the repository root with Node.js 24.4.1 or later in the 24.x line and npm:

```sh
npm ci
npm run typecheck
npm test
npm start
```

`npm start` builds and serves the API on `http://127.0.0.1:3000`. It creates `.data/documents.sqlite` and seeds missing fixtures. Edits persist across restarts. To restore the initial fixtures, stop the server and remove that local database file.

Playwright uses HTTP requests against a fresh server and in-memory SQLite database per test. The suite checks both tenants and reads back both documents after denied writes. The GitHub Actions job installs locked dependencies, type-checks, builds, and runs the suite.

## API examples

| Organization | Document ID | Viewer token | Editor token |
| --- | --- | --- | --- |
| Acme | `acme-handbook` | `demo-acme-viewer` | `demo-acme-editor` |
| Beacon | `beacon-handbook` | `demo-beacon-viewer` | `demo-beacon-editor` |

The response to a successful GET or PATCH contains `id`, `organizationId`, and `content`. PATCH replaces the full content string and accepts a JSON body up to 16 KiB.

```sh
curl -i http://127.0.0.1:3000/documents/acme-handbook \
  -H 'Authorization: Bearer demo-acme-viewer'

curl -i -X PATCH http://127.0.0.1:3000/documents/acme-handbook \
  -H 'Authorization: Bearer demo-acme-editor' \
  -H 'Content-Type: application/json' \
  --data '{"content":"Updated Acme handbook."}'
```

## Enforcement locations

| File | Responsibility |
| --- | --- |
| [`src/fixtures.ts`](src/fixtures.ts) | Maps bearer tokens to server-owned organization and role assignments. |
| [`src/api.ts`](src/api.ts) | Requires a recognized identity, scopes document lookup, requires an editor for PATCH, and validates the update body before writing. |
| [`src/document-store.ts`](src/document-store.ts) | Binds organization ID and document ID in both SQL statements. The document key contains both fields, and PATCH changes only content. |

## Limitations

- Public fixture tokens have fixed roles and no rotation or expiry. The server binds to loopback and uses plain HTTP for local development.
- Tenant isolation is enforced by the application’s queries against a shared SQLite file. The local model targets a single API process.
- Edits are last-write-wins. The milestone covers GET and PATCH for seeded documents. Account management, document sharing links, and document version history are outside its scope.
