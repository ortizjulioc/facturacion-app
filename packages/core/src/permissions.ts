/**
 * Módulos que se encienden o apagan por instancia (solo el súper admin) y permisos que se asignan a los roles.
 * Lo comparten la API (que los exige) y el panel (que esconde lo que el usuario no puede usar).
 */

export const MODULES = ["restaurante", "inventario", "compras", "caja", "api", "certificacion", "citas"] as const;
export type ModuleKey = (typeof MODULES)[number];

export const MODULE_INFO: Record<ModuleKey, { label: string; description: string }> = {
  restaurante: { label: "Restaurante", description: "Salón, comandas, cocina y bar, carta con modificadores y combos." },
  inventario: { label: "Inventario", description: "Existencias por sucursal, entradas y ajustes." },
  compras: { label: "Compras", description: "Proveedores, facturas de proveedor, e-CF recibidos y reporte 606." },
  caja: { label: "Caja y turnos", description: "Caja de escritorio sin internet, PIN de cajero y turnos con informe X/Z." },
  api: { label: "API de emisión", description: "Llaves para que otros sistemas emitan e-CF." },
  certificacion: { label: "Certificación DGII", description: "Set de pruebas para certificarse como emisor electrónico." },
  citas: { label: "Agenda y citas", description: "Agenda de citas con recordatorios por correo y WhatsApp." },
};

export const isModuleKey = (value: string): value is ModuleKey => (MODULES as readonly string[]).includes(value);

/**
 * Permisos, agrupados por módulo y ordenados de menos a más poder dentro de cada grupo. Los de «ver» abren el módulo
 * en el menú y en la API; los demás permiten hacer cosas dentro de él.
 */
export const PERMISSIONS = [
  "facturas.ver",
  "facturas.emitir",
  "facturas.dgii",
  "clientes.ver",
  "clientes.editar",
  "productos.ver",
  "productos.editar",
  "productos.costos",
  "reportes.ver",
  "sucursales.administrar",
  "fiscal.configurar",
  "usuarios.administrar",
  "inventario.ver",
  "inventario.ajustar",
  "compras.gestionar",
  "restaurante.usar",
  "restaurante.administrar",
  "caja.usar",
  "turnos.supervisar",
  "caja.certificado",
  "api.administrar",
  "certificacion.usar",
  "citas.ver",
  "citas.usar",
  "citas.aprobar",
  "citas.administrar",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export type PermissionInfo = {
  label: string;
  group: string;
  /** Módulo que debe estar encendido para que el permiso cuente. */
  module?: ModuleKey;
  /** Permisos que este trae consigo (sin ellos no se puede usar): se suman solos y, si se quitan, este también cae. */
  requires?: readonly Permission[];
};

export const PERMISSION_INFO: Record<Permission, PermissionInfo> = {
  "facturas.ver": { label: "Ver facturas y notas", group: "Facturación" },
  "facturas.emitir": {
    label: "Crear y emitir facturas y notas",
    group: "Facturación",
    requires: ["facturas.ver", "productos.ver", "clientes.ver"],
  },
  "facturas.dgii": { label: "Firmar, enviar y reintentar e-CF ante la DGII", group: "Facturación", requires: ["facturas.ver"] },
  "clientes.ver": { label: "Ver clientes", group: "Clientes" },
  "clientes.editar": { label: "Crear y editar clientes", group: "Clientes", requires: ["clientes.ver"] },
  "productos.ver": { label: "Ver productos y categorías", group: "Catálogo" },
  "productos.editar": { label: "Crear y editar productos y categorías", group: "Catálogo", requires: ["productos.ver"] },
  "productos.costos": { label: "Ver el costo de los productos", group: "Catálogo", requires: ["productos.ver"] },
  "reportes.ver": { label: "Ver reportes y ventas", group: "Reportes", requires: ["facturas.ver"] },
  "sucursales.administrar": { label: "Administrar sucursales y cajas", group: "Configuración" },
  "fiscal.configurar": { label: "Datos fiscales, certificado y secuencias", group: "Configuración" },
  "usuarios.administrar": { label: "Administrar usuarios, roles y PIN", group: "Configuración" },
  "inventario.ver": {
    label: "Ver existencias y movimientos",
    group: "Inventario",
    module: "inventario",
    requires: ["productos.ver"],
  },
  "inventario.ajustar": {
    label: "Entradas y ajustes de inventario",
    group: "Inventario",
    module: "inventario",
    requires: ["inventario.ver"],
  },
  "compras.gestionar": {
    label: "Compras, proveedores y e-CF recibidos",
    group: "Compras",
    module: "compras",
    requires: ["productos.ver"],
  },
  "restaurante.usar": {
    label: "Atender mesas, comandas y cobrar",
    group: "Restaurante",
    module: "restaurante",
    requires: ["facturas.ver", "productos.ver", "clientes.ver"],
  },
  "restaurante.administrar": {
    label: "Mesas, carta y anular lo ya enviado a cocina",
    group: "Restaurante",
    module: "restaurante",
    requires: ["restaurante.usar"],
  },
  "caja.usar": {
    label: "Vender en la caja y abrir o cerrar sus propios turnos",
    group: "Caja",
    module: "caja",
    requires: ["facturas.emitir"],
  },
  "turnos.supervisar": { label: "Ver y cerrar los turnos de todos", group: "Caja", module: "caja", requires: ["caja.usar"] },
  "caja.certificado": {
    label: "Configurar la caja con el certificado digital",
    group: "Caja",
    module: "caja",
    requires: ["caja.usar"],
  },
  "api.administrar": { label: "Llaves y avisos de la API de emisión", group: "Integraciones", module: "api" },
  "certificacion.usar": { label: "Set de pruebas de la certificación DGII", group: "Integraciones", module: "certificacion" },
  "citas.ver": { label: "Ver la agenda y las solicitudes de reserva", group: "Agenda", module: "citas" },
  "citas.usar": {
    label: "Agendar, mover, cancelar y marcar citas",
    group: "Agenda",
    module: "citas",
    requires: ["citas.ver", "clientes.ver"],
  },
  "citas.aprobar": {
    label: "Aprobar o rechazar solicitudes de reserva",
    group: "Agenda",
    module: "citas",
    requires: ["citas.ver"],
  },
  "citas.administrar": {
    label: "Servicios, horarios, reservas en línea y recordatorios",
    group: "Agenda",
    module: "citas",
    requires: ["citas.ver"],
  },
};

export const isPermission = (value: string): value is Permission => (PERMISSIONS as readonly string[]).includes(value);

/** Grupos de permisos en el orden en que se muestran. */
export const PERMISSION_GROUPS: readonly string[] = [...new Set(PERMISSIONS.map((p) => PERMISSION_INFO[p].group))];

/** Lo que puede hacer quien no tiene un rol asignado (el cajero de siempre). */
export const DEFAULT_MEMBER_PERMISSIONS: readonly Permission[] = [
  "facturas.emitir",
  "clientes.editar",
  "restaurante.usar",
  "inventario.ver",
  "caja.usar",
];

/** Better Auth guarda el rol del miembro como texto, a veces varios juntos ("owner,admin"). */
export const isAdminRole = (role: string) =>
  role
    .split(",")
    .map((r) => r.trim())
    .some((r) => r === "owner" || r === "admin");

/** Suma a la lista los permisos que traen consigo (y los de esos, etc.); descarta los desconocidos. En el orden de PERMISSIONS. */
export function withRequirements(list: Iterable<string>): Permission[] {
  const set = new Set<Permission>();
  const add = (p: Permission) => {
    if (set.has(p)) return;
    set.add(p);
    for (const r of PERMISSION_INFO[p].requires ?? []) add(r);
  };
  for (const p of list) if (isPermission(p)) add(p);
  return PERMISSIONS.filter((p) => set.has(p));
}

/** Quita del conjunto los permisos a los que les falta algo que necesitan (en cadena). */
function dropUnmet(set: Set<Permission>) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of set) {
      if ((PERMISSION_INFO[p].requires ?? []).some((r) => !set.has(r))) {
        set.delete(p);
        changed = true;
      }
    }
  }
}

