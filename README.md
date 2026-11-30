# Secure Team Workspace

The TypeScript API supports reading and updating seeded documents in two organizations, Acme and Beacon. The identity lifecycle milestone adds sign-in, organization-scoped sessions, and membership removal.

## Identity and access flow

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant IdP as Test identity adapter
    participant DB as SQLite

    Client->>API: POST /sessions with credential and organization
    API->>IdP: Resolve credential to user ID
    IdP-->>API: User ID or invalid credential
    break Invalid credential
        API-->>Client: 401 authentication required
    end
    API->>DB: Look up active membership for user and organization
    alt Active membership
        API->>DB: Store hashed session token and expiration
        API-->>Client: 201 with session bearer token
    else Membership absent or removed
        API-->>Client: 403 membership required
    end
```

```mermaid
sequenceDiagram
    participant Manager
    participant API
    participant DB as SQLite
    participant Member

    Manager->>API: DELETE organization membership
    API->>DB: Verify live session and manager membership
    API->>DB: Remove membership, delete scoped sessions, append audit event
    DB-->>API: Commit together
    API-->>Manager: 204
    Member->>API: Request with an existing session or fixture credential
    API->>DB: Check session or live membership
    API-->>Member: Deny access to the removed organization
```

| Component | Owns |
| --- | --- |
| Fixture identity adapter | Maps a synthetic bearer credential to a stable user ID. The credential also has a default organization for compatibility with the original document API. |
| SQLite membership store | Stores the current role, membership management permission, and removal state per user and organization. Stores synthetic removal audit events in the same transaction. |
| API session service and SQLite | The API generates an opaque bearer token. SQLite stores its SHA-256 digest, user ID, organization ID, and expiration. |
| Document API and store | The API checks live membership and role. SQLite scopes each document query by organization and document ID. |

HTTP input is untrusted. The requested organization is checked against server-owned membership. Caller-supplied role or organization headers cannot override it. Document updates accept only `content`.

## Permission and revocation policy

| Request | Result |
| --- | --- |
| Viewer or editor reads a document in their organization | 200 |
| Editor updates a document in their organization | 200 |
| Viewer updates a document in their organization | 403 |
| Active caller requests a document outside their organization or one that does not exist | 404 |
| Invalid credentials or an expired or revoked session | 401 |
| Valid fixture credential requests a session for an organization with no active membership | 403 |
| Valid fixture credential is sent directly to a document route after removal from its default organization | 403 |
| Same-organization manager removes a membership using a live session | 204. Repeating the removal returns 204 without another audit event. |
| Caller lacks a live session for removal | 401 |
| Session belongs to another organization or lacks management permission | 403 |

Offboarding takes effect **at transaction commit**, with no cache or grace period. Removal records a tombstone, deletes sessions for that user and organization, and records one `membership.removed` event with the acting user, target user, organization, and timestamp. Other memberships and their sessions stay active. A still-valid fixture credential continues to prove identity, but can only create sessions in organizations where the user still belongs. A PATCH repeats its authorization check after reading the body, so removal or expiry during upload prevents the write. A response already authorized and produced before removal cannot be recalled.

Sessions expire **15 minutes** after sign-in. They are valid while the server clock is strictly before the stored expiration. There is no refresh or sliding renewal.

## Local setup and tests

From the repository root with Node.js 24.4.1 or later in the 24.x line:

```sh
npm ci
npm run typecheck
npm run build
npm test
npm start
```

`npm test` runs both the original Playwright document API suite and the new lifecycle suite. Run just the lifecycle suite with `npm test -- tests/identity-lifecycle.spec.ts`. Playwright uses a fresh local server and isolated SQLite database per test. The lifecycle suite uses a temporary database file so it can verify the stored audit event. The session expiry case advances an injected clock to 1 ms before expiration and then to the exact boundary.

The API listens on `http://127.0.0.1:3000`. It creates `.data/documents.sqlite`. Existing document data is retained when the identity tables are initialized. Edits, removals, audit events, and unexpired sessions persist across restarts. To restore fixtures, stop the server and remove the local database file.

## Reproduce offboarding

The shared editor is `shared-editor`, with an editor membership in Acme and Beacon. `demo-acme-editor` and `demo-beacon-editor` both identify that user. Other fixture credentials are `demo-acme-viewer`, `demo-beacon-viewer`, `demo-acme-manager`, and `demo-beacon-manager`. Fixture managers have a separate membership management permission. Their document access uses the viewer role.

With the server running and fresh fixtures, run these commands in Bash or zsh. They use Node.js to read the session tokens returned by the API.

```sh
api=http://127.0.0.1:3000
sign_in() {
  curl -fsS -X POST "$api/sessions" \
    -H "Authorization: Bearer $1" -H 'Content-Type: application/json' \
    --data "{\"organizationId\":\"$2\"}" |
    node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).token'
}

acme_session=$(sign_in demo-acme-editor acme)
beacon_session=$(sign_in demo-beacon-editor beacon)
manager_session=$(sign_in demo-acme-manager acme)

curl -i "$api/documents/acme-handbook" -H "Authorization: Bearer $acme_session"  # 200
curl -i -X DELETE "$api/organizations/acme/members/shared-editor" \
  -H "Authorization: Bearer $manager_session"                                  # 204
curl -i "$api/documents/acme-handbook" -H "Authorization: Bearer $acme_session"  # 401
curl -i "$api/documents/acme-handbook" -H 'Authorization: Bearer demo-acme-editor' # 403
curl -i -X POST "$api/sessions" -H 'Authorization: Bearer demo-acme-editor' \
  -H 'Content-Type: application/json' --data '{"organizationId":"acme"}'        # 403
curl -i "$api/documents/beacon-handbook" -H "Authorization: Bearer $beacon_session" # 200
```

For local audit inspection, query `membership_audit` in SQLite. Its fields are `event_type`, `organization_id`, `target_user_id`, `actor_user_id`, and `occurred_at` in epoch milliseconds.

## Limits

- The identity adapter uses public synthetic credentials that have no expiry or rotation. Run the demo on a trusted development machine. A local user with database write access can modify the data directly.
- The API uses loopback HTTP and is designed for a single process with one shared SQLite database. Production identity verification, distributed revocation, and audit export are outside this milestone.
- **SCIM provisioning** is a later milestone.
