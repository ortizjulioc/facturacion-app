/**
 * Registro público (cualquiera crea su cuenta y su empresa). En una instancia por cliente va apagado: las cuentas las
 * crean el súper admin y el dueño. Debe coincidir con PUBLIC_SIGNUP de la API (que es la que realmente lo impide).
 */
export const PUBLIC_SIGNUP = process.env.NEXT_PUBLIC_PUBLIC_SIGNUP === "true";
