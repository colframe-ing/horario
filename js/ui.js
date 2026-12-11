// ============================================================
// COLFRAME — Lo compartido por todas las pantallas
// ============================================================
//
// Se carga en cada página después de api.js y antes del script de la página.
// Hoy: `esc`, `toast` y `manejarError` (28-nov).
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

/**
 * El aviso flotante, igual en todas las pantallas (28-nov: había 8 estilos).
 * `tipo`: 'info' | 'success' (o 'ok') | 'warning' | 'error'. Un error se queda
 * 5 s (hay que alcanzar a leerlo); lo demás, 3,5 s. Va en el #toastContainer
 * de la página —cada una lo pone donde le conviene—; si no hay, se crea arriba
 * a la derecha.
 */
var TOAST_TIPOS = {
  info:    { bg: '#EFF6FF', color: '#1E40AF', borde: '#BFDBFE', icono: 'ℹ' },
  success: { bg: '#F0FDF4', color: '#15803D', borde: '#BBF7D0', icono: '✓' },
  warning: { bg: '#FFFBEB', color: '#A16207', borde: '#FDE68A', icono: '⚠' },
  error:   { bg: '#FEF2F2', color: '#B91C1C', borde: '#FECACA', icono: '✕' },
};
function toast(mensaje, tipo, durMs) {
  var t = tipo === 'ok' ? 'success' : tipo;
  var c = TOAST_TIPOS[t] || TOAST_TIPOS.info;
  var dur = durMs || (t === 'error' ? 5000 : 3500);
  var cont = document.getElementById('toastContainer');
  if (!cont) {
    cont = document.createElement('div');
    cont.id = 'toastContainer';
    cont.style.cssText = 'position:fixed;top:80px;right:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;pointer-events:none;';
    document.body.appendChild(cont);
  }
  var div = document.createElement('div');
  div.setAttribute('role', t === 'error' ? 'alert' : 'status');
  div.style.cssText = 'pointer-events:auto;background:' + c.bg + ';color:' + c.color + ';border:1px solid ' + c.borde +
    ';border-radius:10px;padding:12px 16px;min-width:240px;max-width:380px;box-shadow:0 4px 12px rgba(0,0,0,0.08);' +
    'font-size:0.86rem;font-weight:600;display:flex;align-items:center;gap:10px;';
  div.innerHTML = '<span style="font-size:1.1rem;">' + c.icono + '</span><span style="flex:1;">' + esc(mensaje) + '</span>';
  cont.appendChild(div);
  setTimeout(function () { div.style.opacity = '0'; div.style.transition = 'opacity 0.3s'; }, dur - 300);
  setTimeout(function () { div.remove(); }, dur);
}

/**
 * Qué hacer con un error, igual en todas las pantallas (28-nov: había 6
 * versiones). Se muestra el mensaje de cualquier error lanzado a propósito —el
 * del backend (ApiError) o uno de la pantalla ("Esa cotización no tiene
 * consecutivo CB")—; un fallo del código (TypeError, ReferenceError…) sale como
 * "Ocurrió un error inesperado" y queda en la consola. Con la sesión vencida,
 * avisa y manda al login al segundo y medio. Devuelve true si fue la sesión.
 */
function manejarError(err, contexto) {
  try { console.error(contexto || '', err); } catch (x) { /* sin consola */ }
  var interno = err instanceof TypeError || err instanceof ReferenceError ||
                err instanceof SyntaxError || err instanceof RangeError;
  var msg = (!err || !err.message || interno) ? 'Ocurrió un error inesperado.' : String(err.message);
  if (err && err.tipo === 'auth') {
    toast(msg + ' Vuelve a iniciar sesión.', 'error', 4000);
    setTimeout(function () { clearSession(); window.location.replace('index.html'); }, 1500);
    return true;
  }
  toast(msg, 'error');
  return false;
}

/**
 * Baja un archivo que llegó del backend en base64 (los PDF de Apps Script, el
 * ZIP de remisiones). Una sola vez aquí (11-dic): había dos copias, y la de
 * admin soltaba la URL en el mismo instante del clic, que en algunos
 * navegadores corta la descarga; esta la suelta a los 4 s.
 */
function descargarBase64(base64, nombre, tipo) {
  var bin = atob(base64);
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  var url = URL.createObjectURL(new Blob([bytes], { type: tipo || 'application/pdf' }));
  var a = document.createElement('a');
  a.href = url; a.download = nombre; a.click();
  setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
}
