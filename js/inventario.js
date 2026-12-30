// ============================================================
// INVENTARIO — recepciones de proveedor y existencias
// ============================================================
//
// PLAN_INVENTARIO.md §11. Tres pestañas:
//   1. Registrar recepción: lo que llegó de un proveedor. La registra quien la
//      recibe —un operario, desde el celular o un computador—.
//   2. Recepciones: el operario ve las suyas; Dirección las aprueba o las
//      rechaza, y puede corregir el costo al aprobar. Hasta que se aprueba, una
//      recepción NO suma al inventario.
//   3. Existencias (Dirección y administrativo): el último conteo más lo que
//      pasó después, con el semáforo de la hoja de siempre.
//
// EL REINTENTO NO DUPLICA. El formulario lleva un `clientId` que se genera al
// abrirlo y no cambia hasta que la recepción queda registrada: si la señal se
// cae a mitad del envío y se vuelve a tocar "Registrar", el servidor reconoce
// el mismo id y no crea otra.
(function () {
  'use strict';

  var session = getSession();
  // La bobina del QR del sticker (25-nov): `?bobina=CODIGO` abre la pestaña
  // Acero con esa bobina. Sin sesión, el login vuelve aquí (destinoTrasLogin).
  var bobinaQR = '';
  try { bobinaQR = String(new URLSearchParams(location.search).get('bobina') || '').trim().toUpperCase(); } catch (e) { bobinaQR = ''; }
  if (!session || !session.token) {
    if (bobinaQR) { try { sessionStorage.setItem('cf_volver', 'inventario.html?bobina=' + encodeURIComponent(bobinaQR)); } catch (e) { /* nada */ } }
    window.location.replace('index.html'); return;
  }
  if (!puedeAbrir(session, 'inventario.html')) { window.location.replace(paginaInicio(session)); return; }
  var token = session.token;
  // Por módulo (PLAN_PERMISOS fase 2): registrar es Inventario = Editar; ver
  // todas las recepciones, las existencias y lo producido sin remisión (con
  // valores), Inventario: aprobar = Ver; aprobar y cargar el mes, = Editar. Lo
  // decide el servidor (y lo dice `puedeAprobar`); esto solo acomoda la pantalla.
  var opera = puede(session, 'invapr', 'V');

  var MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

  // ════════════════════════════════════════════════════════════════════════
  // Funciones puras — `tests/inventario_pantalla.test.js` las extrae por nombre
  // ════════════════════════════════════════════════════════════════════════


  function fmtNum(n, d) {
    if (n == null || n === '') return '—';
    var v = Number(n);
    if (isNaN(v)) return '—';
    return v.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: d == null ? 2 : d });
  }

  function fechaCorta(iso) {
    if (!iso) return '—';
    var p = String(iso).substring(0, 10).split('-');
    if (p.length < 3) return '—';
    return parseInt(p[2], 10) + ' ' + MESES[parseInt(p[1], 10) - 1] + ' ' + p[0];
  }

  /** Cómo se nombra un producto en el buscador. */
  function etiquetaProducto(p) {
    return p.id + ' · ' + p.desc;
  }

  /**
   * El código que escribió o eligió quien registra: la etiqueta del buscador,
   * el código solo (sin importar mayúsculas), o una descripción exacta. Si no
   * es inequívoco, ''.
   */
  function codigoDeTexto(texto, catalogo) {
    var t = String(texto || '').trim();
    if (!t) return '';
    var lista = catalogo || [];
    var cod = t.split('·')[0].trim().toUpperCase();
    for (var i = 0; i < lista.length; i++) if (String(lista[i].id).toUpperCase() === cod) return lista[i].id;
    var porDesc = lista.filter(function (p) { return String(p.desc).trim().toLowerCase() === t.toLowerCase(); });
    return porDesc.length === 1 ? porDesc[0].id : '';
  }

  /** Un número escrito con coma o punto. NaN si no es número. */
  function numero(v) {
    var s = String(v == null ? '' : v).trim().replace(/\s/g, '').replace(',', '.');
    return (s === '' || !/^-?\d+(\.\d+)?$/.test(s)) ? NaN : parseFloat(s);
  }

  /**
   * Lo mínimo antes de mandar: el servidor valida todo otra vez y es quien
   * decide. Esto solo ahorra el viaje con un celular de mala señal.
   * `r` = { fechaIngreso, proveedor, factura, remisionProveedor, lineas: [{ texto, cantidad, costoUnitario }] }.
   * Devuelve { errores, lineas: [{ idProducto, cantidad, costoUnitario }] }.
   */
  function validarRecepcionLocal(r, catalogo, hoy) {
    var errores = [];
    if (!String(r.proveedor || '').trim()) errores.push('Falta el proveedor.');
    if (!String(r.factura || '').trim() && !String(r.remisionProveedor || '').trim()) {
      errores.push('Escribe el número de la factura o de la remisión del proveedor.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.fechaIngreso || ''))) errores.push('Falta la fecha de ingreso.');
    else if (hoy && r.fechaIngreso > hoy) errores.push('La fecha de ingreso no puede estar en el futuro.');
    var lineas = [];
    var vistos = {};
    (r.lineas || []).forEach(function (l, i) {
      var vacia = !String(l.texto || '').trim() && String(l.cantidad == null ? '' : l.cantidad).trim() === '';
      if (vacia) return;                                  // una fila que no se usó
      var n = 'Línea ' + (i + 1);
      var id = codigoDeTexto(l.texto, catalogo);
      if (!id) { errores.push(n + ': elige el producto de la lista.'); return; }
      if (vistos[id]) { errores.push(n + ': ' + id + ' ya está en otra línea.'); return; }
      vistos[id] = true;
      var c = numero(l.cantidad);
      if (!(c > 0)) { errores.push(n + ' (' + id + '): falta la cantidad.'); return; }
      var costo = String(l.costoUnitario == null ? '' : l.costoUnitario).trim();
      if (costo !== '' && !(numero(costo) >= 0)) { errores.push(n + ' (' + id + '): el costo no es un número.'); return; }
      lineas.push({ idProducto: id, cantidad: String(l.cantidad).trim(), costoUnitario: costo });
    });
    if (!lineas.length && !errores.some(function (e) { return /^Línea/.test(e); })) errores.push('Agrega al menos una línea.');
    return { errores: errores, lineas: lineas };
  }

  // ── Acero (25-nov) ─────────────────────────────────────────────────────
  /**
   * El código que sigue: "1560-05" → "1560-06", "31324-9" → "31324-10". Sin un
   * número al final, vacío (el operario lo escribe). Respeta los ceros.
   */
  /** "COLFRAME BARRIO COLOMBIA" → "Barrio Colombia": para mostrar (26-nov). */
  function sedeCorta(s) {
    var t = String(s || '').trim().replace(/^COLFRAME\s+/i, '').toLowerCase();
    return t.replace(/(^|\s)([a-záéíóúñ])/g, function (m, a, b) { return a + b.toUpperCase(); });
  }

  function siguienteCodigo(cod) {
    var m = String(cod || '').trim().match(/^(.*?)(\d+)$/);
    if (!m) return '';
    var n = String(parseInt(m[2], 10) + 1);
    while (n.length < m[2].length) n = '0' + n;
    return m[1] + n;
  }

  /**
   * Lo mínimo de una recepción de acero antes de mandarla; el servidor valida
   * todo otra vez (rangos de peso y precio, valores conocidos, códigos usados).
   * `r.lineas` = [{ codigo, calibre, grado, galvanizado, pesoKg, precioKg }].
   */
  function validarAceroLocal(r, hoy, desde, anchos) {
    var errores = [];
    if (!String(r.proveedor || '').trim()) errores.push('Falta el proveedor.');
    if (!String(r.factura || '').trim() && !String(r.remisionProveedor || '').trim()) {
      errores.push('Escribe el número de la factura o de la remisión del proveedor.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.fechaIngreso || ''))) errores.push('Falta la fecha de ingreso.');
    else if (hoy && r.fechaIngreso > hoy) errores.push('La fecha de ingreso no puede estar en el futuro.');
    else if (desde && r.fechaIngreso < desde) errores.push('El acero que entró antes del ' + desde + ' va en el Excel CF-RG-ALM-001, no aquí.');
    var lineas = [], vistos = {};
    (r.lineas || []).forEach(function (l, i) {
      var vacia = ['codigo', 'pesoKg'].every(function (k) { return !String(l[k] == null ? '' : l[k]).trim(); });
      if (vacia) return;
      var n = 'Bobina ' + (i + 1);
      var cod = String(l.codigo || '').trim().toUpperCase();
      if (!cod) { errores.push(n + ': falta el código.'); return; }
      if (vistos[cod]) { errores.push(n + ': el código ' + cod + ' está dos veces.'); return; }
      vistos[cod] = true;
      if (!String(l.calibre || '') || !String(l.grado || '') || !String(l.galvanizado || '')) { errores.push(n + ' (' + cod + '): elige calibre, grado y galvanizado.'); return; }
      // El ancho (18-dic): obligatorio cuando ya hay anchos en la lista de Dirección.
      if (!String(l.ancho || '').trim() && (anchos || []).length) { errores.push(n + ' (' + cod + '): elige el ancho.'); return; }
      if (!(numero(l.pesoKg) > 0)) { errores.push(n + ' (' + cod + '): falta el peso neto.'); return; }
      if (!(numero(l.precioKg) > 0)) { errores.push(n + ' (' + cod + '): falta el precio por kg.'); return; }
      lineas.push({ codigo: cod, calibre: l.calibre, grado: l.grado, galvanizado: l.galvanizado, ancho: String(l.ancho || '').trim(),
                    pesoKg: String(l.pesoKg).trim(), precioKg: String(l.precioKg).trim() });
    });
    if (!lineas.length && !errores.some(function (e) { return /^Bobina/.test(e); })) errores.push('Agrega al menos una bobina.');
    return { errores: errores, lineas: lineas };
  }

  /** La tabla de bobinas de una recepción de acero, para su tarjeta. */
  function bobinasRecepcionHtml(rc) {
    var bs = rc.bobinas || [];
    var kg = bs.reduce(function (t, b) { return t + (+b.pesoKg || 0); }, 0);
    return '<div class="table-wrap"><table class="rec-tabla"><thead><tr><th>Código</th><th>Calibre</th><th>Grado</th>' +
      '<th>Galvanizado</th><th class="n">Ancho</th><th class="n">Peso neto</th><th class="n">$ / kg</th></tr></thead><tbody>' +
      bs.map(function (b) {
        return '<tr><td>' + esc(b.codigo) + '</td><td>' + esc(b.calibre) + '</td><td>' + esc(b.grado) + '</td><td>' + esc(b.galvanizado) +
          '</td><td class="n">' + (b.ancho == null ? '—' : esc(b.ancho)) + '</td><td class="n"><strong>' + fmtNum(b.pesoKg, 0) + '</strong> <span class="und">kg</span></td><td class="n">' +
          (b.precioKg == null ? '—' : fmtNum(b.precioKg, 0)) + '</td></tr>';
      }).join('') +
      '<tr><td colspan="5"><strong>' + bs.length + ' bobina' + (bs.length === 1 ? '' : 's') + '</strong></td><td class="n"><strong>' +
      fmtNum(kg, 0) + '</strong> <span class="und">kg</span></td><td></td></tr></tbody></table></div>';
  }

  var ESTADO_TXT = { PENDIENTE: 'Pendiente', APROBADA: 'Aprobada', RECHAZADA: 'Rechazada' };

  /** Una recepción. Con `puedeAprobar` y pendiente: costos editables y los dos botones. */
  function recepcionHtml(rc, puedeAprobar) {
    var editable = puedeAprobar && rc.estado === 'PENDIENTE';
    var docs = [rc.factura ? 'Factura ' + rc.factura : '', rc.remisionProveedor ? 'Remisión ' + rc.remisionProveedor : '',
                rc.ordenCompra ? 'OC ' + rc.ordenCompra : ''].filter(Boolean).join(' · ');
    var h = '<div class="rec-card ' + esc(rc.estado) + '">' +
      '<div class="rec-top"><div><div class="rec-prov">' + esc(rc.proveedor) + '</div>' +
      '<div class="rec-meta">' + esc(docs) + '</div>' +
      '<div class="rec-meta">Ingresó el ' + esc(fechaCorta(rc.fechaIngreso)) + (rc.sede ? ' a ' + esc(sedeCorta(rc.sede)) : '') +
        ' · registró ' + esc(rc.creadoNombre || rc.creadoPor) + '</div></div>' +
      '<span class="rec-estado ' + esc(rc.estado) + '">' + (rc.tipo === 'ACERO' ? 'Acero · ' : '') + esc(ESTADO_TXT[rc.estado] || rc.estado) + '</span></div>';
    if (rc.tipo === 'ACERO') {
      h += bobinasRecepcionHtml(rc);
      if (rc.observaciones) h += '<div class="rec-meta" style="margin-top:8px;">' + esc(rc.observaciones) + '</div>';
      if (rc.estado === 'RECHAZADA' && rc.motivoRechazo) h += '<div class="rec-motivo">Motivo: ' + esc(rc.motivoRechazo) + '</div>';
      if (editable) {
        h += '<div class="inv-acciones"><button class="btn btn-ghost btn-sm" data-acc="rechazar" data-id="' + esc(rc.docId) + '">Rechazar</button>' +
          '<button class="btn btn-primary btn-sm" data-acc="aprobar" data-id="' + esc(rc.docId) + '">Aprobar: entran al acero en planta</button></div>';
      }
      return h + '</div>';
    }
    h += '<div class="table-wrap"><table class="rec-tabla"><thead><tr><th>Código</th><th>Descripción</th>' +
      '<th class="n">Cantidad</th><th class="n">Costo unitario</th></tr></thead><tbody>' +
      (rc.lineas || []).map(function (l) {
        var costo = editable
          ? '<input type="text" inputmode="decimal" data-costo="' + esc(l.item) + '" value="' + esc(l.costoUnitario == null ? '' : l.costoUnitario) + '">'
          : (l.costoUnitario == null ? '<span class="und">sin costo</span>' : fmtNum(l.costoUnitario));
        return '<tr><td>' + esc(l.idProducto) + '</td><td>' + esc(l.descripcion) + '</td>' +
          '<td class="n"><strong>' + fmtNum(l.cantidad) + '</strong> <span class="und">' + esc(l.unidad) + '</span></td>' +
          '<td class="n">' + costo + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    if (rc.observaciones) h += '<div class="rec-meta" style="margin-top:8px;">' + esc(rc.observaciones) + '</div>';
    if ((rc.avisoConteo || []).length) {
      h += '<div class="rec-aviso">⚠️ Llegó <strong>antes</strong> del último conteo de ' + esc(rc.avisoConteo.join(', ')) +
        ' y se registró <strong>después</strong>. Si ya estaba en planta cuando se contó, aprobarla lo suma dos veces: ' +
        'en ese caso, recházala con ese motivo.</div>';
    }
    if (rc.estado === 'RECHAZADA' && rc.motivoRechazo) h += '<div class="rec-motivo">Motivo: ' + esc(rc.motivoRechazo) + '</div>';
    if (editable) {
      h += '<div class="inv-acciones"><button class="btn btn-ghost btn-sm" data-acc="rechazar" data-id="' + esc(rc.docId) + '">Rechazar</button>' +
        '<button class="btn btn-primary btn-sm" data-acc="aprobar" data-id="' + esc(rc.docId) + '">Aprobar y sumar al inventario</button></div>';
    }
    return h + '</div>';
  }

  /** Cuántos hay de cada cosa, y el valor. */
  function resumenExistencias(items) {
    var r = { total: 0, valor: 0, bajo: 0, sinStock: 0, sinConteo: 0 };
    (items || []).forEach(function (i) {
      r.total++;
      if (i.sinConteo) { r.sinConteo++; return; }
      if (i.estado === 'BAJO') r.bajo++;
      if (i.estado === 'SIN STOCK') r.sinStock++;
      if (i.valor != null) r.valor += i.valor;
    });
    r.valor = Math.round(r.valor);
    return r;
  }

  // Las categorías de Existencias (5-nov). Agrupan las secciones del conteo
  // —las pestañas del Excel, que no cambian—: las membranas van con los
  // accesorios, y "insumos de fabricación" es lo de despacho.
  var CATEGORIAS_EX = [['', 'Todas'], ['ACCESORIOS', 'Accesorios'], ['REPUESTOS', 'Repuestos'],
                       ['INSUMOS', 'Insumos de fabricación'], ['OTROS', 'Otros']];

  /** La categoría de un producto por su sección del conteo. */
  function categoriaDe(seccion) {
    var s = String(seccion || '').trim().toUpperCase();
    if (s === 'ACCESORIOS' || s === 'MEMBRANAS') return 'ACCESORIOS';
    if (s === 'REPUESTOS') return 'REPUESTOS';
    if (s === 'DESPACHO') return 'INSUMOS';
    return 'OTROS';
  }

  /**
   * La tabla de existencias, filtrada por categoría (botones) y por código o
   * descripción. El resumen —valor, sin stock, bajo el mínimo— es el de la
   * categoría elegida. Lo que pide atención, primero.
   */
  function existenciasHtml(res, filtro, categoria) {
    var f = String(filtro || '').trim().toLowerCase();
    var cat = categoria || '';
    var todos = (res && res.items) || [];
    var deCat = todos.filter(function (i) { return !cat || categoriaDe(i.seccion) === cat; });
    var items = deCat.filter(function (i) {
      return !f || String(i.idProducto).toLowerCase().indexOf(f) > -1 || String(i.descripcion).toLowerCase().indexOf(f) > -1;
    });
    var peso = function (i) { return i.sinConteo ? 3 : i.estado === 'SIN STOCK' ? 0 : i.estado === 'BAJO' ? 1 : 2; };
    items.sort(function (a, b) { return (peso(a) - peso(b)) || String(a.descripcion).localeCompare(String(b.descripcion)); });
    var cuenta = {};
    todos.forEach(function (i) { var c = categoriaDe(i.seccion); cuenta[c] = (cuenta[c] || 0) + 1; });
    var h = '<div class="ex-cats">' + CATEGORIAS_EX.filter(function (c) { return !c[0] || cuenta[c[0]]; }).map(function (c) {
      return '<button type="button" class="ex-cat' + (c[0] === cat ? ' on' : '') + '" data-cat="' + c[0] + '">' +
        esc(c[1]) + ' <span class="und">' + (c[0] ? cuenta[c[0]] : todos.length) + '</span></button>';
    }).join('') + '</div>';
    var r = resumenExistencias(deCat);
    h += '<div class="ex-resumen">' +
      '<div class="ex-dato"><div class="v">$' + fmtNum(r.valor, 0) + '</div><div class="l">Valor contado</div></div>' +
      '<div class="ex-dato"><div class="v">' + r.sinStock + '</div><div class="l">Sin stock</div></div>' +
      '<div class="ex-dato"><div class="v">' + r.bajo + '</div><div class="l">Bajo el mínimo</div></div>' +
      '<div class="ex-dato"><div class="v">' + r.sinConteo + '</div><div class="l">Sin conteo</div></div></div>';
    h += '<p class="inv-nota">' + (res && res.ultimoCorte
      ? 'Existencia = el último conteo de cada código + lo que entró y salió después. Último conteo: ' + esc(fechaCorta(res.ultimoCorte)) + '.'
      : 'Todavía no hay ningún conteo cargado: sin conteo no hay existencia, solo lo que salió.') + '</p>';
    if (!items.length) return h + '<div class="empty-state"><p>' + (f ? 'Nada coincide con la búsqueda.' : 'No hay códigos contables.') + '</p></div>';
    h += '<div class="table-card"><div class="table-wrap"><table class="ex-tabla"><thead><tr>' +
      '<th>Código</th><th>Descripción</th><th class="n">Existencia</th><th class="n">Mínimo</th><th>Estado</th>' +
      '<th class="n">Valor</th></tr></thead><tbody>' +
      items.map(function (i) {
        var est = i.sinConteo ? 'SIN_CONTEO' : String(i.estado).replace(' ', '_');
        var txt = i.sinConteo ? 'Sin conteo' : i.estado;
        return '<tr><td>' + esc(i.idProducto) + '</td><td>' + esc(i.descripcion) + '</td>' +
          '<td class="n">' + (i.sinConteo ? '<span class="und">—</span>' : '<strong>' + fmtNum(i.stock) + '</strong> <span class="und">' + esc(i.unidad) + '</span>') + '</td>' +
          '<td class="n">' + (i.stockMinimo == null ? '—' : fmtNum(i.stockMinimo)) + '</td>' +
          '<td><span class="ex-estado ' + esc(est) + '">' + esc(txt) + '</span></td>' +
          '<td class="n">' + (i.valor == null ? '—' : '$' + fmtNum(i.valor, 0)) + '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
    return h;
  }

  /**
   * El calibre comercial de una bobina para filtrar (29-dic): '18', '20', '22'
   * u 'otro'. Lo escrito en milímetros cae en el rango de su calibre, partiendo
   * por la mitad entre los nominales (22 = 0,75 · 20 = 0,95 · 18 = 1,15 mm).
   * Un 16 o un 19 es 'otro': no se disfraza de 18.
   */
  function calibreComercial(v) {
    var n = parseFloat(String(v == null ? '' : v).replace(',', '.'));
    if (n === 18 || n === 20 || n === 22) return String(n);
    if (n >= 0.65 && n < 0.85) return '22';
    if (n >= 0.85 && n < 1.05) return '20';
    if (n >= 1.05 && n < 1.35) return '18';
    return 'otro';
  }
  function claveProveedor(v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toUpperCase(); }
  function pasaFiltrosAcero(b, q) {
    return (!q.calibre || calibreComercial(b.calibre) === q.calibre) &&
      (!q.grado || String(b.grado) === q.grado) &&
      (!q.proveedor || claveProveedor(b.proveedor) === q.proveedor);
  }
  /** Los tres desplegables: solo lo que hay en las bobinas, más lo ya elegido. */
  function filtrosAceroHtml(bobinas, q) {
    var hay = { calibre: {}, grado: {}, proveedor: {} };
    bobinas.forEach(function (b) {
      hay.calibre[calibreComercial(b.calibre)] = true;
      if (String(b.grado == null ? '' : b.grado)) hay.grado[String(b.grado)] = true;
      if (claveProveedor(b.proveedor)) hay.proveedor[claveProveedor(b.proveedor)] = true;
    });
    ['18', '20', '22'].forEach(function (c) { hay.calibre[c] = true; });
    var sel = function (campo, todos, texto) {
      if (q[campo]) hay[campo][q[campo]] = true;
      return '<select data-acfil="' + campo + '" aria-label="Filtrar por ' + campo + '" style="flex:1;min-width:130px;">' +
        '<option value="">' + todos + '</option>' + Object.keys(hay[campo]).sort().map(function (v) {
          return '<option value="' + esc(v) + '"' + (q[campo] === v ? ' selected' : '') + '>' + esc(texto(v)) + '</option>';
        }).join('') + '</select>';
    };
    return '<div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">' +
      sel('calibre', 'Todos los calibres', function (v) { return v === 'otro' ? 'Otros calibres' : 'Calibre ' + v; }) +
      sel('grado', 'Todos los grados', function (v) { return 'Grado ' + v; }) +
      sel('proveedor', 'Todos los proveedores', function (v) { return v; }) +
      (q.calibre || q.grado || q.proveedor ? '<button type="button" class="btn btn-ghost btn-sm" data-acfilno="1">Quitar filtros</button>' : '') + '</div>';
  }

  /**
   * La pestaña Acero (25-nov): el acero que hay HOY —lo verificado en el último
   * corte, más lo que entró, menos lo que se marcó consumido—, por calibre ×
   * grado × galvanizado y bobina por bobina, con los botones para marcarlas.
   * Los valores ($) solo si el servidor los manda (Dirección y Administrativo).
   * Lo que el registro dice "En stock" sin que el corte lo viera va APARTE.
   * `f` filtra las bobinas por código, calibre, grado, proveedor o factura.
   *
   * Se llama aceroVistaHtml y no aceroHtml: ese nombre ya lo tiene la vista
   * previa del Excel de acero (Cargar inventario del mes), y en un mismo
   * bloque la última declaración gana (lo vigila sin_funciones_repetidas.test).
   */
  function aceroVistaHtml(a, f, sedeFiltro, sel, filtros) {
    sel = sel || {};   // las seleccionadas (18-dic): código → true
    filtros = filtros || {};   // { calibre, grado, proveedor } (29-dic)
    if (!a) return '<div class="empty-state"><p>Cargando el acero…</p></div>';
    if (a.sinCierre) return '<div class="empty-state"><p>Todavía no hay ninguna verificación de acero cargada.</p></div>';
    var kg = function (n) { return fmtNum(n, 0) + ' <span class="und">kg</span>'; };
    var val = !!a.verValores;
    var h = '<div class="ex-resumen">' +
      '<div class="ex-dato"><div class="v">' + fmtNum(a.enPlanta.kg, 0) + '</div><div class="l">kg en planta</div></div>' +
      '<div class="ex-dato"><div class="v">' + a.enPlanta.bobinas + '</div><div class="l">Bobinas</div></div>' +
      (val ? '<div class="ex-dato"><div class="v">$' + fmtNum(a.enPlanta.valor, 0) + '</div><div class="l">Valor</div></div>' +
             '<div class="ex-dato"><div class="v">' + (a.precioKg == null ? '—' : '$' + fmtNum(a.precioKg, 0)) + '</div><div class="l">Precio ponderado / kg</div></div>' : '') +
      '</div>';
    var d = a.desdeCorte || {};
    var cambios = [d.entraron ? '+' + d.entraron + ' entraron' : '', d.salieron ? '−' + d.salieron + ' consumidas o descartadas' : '',
                   d.parciales ? d.parciales + ' a medio usar' : ''].filter(Boolean).join(' · ');
    h += '<p class="inv-nota">Desde la verificación del <strong>' + esc(fechaCorta(a.corte)) + '</strong>' +
      (cambios ? ': ' + esc(cambios) + '.' : ', sin cambios.') +
      (a.fueraPlanta && a.fueraPlanta.bobinas ? ' Fuera de planta (Bogotá): ' + a.fueraPlanta.bobinas + ' · ' + fmtNum(a.fueraPlanta.kg, 0) + ' kg, aparte.' : '') +
      '</p>';
    if (a.porConfirmar && a.porConfirmar.bobinas) {
      h += '<p class="inv-nota"><strong>' + a.porConfirmar.bobinas + (a.porConfirmar.bobinas === 1 ? ' empezada' : ' empezadas') + ' con los kg por confirmar</strong>: cuentan con sus últimos kg conocidos (' +
        fmtNum(a.porConfirmar.kg, 0) + ' kg), así que el total está algo alto. En el conteo se escriben los que quedan.</p>';
    }
    h += '<div class="table-card"><div class="table-wrap"><table class="ex-tabla"><thead><tr>' +
      '<th>Calibre</th><th>Grado</th><th>Galvanizado</th><th class="n">Bobinas</th><th class="n">Kg</th>' + (val ? '<th class="n">Valor</th>' : '') +
      '</tr></thead><tbody>' + (a.grupos || []).map(function (g) {
        return '<tr><td><strong>' + esc(g.calibre) + '</strong></td><td>' + esc(g.grado) + '</td><td>' + esc(g.galvanizado) + '</td>' +
          '<td class="n">' + g.bobinas + '</td><td class="n">' + kg(g.kg) + '</td>' + (val ? '<td class="n">$' + fmtNum(g.valor, 0) + '</td>' : '') + '</tr>';
      }).join('') + '</tbody></table></div></div>';
    if (a.sinVerificar && a.sinVerificar.bobinas) {
      h += '<details class="inv-nota"><summary>El registro dice además <strong>' + a.sinVerificar.bobinas + ' bobinas · ' +
        fmtNum(a.sinVerificar.kg, 0) + ' kg</strong> "En stock" que no se verificaron en ese corte' +
        (a.noEstan && a.noEstan.bobinas ? ', y ' + a.noEstan.bobinas + ' que se buscaron y no estaban' : '') +
        '. No cuentan arriba: lo más probable es que ya se consumieron y nadie les cambió el estado.</summary>' +
        '<table class="ex-tabla"><tbody>' + (a.gruposSinVerificar || []).map(function (g) {
          return '<tr><td>' + esc(g.calibre) + ' · ' + esc(g.grado) + ' · ' + esc(g.galvanizado) + '</td><td class="n">' + g.bobinas +
            '</td><td class="n">' + kg(g.kg) + '</td></tr>';
        }).join('') + '</tbody></table></details>';
    }
    // Por sede (26-nov): cuánto hay en cada una, y el filtro.
    var porSede = a.porSede || [];
    var sede = sedeFiltro || '';
    if (porSede.length > 1 || (porSede.length === 1 && (a.sedesActivas || []).length > 1)) {
      h += '<div class="ex-cats" style="margin-top:12px;">' +
        '<button type="button" class="ex-cat' + (!sede ? ' on' : '') + '" data-acsede="">Todas las sedes <span class="und">' + a.enPlanta.bobinas + '</span></button>' +
        porSede.map(function (s) {
          return '<button type="button" class="ex-cat' + (s.sede === sede ? ' on' : '') + '" data-acsede="' + esc(s.sede) + '">' + esc(sedeCorta(s.sede)) +
            ' <span class="und">' + s.bobinas + ' · ' + fmtNum(s.kg, 0) + ' kg</span></button>';
        }).join('') + '</div>';
    }
    var todas = (a.bobinas || []).filter(function (b) { return !sede || b.sede === sede; });
    var hayFiltro = !!(f || filtros.calibre || filtros.grado || filtros.proveedor);
    h += filtrosAceroHtml(todas, filtros);
    var bs = todas.filter(function (b) {
      if (!pasaFiltrosAcero(b, filtros)) return false;
      if (!f) return true;
      return [b.codigo, b.calibre, b.grado, b.galvanizado, b.proveedor, b.factura, b.sede, b.ancho == null ? '' : b.ancho + ' mm'].join(' ').toLowerCase().indexOf(f) > -1;
    });
    var otrasSedes = function (b) { return (a.sedesActivas || []).filter(function (s) { return s !== b.sede; }); };
    h += '<div class="inv-sub">Bobinas en planta' + (sede ? ' en ' + esc(sedeCorta(sede)) : '') + (hayFiltro ? ' (' + bs.length + ' de ' + todas.length + ' · ' +
      fmtNum(bs.reduce(function (s, b) { return s + (Number(b.kg) || 0); }, 0), 0) + ' kg)' : '') + '</div>' +
      '<p class="inv-nota" style="margin-top:0;">Al desmontar una a medio usar: <strong>Parcial</strong> y los kg que le quedan (sale su sticker nuevo). Al terminarla: <strong>Consumida</strong>.</p>';
    if (!bs.length) return h + '<div class="empty-state"><p>' + (hayFiltro ? 'Ninguna bobina coincide con la búsqueda y los filtros.' : 'No hay bobinas en planta.') + '</p></div>';
    // Varias a la vez (18-dic): la casilla de cada tarjeta, y marcar todas las que se ven.
    var nSel = bs.filter(function (b) { return sel[b.codigo]; }).length;
    h += '<div class="ac-selbar-top"><button type="button" class="btn btn-ghost btn-sm" data-acselvis="' + (nSel === bs.length ? '0' : '1') + '">' +
      (nSel === bs.length ? 'Quitar la selección' : 'Seleccionar las ' + bs.length + ' que se ven') + '</button></div>';
    // Tarjetas y no tabla: se marca desde el celular junto a la máquina, y en
    // una tabla los botones quedaban fuera de la pantalla (medido: 684 px de
    // tabla en 375 de pantalla).
    return h + '<div class="ac-bobinas">' + bs.map(function (b) {
      var parcial = b.estado === 'Parcial';
      var cod = esc(b.codigo);
      var marcada = !!sel[b.codigo];
      return '<div class="ac-bob' + (marcada ? ' sel' : '') + '"><div class="ac-bob-top">' +
        '<label class="ac-check" title="Seleccionar"><input type="checkbox" data-acsel="' + cod + '"' + (marcada ? ' checked' : '') + '> <strong>' + cod + '</strong></label>' +
        (b.nueva ? ' <span class="und">nueva</span>' : '') + (parcial ? ' <span class="ex-estado BAJO">' + (b.porConfirmar ? 'Empezada, kg por confirmar' : 'Parcial') + '</span>' : '') +
        '<span class="ac-kg">' + fmtNum(b.kg, 0) + ' kg' + (parcial ? ' <span class="und">de ' + fmtNum(b.pesoKg, 0) + '</span>' : '') + '</span></div>' +
        '<div class="rec-meta"><strong>📍 ' + esc(sedeCorta(b.sede)) + '</strong> · Cal ' + esc(b.calibre) + ' · G' + esc(b.grado) + ' · ' +
        esc(b.galvanizado) + (b.ancho == null ? '' : ' · <strong>' + esc(b.ancho) + ' mm</strong>') + ' · ' + esc(b.proveedor) + ' · ingresó ' + esc(fechaCorta(b.fechaIngreso)) + '</div>' +
        '<div class="ac-acc">' +
        '<button class="btn btn-ghost btn-sm" data-bob="Parcial" data-cod="' + cod + '" data-kg="' + esc(b.kg) + '">Parcial</button>' +
        '<button class="btn btn-ghost btn-sm" data-bob="Consumido" data-cod="' + cod + '">Consumida</button>' +
        '<button class="btn btn-ghost btn-sm" data-bob="Descartado" data-cod="' + cod + '">Descartar</button>' +
        (otrasSedes(b).length ? '<button class="btn btn-ghost btn-sm" data-tras="' + cod + '" data-sede="' + esc(b.sede) + '">' +
          (otrasSedes(b).length === 1 ? 'Pasar a ' + esc(sedeCorta(otrasSedes(b)[0])) : 'Trasladar') + '</button>' : '') +
        '</div></div>';
    }).join('') + '</div>';
  }

  function nuevoClientId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function hoyBogota() {
    return new Date(Date.now() - 5 * 3600e3).toISOString().substring(0, 10);
  }

  // ── Producido sin remisión (11-nov) ─────────────────────────────────────
  var AVISO_PR = {
    ANTES_DEL_SISTEMA: 'Terminó antes de las remisiones del sistema: si salió, regístrala como remisión antigua',
    REMISIONES_SIN_ENVIO: 'El proyecto tiene remisiones sin envío asignado: una puede ser de este',
    SIN_KG: 'La cotización no tiene KG: no se puede valorizar',
  };

  /**
   * La lista de lo producido que sigue en planta al corte. Arriba, lo que se
   * suma al inventario; las filas con aviso van resaltadas y cuentan aparte,
   * porque pueden haber salido (lo dijo la medición del 11-nov).
   */
  function producidoHtml(res) {
    var t = (res && res.totales) || {};
    var items = (res && res.items) || [];
    var precio = res && res.precioKg;
    var h = '<div class="ex-resumen">' +
      '<div class="ex-dato"><div class="v">' + fmtNum(t.envios) + '</div><div class="l">Envíos en planta</div></div>' +
      '<div class="ex-dato"><div class="v">' + fmtNum(t.kg, 0) + ' kg</div><div class="l">Acero producido</div></div>' +
      '<div class="ex-dato"><div class="v">' + (precio ? '$' + fmtNum(t.valor, 0) : '—') + '</div><div class="l">A costo</div></div>' +
      '<div class="ex-dato"><div class="v">' + (precio ? '$' + fmtNum(t.valorSinAvisos, 0) : fmtNum(t.kgSinAvisos, 0) + ' kg') + '</div>' +
      '<div class="l">Sin avisos (' + fmtNum(t.sinAvisos) + ')</div></div></div>';
    h += '<p class="inv-nota">Finalizado en Programación hasta el ' + esc(fechaCorta(res && res.corte)) +
      ' y sin remisión firme a esa fecha. Kg = los KG por casa de la cotización × lo que se produjo. ' +
      (precio ? 'Costo = kg × $' + fmtNum(precio, 0) + '/kg, el precio del acero del cierre del ' + esc(fechaCorta(res.precioCorte)) + '.'
              : 'Todavía no hay un cierre de acero: sale solo en kg.') +
      ' Las filas resaltadas pueden haber salido: revísalas en la hoja de vida del proyecto.</p>';
    if (!items.length) return h + '<div class="empty-state"><p>Nada producido sin remisión a esa fecha.</p></div>';
    h += '<div class="table-card"><div class="table-wrap"><table class="ex-tabla"><thead><tr><th>Proyecto</th><th>Envío</th>' +
      '<th>Terminó</th><th class="n">Kg</th><th class="n">Costo</th></tr></thead><tbody>' +
      items.map(function (i) {
        var avisos = (i.avisos || []).map(function (a) {
          return '<span class="pr-aviso" title="' + esc(AVISO_PR[a] || a) + '">' + esc(a === 'ANTES_DEL_SISTEMA' ? 'Antes del sistema'
            : a === 'REMISIONES_SIN_ENVIO' ? i.remSinEnvio + ' remisión(es) sin envío' : 'Sin KG') + '</span>';
        }).join('');
        return '<tr' + (avisos ? ' class="pr-revisar"' : '') + '><td><a href="proyecto.html?cb=' + encodeURIComponent(i.consecutivo) + '" target="_blank" rel="noopener">' +
          '<strong>CB' + esc(i.consecutivo) + '</strong></a> ' + esc(i.proyecto) + (avisos ? '<div>' + avisos + '</div>' : '') + '</td>' +
          '<td>' + esc(i.envio) + (i.casas && i.casas !== 1 ? ' <span class="und">(' + fmtNum(i.casas, 2) + ' casas)</span>' : '') + '</td>' +
          '<td>' + esc(fechaCorta(i.fechaFin)) + '</td>' +
          '<td class="n">' + (i.avisos.indexOf('SIN_KG') >= 0 ? '—' : fmtNum(i.kg, 0)) + '</td>' +
          '<td class="n">' + (i.valor == null || i.avisos.indexOf('SIN_KG') >= 0 ? '—' : '$' + fmtNum(i.valor, 0)) + '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
    return h;
  }

  // ── El conteo de fin de mes (29-dic) ────────────────────────────────────
  // Papel y después pantalla: la lista sale en el MISMO orden que el PDF
  // (`_invOrdenConteo` en Inventario.gs). Lo marcado se guarda en este equipo
  // mientras se escribe: son más de cien bobinas y se puede ir la señal.

  function ordenConteo(a, b) {
    var n = function (v) { return v == null || v === '' ? 0 : +v || 0; };
    return String(a.sede).localeCompare(String(b.sede)) || n(a.calibre) - n(b.calibre) || n(a.grado) - n(b.grado) ||
      String(a.galvanizado).localeCompare(String(b.galvanizado)) || n(a.ancho) - n(b.ancho) ||
      String(a.codigo).localeCompare(String(b.codigo), 'es', { numeric: true });
  }

  /** Cuántas SÍ, NO y sin marcar, y los kg que quedarían. `marcas`[fila] = { esta, kg }. */
  function resumenConteo(bobinas, marcas) {
    var r = { si: 0, no: 0, faltan: 0, kg: 0 };
    (bobinas || []).forEach(function (b) {
      var m = marcas[b.fila] || {};
      if (m.esta === 'SI') {
        r.si++;
        var k = kgEscrito(m.kg);
        r.kg += isNaN(k) ? b.kg : k;
      } else if (m.esta === 'NO') r.no++;
      else r.faltan++;
    });
    return r;
  }

  // ── Comparar dos conteos (29-dic): el de QR contra el manual ────────────
  // Cada uno vive en su equipo; uno se descarga y se abre en el otro. Nada de
  // esto va al servidor: se compara, se corrige y se carga UN solo conteo.

  /** Lo marcado en este equipo, para llevarlo al otro. */
  function conteoAArchivo(bobinas, ct, corteBase, ahora) {
    var porFila = {};
    (bobinas || []).forEach(function (b) { porFila[b.fila] = b; });
    return { tipo: 'conteo-acero', v: 1, creado: ahora, corteBase: corteBase || '', corte: ct.corte || '', quien: ct.quien || '',
      inicio: ct.inicio || '', fin: ct.fin || '',
      marcas: Object.keys(ct.marcas).filter(function (f) { return ct.marcas[f].esta; }).map(function (f) {
        var b = porFila[f], m = ct.marcas[f];
        return { fila: +f, codigo: b ? String(b.codigo) : '', esta: m.esta, kg: m.kg || '', kgApp: b ? b.kg : null };
      }),
      extras: ct.extras.filter(function (x) { return x.codigo; }).map(function (x) { return { codigo: String(x.codigo), kg: x.kg || '' }; }) };
  }

  /** Un archivo de conteo, revisado campo por campo. null si no lo es. */
  function leerArchivoConteo(texto) {
    var o;
    try { o = JSON.parse(String(texto).replace(/^\uFEFF/, '')); } catch (e) { return null; }
    if (!o || o.tipo !== 'conteo-acero' || !Array.isArray(o.marcas) || !Array.isArray(o.extras)) return null;
    var t = function (v) { return v == null ? '' : String(v).slice(0, 120); };
    var r = { quien: t(o.quien), corte: t(o.corte), corteBase: t(o.corteBase), inicio: t(o.inicio), fin: t(o.fin), marcas: {}, info: {}, extras: [] };
    o.marcas.forEach(function (m) {
      if (!m || !(+m.fila > 0) || (m.esta !== 'SI' && m.esta !== 'NO')) return;
      r.marcas[+m.fila] = { esta: m.esta, kg: t(m.kg) };
      r.info[+m.fila] = { codigo: t(m.codigo), kg: typeof m.kgApp === 'number' ? m.kgApp : null };
    });
    o.extras.forEach(function (x) { if (x && t(x.codigo).trim()) r.extras.push({ codigo: t(x.codigo).trim(), kg: t(x.kg) }); });
    return r;
  }

  /**
   * Este equipo contra el otro. "La vio" es SÍ; NO y sin marcar son "no la vio".
   * difs = [{ codigo, tipo, aca, alla, kgAca, kgAlla }]:
   *   SOLO_ACA / SOLO_ALLA la vio uno; KG la vieron los dos con kg distintos.
   * `extra` si no estaba en la lista. Los kg sin escribir son los que dice la app.
   */
  function compararConteos(bobinas, ct, otro) {
    var info = {}, r = { iguales: 0, difs: [], aca: { si: 0, kg: 0, sinMarcar: 0 }, alla: { si: 0, kg: 0, sinMarcar: 0 } };
    Object.keys(otro.info || {}).forEach(function (f) { info[f] = { codigo: otro.info[f].codigo || 'fila ' + f, kg: otro.info[f].kg }; });
    Object.keys(ct.marcas).forEach(function (f) { if (!info[f]) info[f] = { codigo: 'fila ' + f, kg: null }; });
    (bobinas || []).forEach(function (b) { info[b.fila] = { codigo: String(b.codigo), kg: b.kg, b: b }; });
    var poner = function (cod, a, b, kgApp, extra, bob) {
      var kgDe = function (m) { var k = kgEscrito(m.kg); return isNaN(k) ? (kgApp == null ? null : +kgApp) : k; };
      var va = a.esta === 'SI', vb = b.esta === 'SI', ka = va ? kgDe(a) : null, kb = vb ? kgDe(b) : null;
      if (va) { r.aca.si++; r.aca.kg += ka || 0; } else if (!a.esta && !extra) r.aca.sinMarcar++;
      if (vb) { r.alla.si++; r.alla.kg += kb || 0; } else if (!b.esta && !extra) r.alla.sinMarcar++;
      var tipo = va && !vb ? 'SOLO_ACA' : vb && !va ? 'SOLO_ALLA' : va && ka !== kb ? 'KG' : '';
      if (!tipo) { r.iguales++; return; }
      r.difs.push({ codigo: cod, tipo: tipo, aca: a.esta || '', alla: b.esta || '', kgAca: ka, kgAlla: kb, extra: !!extra,
                    sede: bob ? bob.sede : '', que: bob ? 'Cal ' + bob.calibre + ' · G' + bob.grado + ' · ' + bob.proveedor : '' });
    };
    Object.keys(info).forEach(function (f) {
      poner(info[f].codigo, ct.marcas[f] || {}, otro.marcas[f] || {}, info[f].kg, false, info[f].b);
    });
    var ex = {};
    var juntar = function (xs, lado) {
      xs.forEach(function (x) {
        var c = String(x.codigo || '').trim().toUpperCase();
        if (c) (ex[c] = ex[c] || {})[lado] = { esta: 'SI', kg: x.kg };
      });
    };
    juntar(ct.extras, 'a'); juntar(otro.extras, 'b');
    Object.keys(ex).forEach(function (c) { poner(c, ex[c].a || {}, ex[c].b || {}, null, true, null); });
    r.difs.sort(function (x, y) {
      return String(x.sede).localeCompare(String(y.sede)) || x.codigo.localeCompare(y.codigo, 'es', { numeric: true });
    });
    return r;
  }

  /** Cuánto pasó entre la primera y la última marca: "42 min", "1 h 5 min". '' si no se sabe. */
  function duracionConteo(inicio, fin) {
    var min = Math.round((Date.parse(fin) - Date.parse(inicio)) / 60000);
    if (!(min >= 0)) return '';
    return min < 60 ? min + ' min' : Math.floor(min / 60) + ' h ' + (min % 60) + ' min';
  }

  function comparacionHtml(r, ct, otro, corteBase) {
    var lado = function (nom, x, c) {
      var d = duracionConteo(c.inicio, c.fin);
      return '<tr><td>' + nom + (c.quien ? ' <span class="und">' + esc(c.quien) + '</span>' : '') + '</td><td class="n">' + x.si + '</td><td class="n">' +
        fmtNum(x.kg, 0) + '</td><td class="n">' + x.sinMarcar + '</td><td class="n">' + (d || '—') + '</td></tr>';
    };
    var h = '<div class="inv-sub">Comparación de los dos conteos</div>';
    if (otro.corteBase && corteBase && otro.corteBase !== corteBase) h += '<div class="mes-alerta TOTAL">Los dos conteos parten de listas distintas: ya se cargó un conteo entre uno y otro.</div>';
    h += '<div class="table-wrap"><table class="ex-tabla"><thead><tr><th>Conteo</th><th class="n">Están</th><th class="n">Kg</th><th class="n">Sin marcar</th><th class="n">Duró</th></tr></thead><tbody>' +
      lado('Este equipo', r.aca, ct) + lado('El otro', r.alla, otro) +
      '<tr><td><strong>Diferencia</strong></td><td class="n"><strong>' + conSigno(r.aca.si - r.alla.si) + '</strong></td><td class="n"><strong>' + conSigno(Math.round(r.aca.kg - r.alla.kg)) + '</strong></td><td></td><td></td></tr></tbody></table></div>';
    if (!r.difs.length) return h + '<div class="mes-ok">Los dos conteos coinciden bobina por bobina.</div>';
    var estado = function (v, kg) { return v === 'SI' ? 'SÍ' + (kg == null ? ', sin kg' : ' · ' + fmtNum(kg, 1) + ' kg') : v === 'NO' ? 'NO' : 'sin marcar'; };
    [['SOLO_ACA', 'Solo la vio este equipo'], ['SOLO_ALLA', 'Solo la vio el otro'], ['KG', 'La vieron los dos, con kg distintos']].forEach(function (g) {
      var xs = r.difs.filter(function (d) { return d.tipo === g[0]; });
      if (!xs.length) return;
      h += '<div class="inv-sub">' + g[1] + ' (' + xs.length + ')</div>' + xs.map(function (d) {
        return '<div class="cmp-fila"><div class="ct-cod"><strong>' + esc(d.codigo) + '</strong>' + (d.extra ? ' <span class="und">no estaba en la lista</span>' : '') +
          '<div class="und">' + esc([d.sede ? sedeCorta(d.sede) : '', d.que].filter(Boolean).join(' · ')) + '</div>' +
          '<div>Aquí: ' + estado(d.aca, d.kgAca) + ' — Otro: ' + estado(d.alla, d.kgAlla) + '</div></div>' +
          (d.extra ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-cmpver="' + esc(d.codigo) + '">Ver</button>') + '</div>';
      }).join('');
    });
    return h + '<p class="inv-nota">Coinciden ' + r.iguales + '. Revisa estas en planta, corrige <strong>en este equipo</strong> y carga solo este conteo.</p>';
  }

  /** Las que se marcaron SÍ y ya no salen en la lista (les dieron de baja y se recargó): el servidor pregunta por ellas. */
  function marcasSinLista(bobinas, marcas) {
    var hay = {};
    (bobinas || []).forEach(function (b) { hay[b.fila] = true; });
    return Object.keys(marcas).filter(function (f) { return !hay[f] && marcas[f].esta === 'SI'; })
      .map(function (f) { return { fila: +f, codigo: '', esta: 'SI', kg: marcas[f].kg || '' }; });
  }

  /** "1.200" es mil doscientos (igual que el servidor). NaN si está vacío o no es número. */
  function kgEscrito(v) {
    var s = String(v == null ? '' : v).trim();
    return numero(/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) ? s.replace(/\./g, '') : s);
  }

  /**
   * El código de bobina que trae un QR leído: el enlace del sticker
   * (`…/b.html?CODIGO`), el de la app (`?bobina=CODIGO`) o el código solo —una
   * pistola lectora o escrito a mano—. '' si no es de una bobina (misma regla
   * que b.html).
   */
  function codigoDeQR(texto) {
    var t = String(texto || '').trim(), m, c;
    if (/^https?:/i.test(t)) {
      m = t.match(/\/b\.html\?([^&#]+)/i) || t.match(/\/inventario\.html\?(?:[^#]*&)?bobina=([^&#]+)/i);
      if (!m) return '';
      t = m[1];
      try { t = decodeURIComponent(t); } catch (e) { return ''; }
    }
    c = t.trim().toUpperCase();
    return c.length <= 40 && /^[A-Z0-9][A-Z0-9 ._\/-]*$/.test(c) ? c : '';
  }

  /**
   * Qué hace una lectura sobre el conteo `ct` = { marcas, extras }. Lo cambia y
   * devuelve { tipo, fila }: MARCADA · YA (ya estaba en SÍ) · ERA_NO (decía NO) ·
   * REPETIDA (el código está varias veces: se marca a mano, no se adivina) ·
   * EXTRA (no está en la lista) · EXTRA_YA.
   */
  function aplicarLectura(codigo, bobinas, ct) {
    var cod = String(codigo).toUpperCase();
    var xs = (bobinas || []).filter(function (b) { return String(b.codigo).trim().toUpperCase() === cod; });
    if (xs.length > 1) return { tipo: 'REPETIDA' };
    if (xs.length) {
      var f = xs[0].fila, m = ct.marcas[f] || {};
      if (m.esta === 'SI') return { tipo: 'YA', fila: f };
      ct.marcas[f] = { esta: 'SI', kg: m.kg || '' };
      return { tipo: m.esta === 'NO' ? 'ERA_NO' : 'MARCADA', fila: f };
    }
    if (ct.extras.some(function (x) { return String(x.codigo || '').trim().toUpperCase() === cod; })) return { tipo: 'EXTRA_YA' };
    ct.extras.push({ codigo: cod, kg: '' });
    return { tipo: 'EXTRA' };
  }

  /** Lo que se ve al leer una: qué pasó y, si está en la lista, sus kg para corregirlos ahí mismo. */
  function lecturaHtml(codigo, r, bobinas, ct) {
    var txt = { MARCADA: 'está. Marcada SÍ.', YA: 'ya estaba marcada.', ERA_NO: 'estaba en NO; la pasé a SÍ.',
                REPETIDA: 'está varias veces en la lista: márcala abajo a mano.',
                EXTRA: 'no está en la lista. La agregué en "Están en planta y no aparecen".',
                EXTRA_YA: 'ya la habías agregado aparte.' }[r.tipo];
    var bien = r.tipo === 'MARCADA' || r.tipo === 'ERA_NO';
    var h = '<div class="qr-res ' + (bien ? 'ok' : r.tipo === 'YA' || r.tipo === 'EXTRA_YA' ? 'ya' : 'ojo') + '"><strong>' + esc(codigo) + '</strong> ' + esc(txt);
    var b = r.fila == null ? null : (bobinas || []).filter(function (x) { return x.fila === r.fila; })[0];
    if (b) {
      h += '<div class="und">Cal ' + esc(b.calibre) + ' · G' + esc(b.grado) + ' · ' + esc(b.galvanizado) + (b.ancho == null ? '' : ' · ' + esc(b.ancho) + ' mm') +
        ' · ' + esc(b.proveedor) + '</div><label class="qr-kg">Kg que quedan <input type="text" inputmode="decimal" data-qrkg="' + esc(b.fila) + '" value="' +
        esc((ct.marcas[b.fila] || {}).kg || '') + '" placeholder="' + esc(Math.round(b.kg)) + '"></label>';
    }
    return h + '</div>';
  }

  /** Las que aparecieron y están dadas de baja (o repetidas): decidir una por una. `dec`[clave] = { fila, kg }. */
  function preguntasHtml(preguntas, dec) {
    return '<div class="inv-sub">Falta decidir ' + preguntas.length + ' bobina' + (preguntas.length === 1 ? '' : 's') + '</div>' + preguntas.map(function (q, i) {
      var d = dec[q.clave] || {};
      var op = function (valor, texto) {
        return '<label class="pg-op"><input type="radio" name="pg' + i + '" data-pg="' + i + '" value="' + esc(valor) + '"' + (d.fila != null && +d.fila === +valor ? ' checked' : '') + '> <span>' + texto + '</span></label>';
      };
      return '<div class="pg-bob"><strong>' + esc(q.codigo) + '</strong>' + q.opciones.map(function (o) {
        var que = o.enStock ? 'Es esta' : 'Sí está: devolverla a "En stock"';
        return op(o.fila, '<strong>' + que + '</strong><span class="und"> Cal ' + esc(o.calibre) + ' · G' + esc(o.grado) + ' · ' + esc(o.galvanizado) + ' · ' + esc(o.proveedor) +
          ' · entró con ' + fmtNum(o.pesoKg, 0) + ' kg' + (o.ingreso ? ' el ' + esc(fechaCorta(o.ingreso)) : '') +
          (o.enStock ? '' : '. ' + esc(o.estado) + (o.desde ? ' desde el ' + esc(fechaCorta(o.desde)) + ' ' + esc(o.desde.substring(11, 16)) : ', sin fecha (venía del Excel)') +
            (o.por ? ', por ' + esc(o.por) : '')) + '</span>' +
          (o.despuesDelConteo ? '<span class="pg-ojo">Le dieron de baja DESPUÉS del conteo. Si se gastó de verdad, no la devuelvas.</span>' : ''));
      }).join('') + op(0, 'No contarla') +
        '<label class="qr-kg">Kg que tiene <input type="text" inputmode="decimal" data-pgkg="' + i + '" value="' + esc(d.kg != null ? d.kg : q.kg) + '"></label></div>';
    }).join('') + '<p class="inv-nota">Decide y toca otra vez <strong>Cargar el conteo</strong>.</p>';
  }

  function conteoFilasHtml(bobinas, marcas, filtro, soloFaltan) {
    var grupo = null;
    return (bobinas || []).slice().sort(ordenConteo).filter(function (b) {
      if (soloFaltan && (marcas[b.fila] || {}).esta) return false;
      return !filtro || [b.codigo, b.proveedor, b.sede, b.ancho].join(' ').toLowerCase().indexOf(filtro) > -1;
    }).map(function (b) {
      var m = marcas[b.fila] || {};
      var g = sedeCorta(b.sede) + ' · Cal ' + b.calibre + ' · G' + b.grado + ' · ' + b.galvanizado;
      var h = g === grupo ? '' : '<div class="inv-sub">' + esc(g) + '</div>';
      grupo = g;
      var bt = function (v, t) {
        return '<button type="button" class="ct-bt' + (m.esta === v ? ' on ' + v : '') + '" data-ct="' + v + '" data-fila="' + esc(b.fila) +
          '" aria-pressed="' + (m.esta === v) + '">' + t + '</button>';
      };
      return h + '<div class="ct-fila"><div class="ct-cod"><strong>' + esc(b.codigo) + '</strong>' +
        '<div class="und">' + (b.ancho == null ? '' : esc(b.ancho) + ' mm · ') + esc(b.proveedor) + ' · ' + fmtNum(b.kg, 0) + ' kg' +
        (b.porConfirmar ? ' · <strong>empezada: escribe los kg</strong>' : b.estado === 'Parcial' ? ' (parcial)' : '') + '</div></div>' + bt('SI', 'SÍ') + bt('NO', 'NO') +
        '<input type="text" inputmode="decimal" data-ctkg="' + esc(b.fila) + '" value="' + esc(m.kg == null ? '' : m.kg) + '" placeholder="' + (b.porConfirmar ? 'kg' : esc(Math.round(b.kg))) +
        '" aria-label="Kg actuales de ' + esc(b.codigo) + '"' + (m.esta === 'NO' ? ' disabled' : '') + '></div>';
    }).join('') || '<p class="inv-nota">' + (soloFaltan && !filtro ? 'No falta ninguna por marcar.' : 'Ninguna bobina coincide con la búsqueda.') + '</p>';
  }

  // ── La valoración del acero: ajustes por proyecto (29-dic) ──────────────
  var TIPO_AJ = {
    PRODUCIDO_SIN_FACTURAR: { signo: '+', txt: 'Producido sin facturar' },
    FACTURADO_SIN_PRODUCIR: { signo: '−', txt: 'Facturado sin producir' },
    OTRO_SUMAR: { signo: '+', txt: 'Otro: sumar' },
    OTRO_RESTAR: { signo: '−', txt: 'Otro: restar' },
  };

  /** Un número con su signo: "+5.400", "−8.194", "0". */
  function conSigno(n, pref) {
    if (n == null) return '—';
    return (n > 0 ? '+' : n < 0 ? '−' : '') + (pref || '') + fmtNum(Math.abs(n), 0);
  }

  function valoracionHtml(r) {
    var b = r.base;
    var t = r.porTipo || {};
    var otros = (t.OTRO_SUMAR || 0) - (t.OTRO_RESTAR || 0);
    var pesos = function (n) { return n == null ? '—' : (n < 0 ? '−' : '') + '$' + fmtNum(Math.abs(n), 0); };
    var fila = function (txt, kg, clase) {
      return '<tr' + (clase ? ' class="' + clase + '"' : '') + '><td>' + txt + '</td><td class="n">' + conSigno(kg) + '</td><td class="n">' +
        (r.precioKg == null ? '—' : pesos(Math.round(kg * b.valor / b.kg))) + '</td></tr>';
    };
    var h = '';
    if (!b) {
      h += '<div class="mes-alerta TOTAL">Ese mes no tiene un conteo de acero cargado: los ajustes salen en kg, sin valor.</div>';
    } else if (b.origen === 'HOY') {
      h += '<div class="mes-alerta VIEJO"><strong>Provisional:</strong> todavía no hay conteo de este mes, así que parte de lo que la app dice hoy. Al registrar el conteo se actualiza solo.</div>';
    }
    h += '<div class="table-card" style="margin-top:10px;"><div class="table-wrap"><table class="ex-tabla"><thead><tr><th>Inventario de acero</th><th class="n">Kg</th><th class="n">Valor</th></tr></thead><tbody>' +
      '<tr><td>En planta' + (b ? ' <span class="und">' + (b.origen === 'CONTEO' ? 'conteo del ' : 'app, hoy ') + esc(fechaCorta(b.corte)) + ' · ' + b.bobinas + ' bobinas' +
        (r.precioKg == null ? '' : ' · $' + fmtNum(r.precioKg, 0) + '/kg') + '</span>' : '') + '</td><td class="n">' + (b ? fmtNum(b.kg, 0) : '—') +
        '</td><td class="n">' + (b ? pesos(b.valor) : '—') + '</td></tr>' +
      fila('Producido y no facturado', t.PRODUCIDO_SIN_FACTURAR || 0) +
      fila('Facturado y no producido', -(t.FACTURADO_SIN_PRODUCIR || 0)) +
      (otros || t.OTRO_SUMAR ? fila('Otros ajustes', otros) : '') +
      '<tr class="aj-neto"><td>Inventario neto</td><td class="n">' + (r.netoKg == null ? '—' : fmtNum(r.netoKg, 0)) + '</td><td class="n">' + pesos(r.netoValor) + '</td></tr>' +
      '</tbody></table></div></div>';
    var its = r.items || [];
    h += '<div class="inv-sub">Ajustes por proyecto</div>';
    if (r.puedeEditar && r.anterior) {
      h += '<button type="button" class="btn btn-ghost btn-sm" data-aj="copiar" style="margin-bottom:8px;">Traer los ' + r.anterior.ajustes + ' de ' + esc(mesTexto(r.anterior.mes)) + '</button>';
    }
    if (!its.length) return h + '<p class="inv-nota">Todavía no hay ajustes en este mes.</p>';
    return h + '<div class="table-card"><div class="table-wrap"><table class="ex-tabla"><thead><tr><th>Proyecto</th><th class="n">Kg</th><th class="n">Valor</th>' +
      (r.puedeEditar ? '<th></th>' : '') + '</tr></thead><tbody>' + its.map(function (a) {
        var tipo = TIPO_AJ[a.tipo] || { txt: a.tipo };
        return '<tr><td><strong>' + esc(a.concepto) + '</strong>' + (a.cb ? ' <span class="und">CB' + esc(a.cb) + '</span>' : '') +
          '<div class="und">' + esc(tipo.txt) + (a.nota ? ' · ' + esc(a.nota) : '') + '</div></td>' +
          '<td class="n">' + conSigno(a.kgFirmado) + '</td><td class="n">' + pesos(a.valor) + '</td>' +
          (r.puedeEditar ? '<td class="n"><button type="button" class="btn btn-ghost btn-sm" data-aj="editar" data-id="' + esc(a.id) + '">Editar</button> ' +
            '<button type="button" class="btn btn-ghost btn-sm" data-aj="quitar" data-id="' + esc(a.id) + '">Quitar</button></td>' : '') + '</tr>';
      }).join('') + '</tbody></table></div></div>';
  }

  /** "2026-12" → "dic 2026". */
  function mesTexto(mes) {
    var p = String(mes || '').split('-');
    return p.length < 2 ? '' : MESES[parseInt(p[1], 10) - 1] + ' ' + p[0];
  }

  /** Lo que propone el sistema. `ya`[archivo + tipo] = está entre los ajustes del mes. */
  function sugeridosHtml(r, ya, puedeEditar) {
    var h = '<p class="inv-nota">Hasta el ' + esc(fechaCorta(r.corte)) + ': los kg producidos (Programación) contra la parte que cubren las facturas repartidas. ' +
      'Donde dice <strong>sin facturas</strong>, puede que ya esté facturado y falte conciliarlo: confírmalo antes de agregar.</p>';
    var its = r.items || [];
    if (its.length) {
      h += '<div class="table-card"><div class="table-wrap"><table class="ex-tabla"><thead><tr><th>Proyecto</th><th class="n">Producido</th><th class="n">Facturado</th><th class="n">Kg</th>' +
        (puedeEditar ? '<th></th>' : '') + '</tr></thead><tbody>' + its.map(function (s, i) {
          return '<tr' + (s.sinFacturas ? ' class="pr-revisar"' : '') + '><td><a href="proyecto.html?cb=' + encodeURIComponent(s.cb) + '" target="_blank" rel="noopener"><strong>CB' + esc(s.cb) + '</strong></a> ' + esc(s.proyecto) +
            '<div>' + (s.sinFacturas ? '<span class="pr-aviso">sin facturas</span>' : '') + (s.fechaFin ? '<span class="und">terminó ' + esc(fechaCorta(s.fechaFin)) + '</span>' : '') + '</div></td>' +
            '<td class="n">' + s.pctProducido + '%</td><td class="n">' + s.pctFacturado + '%</td>' +
            '<td class="n">' + conSigno(s.tipo === 'PRODUCIDO_SIN_FACTURAR' ? s.kg : -s.kg) + '</td>' +
            (puedeEditar ? '<td class="n">' + (ya[s.archivo + '|' + s.tipo] ? '<span class="und">agregado</span>'
              : '<button type="button" class="btn btn-ghost btn-sm" data-sug="' + i + '">Agregar</button>') + '</td>' : '') + '</tr>';
        }).join('') + '</tbody></table></div></div>';
    } else h += '<p class="inv-nota">Nada por sugerir.</p>';
    if (r.viejos) h += '<p class="inv-nota">' + r.viejos + ' proyecto(s) terminados hace más de 90 días y sin facturas no se listan: casi seguro ya se facturaron y falta conciliarlos.</p>';
    if (r.sinKg) h += '<p class="inv-nota">' + r.sinKg + ' cotización(es) no tienen KG y no se pueden calcular.</p>';
    return h;
  }

  // ── Cargar inventario del mes (InventarioExcel.gs) ──────────────────────
  var EST_MES = { OK: 'OK', VIEJO: 'Código viejo', PROPUESTO: 'Por confirmar', NUEVO: 'Nuevo' };
  var SECCIONES_MES = ['ACCESORIOS', 'DESPACHO', 'MEMBRANAS', 'REPUESTOS'];

  /** El control de una fila por confirmar o nueva: a qué código va, o crearla. */
  function decisionHtml(g) {
    var opciones = (g.candidatos || []).map(function (c) {
      return '<option value="' + esc(c.id) + '"' + (c.id === g.sugerido && g.estado === 'PROPUESTO' ? ' selected' : '') + '>' +
        esc(c.id + ' · ' + c.desc) + '</option>';
    }).join('');
    var crear = g.estado === 'NUEVO';
    return '<select data-modo="' + esc(g.clave) + '">' + opciones +
      '<option value="__nuevo"' + (crear ? ' selected' : '') + '>Crear nuevo…</option>' +
      '<option value="__otro">Otro código del catálogo…</option></select>' +
      '<input type="text" data-codigo="' + esc(g.clave) + '" list="dlProductosMes" autocomplete="off" style="margin-top:4px;"' +
      (crear ? ' value="' + esc(g.sugerido) + '"' : ' class="hidden"') + ' placeholder="Código">';
  }

  /** La vista previa del Excel de accesorios. */
  function revisionHtml(res) {
    var grupos = (res && res.grupos) || [];
    var cuenta = { OK: 0, VIEJO: 0, PROPUESTO: 0, NUEVO: 0 };
    grupos.forEach(function (g) { cuenta[g.estado] = (cuenta[g.estado] || 0) + 1; });
    var h = '<div class="mes-cuentas">' + ['OK', 'VIEJO', 'PROPUESTO', 'NUEVO'].map(function (e) {
      return '<span class="mes-est ' + e + '">' + cuenta[e] + ' · ' + EST_MES[e] + '</span>';
    }).join('') + '</div>';
    h += ((res && res.alertas) || []).map(function (a) {
      return '<div class="mes-alerta ' + esc(a.tipo) + '">' + esc(a.texto) + '</div>';
    }).join('');
    h += '<div class="table-wrap" style="margin-top:10px;"><table class="mes-tabla"><thead><tr><th>Sección</th>' +
      '<th class="n">Total del Excel</th><th class="n">Suma de sus filas</th></tr></thead><tbody>' +
      ((res && res.totales) || []).map(function (t) {
        var dif = t.excel != null && Math.abs(t.excel - t.filas) > 1;
        return '<tr><td>' + esc(t.seccion) + '</td><td class="n">' + (t.excel == null ? '—' : '$' + fmtNum(t.excel, 0)) + '</td>' +
          '<td class="n">' + (dif ? '<strong>$' + fmtNum(t.filas, 0) + '</strong>' : '$' + fmtNum(t.filas, 0)) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    h += '<div class="table-wrap" style="margin-top:10px;"><table class="mes-tabla"><thead><tr><th>En tu Excel</th>' +
      '<th class="n">Cantidad</th><th>En el sistema</th><th>Estado</th></tr></thead><tbody>';
    SECCIONES_MES.forEach(function (s) {
      var suyos = grupos.filter(function (g) { return g.seccion === s; });
      if (!suyos.length) return;
      h += '<tr class="mes-sec"><td colspan="4">' + esc(s) + '</td></tr>';
      suyos.forEach(function (g) {
        var sistema = (g.estado === 'OK' || g.estado === 'VIEJO')
          ? '<strong>' + esc(g.idProducto) + '</strong> <span class="und">' + esc(g.descSistema) + '</span>'
          : decisionHtml(g);
        var est = g.estado === 'VIEJO' ? 'Código viejo: ' + (g.idExcel || 'sin código') : EST_MES[g.estado];
        h += '<tr><td><span class="und">' + esc(g.idExcel || '—') + '</span> ' + esc(g.desc) + '</td>' +
          '<td class="n">' + (g.cantidad == null ? '<span class="und">sin contar</span>' : fmtNum(g.cantidad)) +
          ' <span class="und">' + esc(g.unidad) + '</span></td><td>' + sistema + '</td>' +
          '<td><span class="mes-est ' + esc(g.estado) + '">' + esc(est) + '</span></td></tr>';
      });
    });
    h += '</tbody></table></div>';
    h += '<label class="inv-nota" style="display:flex;gap:6px;align-items:center;margin-top:10px;">' +
      '<input type="checkbox" id="mesFaltanCero" checked> Lo que no está en mi Excel cuenta como 0 (si no, queda sin contar)</label>';
    h += '<div id="mesAccError" class="inv-error hidden"></div>' +
      '<div class="inv-acciones"><button id="btnCargarAcc" class="btn btn-primary">Cargar conteo</button></div>';
    return h;
  }

  /**
   * Lo que el usuario decidió en las filas por confirmar o nuevas → las
   * decisiones para el servidor. `valores` = { clave: { modo, codigo } }.
   * Devuelve { errores, decisiones: { clave: { idProducto, crear } } }.
   */
  function decisionesDe(grupos, valores, catalogo) {
    var errores = [], decisiones = {}, usados = {};
    (grupos || []).forEach(function (g) {
      if (g.estado === 'OK' || g.estado === 'VIEJO') return;
      var v = (valores || {})[g.clave] || {};
      var modo = v.modo || '';
      if (modo === '__nuevo') {
        var cod = String(v.codigo || '').trim().toUpperCase();
        if (!/^(IN|VA|RP)-[A-Z0-9.\-]+$/.test(cod)) { errores.push('"' + g.desc + '": escribe el código nuevo (IN-…, VA-… o RP-…).'); return; }
        if (codigoDeTexto(cod, catalogo)) { errores.push('"' + g.desc + '": ' + cod + ' ya existe. Elige "Otro código del catálogo".'); return; }
        if (usados[cod]) { errores.push('"' + g.desc + '": el código nuevo ' + cod + ' ya lo usa otra fila.'); return; }
        usados[cod] = true;
        decisiones[g.clave] = { idProducto: cod, crear: true };
        return;
      }
      var id = modo === '__otro' ? codigoDeTexto(v.codigo, catalogo) : modo;
      if (!id) { errores.push('"' + g.desc + '": elige a qué código va.'); return; }
      decisiones[g.clave] = { idProducto: id };
    });
    return { errores: errores, decisiones: decisiones };
  }

  /** La vista previa del registro de acero. */
  function aceroHtml(res) {
    var h = '<div class="ex-resumen" style="margin-top:10px;">' +
      '<div class="ex-dato"><div class="v">' + fmtNum(res.filas) + '</div><div class="l">Filas en el Excel</div></div>' +
      '<div class="ex-dato"><div class="v">' + fmtNum(res.nuevas) + '</div><div class="l">Que el sistema no tenía</div></div>' +
      '<div class="ex-dato"><div class="v">' + fmtNum(res.enStock) + '</div><div class="l">En stock (' + fmtNum(res.kgStock, 0) + ' kg)</div></div>' +
      '<div class="ex-dato"><div class="v">' + fmtNum(res.revisadas) + '</div><div class="l">Verificadas (' + fmtNum(res.kgRevisadas, 0) + ' kg)</div></div>' +
      '<div class="ex-dato"><div class="v">$' + fmtNum(res.valorRevisadas, 0) + '</div><div class="l">Valor verificado</div></div></div>';
    h += '<div class="form-group" style="max-width:320px;"><label for="mesRevDesde">Verificadas: Rev. Física desde</label>' +
      '<select id="mesRevDesde">' + (res.fechas || []).map(function (f) {
        return '<option value="' + esc(f.fecha) + '"' + (f.fecha === res.revDesde ? ' selected' : '') + '>' +
          esc(fechaCorta(f.fecha)) + ' (' + f.bobinas + ' bobinas)</option>';
      }).join('') + '</select></div>';
    if (res.valoracion && res.valoracion.kg != null) {
      h += '<p class="inv-nota">La Valoración del Excel dice ' + fmtNum(res.valoracion.kg, 0) + ' kg y $' + fmtNum(res.valoracion.valor, 0) + '.</p>';
    }
    h += (res.alertas || []).map(function (a) { return '<div class="mes-alerta ' + esc(a.tipo) + '">' + esc(a.texto) + '</div>'; }).join('');
    h += '<div id="mesAceroError" class="inv-error hidden"></div>' +
      '<div class="inv-acciones"><button id="btnCargarAcero" class="btn btn-primary">Reemplazar el registro y cargar la verificación</button></div>';
    return h;
  }

  // ════════════════════════════════════════════════════════════════════════
  // Pantalla
  // ════════════════════════════════════════════════════════════════════════

  function $(id) { return document.getElementById(id); }


  function fallo(e, donde) {
    if (e && e.tipo === 'auth') {
      toast('Tu sesión venció. Vuelve a entrar.', 'error');
      setTimeout(function () { clearSession(); window.location.replace('index.html'); }, 1500);
      return;
    }
    if (donde) donde.innerHTML = '<div class="inv-error">' + esc((e && e.message) || 'No se pudo cargar.') + '</div>';
    else toast((e && e.message) || 'Algo falló.', 'error');
  }

  var _catalogo = [];
  var _lista = null;
  var _stock = null;
  var _exCategoria = '';   // el botón de categoría elegido en Existencias ('' = todas)
  var _acero = null;       // la pestaña Acero, pedida al abrirla (25-nov)
  var _clientId = nuevoClientId();

  // ── Registrar ──────────────────────────────────────────────────────────
  function filaLineaHtml() {
    return '<div class="rec-linea">' +
      '<div class="rec-cod"><label>Producto</label><input type="text" list="dlProductos" data-campo="texto" autocomplete="off" placeholder="Código o descripción">' +
      '<div class="rec-und" data-und></div></div>' +
      '<div><label>Cantidad</label><input type="text" inputmode="decimal" data-campo="cantidad"></div>' +
      '<div><label>Costo unitario</label><input type="text" inputmode="decimal" data-campo="costoUnitario" placeholder="opcional"></div>' +
      '<button type="button" class="rec-quitar" data-quitar title="Quitar la línea" aria-label="Quitar la línea">✕</button></div>';
  }
  function agregarLinea() {
    $('recLineas').insertAdjacentHTML('beforeend', filaLineaHtml());
  }
  // ── Registrar acero (25-nov) ─────────────────────────────────────────────
  var _modo = '';   // '' = accesorios · 'ACERO' = bobinas
  var ACERO_DEF = { calibre: [18, 20, 22], grado: [33, 40, 50], galvanizado: ['Z-180', 'Z-275', 'ZAM'], ancho: [] };
  var ETIQ_ACERO = { calibre: 'Calibre', grado: 'Grado', galvanizado: 'Galvanizado', ancho: 'Ancho (mm)' };
  function aceroCfg() { return (_lista && _lista.acero) || { desde: '', conocidos: ACERO_DEF, puedeNuevo: false }; }
  function opcionesHtml(valores, elegido, puedeNuevo) {
    var vs = (valores || []).map(String);
    if (elegido && vs.indexOf(String(elegido)) === -1) vs.push(String(elegido));
    return '<option value="">—</option>' + vs.map(function (v) {
      return '<option value="' + esc(v) + '"' + (String(elegido) === v ? ' selected' : '') + '>' + esc(v) + '</option>';
    }).join('') + (puedeNuevo ? '<option value="__otro">Otro…</option>' : '');
  }
  function filaBobinaHtml(prev) {
    var c = aceroCfg(), k = c.conocidos || ACERO_DEF, p = prev || {};
    var sel = function (campo) {
      return '<div><label>' + ETIQ_ACERO[campo] + '</label>' +
        '<select data-campo="' + campo + '">' + opcionesHtml(k[campo], p[campo], c.puedeNuevo) + '</select></div>';
    };
    // El ancho (18-dic): de la lista que puso Dirección; sin lista todavía, a mano y opcional.
    var ancho = (k.ancho || []).length ? sel('ancho')
      : '<div><label>Ancho (mm)</label><input type="text" inputmode="decimal" data-campo="ancho" placeholder="opcional" value="' + esc(p.ancho || '') + '"></div>';
    return '<div class="rec-bobina">' +
      '<div class="rec-cod"><label>Código</label><input type="text" data-campo="codigo" autocomplete="off" placeholder="factura-nº, p. ej. 1560-05" value="' +
        esc(p.codigo ? siguienteCodigo(p.codigo) : '') + '"></div>' +
      sel('calibre') + sel('grado') + sel('galvanizado') + ancho +
      '<div><label>Peso neto (kg)</label><input type="text" inputmode="decimal" data-campo="pesoKg"></div>' +
      '<div><label>$ por kg</label><input type="text" inputmode="decimal" data-campo="precioKg" value="' + esc(p.precioKg || '') + '"></div>' +
      '<button type="button" class="rec-quitar" data-quitar title="Quitar la bobina" aria-label="Quitar la bobina">✕</button></div>';
  }
  function leerBobinas() {
    return Array.prototype.map.call(document.querySelectorAll('#recBobinas .rec-bobina'), function (f) {
      var v = function (k) { return f.querySelector('[data-campo="' + k + '"]').value; };
      return { codigo: v('codigo'), calibre: v('calibre'), grado: v('grado'), galvanizado: v('galvanizado'),
               ancho: v('ancho'), pesoKg: v('pesoKg'), precioKg: v('precioKg') };
    });
  }
  function agregarBobina() {
    var previas = leerBobinas();
    $('recBobinas').insertAdjacentHTML('beforeend', filaBobinaHtml(previas[previas.length - 1]));
    var filas = document.querySelectorAll('#recBobinas .rec-bobina');
    var peso = filas[filas.length - 1].querySelector('[data-campo="pesoKg"]');
    if (previas.length) peso.focus();
  }
  function setModo(m) {
    _modo = m || '';
    Array.prototype.forEach.call(document.querySelectorAll('#recModo [data-modo]'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-modo') === _modo);
    });
    $('recModoAccesorios').classList.toggle('hidden', _modo === 'ACERO');
    $('recModoAcero').classList.toggle('hidden', _modo !== 'ACERO');
    if (_modo === 'ACERO' && !document.querySelector('#recBobinas .rec-bobina')) agregarBobina();
    var c = aceroCfg();
    if (c.desde && hoyBogota() < c.desde) {
      $('recAceroNota').textContent = 'Desde el ' + c.desde + ' el acero se registra aquí. Lo que entró antes va todavía en el Excel CF-RG-ALM-001.';
    }
    pintarSedesRecepcion();
    $('recError').classList.add('hidden');
  }
  // La sede a la que llegó (26-nov): las activas de asistencia. Con una sola,
  // ya elegida; con varias, hay que elegir (no se adivina).
  function pintarSedesRecepcion() {
    var sedes = aceroCfg().sedes || [];
    var actual = $('recSede').value;
    $('recSede').innerHTML = (sedes.length > 1 ? '<option value="">Elige la sede…</option>' : '') +
      sedes.map(function (s) { return '<option value="' + esc(s) + '"' + (s === actual ? ' selected' : '') + '>' + esc(sedeCorta(s)) + '</option>'; }).join('');
  }
  function registrarAcero() {
    var f = leerFormulario();
    var c = aceroCfg();
    var v = validarAceroLocal(Object.assign({}, f, { lineas: leerBobinas() }), hoyBogota(), c.desde, (c.conocidos || {}).ancho);
    if ((c.sedes || []).length > 1 && !$('recSede').value) v.errores.unshift('Elige a qué sede llegó el acero.');
    var caja = $('recError');
    if (v.errores.length) { caja.textContent = v.errores.join('\n'); caja.classList.remove('hidden'); return; }
    caja.classList.add('hidden');
    var envio = { clientId: f.clientId, tipo: 'ACERO', fechaIngreso: f.fechaIngreso, proveedor: f.proveedor, factura: f.factura,
                  remisionProveedor: f.remisionProveedor, ordenCompra: f.ordenCompra, observaciones: f.observaciones,
                  sede: $('recSede').value, lineas: v.lineas };
    var btn = $('btnRegistrar');
    btn.disabled = true;
    apiInvRecepcionCrear(token, envio)
      .then(function () {
        toast('Acero registrado: ' + v.lineas.length + ' bobina' + (v.lineas.length === 1 ? '' : 's') + '. Queda pendiente de aprobación.', 'success');
        limpiarFormulario();
        cargarLista();
      })
      .catch(function (e) {
        if (e && e.tipo === 'auth') { fallo(e); return; }
        caja.textContent = (e && e.message) || 'No se pudo registrar. Revisa la señal y vuelve a tocar Registrar.';
        caja.classList.remove('hidden');
      })
      .finally(function () { btn.disabled = false; });
  }

  function leerFormulario() {
    return {
      clientId: _clientId,
      fechaIngreso: $('recFecha').value, proveedor: $('recProveedor').value.trim(),
      factura: $('recFactura').value.trim(), remisionProveedor: $('recRemision').value.trim(),
      ordenCompra: $('recOC').value.trim(), observaciones: $('recObs').value.trim(),
      lineas: Array.prototype.map.call(document.querySelectorAll('#recLineas .rec-linea'), function (f) {
        var v = function (k) { return f.querySelector('[data-campo="' + k + '"]').value; };
        return { texto: v('texto'), cantidad: v('cantidad'), costoUnitario: v('costoUnitario') };
      }),
    };
  }
  function limpiarFormulario() {
    ['recProveedor', 'recFactura', 'recRemision', 'recOC', 'recObs'].forEach(function (id) { $(id).value = ''; });
    $('recFecha').value = hoyBogota();
    $('recLineas').innerHTML = '';
    agregarLinea(); agregarLinea(); agregarLinea();
    $('recBobinas').innerHTML = '';
    if (_modo === 'ACERO') agregarBobina();
    $('recError').classList.add('hidden');
    _clientId = nuevoClientId();
  }
  function registrar() {
    if (_modo === 'ACERO') { registrarAcero(); return; }
    var f = leerFormulario();
    var v = validarRecepcionLocal(f, _catalogo, hoyBogota());
    var caja = $('recError');
    if (v.errores.length) { caja.textContent = v.errores.join('\n'); caja.classList.remove('hidden'); return; }
    caja.classList.add('hidden');
    var envio = { clientId: f.clientId, fechaIngreso: f.fechaIngreso, proveedor: f.proveedor, factura: f.factura,
                  remisionProveedor: f.remisionProveedor, ordenCompra: f.ordenCompra, observaciones: f.observaciones,
                  lineas: v.lineas };
    var btn = $('btnRegistrar');
    btn.disabled = true;
    apiInvRecepcionCrear(token, envio)
      .then(function () {
        toast('Recepción registrada. Queda pendiente de aprobación.', 'success');
        limpiarFormulario();
        cargarLista();
      })
      .catch(function (e) {
        if (e && e.tipo === 'auth') { fallo(e); return; }
        // El clientId NO cambia: reintentar no duplica.
        caja.textContent = (e && e.message) || 'No se pudo registrar. Revisa la señal y vuelve a tocar Registrar.';
        caja.classList.remove('hidden');
      })
      .finally(function () { btn.disabled = false; });
  }
  function mostrarUnidad(input) {
    var fila = input.closest('.rec-linea');
    var id = codigoDeTexto(input.value, _catalogo);
    var p = _catalogo.filter(function (x) { return x.id === id; })[0];
    fila.querySelector('[data-und]').textContent = p ? p.desc + ' · en ' + (p.und || 'unidades') : '';
    var costo = fila.querySelector('[data-campo="costoUnitario"]');
    if (p && p.costo != null && !costo.value) costo.placeholder = 'último: ' + fmtNum(p.costo);
  }

  // ── Recepciones ────────────────────────────────────────────────────────
  function pintarLista() {
    var cuerpo = $('recLista');
    var res = _lista;
    if (!res) return;
    var pend = (res.recepciones || []).filter(function (r) { return r.estado === 'PENDIENTE'; }).length;
    var cuenta = $('cuentaPendientes');
    cuenta.textContent = pend;
    cuenta.classList.toggle('hidden', !pend);
    $('recListaNota').textContent = res.puedeAprobar
      ? (pend ? pend + ' pendiente(s) de aprobar.' : 'Nada pendiente de aprobar.')
      : (opera ? 'Las recepciones registradas. Las aprueba Dirección.' : 'Las recepciones que registraste. Las aprueba Dirección.');
    cuerpo.innerHTML = (res.recepciones || []).length
      ? res.recepciones.map(function (r) { return recepcionHtml(r, res.puedeAprobar); }).join('')
      : '<div class="empty-state"><p>No hay recepciones registradas.</p></div>';
  }
  function cargarLista() {
    return apiInvRecepcionLista(token).then(function (r) {
      _lista = r;
      _catalogo = r.catalogo || [];
      $('dlProductos').innerHTML = _catalogo.map(function (p) { return '<option value="' + esc(etiquetaProducto(p)) + '"></option>'; }).join('');
      $('dlProveedores').innerHTML = (r.proveedores || []).map(function (p) { return '<option value="' + esc(p) + '"></option>'; }).join('');
      pintarLista();
      pintarSedesRecepcion();
    }).catch(function (e) { fallo(e, $('recLista')); });
  }
  function aprobar(docId, tarjeta) {
    var costos = {};
    Array.prototype.forEach.call(tarjeta.querySelectorAll('[data-costo]'), function (inp) { costos[inp.getAttribute('data-costo')] = inp.value.trim(); });
    if (!window.confirm('¿Aprobar esta recepción? Suma al inventario y no se puede deshacer desde aquí.')) return;
    apiInvRecepcionAprobar(token, docId, costos)
      .then(function (r) {
        toast(r && r.tipo === 'ACERO' ? 'Aprobada: las bobinas ya están en el acero en planta.' : 'Aprobada: ya suma al inventario.', 'success');
        _acero = null;   // la vista de acero se vuelve a pedir
        return Promise.all([cargarLista(), _stock ? cargarStock() : null]);
      })
      .catch(function (e) { fallo(e); });
  }
  function rechazar(docId) {
    var motivo = window.prompt('¿Por qué se rechaza? Quien la registró lo va a ver.');
    if (motivo == null) return;
    if (!motivo.trim()) { toast('Escribe el motivo.', 'warning'); return; }
    apiInvRecepcionRechazar(token, docId, motivo.trim())
      .then(function () { toast('Rechazada.', 'success'); return cargarLista(); })
      .catch(function (e) { fallo(e); });
  }

  // ── Existencias ────────────────────────────────────────────────────────
  function pintarStock() {
    if (_stock) $('exCuerpo').innerHTML = existenciasHtml(_stock, $('exFiltro').value, _exCategoria);
  }
  function cargarStock() {
    return apiInvStock(token).then(function (r) { _stock = r; pintarStock(); })
      .catch(function (e) { fallo(e, $('exCuerpo')); });
  }

  // ── Acero (25-nov) ─────────────────────────────────────────────────────
  var _acSede = '';   // la sede elegida en la pestaña Acero ('' = todas)
  var _acFil = {};    // { calibre, grado, proveedor }: los desplegables (29-dic)
  function pintarAceroVista() {
    if (_acero) $('acCuerpo').innerHTML = aceroVistaHtml(_acero, $('acFiltro').value.trim().toLowerCase(), _acSede, _acSel, _acFil);
  }
  /** Pasar una bobina a otra sede. Con una sola sede posible, confirmar; con varias, el número. */
  function trasladarBobina(btn) {
    var cod = btn.getAttribute('data-cod') || btn.getAttribute('data-tras'), desde = btn.getAttribute('data-sede');
    var otras = ((_acero && _acero.sedesActivas) || []).filter(function (s) { return s !== desde; });
    if (!otras.length) return;
    var destino = '';
    if (otras.length === 1) {
      if (!window.confirm('¿Pasar la bobina ' + cod + ' de ' + sedeCorta(desde) + ' a ' + sedeCorta(otras[0]) + '?')) return;
      destino = otras[0];
    } else {
      var n = window.prompt('¿A qué sede pasa la bobina ' + cod + '? Escribe el número:\n' +
        otras.map(function (s, i) { return (i + 1) + ' = ' + sedeCorta(s); }).join('\n'));
      if (n == null) return;
      destino = otras[parseInt(n, 10) - 1] || '';
      if (!destino) { toast('Ese número no es de ninguna sede.', 'warning'); return; }
    }
    btn.disabled = true;
    apiInvBobinaTrasladar(token, cod, destino)
      .then(function () { toast(cod + ': ahora en ' + sedeCorta(destino) + '.', 'success'); return cargarAceroVista(); })
      .catch(function (e) { btn.disabled = false; fallo(e); });
  }
  function cargarAceroVista() {
    return apiInvAcero(token).then(function (r) {
      _acero = r;
      // La selección sobrevive a recargar, pero solo con las que siguen en planta.
      var hay = {};
      (r.bobinas || []).forEach(function (b) { hay[b.codigo] = true; });
      Object.keys(_acSel).forEach(function (c) { if (!hay[c]) delete _acSel[c]; });
      pintarAceroVista();
      pintarOpcionesAcero();
      lecturaDeEnlace();
    }).catch(function (e) { fallo(e, $('acCuerpo')); });
  }

  // ── Varias bobinas a la vez (18-dic) ──────────────────────────────────
  var _acSel = {};   // código → true
  function codigosSel() { return Object.keys(_acSel); }
  /** La barra de abajo: cuántas hay seleccionadas y qué se les puede hacer. */
  function pintarLote() {
    var n = codigosSel().length, barra = $('acLote');
    if (!n) { barra.classList.add('hidden'); $('acCorregir').classList.add('hidden'); return; }
    var otras = (_acero && _acero.sedesActivas) || [];
    barra.innerHTML = '<strong>' + n + ' seleccionada' + (n === 1 ? '' : 's') + '</strong>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-lote="Consumido">Consumidas</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-lote="Descartado">Descartar</button>' +
      (otras.length > 1 ? '<button type="button" class="btn btn-ghost btn-sm" data-lote="sede">Trasladar</button>' : '') +
      (_acero && _acero.puedeCorregir ? '<button type="button" class="btn btn-ghost btn-sm" data-lote="datos">Corregir datos</button>' : '') +
      '<button type="button" class="btn btn-ghost btn-sm" data-lote="nada" title="Quitar la selección" aria-label="Quitar la selección">✕</button>';
    barra.classList.remove('hidden');
  }
  function elegirBobina(cod, si) {
    if (si) _acSel[cod] = true; else delete _acSel[cod];
  }
  /** Manda el lote y, si salió, limpia la selección y recarga. */
  function enviarLote(accion, extra, btn, textoOk) {
    var cods = codigosSel();
    if (btn) btn.disabled = true;
    return apiInvBobinasLote(token, cods, accion, extra)
      .then(function (r) {
        var om = (r.omitidas || []).length;
        toast(textoOk(r.hechas) + (om ? ' ' + om + ' ya estaba' + (om === 1 ? '' : 'n') + ' así: ' + r.omitidas.join(', ') + '.' : ''), 'success', 7000);
        _acSel = {};
        $('acCorregir').classList.add('hidden');
        pintarLote();
        return cargarAceroVista();
      })
      .catch(function (e) { fallo(e); })
      .finally(function () { if (btn) btn.disabled = false; });
  }
  function accionLote(btn) {
    var que = btn.getAttribute('data-lote'), n = codigosSel().length;
    var plural = n === 1 ? 'la bobina' : 'las ' + n + ' bobinas';
    if (que === 'nada') { _acSel = {}; pintarAceroVista(); pintarLote(); return; }
    if (que === 'Consumido' || que === 'Descartado') {
      if (!window.confirm('¿Marcar ' + plural + ' como ' + (que === 'Consumido' ? 'CONSUMIDAS' : 'DESCARTADAS') + '? Salen del acero en planta.\n\n' +
                          codigosSel().join(', '))) return;
      enviarLote('estado', { estado: que }, btn, function (k) { return k + ' ' + (que === 'Consumido' ? 'consumida' : 'descartada') + (k === 1 ? '' : 's') + '.'; });
      return;
    }
    if (que === 'sede') {
      var sedes = (_acero && _acero.sedesActivas) || [];
      var x = window.prompt('¿A qué sede pasan ' + plural + '? Escribe el número:\n' +
        sedes.map(function (s, i) { return (i + 1) + ' = ' + sedeCorta(s); }).join('\n'));
      if (x == null) return;
      var destino = sedes[parseInt(x, 10) - 1];
      if (!destino) { toast('Ese número no es de ninguna sede.', 'warning'); return; }
      enviarLote('sede', { sede: destino }, btn, function (k) { return k + ' pasada' + (k === 1 ? '' : 's') + ' a ' + sedeCorta(destino) + '.'; });
      return;
    }
    if (que === 'datos') abrirCorregir();
  }
  /** Corregir datos (solo Dirección): lo que se deja en "no cambiar" no se toca. */
  function abrirCorregir() {
    var o = (_acero && _acero.opciones) || ACERO_DEF;
    var sel = function (campo) {
      return '<div class="form-group"><label>' + ETIQ_ACERO[campo] + '</label><select data-cor="' + campo + '">' +
        '<option value="">— no cambiar —</option>' + (o[campo] || []).map(function (v) {
          return '<option value="' + esc(v) + '">' + esc(v) + '</option>';
        }).join('') + '</select></div>';
    };
    var p = $('acCorregir');
    p.innerHTML = '<div class="inv-sub" style="margin-top:0;">Corregir ' + codigosSel().length + ' bobina' + (codigosSel().length === 1 ? '' : 's') + '</div>' +
      '<p class="inv-nota" style="margin-top:0;">Solo cambia lo que elijas. Queda en la auditoría, y la carga del Excel del mes no lo deshace.</p>' +
      '<div class="inv-grid">' + sel('calibre') + sel('grado') + sel('galvanizado') + sel('ancho') +
      '<div class="form-group"><label>Proveedor</label><input type="text" data-cor="proveedor" placeholder="no cambiar" maxlength="80"></div></div>' +
      '<div class="inv-acciones"><button type="button" class="btn btn-ghost btn-sm" data-cor-acc="cancelar">Cancelar</button>' +
      '<button type="button" class="btn btn-primary btn-sm" data-cor-acc="guardar">Guardar cambios</button></div>';
    p.classList.remove('hidden');
    p.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function guardarCorregir(btn) {
    var datos = {};
    Array.prototype.forEach.call(document.querySelectorAll('#acCorregir [data-cor]'), function (el) {
      if (String(el.value).trim()) datos[el.getAttribute('data-cor')] = String(el.value).trim();
    });
    if (!Object.keys(datos).length) { toast('Elige al menos un dato para cambiar.', 'warning'); return; }
    var resumen = Object.keys(datos).map(function (k) { return (ETIQ_ACERO[k] || 'Proveedor') + ': ' + datos[k]; }).join('\n');
    if (!window.confirm('¿Cambiarle a ' + codigosSel().length + ' bobina(s)?\n\n' + resumen)) return;
    enviarLote('datos', { datos: datos }, btn, function (k) { return k + ' corregida' + (k === 1 ? '' : 's') + '.'; });
  }

  // ── Las opciones de los desplegables (18-dic, solo Dirección) ──────────
  function pintarOpcionesAcero() {
    var caja = $('acOpciones');
    if (!_acero || !_acero.puedeCorregir || !_acero.opciones) { caja.innerHTML = ''; return; }
    if (caja.querySelector('details[open]')) return;   // no borrar lo que se está escribiendo
    var o = _acero.opciones;
    var campo = function (k, ayuda) {
      return '<div class="form-group"><label for="acOpc-' + k + '">' + ETIQ_ACERO[k] + '</label>' +
        '<input type="text" id="acOpc-' + k + '" value="' + esc((o[k] || []).join(', ')) + '" placeholder="' + esc(ayuda) + '"></div>';
    };
    caja.innerHTML = '<details class="inv-card" style="margin-top:14px;"><summary><strong>Opciones de los desplegables</strong> ' +
      '<span class="und">calibre, grado, galvanizado y ancho</span></summary>' +
      '<p class="inv-nota">Separadas por coma. Son las que se ofrecen al recibir acero y al corregir datos. Quitar una no cambia las bobinas que ya la tienen. ' +
      'Con anchos en la lista, el ancho se vuelve obligatorio al recibir.</p>' +
      '<div class="inv-grid">' + campo('calibre', '18, 20, 22') + campo('grado', '33, 40, 50') + campo('galvanizado', 'Z-180, Z-275, ZAM') +
      campo('ancho', 'en mm, separados por coma') + '</div>' +
      '<div class="inv-acciones"><button type="button" class="btn btn-primary btn-sm" id="btnAcOpciones">Guardar opciones</button></div></details>';
  }
  function guardarOpcionesAcero(btn) {
    var op = {};
    ['calibre', 'grado', 'galvanizado', 'ancho'].forEach(function (k) {
      op[k] = $('acOpc-' + k).value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    });
    btn.disabled = true;
    apiInvAceroOpciones(token, op)
      .then(function (r) {
        toast('Opciones guardadas.', 'success');
        _acero.opciones = r.opciones;
        $('acOpciones').querySelector('details').open = false;
        pintarOpcionesAcero();
        return cargarLista();   // el formulario de recepción las vuelve a pedir
      })
      .catch(function (e) { fallo(e); })
      .finally(function () { btn.disabled = false; });
  }
  /** Parcial (con los kg que le quedan, estimados), Consumido o Descartado. */
  function marcarBobina(btn) {
    var estado = btn.getAttribute('data-bob'), cod = btn.getAttribute('data-cod');
    var kg = '';
    if (estado === 'Parcial') {
      kg = window.prompt('Bobina ' + cod + ': ¿cuántos kg le quedan, más o menos? (tenía ' + btn.getAttribute('data-kg') + ' kg)');
      if (kg == null) return;
      if (!(numero(kg) > 0)) { toast('Escribe los kg que le quedan.', 'warning'); return; }
    } else if (!window.confirm('¿Marcar la bobina ' + cod + ' como ' + (estado === 'Consumido' ? 'CONSUMIDA' : 'DESCARTADA') +
                               '? Sale del acero en planta.')) {
      return;
    }
    btn.disabled = true;
    apiInvBobinaMarcar(token, cod, estado, kg)
      .then(function (r) {
        toast(r.estado === 'Parcial'
          ? cod + ': Parcial, le quedan ' + fmtNum(r.kgRestante, 0) + ' kg. Imprímele su sticker nuevo.'
          : cod + ': ' + (r.estado === 'Consumido' ? 'consumida' : 'descartada') + '.', 'success');
        return cargarAceroVista();
      })
      .catch(function (e) { btn.disabled = false; fallo(e); });
  }

  // ── Cargar inventario del mes ──────────────────────────────────────────
  var _revAcc = null;     // la última revisión del Excel de accesorios
  var _archAcero = null;  // { nombre, base64 } del último Excel de acero revisado

  function leerArchivo(input) {
    return new Promise(function (resolve, reject) {
      var f = input.files && input.files[0];
      if (!f) { reject(new Error('Elige el archivo .xlsx.')); return; }
      if (!/\.xlsx$/i.test(f.name)) { reject(new Error('Tiene que ser un .xlsx (el Excel de siempre).')); return; }
      var r = new FileReader();
      r.onload = function () { resolve({ nombre: f.name, base64: String(r.result).replace(/^data:[^,]*,/, '') }); };
      r.onerror = function () { reject(new Error('No pude leer el archivo.')); };
      r.readAsDataURL(f);
    });
  }

  function datosCorte() {
    return { corte: $('mesCorte').value, quien: $('mesQuien').value.trim(), atrasado: $('mesAtrasado').checked };
  }

  /** Un rechazo del servidor por un corte de hace más de una semana: ofrece la casilla. */
  function errorDeCarga(e, caja) {
    if (e && e.tipo === 'auth') { fallo(e); return; }
    if (e && e.datos && e.datos.atrasado) $('mesAtrasadoCaja').classList.remove('hidden');
    caja.textContent = (e && e.message) || 'No se pudo cargar.';
    caja.classList.remove('hidden');
  }

  function revisarAcc() {
    var cuerpo = $('mesAcc'), btn = $('btnRevisarAcc');
    btn.disabled = true;
    cuerpo.innerHTML = '<p class="inv-nota">Leyendo el Excel…</p>';
    leerArchivo($('mesArchAcc'))
      .then(function (a) {
        return apiInvExcelRevisar(token, { tipo: 'accesorios', archivo: a.base64, nombre: a.nombre })
          .then(function (r) { r.archivo = a; return r; });
      })
      .then(function (r) {
        _revAcc = r;
        $('dlProductosMes').innerHTML = (r.catalogo || []).map(function (p) {
          return '<option value="' + esc(etiquetaProducto(p)) + '"></option>';
        }).join('');
        cuerpo.innerHTML = revisionHtml(r);
      })
      .catch(function (e) { fallo(e, cuerpo); })
      .finally(function () { btn.disabled = false; });
  }

  function cargarAcc() {
    if (!_revAcc) return;
    var caja = $('mesAccError');
    caja.classList.add('hidden');
    var valores = {};
    Array.prototype.forEach.call(document.querySelectorAll('#mesAcc [data-modo]'), function (s) {
      var clave = s.getAttribute('data-modo');
      var inp = document.querySelector('#mesAcc [data-codigo="' + CSS.escape(clave) + '"]');
      valores[clave] = { modo: s.value, codigo: inp ? inp.value : '' };
    });
    var d = decisionesDe(_revAcc.grupos, valores, _revAcc.catalogo || []);
    var c = datosCorte();
    if (!c.corte) d.errores.unshift('Falta la fecha y hora del corte del conteo (arriba).');
    if (d.errores.length) { caja.textContent = d.errores.join('\n'); caja.classList.remove('hidden'); return; }
    var nuevos = Object.keys(d.decisiones).filter(function (k) { return d.decisiones[k].crear; }).length;
    if (!window.confirm('¿Cargar el conteo con corte ' + c.corte.replace('T', ' ') + '?' +
        (nuevos ? '\nSe crean ' + nuevos + ' producto(s) nuevo(s) en el catálogo.' : '') +
        '\nQueda el cierre del mes y no se deshace desde aquí.')) return;
    var btn = $('btnCargarAcc');
    btn.disabled = true;
    apiInvExcelCargar(token, { tipo: 'accesorios', archivo: _revAcc.archivo.base64, nombre: _revAcc.archivo.nombre,
                               corte: c.corte, quien: c.quien, atrasado: c.atrasado, decisiones: d.decisiones,
                               faltanEnCero: $('mesFaltanCero').checked })
      .then(function (r) {
        $('mesAcc').innerHTML = '<div class="mes-ok">✅ Conteo cargado: ' + r.lineas + ' códigos.' +
          (r.creados && r.creados.length ? '\nProductos nuevos: ' + r.creados.join(' · ') : '') +
          (r.equivalencias ? '\nEquivalencias guardadas para el próximo mes: ' + r.equivalencias + '.' : '') +
          '\n' + r.mensaje + '</div>';
        _revAcc = null;
        _stock = null;
        toast('Conteo cargado.', 'success');
      })
      .catch(function (e) { errorDeCarga(e, caja); })
      .finally(function () { btn.disabled = false; });
  }

  function revisarAcero(revDesde) {
    var cuerpo = $('mesAcero'), btn = $('btnRevisarAcero');
    btn.disabled = true;
    cuerpo.innerHTML = '<p class="inv-nota">Leyendo el Excel…</p>';
    var archivo = revDesde && _archAcero ? Promise.resolve(_archAcero) : leerArchivo($('mesArchAcero'));
    archivo
      .then(function (a) {
        _archAcero = a;
        return apiInvExcelRevisar(token, { tipo: 'acero', archivo: a.base64, nombre: a.nombre, revDesde: revDesde || '' });
      })
      .then(function (r) { cuerpo.innerHTML = aceroHtml(r); })
      .catch(function (e) { fallo(e, cuerpo); })
      .finally(function () { btn.disabled = false; });
  }

  function cargarAcero() {
    if (!_archAcero) return;
    var caja = $('mesAceroError');
    caja.classList.add('hidden');
    var c = datosCorte();
    if (!c.corte) { caja.textContent = 'Falta la fecha y hora del corte del conteo (arriba).'; caja.classList.remove('hidden'); return; }
    var desde = $('mesRevDesde') ? $('mesRevDesde').value : '';
    if (!window.confirm('¿Reemplazar el registro de bobinas del sistema con este Excel y cargar la verificación ' +
        '(Rev. Física desde ' + desde + ', corte ' + c.corte.replace('T', ' ') + ')?')) return;
    var btn = $('btnCargarAcero');
    btn.disabled = true;
    apiInvExcelCargar(token, { tipo: 'acero', archivo: _archAcero.base64, nombre: _archAcero.nombre,
                               corte: c.corte, quien: c.quien, atrasado: c.atrasado, revDesde: desde })
      .then(function (r) {
        $('mesAcero').innerHTML = '<div class="mes-ok">' + esc(r.mensaje) + '</div>';
        _archAcero = null;
        toast('Acero cargado.', 'success');
      })
      .catch(function (e) { errorDeCarga(e, caja); })
      .finally(function () { btn.disabled = false; });
  }

  // ── El conteo de fin de mes: pantalla ───────────────────────────────────
  var CT_CLAVE = 'cf_conteo_acero';
  var _ct = { marcas: {}, extras: [] };   // lo escrito; se guarda en este equipo
  try { _ct = Object.assign(_ct, JSON.parse(localStorage.getItem(CT_CLAVE) || '{}')); } catch (e) { /* vacío */ }
  function guardarConteoLocal() {
    // De la primera marca a la última: cuánto tomó (para comparar QR y manual).
    // Corregir una después no lo alarga: solo cuenta marcar una más.
    var n = Object.keys(_ct.marcas).length + _ct.extras.length;
    if (n > (_ct.n || 0)) {
      _ct.fin = new Date().toISOString();
      if (!_ct.inicio) _ct.inicio = _ct.fin;
      _ct.n = n;
    }
    try { localStorage.setItem(CT_CLAVE, JSON.stringify(_ct)); } catch (e) { /* sin espacio: sigue en memoria */ }
  }

  function imprimirListaConteo() {
    var b = $('btnAcLista');
    b.disabled = true; b.textContent = 'Generando…';
    apiInvAceroListaPdf(token, _acSede)
      .then(function (r) { descargarBase64(r.base64, r.nombre, 'application/pdf'); })
      .catch(function (e) { fallo(e); })
      .finally(function () { b.disabled = false; b.textContent = '🖨 Imprimir lista para contar'; });
  }

  function abrirConteo() {
    if (!_acero || _acero.sinCierre) return;
    $('acConteo').classList.remove('hidden');
    $('ctExtras').innerHTML = (_ct.extras.length ? _ct.extras : [{}]).map(extraConteoHtml).join('');
    if (_ct.corte) $('ctCorte').value = _ct.corte;
    if (_ct.quien) $('ctQuien').value = _ct.quien;
    pintarConteo();
    $('acConteo').scrollIntoView({ behavior: 'smooth' });
  }
  function extraConteoHtml(x) {
    return '<div class="ct-extra"><input type="text" data-ctx="codigo" placeholder="Código" value="' + esc(x.codigo || '') + '" aria-label="Código">' +
      '<input type="text" inputmode="decimal" data-ctx="kg" placeholder="kg" value="' + esc(x.kg || '') + '" aria-label="Kg"></div>';
  }
  function pintarConteo() {
    $('ctLista').innerHTML = conteoFilasHtml(_acero.bobinas, _ct.marcas, $('ctFiltro').value.trim().toLowerCase(), $('ctSoloFaltan').checked);
    pintarResumenConteo();
  }
  function pintarResumenConteo() {
    var r = resumenConteo(_acero.bobinas, _ct.marcas);
    $('ctResumen').innerHTML = '<strong>' + r.si + '</strong> están · <strong>' + r.no + '</strong> no están · <strong>' + r.faltan + '</strong> sin marcar · ' + fmtNum(r.kg, 0) + ' kg';
    if (_otro) $('ctComparar').innerHTML = comparacionHtml(compararConteos(_acero.bobinas, _ct, _otro), _ct, _otro, _acero.corte);
  }
  var _otro = null;   // el conteo del otro equipo, ya leído
  function descargarConteo() {
    leerExtrasConteo();
    if (!Object.keys(_ct.marcas).length && !_ct.extras.length) { toast('Todavía no hay nada marcado.', 'warning'); return; }
    var quien = String(_ct.quien || 'sin nombre').replace(/[^A-Za-z0-9áéíóúñÁÉÍÓÚÑ]+/g, '_').slice(0, 40);
    var txt = JSON.stringify(conteoAArchivo(_acero.bobinas, _ct, _acero.corte, new Date().toISOString()));
    descargarBase64(btoa(unescape(encodeURIComponent(txt))), 'Conteo_acero_' + hoyBogota() + '_' + quien + '.json', 'application/json');
  }
  function abrirOtroConteo(archivo) {
    if (!archivo) return;
    archivo.text().then(function (t) {
      var o = leerArchivoConteo(t);
      if (!o) { toast('Ese archivo no es un conteo de acero descargado de aquí.', 'warning', 6000); return; }
      leerExtrasConteo();
      _otro = o;
      pintarResumenConteo();
      $('ctComparar').scrollIntoView({ behavior: 'smooth' });
    }).catch(function () { toast('No se pudo leer el archivo.', 'error'); });
  }
  function borrarConteo() {
    var n = Object.keys(_ct.marcas).length + _ct.extras.length;
    if (!n) { toast('No hay nada marcado.', 'info'); return; }
    if (!window.confirm('¿Borrar todo lo marcado en este equipo (' + n + ')? No se puede recuperar.')) return;
    cerrarEscaner();
    _ct = { marcas: {}, extras: [] };
    ponerPreguntas([]);
    ['ctCorte', 'ctQuien', 'ctFiltro'].forEach(function (i) { $(i).value = ''; });
    $('ctExtras').innerHTML = extraConteoHtml({});
    guardarConteoLocal(); pintarConteo();
  }
  function leerExtrasConteo() {
    _ct.extras = Array.prototype.map.call(document.querySelectorAll('#ctExtras .ct-extra'), function (f) {
      return { codigo: f.querySelector('[data-ctx="codigo"]').value.trim(), kg: f.querySelector('[data-ctx="kg"]').value.trim() };
    }).filter(function (x) { return x.codigo || x.kg; });
  }
  function cargarConteo() {
    var caja = $('ctError');
    caja.classList.add('hidden');
    leerExtrasConteo();
    var c = { corte: $('ctCorte').value, quien: $('ctQuien').value.trim(), atrasado: $('ctAtrasado').checked, extras: _ct.extras,
              decisiones: leerDecisiones(),
              lineas: _acero.bobinas.map(function (b) {
                var m = _ct.marcas[b.fila] || {};
                return { fila: b.fila, codigo: b.codigo, esta: m.esta || '', kg: m.esta === 'SI' ? (m.kg || '') : '' };
              }).concat(marcasSinLista(_acero.bobinas, _ct.marcas)) };
    var r = resumenConteo(_acero.bobinas, _ct.marcas);
    var falta = !c.corte ? 'Falta la fecha y hora del conteo.' : !c.quien ? 'Falta quién contó.' : !(r.si + r.no) ? 'No hay ninguna bobina marcada.' : '';
    var sinDecidir = _preg.filter(function (q) { return !_dec[q.clave]; }).length;
    if (!falta && sinDecidir) falta = 'Falta decidir qué hacer con ' + sinDecidir + ' bobina(s).';
    if (falta) { caja.textContent = falta; caja.classList.remove('hidden'); return; }
    if (!window.confirm('¿Cargar el conteo del ' + c.corte.replace('T', ' ') + '?\n' + r.si + ' están, ' + r.no + ' no están' +
        (r.faltan ? ' y ' + r.faltan + ' SIN MARCAR (quedan sin verificar en este cierre)' : '') +
        '.\nQueda como el cierre de acero y no se deshace desde aquí.')) return;
    var btn = $('btnCtCargar');
    btn.disabled = true;
    apiInvAceroConteo(token, c)
      .then(function (res) {
        _ct = { marcas: {}, extras: [] };
        guardarConteoLocal();
        ponerPreguntas([]);
        cerrarEscaner();
        _otro = null; $('ctComparar').innerHTML = '';
        $('acConteo').classList.add('hidden');
        $('ctListo').innerHTML = '<div class="mes-ok">' + esc(res.mensaje) +
          (res.noRegistradas.length ? '\n' + esc('Falta registrar como recepción: ' + res.noRegistradas.join(', ')) : '') +
          (res.avisos.length ? '\n' + esc(res.avisos.join('\n')) : '') + '</div>';
        _valor = null;   // la valoración parte de este conteo
        toast('Conteo cargado.', 'success');
        return cargarAceroVista();
      })
      .catch(function (e) {
        if (e && e.tipo === 'auth') { fallo(e); return; }
        if (e && e.datos && e.datos.atrasado) $('ctAtrasadoCaja').classList.remove('hidden');
        if (e && e.datos && e.datos.preguntas) { ponerPreguntas(e.datos.preguntas); $('ctPreguntas').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
        caja.textContent = (e && e.message) || 'No se pudo cargar.';
        caja.classList.remove('hidden');
      })
      .finally(function () { btn.disabled = false; });
  }
  // Las dadas de baja que aparecieron: lo que preguntó el servidor y lo decidido.
  var _preg = [], _dec = {};
  function ponerPreguntas(ps) {
    _preg = ps || [];
    // Lo ya decidido sigue valiendo si el servidor vuelve a preguntar por otra.
    $('ctPreguntas').innerHTML = _preg.length ? preguntasHtml(_preg, _dec) : '';
    if (!_preg.length) _dec = {};
  }
  function leerDecisiones() {
    _preg.forEach(function (q, i) {
      var r = document.querySelector('[data-pg="' + i + '"]:checked'), k = document.querySelector('[data-pgkg="' + i + '"]');
      if (r) _dec[q.clave] = { fila: +r.value, kg: k ? k.value.trim() : '' };
    });
    return Object.keys(_dec).map(function (c) { return { clave: c, fila: _dec[c].fila, kg: _dec[c].kg }; });
  }

  // ── Contar escaneando los QR (29-dic) ───────────────────────────────────
  // La cámara dentro de la app usa el lector del navegador (Chrome de Android).
  // Donde no existe (iPhone), se escanea con la cámara del teléfono: el enlace
  // del sticker abre la app y, si hay un conteo escaneando, la marca
  // (`lecturaDeEnlace`). Una pistola lectora escribe en la casilla y da Enter.
  var _cam = { stream: null, timer: null, ultimo: '', ts: 0 };
  function registrarLectura(texto) {
    var cod = codigoDeQR(texto);
    if (!cod) { $('qrResultado').innerHTML = '<div class="qr-res ojo">Ese código no es de una bobina de COLFRAME.</div>'; return; }
    leerExtrasConteo();
    var r = aplicarLectura(cod, _acero.bobinas, _ct);
    guardarConteoLocal();
    $('qrResultado').innerHTML = lecturaHtml(cod, r, _acero.bobinas, _ct);
    if (r.tipo === 'EXTRA') $('ctExtras').innerHTML = _ct.extras.map(extraConteoHtml).join('');
    if (r.tipo === 'REPETIDA') { $('ctFiltro').value = cod; $('ctSoloFaltan').checked = false; }
    if (navigator.vibrate) navigator.vibrate(r.tipo === 'MARCADA' ? 80 : [80, 60, 80]);
    pintarConteo();
  }
  function pararCamara() {
    clearTimeout(_cam.timer);
    if (_cam.stream) _cam.stream.getTracks().forEach(function (t) { t.stop(); });
    _cam = { stream: null, timer: null, ultimo: '', ts: 0 };
    $('qrVideo').classList.add('hidden');
    $('btnQrCamara').textContent = '📷 Prender la cámara';
  }
  function cerrarEscaner() {
    pararCamara();
    if (_ct.escaneando) { delete _ct.escaneando; guardarConteoLocal(); }
    $('ctQr').classList.add('hidden');
    $('qrResultado').innerHTML = '';
  }
  function abrirEscaner() {
    _ct.escaneando = true; guardarConteoLocal();
    $('ctQr').classList.remove('hidden');
    var hay = 'BarcodeDetector' in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
    $('btnQrCamara').classList.toggle('hidden', !hay);
    $('qrNota').textContent = hay ? 'Apunta al QR del sticker. Se marca sola; si ya se usó una parte, corrige los kg.'
      : 'Este navegador no lee QR desde la app. Escanea con la cámara del teléfono y abre el enlace: vuelve aquí con la bobina marcada. También sirve escribir el código.';
    $('ctQr').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (hay) prenderCamara();
  }
  function prenderCamara() {
    if (_cam.stream) { pararCamara(); return; }
    var video = $('qrVideo'), det;
    try { det = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { $('qrNota').textContent = 'Este equipo no puede leer QR. Escribe el código.'; return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(function (s) {
      // Cerró el escáner mientras el navegador pedía permiso: no dejarla prendida.
      if (!_ct.escaneando || _cam.stream) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
      _cam.stream = s;
      video.srcObject = s;
      video.classList.remove('hidden');
      $('btnQrCamara').textContent = 'Apagar la cámara';
      var ver = function () {
        if (_cam.stream !== s) return;
        det.detect(video).then(function (xs) {
          var t = xs.length ? xs[0].rawValue : '', ahora = Date.now();
          // El mismo QR sigue frente a la cámara: no se lee de nuevo hasta que salga 2 s.
          if (t && (t !== _cam.ultimo || ahora - _cam.ts > 2000)) registrarLectura(t);
          if (t) { _cam.ultimo = t; _cam.ts = ahora; }
        }).catch(function () { /* el video aún no tiene cuadro */ })
          .then(function () { if (_cam.stream === s) _cam.timer = setTimeout(ver, 200); });
      };
      return video.play().then(ver);
    }).catch(function () {
      pararCamara();
      $('qrNota').textContent = 'No se pudo prender la cámara. Da el permiso en el navegador, o escribe el código.';
    });
  }
  /** Llegó por el enlace del sticker con un conteo escaneando en este equipo: marcarla. */
  function lecturaDeEnlace() {
    if (!bobinaQR || !_ct.escaneando || !_acero || _acero.sinCierre || !puede(session, 'invapr', 'E')) return;
    var cod = bobinaQR;
    bobinaQR = '';
    try { history.replaceState(null, '', 'inventario.html'); } catch (e) { /* recargar la leería otra vez: queda en "ya estaba" */ }
    $('acFiltro').value = '';
    pintarAceroVista();
    abrirConteo();
    $('ctQr').classList.remove('hidden');
    var hay = 'BarcodeDetector' in window;
    $('btnQrCamara').classList.toggle('hidden', !hay);
    registrarLectura(cod);
  }
  function enchufarConteo() {
    $('btnAcLista').addEventListener('click', imprimirListaConteo);
    if (!puede(session, 'invapr', 'E')) { $('btnAcConteo').remove(); return; }
    $('btnAcConteo').addEventListener('click', abrirConteo);
    $('btnCtCerrar').addEventListener('click', function () { cerrarEscaner(); $('acConteo').classList.add('hidden'); });
    $('btnCtQr').addEventListener('click', function () { if (_ct.escaneando && !$('ctQr').classList.contains('hidden')) cerrarEscaner(); else abrirEscaner(); });
    $('btnQrCamara').addEventListener('click', prenderCamara);
    $('btnCtDescargar').addEventListener('click', descargarConteo);
    $('btnCtBorrar').addEventListener('click', borrarConteo);
    $('btnCtComparar').addEventListener('click', function () { $('ctOtro').value = ''; $('ctOtro').click(); });
    $('ctOtro').addEventListener('change', function () { abrirOtroConteo(this.files[0]); });
    $('ctComparar').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cmpver]');
      if (!b) return;
      $('ctFiltro').value = b.getAttribute('data-cmpver'); $('ctSoloFaltan').checked = false;
      pintarConteo();
      $('ctFiltro').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('btnQrCerrar').addEventListener('click', cerrarEscaner);
    document.addEventListener('visibilitychange', function () { if (document.hidden && _cam.stream) pararCamara(); });
    $('qrForm').addEventListener('submit', function (e) {
      e.preventDefault();
      if ($('qrCodigo').value.trim()) registrarLectura($('qrCodigo').value);
      $('qrCodigo').value = '';
    });
    $('qrResultado').addEventListener('input', function (e) {
      var f = e.target.getAttribute('data-qrkg');
      if (!f) return;
      _ct.marcas[f] = { esta: 'SI', kg: e.target.value.trim() };
      guardarConteoLocal(); pintarConteo();
    });
    $('ctSoloFaltan').addEventListener('change', pintarConteo);
    $('btnCtNoFaltan').addEventListener('click', function () {
      var faltan = _acero.bobinas.filter(function (b) { return !(_ct.marcas[b.fila] || {}).esta; });
      if (!faltan.length) { toast('No falta ninguna por marcar.', 'info'); return; }
      if (!window.confirm('¿Marcar NO ESTÁ las ' + faltan.length + ' que faltan? Hazlo solo si ya las buscaron.')) return;
      faltan.forEach(function (b) { _ct.marcas[b.fila] = { esta: 'NO', kg: '' }; });
      guardarConteoLocal(); pintarConteo();
    });
    $('ctFiltro').addEventListener('input', pintarConteo);
    $('btnCtCargar').addEventListener('click', cargarConteo);
    $('btnCtExtra').addEventListener('click', function () { $('ctExtras').insertAdjacentHTML('beforeend', extraConteoHtml({})); });
    $('ctExtras').addEventListener('input', function () { leerExtrasConteo(); guardarConteoLocal(); pintarResumenConteo(); });
    $('ctCorte').addEventListener('change', function () { _ct.corte = this.value; guardarConteoLocal(); });
    $('ctQuien').addEventListener('change', function () { _ct.quien = this.value; guardarConteoLocal(); });
    $('btnCtTodas').addEventListener('click', function () {
      // Las que faltan, no todas: no pisa un NO ya puesto.
      _acero.bobinas.forEach(function (b) { if (!(_ct.marcas[b.fila] || {}).esta) _ct.marcas[b.fila] = Object.assign({}, _ct.marcas[b.fila], { esta: 'SI' }); });
      guardarConteoLocal(); pintarConteo();
    });
    $('ctLista').addEventListener('click', function (e) {
      var b = e.target.closest('[data-ct]');
      if (!b) return;
      var f = b.getAttribute('data-fila'), v = b.getAttribute('data-ct'), m = _ct.marcas[f] || {};
      // Tocar otra vez la misma la deja sin marcar. Un NO no lleva kg.
      if (m.esta === v) delete _ct.marcas[f];
      else _ct.marcas[f] = { esta: v, kg: v === 'NO' ? '' : (m.kg || '') };
      guardarConteoLocal(); pintarConteo();
    });
    $('ctLista').addEventListener('input', function (e) {
      var f = e.target.getAttribute('data-ctkg');
      if (!f) return;
      // Escribir los kg ya dice que está. Sin repintar la lista: perdería el foco.
      _ct.marcas[f] = { esta: e.target.value.trim() ? 'SI' : ((_ct.marcas[f] || {}).esta || ''), kg: e.target.value.trim() };
      var si = document.querySelector('#ctLista [data-ct="SI"][data-fila="' + f + '"]');
      if (si) si.className = 'ct-bt' + (_ct.marcas[f].esta === 'SI' ? ' on SI' : '');
      guardarConteoLocal(); pintarResumenConteo();
    });
  }

  // ── La valoración: pantalla ─────────────────────────────────────────────
  var _valor = null, _sug = null, _ajId = '', _ajRef = {};
  /** El mes que se está cerrando: hasta el 5, el anterior (como en el servidor). */
  function mesPorDefecto() {
    var h = hoyBogota().split('-').map(Number);
    var m = h[2] > 5 ? h[1] : h[1] - 1, a = h[0];
    if (!m) { m = 12; a--; }
    return a + '-' + (m < 10 ? '0' : '') + m;
  }
  function recibirValor(r) {
    _valor = r;
    $('ajCuerpo').innerHTML = valoracionHtml(r);
    $('ajForm').classList.toggle('hidden', !r.puedeEditar);
    if (_sug) pintarSugeridos();
  }
  function cargarValor() {
    var mes = $('ajMes').value;
    _valor = null; _sug = null;
    $('ajSugeridos').innerHTML = '';
    limpiarAjuste();
    if (!mes) return;
    $('ajCuerpo').innerHTML = '<div class="empty-state"><p>Cargando…</p></div>';
    apiInvAjustes(token, mes).then(function (r) { if ($('ajMes').value === mes) recibirValor(r); })
      .catch(function (e) { fallo(e, $('ajCuerpo')); });
  }
  function limpiarAjuste() {
    _ajId = ''; _ajRef = {};
    ['ajConcepto', 'ajKg', 'ajNota'].forEach(function (i) { $(i).value = ''; });
    $('ajTipo').value = 'PRODUCIDO_SIN_FACTURAR';
    $('btnAjGuardar').textContent = 'Agregar';
    $('btnAjCancelar').classList.add('hidden');
    $('ajError').classList.add('hidden');
  }
  function llenarAjuste(a, id) {
    _ajId = id; _ajRef = { archivo: a.archivo || '', cb: a.cb || '' };
    $('ajConcepto').value = a.concepto; $('ajKg').value = String(a.kg).replace('.', ','); $('ajNota').value = a.nota || '';
    $('ajTipo').value = a.tipo;
    $('btnAjGuardar').textContent = id ? 'Guardar' : 'Agregar';
    $('btnAjCancelar').classList.remove('hidden');
    $('ajForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('ajKg').focus();
  }
  function guardarAjuste() {
    var caja = $('ajError'), btn = $('btnAjGuardar');
    caja.classList.add('hidden');
    if (!_ajId) _ajId = nuevoClientId();   // si falla la red, el reintento lleva el mismo
    btn.disabled = true;
    apiInvAjusteGuardar(token, $('ajMes').value, { id: _ajId, concepto: $('ajConcepto').value, kg: $('ajKg').value, tipo: $('ajTipo').value,
                                                   nota: $('ajNota').value, archivo: _ajRef.archivo || '', cb: _ajRef.cb || '' })
      .then(function (r) { limpiarAjuste(); recibirValor(r); toast('Ajuste guardado.', 'success'); })
      .catch(function (e) {
        if (e && e.tipo === 'auth') { fallo(e); return; }
        caja.textContent = (e && e.message) || 'No se pudo guardar.';
        caja.classList.remove('hidden');
      })
      .finally(function () { btn.disabled = false; });
  }
  function pintarSugeridos() {
    var ya = {};
    ((_valor && _valor.items) || []).forEach(function (a) { if (a.archivo) ya[a.archivo + '|' + a.tipo] = true; });
    $('ajSugeridos').innerHTML = sugeridosHtml(_sug, ya, !!(_valor && _valor.puedeEditar));
  }
  function enchufarValoracion() {
    $('ajMes').value = mesPorDefecto();
    $('ajMes').addEventListener('change', cargarValor);
    $('btnAjGuardar').addEventListener('click', guardarAjuste);
    $('btnAjCancelar').addEventListener('click', limpiarAjuste);
    $('btnAjSugerir').addEventListener('click', function () {
      var b = this, mes = $('ajMes').value;
      b.disabled = true;
      $('ajSugeridos').innerHTML = '<p class="inv-nota">Calculando… (lee facturación y producción, tarda unos segundos)</p>';
      apiInvAjustesSugeridos(token, mes)
        .then(function (r) { if ($('ajMes').value === mes) { _sug = r; pintarSugeridos(); } })
        .catch(function (e) { fallo(e, $('ajSugeridos')); })
        .finally(function () { b.disabled = false; });
    });
    $('ajSugeridos').addEventListener('click', function (e) {
      var b = e.target.closest('[data-sug]');
      if (!b) return;
      var s = _sug.items[+b.getAttribute('data-sug')];
      llenarAjuste({ concepto: s.proyecto || ('CB' + s.cb), archivo: s.archivo, cb: s.cb, kg: s.kg, tipo: s.tipo, nota: '' }, '');
    });
    $('ajCuerpo').addEventListener('click', function (e) {
      var b = e.target.closest('[data-aj]');
      if (!b) return;
      var acc = b.getAttribute('data-aj');
      var a = (_valor.items || []).filter(function (x) { return x.id === b.getAttribute('data-id'); })[0];
      if (acc === 'editar') { llenarAjuste(a, a.id); return; }
      if (acc === 'quitar' && !window.confirm('¿Quitar el ajuste de ' + a.concepto + '?')) return;
      b.disabled = true;
      (acc === 'copiar' ? apiInvAjustesCopiar(token, $('ajMes').value) : apiInvAjusteAnular(token, a.id))
        .then(function (r) {
          recibirValor(r);
          toast(acc === 'copiar' ? r.copiados + ' ajuste(s) copiados. Revisa cuáles siguen vigentes.' : 'Ajuste quitado.', 'success');
        })
        .catch(function (err) { b.disabled = false; fallo(err); });
    });
  }

  // ── Arranque ───────────────────────────────────────────────────────────
  function mostrarTab(nombre) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab-btn'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === nombre);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.tab-panel'), function (p) {
      p.classList.toggle('active', p.id === 'panel-' + nombre);
    });
    if (nombre !== 'acero' && _cam.stream) pararCamara();
    if (nombre === 'existencias' && !_stock) cargarStock();
    if (nombre === 'acero' && !_acero) cargarAceroVista();
    if (nombre === 'valoracion' && !_valor) cargarValor();
  }

  function init() {
    $('userName').textContent = session.nombre || '';
    // Las pestañas, por módulo; la primera que quede se abre.
    var TAB_PIDE = { registrar: ['inv', 'E'], recepciones: ['inv', 'V'], acero: ['acero', 'V'] };
    Object.keys(TAB_PIDE).forEach(function (t) {
      if (!puede(session, TAB_PIDE[t][0], TAB_PIDE[t][1])) {
        var b = document.querySelector('.tab-btn[data-tab="' + t + '"]');
        if (b) b.remove();
      }
    });
    if (opera) {
      $('tabExistencias').classList.remove('hidden');
      $('tabProducido').classList.remove('hidden');
      $('tabValoracion').classList.remove('hidden');
      // Cargar el mes es el cierre contable: Inventario: aprobar = Editar (lo valida el servidor).
      if (puede(session, 'invapr', 'E')) $('tabMes').classList.remove('hidden');
    }
    if (!document.querySelector('.tab-btn[data-tab="registrar"]')) {
      var primera = document.querySelector('.tab-btn:not(.hidden)');
      if (primera) mostrarTab(primera.getAttribute('data-tab'));
    }
    // El menú de módulos, para quien tiene algo más que la planta.
    var masQuePlanta = ['prod', 'prog', 'cotiz', 'mat', 'fact', 'asis', 'turnos', 'usuarios', 'invapr', 'remadm']
      .some(function (m) { return puede(session, m, 'V'); });
    if (masQuePlanta) {
      $('modNav').classList.remove('hidden');
    } else {
      $('lnkInicio').classList.remove('hidden');
    }
    $('logoutBtn').addEventListener('click', function () {
      if (!window.confirm('¿Cerrar sesión?')) return;
      clearSession(); window.location.replace('index.html');
    });
    document.querySelector('.tabs').addEventListener('click', function (e) {
      var b = e.target.closest('.tab-btn');
      if (b) mostrarTab(b.getAttribute('data-tab'));
    });

    limpiarFormulario();
    $('btnAgregarLinea').addEventListener('click', agregarLinea);
    $('btnLimpiar').addEventListener('click', function () { if (window.confirm('¿Borrar lo escrito?')) limpiarFormulario(); });
    $('btnRegistrar').addEventListener('click', registrar);
    $('recLineas').addEventListener('click', function (e) {
      var q = e.target.closest('[data-quitar]');
      if (!q) return;
      q.closest('.rec-linea').remove();
      if (!document.querySelector('#recLineas .rec-linea')) agregarLinea();
    });
    $('recLineas').addEventListener('change', function (e) {
      if (e.target.getAttribute('data-campo') === 'texto') mostrarUnidad(e.target);
    });
    // Acero (25-nov)
    $('recModo').addEventListener('click', function (e) {
      var b = e.target.closest('[data-modo]');
      if (b) setModo(b.getAttribute('data-modo'));
    });
    $('btnAgregarBobina').addEventListener('click', agregarBobina);
    $('recBobinas').addEventListener('click', function (e) {
      var q = e.target.closest('[data-quitar]');
      if (!q) return;
      q.closest('.rec-bobina').remove();
      if (!document.querySelector('#recBobinas .rec-bobina')) agregarBobina();
    });
    $('recBobinas').addEventListener('change', function (e) {
      // "Otro…" (solo Dirección): un material nuevo. El servidor lo vuelve a validar.
      if (e.target.tagName !== 'SELECT' || e.target.value !== '__otro') return;
      var nuevo = window.prompt('¿Qué ' + String(ETIQ_ACERO[e.target.getAttribute('data-campo')] || '').toLowerCase() + ' es?');
      if (!nuevo || !nuevo.trim()) { e.target.value = ''; return; }
      var o = document.createElement('option');
      o.value = nuevo.trim().toUpperCase(); o.textContent = o.value;
      e.target.insertBefore(o, e.target.lastChild);
      e.target.value = o.value;
    });

    $('btnRefrescarLista').addEventListener('click', cargarLista);
    $('recLista').addEventListener('click', function (e) {
      var b = e.target.closest('[data-acc]');
      if (!b) return;
      var id = b.getAttribute('data-id');
      if (b.getAttribute('data-acc') === 'aprobar') aprobar(id, b.closest('.rec-card'));
      else rechazar(id);
    });

    $('btnRefrescarEx').addEventListener('click', cargarStock);
    $('exFiltro').addEventListener('input', pintarStock);
    $('exCuerpo').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cat]');
      if (!b) return;
      _exCategoria = b.getAttribute('data-cat');
      pintarStock();
    });

    // Acero (25-nov)
    $('btnRefrescarAc').addEventListener('click', cargarAceroVista);
    $('acFiltro').addEventListener('input', pintarAceroVista);
    $('acCuerpo').addEventListener('change', function (ev) {
      var campo = ev.target.getAttribute('data-acfil');
      if (!campo) return;
      _acFil[campo] = ev.target.value;
      pintarAceroVista();
      var s = $('acCuerpo').querySelector('[data-acfil="' + campo + '"]');
      if (s) s.focus();
    });
    $('acCuerpo').addEventListener('click', function (ev) {
      if (ev.target.closest('[data-acfilno]')) { _acFil = {}; pintarAceroVista(); }
    });
    $('acCuerpo').addEventListener('click', function (e) {
      var b = e.target.closest('[data-bob]');
      if (b) { marcarBobina(b); return; }
      var t = e.target.closest('[data-tras]');
      if (t) { trasladarBobina(t); return; }
      var s = e.target.closest('[data-acsede]');
      if (s) { _acSede = s.getAttribute('data-acsede'); pintarAceroVista(); return; }
      // Seleccionar (o soltar) todas las que se ven con el filtro y la sede de ahora.
      var v = e.target.closest('[data-acselvis]');
      if (v) {
        var si = v.getAttribute('data-acselvis') === '1';
        Array.prototype.forEach.call($('acCuerpo').querySelectorAll('[data-acsel]'), function (c) { elegirBobina(c.getAttribute('data-acsel'), si); });
        pintarAceroVista(); pintarLote();
      }
    });
    // Varias a la vez (18-dic)
    $('acCuerpo').addEventListener('change', function (e) {
      var c = e.target.closest('[data-acsel]');
      if (!c) return;
      elegirBobina(c.getAttribute('data-acsel'), c.checked);
      pintarAceroVista(); pintarLote();
    });
    $('acLote').addEventListener('click', function (e) {
      var b = e.target.closest('[data-lote]');
      if (b) accionLote(b);
    });
    $('acCorregir').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cor-acc]');
      if (!b) return;
      if (b.getAttribute('data-cor-acc') === 'cancelar') $('acCorregir').classList.add('hidden');
      else guardarCorregir(b);
    });
    $('acOpciones').addEventListener('click', function (e) {
      var b = e.target.closest('#btnAcOpciones');
      if (b) guardarOpcionesAcero(b);
    });

    enchufarConteo();
    enchufarValoracion();

    $('prCorte').value = hoyBogota();
    $('btnProducido').addEventListener('click', function () {
      var b = $('btnProducido'), cuerpo = $('prCuerpo');
      b.disabled = true;
      cuerpo.innerHTML = '<div class="empty-state"><p>Calculando…</p></div>';
      apiInvProducidoSinRemision(token, $('prCorte').value)
        .then(function (r) { cuerpo.innerHTML = producidoHtml(r); })
        .catch(function (e) { fallo(e, cuerpo); })
        .finally(function () { b.disabled = false; });
    });

    $('btnRevisarAcc').addEventListener('click', revisarAcc);
    $('btnRevisarAcero').addEventListener('click', function () { revisarAcero(''); });
    $('mesAcc').addEventListener('change', function (e) {
      var clave = e.target.getAttribute('data-modo');
      if (clave == null) return;
      var inp = document.querySelector('#mesAcc [data-codigo="' + CSS.escape(clave) + '"]');
      var g = (_revAcc && _revAcc.grupos || []).filter(function (x) { return x.clave === clave; })[0];
      var conCodigo = e.target.value === '__nuevo' || e.target.value === '__otro';
      inp.classList.toggle('hidden', !conCodigo);
      inp.value = e.target.value === '__nuevo' && g ? (g.sugerido || '') : '';
      if (conCodigo) inp.focus();
    });
    $('mesAcc').addEventListener('click', function (e) { if (e.target.id === 'btnCargarAcc') cargarAcc(); });
    $('mesAcero').addEventListener('click', function (e) { if (e.target.id === 'btnCargarAcero') cargarAcero(); });
    $('mesAcero').addEventListener('change', function (e) { if (e.target.id === 'mesRevDesde') revisarAcero(e.target.value); });

    if (puede(session, 'inv', 'V')) cargarLista();
    // Llegó desde el QR de un sticker: directo a esa bobina, con sus botones.
    if (bobinaQR && puede(session, 'acero', 'V')) { $('acFiltro').value = bobinaQR; mostrarTab('acero'); }
  }
  init();
})();
