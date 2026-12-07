export const THEME_STORAGE_KEY = "theme";

/**
 * Corre en <head> antes de pintar: aplica el tema guardado (o el del sistema) para que no haya parpadeo,
 * y al imprimir pasa a claro temporalmente (el papel siempre sale en claro).
 */
export const THEME_SCRIPT = `(function(){var d=document.documentElement;function pick(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");if(t==="light"||t==="dark")return t}catch(e){}return matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}d.setAttribute("data-theme",pick());var before;addEventListener("beforeprint",function(){before=d.getAttribute("data-theme");d.setAttribute("data-theme","light")});addEventListener("afterprint",function(){if(before)d.setAttribute("data-theme",before)})})()`;
