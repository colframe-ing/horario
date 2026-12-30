// ============================================================
// API — Comunicación con Google Apps Script
// ============================================================

// Error tipado para distinguir red / servidor / auth / validación
class ApiError extends Error {
  constructor(msg, tipo = 'desconocido', datos = null) {
    super(msg);
    this.name = 'ApiError';
    this.tipo = tipo; // 'red' | 'servidor' | 'auth' | 'validacion' | 'desconocido'
    // Respuesta completa del backend. Un error de negocio puede traer datos
    // utiles junto al mensaje -por ejemplo las carpetas candidatas cuando falta
    // vincular una-, y sin esto se perdian: solo sobrevivia el texto.
    this.datos = datos;
  }
}

async function apiCall(action, data = {}) {
  let res;
  try {
    res = await fetch(CONFIG.APPS_SCRIPT_URL, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, ...data }),
    });
  } catch (e) {
    throw new ApiError('Sin conexión a internet. Verifica tu red.', 'red');
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new ApiError('Sesión expirada o sin permisos.', 'auth');
    }
    throw new ApiError('Error del servidor (' + res.status + '). Intenta de nuevo.', 'servidor');
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new ApiError('Respuesta inválida del servidor.', 'servidor');
  }
  // Errores de negocio: el backend devuelve { error: '...' }
  if (json && json.error) {
    if (/sesi[oó]n|token/i.test(json.error)) {
      throw new ApiError(json.error, 'auth');
    }
    throw new ApiError(json.error, 'validacion', json);
  }
  return json;
}

// ── Sesión local ──
function getSession() {
  try { return JSON.parse(localStorage.getItem('cf_session')) || null; }
  catch { return null; }
}
function setSession(data) {
  localStorage.setItem('cf_session', JSON.stringify(data));
}

// ── Roles (PLAN_ACCESO.md §3.3) ──
//
// SOLO UX. Quién puede qué lo decide el backend (`validarAdmin` /
// `validarOperacion`); esto es para no mostrarle a nadie una pantalla que le
// va a responder "No autorizado" en cada botón.

/** El rol de la sesión. Una sesión guardada antes de los roles trae solo
 *  `esAdmin`: se lee como Dirección u Operario, igual que el backend. */
function rolDeSesion(s) {
  if (!s) return '';
  if (s.rol) return String(s.rol).trim().toUpperCase();
  return s.esAdmin ? 'DIRECCION' : 'OPERARIO';
}
function esDireccion(s) { return rolDeSesion(s) === 'DIRECCION'; }
/** Dirección o Administrativo: producción, programación, cotizaciones,
 *  hoja de vida y administrar remisiones. */
function puedeOperar(s) { var r = rolDeSesion(s); return r === 'DIRECCION' || r === 'ADMINISTRATIVO'; }

// ── Permisos por persona y módulo (PLAN_PERMISOS fase 2, 18-dic) ──
//
// SOLO UX, como los roles: el servidor decide (PERM_ACCESO en Code.gs). Los
// permisos llegan con el login; una sesión de antes no los trae y se lee con la
// plantilla de su rol, que es COPIA de PERM_PLANTILLAS (tests/permisos.test.js
// exige que sean iguales).
var PERM_MODULOS_JS = ['asis', 'turnos', 'usuarios', 'prod', 'prog', 'cotiz', 'mat', 'rem', 'remadm', 'fact', 'inv', 'invapr', 'acero'];
var PERM_PLANTILLAS_JS = {
  DIRECCION: { asis: 'E', turnos: 'E', usuarios: 'E', prod: 'E', prog: 'E', cotiz: 'E', mat: 'E', rem: 'E', remadm: 'E',
               fact: 'E', inv: 'E', invapr: 'E', acero: 'E' },
  ADMINISTRATIVO: { prod: 'V', prog: 'V', cotiz: 'V', mat: 'V', rem: 'E', remadm: 'E', inv: 'E', invapr: 'V', acero: 'E' },
  OPERARIO: { rem: 'E', inv: 'E', acero: 'E' },
};

/** Los permisos de una sesión: los que trajo el login, o la plantilla de su rol. */
function permisosDeSesion(s) {
  if (!s) return {};
  if (s.permisos && typeof s.permisos === 'object') return s.permisos;
  return PERM_PLANTILLAS_JS[rolDeSesion(s)] || {};
}

/** ¿La sesión tiene ese nivel ('V' o 'E') en ese módulo? Editar incluye Ver. */
function puede(s, modulo, nivel) {
  var v = permisosDeSesion(s)[modulo] || '';
  return nivel === 'E' ? v === 'E' : (v === 'E' || v === 'V');
}

/** Qué pide cada página para abrirla: cualquiera de la lista. Las que no están, todos. */
var PAGINA_PERMISO = {
  'admin.html':         [['asis', 'V'], ['turnos', 'V'], ['usuarios', 'V']],
  'facturacion.html':   [['fact', 'V']],
  'cotizaciones.html':  [['cotiz', 'V']],
  'proyecto.html':      [['cotiz', 'V']],
  'programacion.html':  [['prod', 'V'], ['prog', 'V']],
  'inventario.html':    [['inv', 'V'], ['acero', 'V'], ['invapr', 'V']],
  'remisiones.html':    [['rem', 'V'], ['remadm', 'E']],
};

