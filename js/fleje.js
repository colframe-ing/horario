// ============================================================
// COLFRAME — El QR de un fleje: se terminó, o se guarda empezado
// ============================================================
//
// PLAN_FLEJES.md. El operario escanea con SU celular. Tres pasos: qué pasó con
// el fleje, en qué proyecto se gastó, y listo (con deshacer). Sin señal, la
// marca se queda en el celular y sale después: lleva su `clientId`, así que
// mandarla dos veces no la anota dos veces.

var FLEJE_REC = 'cf_flejes';            // { token, cedula, nombre }: este celular recordado, solo para flejes
var FLEJE_COLA = 'cf_flejes_cola';      // las marcas que no han salido
var FLEJE_PROY = 'cf_flejes_proyectos'; // los últimos proyectos vistos, para marcar sin señal

/** Con qué token se pide: el recordado, salvo que en este celular haya entrado OTRA persona. */
function flejeCredencial(rec, ses) {
  if (rec && rec.token && (!ses || !ses.token || String(ses.cedula) === String(rec.cedula))) {
    return { token: rec.token, cedula: String(rec.cedula), nombre: rec.nombre || '', recordada: true };
  }
  return ses && ses.token ? { token: ses.token, cedula: String(ses.cedula), nombre: ses.nombre || '', recordada: false } : null;
}

/** ¿El error es de la red o del servidor ocupado? Entonces la marca espera en el celular. */
function flejeReintentar(e) {
  if (!e) return false;
  return e.tipo === 'red' || e.tipo === 'servidor' || e.tipo === 'auth' || /ocupad|intenta de nuevo|lock/i.test(String(e.message || ''));
}

function flejeEstadoTxt(estado) { return estado === 'Consumido' ? 'Se terminó' : 'Se guardó empezado'; }