/** Permisos que dejan de funcionar si se quita `permission` (los que lo necesitan, directa o indirectamente). */
export function dependentsOf(permission: Permission): Permission[] {
  const set = new Set<Permission>(PERMISSIONS);
  set.delete(permission);
  dropUnmet(set);
  return PERMISSIONS.filter((p) => p !== permission && !set.has(p));
}

/** Excepciones de un usuario sobre su rol: permisos que se le suman y permisos que se le quitan. */
export type PermissionExceptions = { granted?: readonly string[]; revoked?: readonly string[] };

/**
 * Permisos de un usuario sin acceso de administrador: los de su rol (o los del cajero si no tiene rol), más los que se le
 * suman con los que esos traen consigo, menos los que se le quitan (y lo que dependía de ellos).
 */
export function memberPermissions(rolePermissions: readonly string[] | null, exceptions: PermissionExceptions = {}) {
  const set = new Set(withRequirements([...(rolePermissions ?? DEFAULT_MEMBER_PERMISSIONS), ...(exceptions.granted ?? [])]));
  for (const p of exceptions.revoked ?? []) if (isPermission(p)) set.delete(p);
  dropUnmet(set);
  return PERMISSIONS.filter((p) => set.has(p));
}

/**
 * Permisos efectivos: el súper admin, el dueño y los administradores tienen todos (las excepciones no les aplican); los
 * demás, los de `memberPermissions`. En los dos casos se quitan los de módulos apagados y lo que dependía de ellos.
 */
export function effectivePermissions(
  input: {
    isSuperAdmin: boolean;
    memberRole: string;
    rolePermissions: readonly string[] | null;
    modules: readonly string[];
  } & PermissionExceptions,
): Permission[] {
  const base =
    input.isSuperAdmin || isAdminRole(input.memberRole)
      ? [...PERMISSIONS]
      : memberPermissions(input.rolePermissions, { granted: input.granted, revoked: input.revoked });
  const set = new Set(
    base.filter((p) => {
      const module = PERMISSION_INFO[p].module;
      return !module || input.modules.includes(module);
    }),
  );
  dropUnmet(set);
  return PERMISSIONS.filter((p) => set.has(p));
}