/** ¿Puede abrir esa página? */
function puedeAbrir(s, pagina) {
  var req = PAGINA_PERMISO[String(pagina || '').split(/[?#]/)[0]];
  if (!req) return !!s;
  return req.some(function (r) { return puede(s, r[0], r[1]); });
}

/** A dónde entra cada uno: la primera de las de su rol que pueda abrir. El
 *  administrativo no tiene nada que hacer en `app.html` (marcar turno). */
function paginaInicio(s) {
  var r = rolDeSesion(s);
  var orden = r === 'DIRECCION' ? ['admin.html', 'programacion.html', 'remisiones.html', 'app.html']
    : r === 'ADMINISTRATIVO' ? ['programacion.html', 'remisiones.html', 'cotizaciones.html', 'facturacion.html', 'admin.html', 'produccion.html']
    : ['app.html'];
  for (var i = 0; i < orden.length; i++) if (puedeAbrir(s, orden[i])) return orden[i];
  return 'produccion.html';
}

/**
 * Adónde ir al entrar (25-nov). Si se llegó al login desde el QR de una bobina
 * (b.html guarda `cf_volver`), a esa bobina; si no, a la página de inicio del
 * rol. Solo se acepta un enlace a una bobina (Acero o fleje.html): `cf_volver`
 * no puede mandar a ninguna otra parte (ni a otro sitio).
 */
function destinoTrasLogin(s) {
  var v = '';
  try { v = sessionStorage.getItem('cf_volver') || ''; sessionStorage.removeItem('cf_volver'); } catch (e) { v = ''; }
  if (/^(inventario\.html\?bobina|fleje\.html\?f)=[A-Za-z0-9%._\-]{1,120}$/.test(v)) return v;
  return paginaInicio(s);
}

/** Quita del navegador de módulos los enlaces que la sesión no puede abrir
 *  (PAGINA_PERMISO). Se corre sola al cargar cualquier página: así no hay que
 *  tocar los siete navegadores copiados (ver tests/nav_modulos.test.js). */
function ajustarNavPorRol(s) {
  if (!s) return;
  document.querySelectorAll('nav a[href]').forEach(function (a) {
    if (!puedeAbrir(s, a.getAttribute('href'))) a.remove();
  });
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('DOMContentLoaded', function () {
    ajustarNavPorRol(getSession());
    montarCambioClave();
  });
}
/**
 * Cierra la sesión: revoca el token en el servidor y borra el local.
 *
 * La revocación va aquí adentro, y no en cada botón de "Salir", porque
 * `clearSession()` se llama desde ocho páginas y desde los manejadores de error
 * de autenticación: ponerlo en un solo sitio hace que todas lo hereden sin
 * repetir código y sin que se olvide en la próxima página que se agregue.
 *
 * Se usa `fetch` directo con `keepalive` en vez de `apiCall`, porque casi todos
 * los llamadores hacen `location.replace()` inmediatamente después: sin
 * `keepalive` el navegador cancela la petición al navegar y el token nunca se
 * revoca. Por eso tampoco se espera la respuesta — no hay nada que hacer con
 * ella, y el backend es idempotente.
 *
 * Si la revocación falla (sin red, por ejemplo) la sesión local se borra igual:
 * el token expira solo a las 12 h. Antes esa era la ÚNICA forma de cerrarla
 * (hallazgo R2-08).
 */
function clearSession() {
  try {
    const s = JSON.parse(localStorage.getItem('cf_session'));
    if (s && s.token) {
      fetch(CONFIG.APPS_SCRIPT_URL, {
        method: 'POST',
        redirect: 'follow',
        keepalive: true,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'logout', token: s.token }),
      }).catch(() => {});
    }
  } catch (e) { /* sesión ilegible: no hay token que revocar */ }
  localStorage.removeItem('cf_session');
  copiasBorrar();   // lo último que vio esta persona no se queda en el equipo
}

// ── Copias para mostrar al instante (23-oct) ──
//
// La hoja de vida tarda ~5 s y Programación ~2 s aun leyendo cada hoja una vez
// (medido con diagnosticarTiempos). La pantalla guarda lo último que recibió y,
// al abrir, lo muestra de una vez mientras pide lo nuevo. La copia es de ESTA
// persona con ESTE rol: la hoja de vida le esconde el cobro a quien no es
// Dirección, y en un equipo compartido no puede verlo en la copia de otro.
// Cerrar sesión las borra. Todo en try: sin localStorage (modo privado) la
// pantalla carga como siempre.
var COPIA_PREF = 'cf_copia_';
function copiaClave(nombre, s) {
  s = s || getSession() || {};
  return COPIA_PREF + String(s.cedula || '') + '_' + rolDeSesion(s) + '_' + nombre;
}
function copiaLeer(nombre) {
  try {
    var o = JSON.parse(localStorage.getItem(copiaClave(nombre)) || 'null');
    return (o && o.datos && o.ts) ? o : null;
  } catch (e) { return null; }
}
function copiaGuardar(nombre, datos) {
  var clave = copiaClave(nombre), txt;
  try { txt = JSON.stringify({ ts: Date.now(), datos: datos }); } catch (e) { return; }
  try { localStorage.setItem(clave, txt); return; } catch (e) { /* lleno: se hace sitio abajo */ }
  // Sin espacio: fuera las demás copias (son solo para ir más rápido) y otro intento.
  copiasBorrar(clave);
  try { localStorage.setItem(clave, txt); } catch (e) { /* sin copia: carga como siempre */ }
}
function copiasBorrar(excepto) {
  try {
    var claves = [];
    for (var i = 0; i < localStorage.length; i++) claves.push(localStorage.key(i));
    claves.forEach(function (k) { if (k && k.indexOf(COPIA_PREF) === 0 && k !== excepto) localStorage.removeItem(k); });
  } catch (e) { /* nada que borrar */ }
}
/** Muestra (o quita, con `ts` vacío) el aviso de que lo que se ve es la copia.
 *  Mientras está, el contenido queda `inert`: se ve, pero no se puede hacer
 *  clic ni escribir —ni con el teclado—, para no editar sobre algo que puede
 *  haber cambiado. Con `reintentar`, la actualización falló y se ofrece otra. */
function modoCopia(ts, reintentar) {
  var main = document.querySelector('.admin-main');
  if (!main) return;
  var av = document.getElementById('avisoCopia');
  if (!ts) {
    if (av) av.remove();
    main.inert = false; main.classList.remove('con-copia');
    return;
  }
  if (!av) {
    av = document.createElement('div');
    av.id = 'avisoCopia'; av.setAttribute('role', 'status');
    main.parentNode.insertBefore(av, main);
  }
  av.className = 'aviso-copia' + (reintentar ? ' falla' : '');
  av.textContent = reintentar
    ? 'No se pudo actualizar: esto es lo que había ' + copiaEdad(ts) + ', solo para mirar.'
    : 'Mostrando lo que había ' + copiaEdad(ts) + ' · actualizando…';
  if (reintentar) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = 'Reintentar';
    b.addEventListener('click', reintentar);
    av.appendChild(b);
  }
  main.inert = true; main.classList.add('con-copia');
}
/** "hace 5 min", "hace 2 h", "el 21-oct": de cuándo es la copia. */
function copiaEdad(ts, ahora) {
  var min = Math.floor(((ahora || Date.now()) - ts) / 60000);
  if (min < 1) return 'hace un momento';
  if (min < 60) return 'hace ' + min + ' min';
  if (min < 24 * 60) return 'hace ' + Math.floor(min / 60) + ' h';
  var d = new Date(ts);
  return 'el ' + d.getDate() + '-' + ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'][d.getMonth()];
}

