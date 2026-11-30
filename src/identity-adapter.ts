type Identity = { userId: string; defaultOrganizationId: string };

const identities = new Map<string, Identity>([
  ["demo-acme-editor", { userId: "shared-editor", defaultOrganizationId: "acme" }],
  ["demo-beacon-editor", { userId: "shared-editor", defaultOrganizationId: "beacon" }],
  ["demo-acme-viewer", { userId: "acme-viewer", defaultOrganizationId: "acme" }],
  ["demo-beacon-viewer", { userId: "beacon-viewer", defaultOrganizationId: "beacon" }],
  ["demo-acme-manager", { userId: "acme-manager", defaultOrganizationId: "acme" }],
  ["demo-beacon-manager", { userId: "beacon-manager", defaultOrganizationId: "beacon" }],
]);

export function bearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer +([^\s]+)$/i.exec(authorization ?? "")?.[1];
}

export function resolveFixtureIdentity(token: string): Identity | undefined {
  return identities.get(token);
}
