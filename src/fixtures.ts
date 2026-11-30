export type Role = "viewer" | "editor";

export const organizations = [
  {
    id: "acme",
    document: { id: "acme-handbook", content: "Acme onboarding handbook." },
  },
  {
    id: "beacon",
    document: { id: "beacon-handbook", content: "Beacon onboarding handbook." },
  },
] as const;

export const members = [
  { userId: "shared-editor", organizationId: "acme", role: "editor", canManage: false },
  { userId: "shared-editor", organizationId: "beacon", role: "editor", canManage: false },
  { userId: "acme-viewer", organizationId: "acme", role: "viewer", canManage: false },
  { userId: "beacon-viewer", organizationId: "beacon", role: "viewer", canManage: false },
  { userId: "acme-manager", organizationId: "acme", role: "viewer", canManage: true },
  { userId: "beacon-manager", organizationId: "beacon", role: "viewer", canManage: true },
] as const satisfies ReadonlyArray<{
  userId: string;
  organizationId: string;
  role: Role;
  canManage: boolean;
}>;
