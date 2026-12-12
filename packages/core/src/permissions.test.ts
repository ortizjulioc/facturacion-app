import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMBER_PERMISSIONS,
  MODULES,
  PERMISSIONS,
  PERMISSION_INFO,
  dependentsOf,
  effectivePermissions,
  isAdminRole,
  memberPermissions,
  withRequirements,
} from "./permissions";

describe("permisos efectivos", () => {
  const all = [...MODULES];
  const member = (rolePermissions: string[] | null, extra: { granted?: string[]; revoked?: string[] } = {}) =>
    effectivePermissions({ isSuperAdmin: false, memberRole: "member", rolePermissions, modules: all, ...extra });

  it("el súper admin, el dueño y el administrador tienen todos los permisos (sin excepciones)", () => {
    for (const input of [
      { isSuperAdmin: true, memberRole: "member", rolePermissions: [] },
      { isSuperAdmin: false, memberRole: "owner", rolePermissions: null },
      { isSuperAdmin: false, memberRole: "member,admin", rolePermissions: ["facturas.emitir"], revoked: ["facturas.ver"] },
    ]) {
      expect(effectivePermissions({ ...input, modules: all })).toEqual([...PERMISSIONS]);
    }
  });

  it("sin rol asignado, un miembro trabaja como el cajero de siempre", () => {
    expect(member(null)).toEqual(withRequirements(DEFAULT_MEMBER_PERMISSIONS));
    expect(member(null)).toEqual([
      "facturas.ver",
      "facturas.emitir",
      "clientes.ver",
      "clientes.editar",
      "productos.ver",
      "inventario.ver",
      "restaurante.usar",
      "caja.usar",
    ]);
  });

  it("con rol, los permisos del rol más lo que estos traen consigo (y descarta los desconocidos)", () => {
    expect(member(["reportes.ver", "no.existe", "compras.gestionar"])).toEqual([
      "facturas.ver",
      "productos.ver",
      "reportes.ver",
      "compras.gestionar",
    ]);
  });

  it("un administrador de agenda solo ve la agenda (y los clientes para agendarlos)", () => {
    expect(member(["citas.usar", "citas.aprobar", "citas.administrar"])).toEqual([
      "clientes.ver",
      "citas.ver",
      "citas.usar",
      "citas.aprobar",
      "citas.administrar",
    ]);
    expect(member(["citas.ver"])).toEqual(["citas.ver"]);
  });

  it("las excepciones suman o quitan permisos sobre el rol", () => {
    // Un cajero al que además se le deja ver reportes.
    expect(member(["facturas.emitir"], { granted: ["reportes.ver"] })).toEqual([
      "facturas.ver",
      "facturas.emitir",
      "clientes.ver",
      "productos.ver",
      "reportes.ver",
    ]);
    // Al cajero básico se le quita la caja y el restaurante.
    expect(member(null, { revoked: ["caja.usar", "restaurante.usar"] })).not.toEqual(
      expect.arrayContaining(["caja.usar", "restaurante.usar"]),
    );
    // Quitar lo que otro necesita hace caer también al que lo necesita.
    const perms = member(null, { revoked: ["productos.ver"] });
    expect(perms).not.toContain("productos.ver");
    expect(perms).not.toContain("facturas.emitir");
    expect(perms).not.toContain("caja.usar");
    expect(perms).toContain("clientes.editar");
    // Quitar gana sobre sumar.
    expect(member([], { granted: ["reportes.ver"], revoked: ["reportes.ver"] })).toEqual(["facturas.ver"]);
  });

  it("un módulo apagado quita sus permisos a todos, incluso al súper admin", () => {
    const perms = effectivePermissions({ isSuperAdmin: true, memberRole: "owner", rolePermissions: null, modules: ["caja"] });
    expect(perms).toContain("turnos.supervisar");
    expect(perms).toContain("facturas.emitir");
    expect(perms).not.toContain("restaurante.usar");
    expect(perms).not.toContain("compras.gestionar");
    expect(perms).not.toContain("certificacion.usar");
    expect(perms).not.toContain("citas.ver");
    expect(effectivePermissions({ isSuperAdmin: false, memberRole: "member", rolePermissions: null, modules: [] })).not.toContain(
      "caja.usar",
    );
  });

  it("las dependencias no tienen ciclos y cada permiso necesita solo permisos de su módulo o de ninguno", () => {
    for (const p of PERMISSIONS) {
      expect(dependentsOf(p)).not.toContain(p);
      for (const r of PERMISSION_INFO[p].requires ?? []) {
        const module = PERMISSION_INFO[r].module;
        expect(!module || module === PERMISSION_INFO[p].module, `${p} → ${r}`).toBe(true);
      }
    }
    expect(dependentsOf("productos.ver")).toEqual(
      expect.arrayContaining(["facturas.emitir", "productos.editar", "inventario.ajustar", "caja.usar", "restaurante.administrar"]),
    );
    expect(memberPermissions(["caja.certificado"])).toContain("facturas.emitir");
  });

  it("reconoce los roles de administración de Better Auth", () => {
    expect(isAdminRole("owner")).toBe(true);
    expect(isAdminRole("member, admin")).toBe(true);
    expect(isAdminRole("member")).toBe(false);
  });
});
