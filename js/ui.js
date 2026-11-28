// ============================================================
// COLFRAME — Lo compartido por todas las pantallas
// ============================================================
//
// Se carga en cada página después de api.js y antes del script de la página.
// Lo que vive aquí NO se vuelve a escribir en una pantalla: la copia se queda
// atrás. Pasó con `esc()`: el 28-nov había 10 copias en 6 versiones, y dos
// (app.js y produccion.js) no escapaban la comilla simple. Lo vigila
// tests/ui_compartido.test.js.
//
// Funciones globales a propósito: los scripts de cada página son un IIFE y las
// encuentran por el ámbito global, igual que las de api.js.

/**
 * Texto → HTML seguro, para meterlo en `innerHTML` o en un atributo entre
 * comillas (dobles o simples). `0` sale "0", no vacío (R6-07): en un tablero,
 * "vacío" y "cero" son lecturas opuestas. `null` y `undefined` salen vacíos.
 */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