/** La pantalla entera, desde su estado. */
function flejeHtml(st) {
  var f = st.fleje, h = '';
  if (st.error) h += '<div class="fl-av mal" role="alert">' + esc(st.error) + '</div>';
  if (st.pendientes) {
    h += '<div class="fl-av esp">' + (st.pendientes === 1 ? 'Hay 1 fleje guardado' : 'Hay ' + st.pendientes + ' flejes guardados') +
      ' en este celular, sin enviar. Se envía' + (st.pendientes === 1 ? '' : 'n') + ' al volver la señal con esta página abierta, o al escanear otro.' +
      '<br><button type="button" class="fl-lk" data-fl="reintentar">Enviar ahora</button></div>';
  }
  if (!st.codigo) return h + '<div class="fl-card"><h2>Escanea el sticker de un fleje</h2><p class="fl-meta">Con la cámara del celular.</p></div>';
  h += '<div class="fl-card"><div class="fl-meta">Fleje</div><div class="fl-cod">' + esc(st.codigo) + '</div><div class="fl-meta">' +
    (f ? 'Calibre ' + esc(f.calibre) + ' · G' + esc(f.grado) + ' · ' + esc(f.galvanizado) + (f.ancho == null ? '' : ' · ' + esc(f.ancho) + ' mm') +
         '<br>' + esc(f.proveedor) + ' · entró con ' + esc(Math.round(f.pesoKg)) + ' kg' + (f.empezado ? ' · <strong>ya estaba empezado</strong>' : '')
       : st.cargando ? 'Cargando los datos…' : 'Sin señal: no se ven sus datos, pero lo puedes marcar.') + '</div></div>';
  var ps = st.proyectos;
  if (st.paso === 'cerrado') {
    h += '<div class="fl-av esp">Este fleje ya está "' + esc(f.estado) + '". Si es un error, avísale a Dirección.</div>';
  } else if (st.paso === 'estado') {
    h += '<div class="fl-card"><h2>¿Qué pasó con el fleje?</h2>' +
      '<button type="button" class="fl-bt fin" data-fl="estado" data-v="Consumido">Se terminó</button>' +
      '<button type="button" class="fl-bt emp" data-fl="estado" data-v="Parcial">Se guarda empezado</button></div>';
  } else if (st.paso === 'proyecto') {
    var prod = (ps && ps.enProduccion) || [];
    h += '<div class="fl-card"><h2>' + (st.estado === 'Consumido' ? 'Se terminó.' : 'Se guarda empezado.') + ' ¿En qué proyecto se gastó?</h2>';
    if (!ps && st.cargando) h += '<p class="fl-meta">Cargando los proyectos…</p>';
    else {
      h += prod.length ? '<p class="fl-meta" style="margin:0 0 10px;">En producción ahora:</p>' : '<p class="fl-meta" style="margin:0 0 10px;">No hay ninguno marcado en producción.</p>';
      h += prod.map(function (p) { return '<button type="button" class="fl-bt si" data-fl="proyecto" data-v="' + esc(p.id) + '">' + esc(p.nombre) + (p.cb ? ' · CB' + esc(p.cb) : '') + '</button>'; }).join('');
      h += '<button type="button" class="fl-bt" data-fl="otro">' + (prod.length ? 'No, fue en otro' : 'Decir en cuál') + '</button>';
    }
    h += '<button type="button" class="fl-lk" data-fl="volver">← Volver</button></div>';
  } else if (st.paso === 'otro') {
    h += '<div class="fl-card"><h2>¿En cuál se gastó?</h2>' + ((ps && ps.otros) || []).map(function (p) {
      return '<button type="button" class="fl-bt lista' + (st.otroId === p.id ? ' on' : '') + '" data-fl="elegir" data-v="' + esc(p.id) + '" aria-pressed="' + (st.otroId === p.id) + '">' +
        esc(p.nombre) + (p.cb ? ' · CB' + esc(p.cb) : '') + '</button>';
    }).join('') +
      '<label class="fl-meta" for="flOtro">Si no está en la lista, escribe el nombre</label><input class="fl-campo" id="flOtro" maxlength="120" value="' + esc(st.otroTxt || '') + '">' +
      '<label class="fl-meta" for="flNota">Mensaje para Dirección (opcional)</label><textarea class="fl-campo" id="flNota" rows="2" maxlength="300">' + esc(st.nota || '') + '</textarea>' +
      '<button type="button" class="fl-bt si" data-fl="avisar">Guardar y avisar a Dirección</button>' +
      '<button type="button" class="fl-lk" data-fl="volver">← Volver</button></div>';
  } else if (st.paso === 'enviando') {
    h += '<div class="fl-card"><h2>Guardando…</h2></div>';
  } else if (st.paso === 'listo') {
    h += '<div class="fl-card"><div class="fl-av ' + (st.sinEnviar ? 'esp' : 'ok') + '" role="status">' + esc(flejeEstadoTxt(st.estado)) + (st.proyectoTxt ? ' · ' + esc(st.proyectoTxt) : '') + '. ' +
      (st.sinEnviar ? 'Quedó guardado en este celular.' : st.aviso ? 'Dirección recibió el aviso.' : 'Quedó registrado.') + '</div>' +
      (st.estado === 'Parcial' ? '<p class="fl-meta" style="margin:0 0 12px;">Ponle su sticker de EMPEZADO antes de guardarlo.</p>' : '') +
      '<button type="button" class="fl-bt" data-fl="deshacer">Me equivoqué: deshacer</button></div>';
  } else if (st.paso === 'deshecho') {
    h += '<div class="fl-card"><div class="fl-av ok" role="status">Deshecho. El fleje quedó como estaba.</div><button type="button" class="fl-bt" data-fl="empezar">Marcarlo de nuevo</button></div>';
  }
  if (st.quien) h += '<p class="fl-pie">Marcas como <strong>' + esc(st.quien) + '</strong>. <button type="button" class="fl-lk" data-fl="salir">No soy yo</button></p>';
  if (st.puedeInventario) h += '<p class="fl-pie"><a href="inventario.html?bobina=' + encodeURIComponent(st.codigo) + '">Descartar, trasladar o ver en Inventario</a></p>';
  return h;
}

