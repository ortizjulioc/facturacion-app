import { describe, expect, it } from "vitest";
import { DEFAULT_MEMBER_PERMISSIONS, MODULES, PERMISSIONS, effectivePermissions, isAdminRole } from "./permissions";

describe("permisos efectivos", () => {
  const all = [...MODULES];

  it("el súper admin, el dueño y el administrador tienen todos los permisos", () => {
    for (const input of [
      { isSuperAdmin: true, memberRole: "member", rolePermissions: [] },
      { isSuperAdmin: false, memberRole: "owner", rolePermissions: null },
      { isSuperAdmin: false, memberRole: "member,admin", rolePermissions: ["facturas.emitir"] },
    ]) {
      expect(effectivePermissions({ ...input, modules: all })).toEqual([...PERMISSIONS]);
    }
  });

  it("sin rol asignado, un miembro trabaja como el cajero de antes", () => {
    expect(effectivePermissions({ isSuperAdmin: false, memberRole: "member", rolePermissions: null, modules: all })).toEqual([
      ...DEFAULT_MEMBER_PERMISSIONS,
    ]);
  });

  it("con rol, solo los permisos de ese rol (y descarta los desconocidos)", () => {
    expect(
      effectivePermissions({
        isSuperAdmin: false,
        memberRole: "member",
        rolePermissions: ["reportes.ver", "no.existe", "compras.gestionar"],
        modules: all,
      }),
    ).toEqual(["reportes.ver", "compras.gestionar"]);
  });

  it("un módulo apagado quita sus permisos a todos, incluso al súper admin", () => {
    const perms = effectivePermissions({ isSuperAdmin: true, memberRole: "owner", rolePermissions: null, modules: ["caja"] });
    expect(perms).toContain("turnos.supervisar");
    expect(perms).toContain("facturas.emitir");
    expect(perms).not.toContain("restaurante.usar");
    expect(perms).not.toContain("compras.gestionar");
    expect(perms).not.toContain("certificacion.usar");
  });

  it("reconoce los roles de administración de Better Auth", () => {
    expect(isAdminRole("owner")).toBe(true);
    expect(isAdminRole("member, admin")).toBe(true);
    expect(isAdminRole("member")).toBe(false);
  });
});