// ── Auth ──
/** Entra con cédula o correo y la clave (PLAN_ACCESO paso 2). Mientras dure la
 *  migración, la clave también puede ser el PIN viejo: entonces la respuesta
 *  trae `debeCambiarClave` y un token que solo sirve para `apiCambiarClave`. */
async function apiLogin(usuario, clave) {
  return apiCall('login', { usuario: String(usuario), clave: String(clave) });
}

// ── La clave (PLAN_ACCESO pasos 2 y 3) ──
async function apiCambiarClave(token, claveActual, claveNueva) {
  return apiCall('cambiar_clave', { token, claveActual, claveNueva });
}
async function apiClaveOlvide(usuario) {
  return apiCall('clave_olvide', { usuario: String(usuario) });
}
async function apiClaveRestablecer(usuario, codigo, claveNueva) {
  return apiCall('clave_restablecer', { usuario: String(usuario), codigo: String(codigo), claveNueva });
}
async function apiAdminClaveTemporal(token, cedulaOperario) {
  return apiCall('admin_clave_temporal', { token, cedulaOperario: String(cedulaOperario) });
}

/** La regla de la clave, para avisar antes de enviar. SOLO UX: la que decide es
 *  `_claveInvalida` (Code.gs), que además rechaza la cédula, el correo y las
 *  triviales. Devuelve el porqué, o '' si en principio sirve. */
function validarClaveLocal(clave, confirmacion) {
  var c = String(clave || '');
  if (c.length < 8) return 'La clave tiene que tener al menos 8 caracteres.';
  if (c.length > 64) return 'La clave puede tener máximo 64 caracteres.';
  if (!/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(c)) return 'La clave tiene que tener al menos una letra.';
  if (!/[0-9]/.test(c)) return 'La clave tiene que tener al menos un número.';
  if (confirmacion !== undefined && c !== String(confirmacion)) return 'Las dos claves no coinciden.';
  return '';
}

/**
 * "Cambiar clave" en cualquier pantalla con sesión (PLAN_ACCESO §4.5). Se
 * agrega solo junto al botón de salir (`#logoutBtn`), como el navegador de
 * módulos: así no hay que tocar las ocho páginas, y la próxima que se agregue
 * lo trae sin que nadie se acuerde. Al cambiarla, el backend cierra las demás
 * sesiones y devuelve una nueva, que reemplaza a la guardada.
 */
function montarCambioClave() {
  var salir = document.getElementById('logoutBtn');
  var s = getSession();
  if (!salir || !s || !s.token || document.getElementById('btnCambiarClave')) return;
  var btn = document.createElement('button');
  btn.id = 'btnCambiarClave';
  btn.type = 'button';
  btn.className = salir.className;
  btn.title = 'Cambiar mi clave';
  btn.setAttribute('aria-label', 'Cambiar mi clave');
  btn.textContent = '🔑';
  salir.parentNode.insertBefore(btn, salir);
  btn.addEventListener('click', abrirCambioClave);
}

function abrirCambioClave() {
  var ov = document.getElementById('modalCambioClave');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'modalCambioClave';
    ov.className = 'modal-overlay';
    ov.innerHTML =
      '<div class="modal" style="max-width:420px;">' +
        '<div class="modal-header"><h2>Cambiar mi clave</h2></div>' +
        '<form id="formCambioClave" novalidate style="display:flex;flex-direction:column;gap:12px;">' +
          '<div class="form-group"><label for="ccActual">Clave actual</label>' +
            '<input type="password" id="ccActual" autocomplete="current-password"></div>' +
          '<div class="form-group"><label for="ccNueva">Clave nueva</label>' +
            '<input type="password" id="ccNueva" autocomplete="new-password"></div>' +
          '<div class="form-group"><label for="ccConfirma">Repite la clave nueva</label>' +
            '<input type="password" id="ccConfirma" autocomplete="new-password"></div>' +
          '<p style="font-size:0.78rem;color:var(--cf-gray-text);margin:0;">Mínimo 8 caracteres, con letras y números. ' +
            'Al cambiarla se cierran tus sesiones en otros equipos.</p>' +
          '<div id="ccError" class="alert alert-error hidden"></div>' +
          '<div class="modal-actions">' +
            '<button type="button" id="ccCancelar" class="btn btn-ghost btn-sm">Cancelar</button>' +
            '<button type="submit" id="ccGuardar" class="btn btn-primary btn-sm">Guardar</button>' +
          '</div>' +
        '</form>' +
      '</div>';
    document.body.appendChild(ov);
    var cerrar = function () { ov.classList.add('hidden'); };
    document.getElementById('ccCancelar').addEventListener('click', cerrar);
    ov.addEventListener('click', function (e) { if (e.target === ov) cerrar(); });
    document.getElementById('formCambioClave').addEventListener('submit', async function (e) {
      e.preventDefault();
      var err = document.getElementById('ccError');
      var actual = document.getElementById('ccActual').value;
      var nueva = document.getElementById('ccNueva').value;
      var mal = actual ? validarClaveLocal(nueva, document.getElementById('ccConfirma').value) : 'Escribe tu clave actual.';
      if (mal) { err.textContent = mal; err.classList.remove('hidden'); return; }
      var boton = document.getElementById('ccGuardar');
      boton.disabled = true;
      try {
        var r = await apiCambiarClave(getSession().token, actual, nueva);
        setSession(r);
        cerrar();
        alert('Listo: tu clave quedó cambiada.');
      } catch (ex) {
        if (ex && ex.tipo === 'auth') { clearSession(); location.replace('index.html'); return; }
        err.textContent = (ex && ex.message) || 'No se pudo cambiar la clave.';
        err.classList.remove('hidden');
      } finally {
        boton.disabled = false;
      }
    });
  }
  ['ccActual', 'ccNueva', 'ccConfirma'].forEach(function (id) { document.getElementById(id).value = ''; });
  document.getElementById('ccError').classList.add('hidden');
  ov.classList.remove('hidden');
  document.getElementById('ccActual').focus();
}

