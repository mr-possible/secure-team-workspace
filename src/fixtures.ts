export type Role = "viewer" | "editor";

export type Actor = {
  organizationId: string;
  role: Role;
};

export const organizations = [
  {
    id: "acme",
    viewerToken: "demo-acme-viewer",
    editorToken: "demo-acme-editor",
    document: { id: "acme-handbook", content: "Acme onboarding handbook." },
  },
  {
    id: "beacon",
    viewerToken: "demo-beacon-viewer",
    editorToken: "demo-beacon-editor",
    document: { id: "beacon-handbook", content: "Beacon onboarding handbook." },
  },
] as const;

const actors = new Map<string, Actor>();
for (const organization of organizations) {
  actors.set(organization.viewerToken, { organizationId: organization.id, role: "viewer" });
  actors.set(organization.editorToken, { organizationId: organization.id, role: "editor" });
}

export function authenticate(authorization: string | undefined): Actor | undefined {
  const token = /^Bearer +([^\s]+)$/i.exec(authorization ?? "")?.[1];
  return token === undefined ? undefined : actors.get(token);
}
