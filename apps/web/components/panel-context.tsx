"use client";

import { createContext, useContext } from "react";
import type { ModuleKey, Permission } from "@facturacion/core";

export type PanelContextValue = {
  organizationName: string;
  /** Dueño, administrador o súper admin (acceso total dentro de los módulos encendidos). */
  canManage: boolean;
  /** Súper admin de la instancia: además controla los módulos. */
  isSuperAdmin: boolean;
  /** Tiene alguno de los permisos indicados (la API los exige igual; esto solo esconde lo que no puede usar). */
  can: (...permissions: Permission[]) => boolean;
  /** El módulo está encendido en esta instancia. */
  hasModule: (module: ModuleKey) => boolean;
  /** Vuelve a leer permisos y módulos (tras cambiarlos). */
  reloadAccess: () => void;
};

export const PanelContext = createContext<PanelContextValue | null>(null);

export function usePanel(): PanelContextValue {
  const value = useContext(PanelContext);
  if (!value) throw new Error("usePanel debe usarse dentro del panel");
  return value;
}