// ── Operario ──
async function apiEstado(token) {
  return apiCall('estado', { token });
}
// override: { fecha: 'YYYY-MM-DD', hora: 'HH:mm:ss' } — para corregir salidas olvidadas
// `tipoEsperado` es lo que dice el botón (R11-07): si el servidor ya tiene
// escrita esa marcación —un reintento tras perder la respuesta—, no escribe la
// contraria y devuelve el estado real en `err.datos.estado`.
async function apiMarcar(token, lat, lng, override, tipoEsperado) {
  const payload = { token, lat, lng };
  if (override) {
    if (override.fecha) payload.fechaOverride = override.fecha;
    if (override.hora)  payload.horaOverride  = override.hora;
  }
  if (tipoEsperado) payload.tipoEsperado = tipoEsperado;
  return apiCall('marcar', payload);
}
async function apiHistorial(token) {
  return apiCall('historial', { token });
}
// Justificar la llegada tarde de HOY (opcional, tras marcar entrada)
async function apiJustificarTardanza(token, categoria, nota, minutos) {
  return apiCall('marcar_justificar_tardanza', { token, categoria, nota, minutos });
}

// ── Admin ──
async function apiAdminReporte(token, desde, hasta) {
  return apiCall('admin_reporte', { token, desde, hasta });
}
async function apiAdminHorasExtra(token, desde, hasta) {
  return apiCall('admin_horas_extra', { token, desde, hasta });
}
async function apiAdminOperariosList(token) {
  return apiCall('admin_operarios_list', { token });
}
async function apiAdminOperarioAdd(token, operario) {
  return apiCall('admin_operario_add', { token, operario });
}
async function apiAdminOperarioUpdate(token, operario) {
  return apiCall('admin_operario_update', { token, operario });
}
async function apiAdminPermisosList(token) {
  return apiCall('admin_permisos_list', { token });
}
/** `cambio`: { cedula, perm } para guardar, o { cedula, plantilla: true } para volver a su rol. */
async function apiAdminPermisosSet(token, cambio) {
  return apiCall('admin_permisos_set', Object.assign({ token }, cambio));
}
async function apiAdminHorariosList(token) {
  return apiCall('admin_horarios_list', { token });
}
async function apiAdminAsistencia(token, desde, hasta) {
  return apiCall('admin_asistencia', { token, desde, hasta });
}
async function apiAdminDashboardTardanzas(token, desde, hasta) {
  return apiCall('admin_dashboard_tardanzas', { token, desde, hasta });
}
async function apiAdminSesionUpdate(token, cedula, fecha, horaEntOriginal, horaEnt, horaSal, fechaSal) {
  return apiCall('admin_sesion_update', { token, cedula, fecha, horaEntOriginal, horaEnt, horaSal, fechaSal });
}
async function apiAdminProgramacionGet(token, desde, hasta) {
  return apiCall('admin_programacion_get', { token, desde, hasta });
}
async function apiAdminProgramacionSet(token, cedula, nombre, fecha, horaInicio, horaFin) {
  return apiCall('admin_programacion_set', { token, cedula, nombre, fecha, horaInicio, horaFin });
}
async function apiAdminPoblarSemana(token, desde, hasta, includeDomingo) {
  return apiCall('admin_poblar_semana', { token, desde, hasta, includeDomingo: !!includeDomingo });
}
async function apiAdminLimpiarSemana(token, desde, hasta) {
  return apiCall('admin_limpiar_semana', { token, desde, hasta });
}
async function apiAdminNovedadSet(token, cedula, nombre, fecha, tipo, descripcion, horas) {
  return apiCall('admin_novedad_set', { token, cedula, nombre, fecha, tipo, descripcion, horas });
}
async function apiAdminAuditoriaGet(token, desde, hasta) {
  return apiCall('admin_auditoria_get', { token, desde, hasta });
}
async function apiAdminReportePdf(token, cedula, mes) {
  return apiCall('admin_reporte_pdf', { token, cedula, mes });
}
// sede: el nombre de una sede activa (24-nov); vacío con una sola sede.
async function apiAdminMarcarPorOperario(token, cedulaOperario, fechaOverride, horaOverride, sede) {
  return apiCall('admin_marcar_por_operario', { token, cedulaOperario, fechaOverride, horaOverride, sede: sede || '' });
}
async function apiAdminDesbloquear(token, cedulaOperario) {
  return apiCall('admin_desbloquear', { token, cedulaOperario });
}
async function apiAdminSesionesAbiertas(token) {
  return apiCall('admin_sesiones_abiertas', { token });
}
async function apiAdminEliminarRegistro(token, timestampReg) {
  return apiCall('admin_eliminar_registro', { token, timestampReg });
}

// ── Producción (Fase 1) ──────────────────────────────────────────────────────
async function apiProdProyectosList(token, filtros = {}) {
  return apiCall('prod_proyectos_list', { token, ...filtros });
}
async function apiProdProyectoDetalle(token, carpetaId) {
  return apiCall('prod_proyecto_detalle', { token, carpetaId });
}
// `carpetaId` opcional: además del escaneo normal, fuerza ESA carpeta borrándole
// su `ultimoScan`. Hace falta porque Drive no actualiza la fecha de una carpeta
// cuando se reemplaza el contenido de un archivo que ya estaba, así que una
// exportación corregida encima de la anterior es invisible para el escaneo
// incremental — y el botón de siempre parecía no hacer nada.
async function apiProdScanNow(token, carpetaId) {
  const payload = { token };
  if (carpetaId) payload.carpetaId = carpetaId;
  return apiCall('prod_scan_now', payload);
}
async function apiProdProyectoEstado(token, carpetaId, estado) {
  return apiCall('prod_proyecto_estado', { token, carpetaId, estado });
}

