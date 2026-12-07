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

export const PERMISSIONS = [
  "facturas.emitir",
  "facturas.dgii",
  "clientes.editar",
  "productos.editar",
  "productos.costos",
  "sucursales.administrar",
  "fiscal.configurar",
  "reportes.ver",
  "usuarios.administrar",
  "inventario.ajustar",
  "compras.gestionar",
  "restaurante.usar",
  "restaurante.administrar",
  "turnos.supervisar",
  "caja.certificado",
  "api.administrar",
  "certificacion.usar",
  "citas.usar",
  "citas.administrar",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_INFO: Record<Permission, { label: string; group: string; module?: ModuleKey }> = {
  "facturas.emitir": { label: "Crear y emitir facturas y notas", group: "Facturación" },
  "facturas.dgii": { label: "Firmar, enviar y reintentar e-CF ante la DGII", group: "Facturación" },
  "clientes.editar": { label: "Crear y editar clientes", group: "Facturación" },
  "productos.editar": { label: "Crear y editar productos y categorías", group: "Catálogo" },
  "productos.costos": { label: "Ver el costo de los productos", group: "Catálogo" },
  "reportes.ver": { label: "Ver reportes y ventas", group: "Reportes" },
  "sucursales.administrar": { label: "Administrar sucursales y cajas", group: "Configuración" },
  "fiscal.configurar": { label: "Datos fiscales, certificado y secuencias", group: "Configuración" },
  "usuarios.administrar": { label: "Administrar usuarios, roles y PIN", group: "Configuración" },
  "inventario.ajustar": { label: "Entradas y ajustes de inventario", group: "Inventario", module: "inventario" },
  "compras.gestionar": { label: "Compras, proveedores y e-CF recibidos", group: "Compras", module: "compras" },
  "restaurante.usar": { label: "Atender mesas, comandas y cobrar", group: "Restaurante", module: "restaurante" },
  "restaurante.administrar": {
    label: "Mesas, carta y anular lo ya enviado a cocina",
    group: "Restaurante",
    module: "restaurante",
  },
  "turnos.supervisar": { label: "Ver y cerrar los turnos de todos", group: "Caja", module: "caja" },
  "caja.certificado": { label: "Configurar la caja con el certificado digital", group: "Caja", module: "caja" },
  "api.administrar": { label: "Llaves y avisos de la API de emisión", group: "Integraciones", module: "api" },
  "certificacion.usar": { label: "Set de pruebas de la certificación DGII", group: "Integraciones", module: "certificacion" },
  "citas.usar": { label: "Ver la agenda, agendar y mover citas", group: "Agenda", module: "citas" },
  "citas.administrar": { label: "Servicios, recordatorios y conexión de WhatsApp", group: "Agenda", module: "citas" },
};

export const isPermission = (value: string): value is Permission => (PERMISSIONS as readonly string[]).includes(value);

/** Lo que podía hacer un cajero antes de los roles: se aplica a quien no tiene un rol asignado. */
export const DEFAULT_MEMBER_PERMISSIONS: readonly Permission[] = ["facturas.emitir", "clientes.editar", "restaurante.usar"];

/** Better Auth guarda el rol del miembro como texto, a veces varios juntos ("owner,admin"). */
export const isAdminRole = (role: string) =>
  role
    .split(",")
    .map((r) => r.trim())
    .some((r) => r === "owner" || r === "admin");

/**
 * Permisos efectivos: el súper admin, el dueño y los administradores tienen todos; los demás, los de su rol (o los del
 * cajero si no tienen rol). En los dos casos se quitan los de módulos apagados.
 */
export function effectivePermissions(input: {
  isSuperAdmin: boolean;
  memberRole: string;
  rolePermissions: readonly string[] | null;
  modules: readonly string[];
}): Permission[] {
  const base: readonly Permission[] =
    input.isSuperAdmin || isAdminRole(input.memberRole)
      ? PERMISSIONS
      : (input.rolePermissions ?? DEFAULT_MEMBER_PERMISSIONS).filter(isPermission);
  return base.filter((p) => {
    const module = PERMISSION_INFO[p].module;
    return !module || input.modules.includes(module);
  });
}
