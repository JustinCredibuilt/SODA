import { SodaError } from "./errors.ts";

export type Role = "reader" | "admin";

/** Who is calling an operation. Built by each front door from its own auth mechanism. */
export interface Caller {
  /** Stable ID: Entra object ID for users, "cli:<os user>" or "mcp:<name>" for local tools. */
  id: string;
  displayName: string;
  roles: ReadonlySet<Role>;
  /** Where the call came from, for audit records. */
  via: "http" | "cli" | "mcp" | "system";
}

export function hasRole(caller: Caller, role: Role): boolean {
  if (role === "reader") return caller.roles.has("reader") || caller.roles.has("admin");
  return caller.roles.has("admin");
}

export function requireRole(caller: Caller, role: Role): void {
  if (!hasRole(caller, role)) {
    throw SodaError.forbidden(`This needs the ${role === "admin" ? "SODA.Admin" : "SODA.Reader"} role`);
  }
}

export const systemCaller: Caller = {
  id: "system",
  displayName: "SODA",
  roles: new Set<Role>(["admin"]),
  via: "system",
};