// ── Cotizaciones (maestro externo, solo lectura) ─────────────────────────────
async function apiCotizList(token, filtros = {}) {
  return apiCall('cotiz_list', { token, ...filtros });
}
async function apiCotizMarcar(token, archivo, aprobada, cantidad) {
  const payload = { token, archivo, aprobada };
  if (cantidad !== undefined && cantidad !== null) payload.cantidad = cantidad;
  return apiCall('cotiz_marcar', payload);
}
async function apiCotizDetalle(token, archivo) {
  return apiCall('cotiz_detalle', { token, archivo });
}
async function apiCotizVincular(token, archivo, carpetaId, accion) {
  return apiCall('cotiz_vincular', { token, archivo, carpetaId, accion });
}
// Agrega al maestro las cotizaciones nuevas de 02_COSTOS BASE (MaestroSync.gs).
// Lo mismo que corre solo cada mañana. Puede tardar hasta ~4 min.
async function apiCotizSync(token) {
  return apiCall('cotiz_sync', { token });
}

// ── Programación / calendario de producción (Etapa 3) ────────────────────────
async function apiProdColaGet(token) {
  return apiCall('prod_cola_get', { token });
}
// Los accesorios que pide lo que se produce en [desde, hasta] (YYYY-MM-DD).
// Materiales, unidades y cobertura en una sola respuesta. PLAN_MATERIALES.md §4.
async function apiProdMaterialesVentana(token, desde, hasta) {
  return apiCall('prod_materiales_ventana', { token, desde, hasta });
}
// Simula un pedido: N casas de una cotización del maestro. Materiales, acero y
// en cuánto tiempo se producirían. No escribe nada.
async function apiProdMaterialesSimular(token, cotizacionArchivo, casas) {
  return apiCall('prod_materiales_simular', { token, cotizacionArchivo, casas });
}
// Inventario (Inventario.gs): existencias y recepciones de proveedor.
async function apiInvStock(token) {
  return apiCall('inv_stock', { token });
}
async function apiInvRecepcionCrear(token, recepcion) {
  return apiCall('inv_recepcion_crear', { token, recepcion });
}
async function apiInvRecepcionLista(token) {
  return apiCall('inv_recepcion_lista', { token });
}
async function apiInvRecepcionAprobar(token, docId, costos) {
  return apiCall('inv_recepcion_aprobar', { token, docId, costos });
}
// El inventario del mes desde los Excel de siempre (InventarioExcel.gs).
// `envio` = { tipo: 'accesorios'|'acero', archivo (base64), nombre, ... }.
// Revisar no escribe nada; cargar sí. Solo Dirección.
async function apiInvExcelRevisar(token, envio) {
  return apiCall('inv_excel_revisar', { token, ...envio });
}
async function apiInvExcelCargar(token, envio) {
  return apiCall('inv_excel_cargar', { token, ...envio });
}
// Lo producido que sigue en planta al corte ('aaaa-mm-dd', vacío = hoy), a costo.
// El acero del último corte verificado: por calibre × grado × galvanizado, y bobina por bobina.
async function apiInvAcero(token) {
  return apiCall('inv_acero', { token });
}
// Marcar una bobina: 'Parcial' (con los kg que le quedan, estimados), 'Consumido' o 'Descartado'.
// Pasar una bobina a otra sede activa (26-nov).
async function apiInvBobinaTrasladar(token, codigo, sede) {
  return apiCall('inv_bobina_trasladar', { token, codigo, sede });
}
/** Varias bobinas a la vez (18-dic). accion: 'estado' | 'sede' | 'datos'; extra: { estado } | { sede } | { datos }. */
async function apiInvBobinasLote(token, codigos, accion, extra) {
  return apiCall('inv_bobinas_lote', Object.assign({ token, codigos, accion }, extra || {}));
}
/** Las opciones de los desplegables del acero (18-dic, solo Dirección). */
async function apiInvAceroOpciones(token, opciones) {
  return apiCall('inv_acero_opciones', { token, opciones });
}
// El QR del fleje en producción (30-dic, PLAN_FLEJES).
async function apiFlejeVer(token, codigo) { return apiCall('fleje_ver', { token, codigo }); }
async function apiFlejeMarcar(token, m) {
  return apiCall('fleje_marcar', { token, clientId: m.clientId, codigo: m.codigo, estado: m.estado, proyectoId: m.proyectoId, otro: m.otro, nota: m.nota, marcadoTs: m.marcadoTs });
}
async function apiFlejeDeshacer(token, id) { return apiCall('fleje_deshacer', { token, id }); }
async function apiFlejeRecordar(token) { return apiCall('fleje_recordar', { token }); }
async function apiFlejeAvisos(token) { return apiCall('fleje_avisos', { token }); }
async function apiFlejeAvisoResolver(token, id, proyectoId) { return apiCall('fleje_aviso_resolver', { token, id, proyectoId }); }
async function apiInvBobinaMarcar(token, codigo, estado, kg) {
  return apiCall('inv_bobina_marcar', { token, codigo, estado, kg: kg == null ? '' : kg });
}
// 29-dic: el conteo de fin de mes y los ajustes de la valoración del acero.
async function apiInvAceroListaPdf(token, sede) {
  return apiCall('inv_acero_lista_pdf', { token, sede: sede || '' });
}
/** c = { corte, quien, atrasado, lineas: [{ fila, codigo, esta, kg }], extras: [{ codigo, kg }] } */
async function apiInvAceroConteo(token, c) {
  return apiCall('inv_acero_conteo', { token, ...c });
}
async function apiInvAjustes(token, mes) {
  return apiCall('inv_ajustes', { token, mes });
}
async function apiInvAjustesSugeridos(token, mes) {
  return apiCall('inv_ajustes_sugeridos', { token, mes });
}
/** a = { id, concepto, archivo, cb, kg, tipo, nota }; el id lo pone la pantalla (un reintento no duplica). */
async function apiInvAjusteGuardar(token, mes, a) {
  return apiCall('inv_ajuste_guardar', { token, mes, ...a });
}
async function apiInvAjusteAnular(token, id) {
  return apiCall('inv_ajuste_anular', { token, id });
}
async function apiInvAjustesCopiar(token, mes) {
  return apiCall('inv_ajustes_copiar', { token, mes });
}
async function apiInvProducidoSinRemision(token, corte) {
  return apiCall('inv_producido_sin_remision', { token, corte: corte || '' });
}
async function apiInvRecepcionRechazar(token, docId, motivo) {
  return apiCall('inv_recepcion_rechazar', { token, docId, motivo });
}
async function apiProdColaReordenar(token, orden) {
  return apiCall('prod_cola_reordenar', { token, orden });
}
async function apiProdColaToggle(token, archivo, enCola) {
  return apiCall('prod_cola_toggle', { token, archivo, enCola: !!enCola });
}
async function apiProdColaFinalizar(token, archivo, fechaReal, fechaRealInicio) {
  return apiCall('prod_cola_finalizar', { token, archivo, fechaReal, fechaRealInicio });
}
async function apiProdColaIniciar(token, archivo, fechaRealInicio) {
  return apiCall('prod_cola_iniciar', { token, archivo, fechaRealInicio });
}
// nota = del proyecto (compartida por sus envíos); notaEnvio = solo de ese envío.
// Enviar undefined en cualquiera para no tocarla.
async function apiProdColaNota(token, archivo, nota, notaEnvio) {
  const payload = { token, archivo };
  if (nota !== undefined)      payload.nota = nota;
  if (notaEnvio !== undefined) payload.notaEnvio = notaEnvio;
  return apiCall('prod_cola_nota', payload);
}
// Pausa una unidad EN PRODUCCIÓN registrando cuánto se produjo. La unidad se
// queda en su puesto de la cola pero deja de consumir días, lo que libera el cupo
// para la que se acaba de priorizar (ver PLAN_PROGRAMACION §7).
async function apiProdColaPausar(token, archivo, avanceMl) {
  return apiCall('prod_cola_pausar', { token, archivo, avanceMl });
}
async function apiProdColaReanudar(token, archivo) {
  return apiCall('prod_cola_reanudar', { token, archivo });
}
async function apiProdColaReabrir(token, archivo) {
  return apiCall('prod_cola_reabrir', { token, archivo });
}
// `esperaC90` solo para un pedido de C140 (undefined = no se toca).
async function apiProdColaAjustesSet(token, archivo, ritmo, fechaInicioMin, esperaC90) {
  return apiCall('prod_cola_ajustes_set', { token, archivo, ritmo, fechaInicioMin, esperaC90 });
}
// archivo = proyecto (no uid). envios = [{id?, tipo:'casas'|'metros', valor, fechaEntrega?}]; [] = unir.
// Parte UN envío en varias partes, conservando su puesto en la cola. Distinto de
// apiProdEnviosSet, que redefine el reparto completo (ver PLAN_PROGRAMACION §6).
// `puesto`: 'aqui' (por omisión) o 'final' — dónde quedan en la cola las partes nuevas.
async function apiProdEnvioPartir(token, archivo, envioId, partes, puesto) {
  return apiCall('prod_envio_partir', { token, archivo, envioId, partes, puesto: puesto || 'aqui' });
}
async function apiProdEnviosSet(token, archivo, envios, puesto) {
  return apiCall('prod_envios_set', { token, archivo, envios, puesto: puesto || 'aqui' });
}
// Lo del proyecto para las etiquetas de las piezas (28-nov): el nombre corto
// ('' = el del proyecto) y los números de sus casas ('23-31'; '' = 1..N).
// `undefined` = no se toca.
async function apiProdNombreEtiqueta(token, archivo, nombre, casasNumeros) {
  return apiCall('prod_nombre_etiqueta', { token, archivo, nombre, casasNumeros });
}
async function apiProdAlertasHigiene(token) {
  return apiCall('prod_alertas_higiene', { token });
}
async function apiProdAnomaliasList(token) {
  return apiCall('prod_anomalias_list', { token });
}