(function () {
  'use strict';
  var raiz = document.getElementById('flejeApp');
  if (!raiz) return;

  function leer(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function guardar(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function cola() { var c = leer(FLEJE_COLA); return Array.isArray(c) ? c : []; }
  function credencial() { return flejeCredencial(leer(FLEJE_REC), getSession()); }
  function mias() { var c = credencial(); return c ? cola().filter(function (m) { return m.cedula === c.cedula; }) : []; }
  function sacar(id) { guardar(FLEJE_COLA, cola().filter(function (m) { return m.clientId !== id; })); }

  var codigo = '';
  try { codigo = String(new URLSearchParams(location.search).get('f') || '').trim().toUpperCase(); } catch (e) { codigo = ''; }
  var st = { codigo: codigo, paso: 'estado', cargando: true, proyectos: leer(FLEJE_PROY) };
  var ocupado = false;   // un envío a la vez: dos toques no son dos marcas

  function pintar() {
    var c = credencial();
    st.quien = c ? c.nombre : '';
    st.puedeInventario = !!(codigo && getSession() && puede(getSession(), 'acero', 'V'));
    st.pendientes = mias().filter(function (m) { return m.clientId !== st.id; }).length;
    raiz.innerHTML = flejeHtml(st);
  }
  function irLogin() {
    if (codigo) { try { sessionStorage.setItem('cf_volver', 'fleje.html?f=' + encodeURIComponent(codigo)); } catch (e) { /* vuelve a escanear */ } }
    location.replace('index.html');
  }
  /** El token no sirve: se olvida ESE y, si queda otro, se sigue con él. true = se puede reintentar. */
  function credencialVencida() {
    var c = credencial();
    if (c && c.recordada) guardar(FLEJE_REC, null); else clearSession();
    if (credencial()) return true;
    irLogin();
    return false;
  }

  function recordar() {
    var c = credencial();
    if (!c || c.recordada) return;
    apiFlejeRecordar(c.token).then(function (r) { guardar(FLEJE_REC, { token: r.token, cedula: r.cedula, nombre: r.nombre }); }).catch(function () { /* la próxima vez */ });
  }

  function cargar() {
    var c = credencial();
    if (!c) { irLogin(); return; }
    if (!codigo) { st.cargando = false; pintar(); return; }
    st.cargando = true;
    apiFlejeVer(c.token, codigo).then(function (r) {
      st.cargando = false; st.error = '';
      st.fleje = r.fleje;
      st.proyectos = { enProduccion: r.enProduccion, otros: r.otros };
      guardar(FLEJE_PROY, st.proyectos);
      if (!r.fleje.enPlanta && (st.paso === 'estado' || st.paso === 'proyecto')) st.paso = 'cerrado';
      if (st.paso !== 'otro') pintar();   // con el teclado abierto no se repinta encima
      recordar();
    }).catch(function (e) {
      st.cargando = false;
      if (e.tipo === 'auth') { if (credencialVencida()) cargar(); return; }
      if (!flejeReintentar(e)) { st.error = e.message; st.paso = 'nada'; }
      if (st.paso !== 'otro') pintar();
    });
  }

  function enviar(m) {
    var c = credencial();
    if (!c) return Promise.reject(new ApiError('Tu sesión venció.', 'auth'));
    return apiFlejeMarcar(c.token, m).then(function (r) { sacar(m.clientId); return r; }, function (e) {
      if (!flejeReintentar(e)) sacar(m.clientId);
      throw e;
    });
  }

  function marcar(proyectoId, proyectoTxt, otro, nota) {
    if (ocupado) return;
    var c = credencial();
    if (!c) { irLogin(); return; }
    ocupado = true;
    var m = { clientId: nuevoId(), codigo: codigo, estado: st.estado, proyectoId: proyectoId || '', otro: otro || '', nota: nota || '',
              marcadoTs: new Date().toISOString(), cedula: c.cedula };
    st.id = m.clientId; st.proyectoTxt = proyectoTxt || otro || ''; st.error = ''; st.paso = 'enviando';
    // Primero al celular y después a la red: si se cierra la página, no se pierde.
    var quedo = guardar(FLEJE_COLA, cola().concat([m]));
    pintar();
    enviar(m).then(function (r) {
      st.paso = 'listo'; st.sinEnviar = false; st.aviso = !!r.aviso;
    }, function (e) {
      if (flejeReintentar(e) && quedo) { st.paso = 'listo'; st.sinEnviar = true; if (e.tipo === 'auth') credencialVencida(); }
      else { st.paso = 'estado'; st.error = e.message; }
    }).then(function () { ocupado = false; pintar(); window.scrollTo(0, 0); });
  }

  /** Las que quedaron de antes, una por una. */
  function vaciarCola() {
    if (ocupado) return;
    var ms = mias();
    if (!ms.length) return;
    ocupado = true;
    var errores = [];
    ms.reduce(function (p, m) {
      return p.then(function (seguir) {
        if (!seguir) return false;
        return enviar(m).then(function (r) { if (st.id === m.clientId) { st.sinEnviar = false; st.aviso = !!r.aviso; } return true; },
          function (e) {
            if (flejeReintentar(e)) return false;
            errores.push(m.codigo + ': ' + e.message);
            if (st.id === m.clientId) st.paso = 'estado';
            return true;
          });
      });
    }, Promise.resolve(true)).then(function () {
      ocupado = false;
      if (errores.length) st.error = 'No se pudo guardar ' + errores.join(' · ');
      if (st.paso !== 'otro') pintar();
    });
  }

  function deshacer() {
    if (ocupado) return;
    if (cola().some(function (m) { return m.clientId === st.id; }) && st.sinEnviar) {
      // Pudo haber llegado aunque no volviera la respuesta: solo se borra aquí si el servidor lo confirma.
      if (navigator.onLine === false) { toast('Sin señal no se puede deshacer. Inténtalo cuando vuelva.', 'warning'); return; }
    }
    var c = credencial();
    if (!c) { irLogin(); return; }
    ocupado = true;
    var pend = cola().filter(function (m) { return m.clientId === st.id; })[0];
    (pend ? enviar(pend) : Promise.resolve()).then(function () { return apiFlejeDeshacer(c.token, st.id); }).then(function () {
      st.paso = 'deshecho'; st.error = ''; st.id = '';
    }).catch(function (e) { toast(e.message, 'error'); }).then(function () { ocupado = false; pintar(); });
  }

  function nuevoId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'f-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function nombreDe(id) {
    var ps = st.proyectos || {};
    var p = (ps.enProduccion || []).concat(ps.otros || []).filter(function (x) { return x.id === id; })[0];
    return p ? p.nombre : '';
  }
  function guardarTexto() {
    if (document.getElementById('flOtro')) { st.otroTxt = document.getElementById('flOtro').value; st.nota = document.getElementById('flNota').value; }
  }

  raiz.addEventListener('click', function (e) {
    var b = e.target.closest('[data-fl]');
    if (!b) return;
    var que = b.getAttribute('data-fl'), v = b.getAttribute('data-v');
    guardarTexto();
    if (que === 'estado') { st.estado = v; st.error = ''; st.paso = 'proyecto'; pintar(); }
    else if (que === 'proyecto') marcar(v, nombreDe(v));
    else if (que === 'otro') { st.paso = 'otro'; pintar(); }
    else if (que === 'elegir') { st.otroId = st.otroId === v ? '' : v; if (st.otroId) st.otroTxt = ''; pintar(); }
    else if (que === 'avisar') {
      var txt = String(st.otroTxt || '').trim();
      if (!st.otroId && !txt) { toast('Elige el proyecto o escribe el nombre.', 'warning'); return; }
      if (txt) marcar('', '', txt, st.nota); else marcar(st.otroId, nombreDe(st.otroId), '', st.nota);
    }
    else if (que === 'volver') { st.paso = st.paso === 'otro' ? 'proyecto' : 'estado'; pintar(); }
    else if (que === 'deshacer') deshacer();
    else if (que === 'empezar') { st.paso = 'estado'; pintar(); cargar(); }
    else if (que === 'reintentar') vaciarCola();
    else if (que === 'salir') {
      var rec = leer(FLEJE_REC);
      if (rec && rec.token) apiCall('logout', { token: rec.token }).catch(function () { /* vence sola */ });
      guardar(FLEJE_REC, null);
      clearSession();
      irLogin();
    }
  });
  window.addEventListener('online', vaciarCola);

  if (!credencial()) { irLogin(); return; }
  pintar();
  cargar();
  vaciarCola();
})();