// ── Hoja de vida del proyecto (agrupado por consecutivo CB) ──────────────────
// Remisiones del sistema anterior: solo el número, sin documento (ver
// remAntiguaAgregar). `datos` = { numero, fecha, cotizacionArchivo, envioId,
// pesoKg, facturaNumero, nota }.
async function apiRemAntiguaAgregar(token, datos) {
  return apiCall('remision_antigua_agregar', Object.assign({ token }, datos));
}
/** Asigna el envío (o los envíos, "e1,e2") a una remisión que ya existe (26-oct). */
async function apiRemEnvioAsignar(token, docId, envioId) {
  return apiCall('remision_envio_asignar', { token, docId, envioId });
}
/** Mueve una remisión a otra cotización (y su envío), sin cambiar la remisión (26-oct). */
async function apiRemCotizacionCambiar(token, docId, archivo, envioId) {
  return apiCall('remision_cotizacion_cambiar', { token, docId, archivo, envioId });
}
async function apiRemAntiguaAnular(token, antId, motivo) {
  return apiCall('remision_antigua_anular', { token, antId, motivo });
}
async function apiProyectoHojaVida(token, cb) {
  return apiCall('proyecto_hoja_vida', { token, cb });
}
async function apiProdColaConfig(token, ritmo, fechaInicio) {
  return apiCall('prod_cola_config', { token, ritmo, fechaInicio });
}
async function apiProdColaEntrega(token, archivo, fechaEntrega) {
  return apiCall('prod_cola_entrega', { token, archivo, fechaEntrega });
}
// PLAN_MAQUINAS: en qué máquina va una unidad ('' = la por defecto), y el
// ritmo / la activación de una máquina (escribe la hoja `Maquinas`).
async function apiProdColaMaquina(token, archivo, maquina) {
  return apiCall('prod_cola_maquina', { token, archivo, maquina });
}
async function apiProdMaquinaSet(token, idMaquina, cambios) {
  return apiCall('prod_maquina_set', Object.assign({ token, idMaquina }, cambios || {}));
}
async function apiProdCalExcepcion(token, fecha, laborable, accion, nota) {
  return apiCall('prod_cal_excepcion', { token, fecha, laborable, accion, nota });
}

// ── Remisiones (Fase 1) ──────────────────────────────────────────────────────
// Maestros (productos + clientes con sus NIT). El backend los cachea 6 h;
// refrescar=true fuerza la relectura tras editar el catálogo.
async function apiRemMaestros(token, refrescar) {
  return apiCall('remision_maestros', { token, refrescar: !!refrescar });
}
// Selector de cotizaciones aprobadas. Este endpoint NO devuelve subtotal,
// total ni utilidad: el sistema de permisos es binario y los operarios
// también lo usan.
async function apiRemProyectos(token, buscar) {
  return apiCall('remision_proyectos_buscar', { token, buscar: buscar || '' });
}
// Detalle sugerido desde la cotización (§6.1.2 del plan): traduce la hoja
// REMISIONES de la plantilla (o, si no existe, las columnas de accesorios) a
// líneas ya multiplicadas por número de casas y con lo ya despachado restado.
// `envioId` vacío = sugerir contra el proyecto completo, como antes de existir
// el vínculo remisión-envío (PLAN_PROGRAMACION §8).
async function apiRemSugerir(token, archivo, docIdActual, envioId) {
  return apiCall('remision_sugerir', { token, archivo, docIdActual: docIdActual || '',
                                       envioId: envioId || '' });
}
async function apiRemList(token, filtros = {}) {
  return apiCall('remision_list', { token, ...filtros });
}
async function apiRemDetalle(token, docId) {
  return apiCall('remision_detalle', { token, docId });
}
// remision = cabecera; detalle = [{idProducto, descripcion, unidad, cantidad, pesoKg, ...}]
// Sin docId crea un borrador nuevo; con docId edita el existente.
// motivo: obligatorio SOLO si la remisión ya está despachada o entregada y el
// cambio mueve cantidades o pesos — el backend corrige el libro de inventario
// con ese delta y deja el motivo en el documento (ver remGuardar, R4-02).
//
// huella: la que vino en `remision_detalle` al abrir el editor. Es el control de
// concurrencia de los campos que OTROS endpoints escriben —observaciones y el
// bloque del transportador— y el backend rechaza el guardado si cambiaron desde
// entonces (R4-06). Se manda vacía al crear un documento nuevo: no hay versión
// previa contra la cual comparar.
async function apiRemGuardar(token, remision, detalle, motivo, huella) {
  return apiCall('remision_guardar', {
    token, remision, detalle, motivo: motivo || '', huella: huella || '',
  });
}
async function apiRemEnviar(token, docId) {
  return apiCall('remision_enviar', { token, docId });
}
async function apiRemCajasSet(token, docId, cajas) {
  return apiCall('remision_cajas_set', { token, docId, cajas });
}
// Guarda SOLO el transportador, con permiso propio (más suelto que el resto
// del documento): funciona aunque la remisión ya no sea editable en general
// para quien la llama — el conductor/vehículo a veces se define más tarde.
async function apiRemTransportadorSet(token, docId, transportador) {
  return apiCall('remision_transportador_set', { token, docId, ...transportador });
}
// Guarda SOLO la columna Caja de cada ítem, mismo permiso suelto que el
// transportador: el personal administrativo no sabe en qué caja física va a
// terminar cada cosa — eso lo decide quien empaca. cajas: [{item, cajaNum}]
async function apiRemDetalleCajasSet(token, docId, cajas) {
  return apiCall('remision_detalle_cajas_set', { token, docId, cajas });
}
// Ajusta cantidad/peso de ítems ya existentes (nunca producto, descripción ni
// unidad), mismo permiso suelto — pero motivo es obligatorio: a diferencia de
// transportador/cajas, esto sí cambia lo que se factura y lo que ve el
// cliente. items: [{item, cantidad, pesoKg}]
async function apiRemItemsAjustar(token, docId, items, motivo) {
  return apiCall('remision_items_ajustar', { token, docId, items, motivo });
}
// Reparte una línea entre varias cajas (ej. 18.750 remaches en 4 cajas de
// máximo 5.000 por peso). No pide motivo: la cantidad total no cambia, solo
// cómo se reparte físicamente. partes: [{cajaNum, cantidad, pesoKg?}]
async function apiRemItemDividir(token, docId, item, partes) {
  return apiCall('remision_item_dividir', { token, docId, item, partes });
}
// Agrega una entidad de facturación (NIT/razón social) a un cliente que ya
// existe en el catálogo, sin salir del formulario de la remisión. Útil cuando
// un mismo cod_cliente agrupa varias entidades (ej. un fondo con muchos
// constructores) que aún no están precargadas.
async function apiRemClienteNitAgregar(token, codCliente, entidad) {
  return apiCall('remision_cliente_nit_agregar', { token, codCliente, ...entidad });
}
// Crea el cliente (o completa el que ya tenía código sin nombre) desde el
// formulario. Si ya existe vuelve { duplicado: {cod, nombre, motivo, libre} }.
async function apiRemClienteCrear(token, datos) {
  return apiCall('remision_cliente_crear', { token, ...datos });
}
// Admin: asigna el consecutivo RM- y escribe los movimientos de inventario.
async function apiRemConciliar(token, docId) {
  return apiCall('remision_conciliar', { token, docId });
}
async function apiRemRechazar(token, docId, motivo) {
  return apiCall('remision_rechazar', { token, docId, motivo });
}
async function apiRemAnular(token, docId, motivo) {
  return apiCall('remision_anular', { token, docId, motivo });
}
// tipo: 'remision' | 'manifiesto' | 'etiqueta' | 'etiquetas' | 'manifiestos'.
//   caja  → solo para 'manifiesto' y 'etiqueta' (una caja puntual).
//   Los plurales cubren TODAS las cajas de la remisión en un solo PDF.
// paquetes: solo para 'etiqueta' — en cuántos bultos físicos se reparte esa
//   caja (si su contenido no cupo en uno solo); imprime una etiqueta por bulto.
// porHoja: 1, 2 o 3 etiquetas por hoja. Solo aplica a etiquetas — el manifiesto
//   va dentro de la caja que describe, así que siempre lleva hoja propia.
// 'rotulo' / 'rotulos': el rótulo que se pega antes de conciliar (sin RM);
//   soloFaltantes = solo las cajas que todavía no tienen rótulo.
// Varias remisiones en un ZIP (11-dic): numeros = "344-345, 349".
async function apiRemPdfLote(token, numeros) {
  return apiCall('remision_pdf_lote', { token, numeros });
}
// La remisión de al lado por número (dir +1 / -1): { docId } o { fin: true }.
async function apiRemVecina(token, consecutivo, dir) {
  return apiCall('remision_vecina', { token, consecutivo, dir });
}

async function apiRemPdf(token, docId, tipo, caja, paquetes, porHoja, soloFaltantes) {
  return apiCall('remision_pdf', {
    token, docId, tipo: tipo || 'remision', caja,
    paquetes: paquetes || 1, porHoja: porHoja || 1,
    soloFaltantes: !!soloFaltantes,
  });
}

// ── Facturación (PLAN_FACTURACION.md) ───────────────────────────────────────
// `factura_tablero` devuelve los tres cortes en UNA llamada: los tres salen de
// las mismas lecturas de hoja, así que partirlo en tres triplicaría el costo
// para pintar una sola pantalla.
async function apiFacturaTablero(token) {
  return apiCall('factura_tablero', { token });
}
// monto va SIN AIU y montoAiu aparte: el subtotal de la cotización incluye AIU,
// pero no todas las facturas lo cobran, y mezclarlos esconde la diferencia.
// `concepto` es CONTRATO (por defecto) o PROVEEDURIA: lo segundo es material
// que no es acero —las Q— y no se compara contra el valor aprobado, porque no
// tiene uno. Se manda aparte y no se deduce del monto.
// `sobreAviso` marca las que una persona aceptó después de que la compuerta las
// frenara. Queda en la auditoría y NO en `origen`: son dos poblaciones
// distintas y hay que poder medirlas por separado.
async function apiFacturaAsignar(token, facturaNumero, cotizacionArchivo, monto, montoAiu, kgFacturado, origen, nota, concepto, sobreAviso) {
  return apiCall('factura_asignar', {
    token, facturaNumero, cotizacionArchivo, monto, montoAiu, kgFacturado, origen, nota,
    concepto: concepto || 'CONTRATO',
    sobreAviso: !!sobreAviso,
  });
}
async function apiFacturaAsignacionAnular(token, asigId, motivo) {
  return apiCall('factura_asignacion_anular', { token, asigId, motivo });
}
// Qué factura corrige una nota crédito que el sync no pudo resolver. Queda en
// `RelacionesNotaCredito`, aparte del maestro, que es espejo de Dataico.
async function apiFacturaNcRelacionar(token, ncNumero, facturaNumero, nota) {
  return apiCall('factura_nc_relacionar', { token, ncNumero, facturaNumero, nota: nota || '' });
}
async function apiFacturaNcRelacionAnular(token, relId, motivo) {
  return apiCall('factura_nc_relacion_anular', { token, relId, motivo });
}
async function apiFacturaCotizacion(token, cotizacionArchivo) {
  return apiCall('factura_cotizacion', { token, cotizacionArchivo });
}
// Marca una remisión como facturada. Una remisión no se reparte entre dos
// facturas: si ya tiene otra, el backend la rechaza en vez de pisarla.
// Sin fecha ni CUFE: se pedían en cada registro y no los leía nadie — eran
// columnas de solo escritura. Y sobraban por partida doble, porque el maestro
// `Facturas` ya los trae de Dataico. El backend ignora los dos si llegan.
async function apiRemisionFacturar(token, docId, facturaNumero) {
  return apiCall('remision_facturar', { token, docId, facturaNumero });
}
async function apiRemisionDesfacturar(token, docId, motivo) {
  return apiCall('remision_desfacturar', { token, docId, motivo });
}
// Lee las notas de una factura y propone contra qué cotizaciones va. SOLO LEE:
// nada se asigna hasta que una persona lo confirme.
async function apiFacturaSugerencias(token, facturaNumero) {
  return apiCall('factura_sugerencias', { token, facturaNumero });
}
// Asigna de un golpe las facturas que pasan la compuerta (`_factCompuerta`).
//
// SIN `confirmar` ES UN SIMULACRO: no escribe nada y devuelve exactamente lo
// que haría. Es lo que la pantalla muestra antes de que alguien apruebe.
//
// SOLO VIAJAN NÚMEROS. Ni montos, ni proyectos, ni orígenes: el reparto lo
// decide el servidor volviendo a correr la compuerta dentro del lock. Mandarlo
// desde acá sería dejar que el navegador decida contra qué proyecto se cobra.
async function apiFacturaAsignarLote(token, numeros, confirmar) {
  return apiCall('factura_asignar_lote', { token, numeros, confirmar: !!confirmar });
}
// Cierre de cobro de una cotización: "ya terminó de cobrarse, y la diferencia
// fue por esto". El servidor recalcula los números; del cliente solo viajan el
// archivo, el motivo y la nota.
async function apiFacturaCerrar(token, cotizacionArchivo, motivo, nota) {
  return apiCall('factura_cerrar', { token, cotizacionArchivo, motivo, nota });
}
async function apiFacturaCierreAnular(token, cierreId, motivo) {
  return apiCall('factura_cierre_anular', { token, cierreId, motivo });
}
// "Cerrar las que cuadran". Sin `confirmar` es un simulacro, igual que el lote
// de asignar: el servidor vuelve a medir al escribir.
async function apiFacturaCerrarLote(token, confirmar) {
  return apiCall('factura_cerrar_lote', { token, confirmar: !!confirmar });
}
