// ============================================================
// remisiones.js — Módulo de Remisiones (Fase 1)
// ============================================================
//
//  ┌─ VISTA LISTA    Tabla con filtros + aviso de borradores por conciliar
//  └─ VISTA EDITOR   Cabecera + ítems + cajas, con el flujo de estados
//
// FLUJO (maker-checker):
//   BORRADOR ──enviar──► POR_CONCILIAR ──admin concilia──► DESPACHADA
//                              └────admin devuelve────┘
//   El consecutivo RM- se asigna al CONCILIAR, no al crear: si cada borrador
//   tomara número, los abandonados dejarían huecos en la numeración.
//
// DEPENDENCIAS: config.js · api.js
// ============================================================

(function () {
  'use strict';

  const session = getSession();
  if (!session || !session.token) { window.location.replace('index.html'); return; }
  const token = session.token;

  // ── Estado del módulo ──
  let M = { productos: [], clientes: [], nitsSinCliente: [], esAdmin: false, yo: null };
  let prodIdx = {};        // idProducto -> producto
  let cliIdx  = {};        // codCliente -> cliente (con sus nits)
  let doc = null;          // remisión abierta { ...cabecera, _detalle, _cajas, _puedeEditar }
  // Filas de _detalle cuya descripción está en edición TEMPORAL (se muestra el
  // input; al terminar vuelve a verse como texto). Es estado de UI, no del
  // documento — por eso se limpia entera ante cualquier cambio de estructura
  // (agregar/quitar/mover línea), para no quedar apuntando a la fila que ya
  // no es la misma tras el reordenamiento.
  let editandoDesc = new Set();
  let proyectosCache = [];
  // Envíos del proyecto vinculado a la remisión abierta. Va aquí y no junto a
  // pintarEnvios porque la carga del formulario lo usa mucho antes en el archivo.
  let enviosCache = [];
  // Cambios sin guardar en el editor. Se usa para avisar antes de salir sin
  // guardar (botón Volver) o cerrar/recargar la pestaña (beforeunload). Se
  // marca por delegación desde #vistaEditor (input/change burbujean incluso
  // desde las filas de la tabla de ítems, que se reconstruyen en cada render)
  // y a mano en las acciones que no disparan esos eventos (agregar/quitar
  // línea, aceptar sugerencia de peso).
  let dirty = false;
  function marcarSucio() { dirty = true; }
  // Índice de descripciones/alias para reconocer texto pegado (ver
  // candidatosMatch más abajo). Vive acá arriba porque cargarMaestros() lo
  // invalida, y esa función corre en el arranque — declararlo junto a su
  // función lo dejaría en zona muerta durante esa primera llamada.
  let candidatosCache = null;

  const $ = (id) => document.getElementById(id);

  // ============================================================
  // UTILIDADES
  // ============================================================


  function num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }

  // ── Campos con buscador (input + datalist) ──────────────────────────────────
  // Las opciones se escriben como "CODIGO · Descripción" para que el filtro del
  // navegador encuentre por cualquiera de los dos: buscar "holdown" o "IN-002"
  // llega al mismo ítem. Un <select> con 357 clientes es imposible de recorrer.
  const SEP = ' · ';

  /** Extrae el código de lo que quedó escrito en el campo. Tolera que el usuario
   *  haya escrito solo el código, o el texto completo elegido de la lista. */
  function codDe(valor) {
    const s = String(valor || '').trim();
    if (!s) return '';
    const i = s.indexOf(SEP);
    return (i > 0 ? s.slice(0, i) : s).trim();
  }

  /** Rellena un <datalist> con [{cod, texto}]. */
  function poblarDatalist(idLista, items) {
    const dl = $(idLista);
    if (!dl) return;
    dl.innerHTML = items.map(it =>
      `<option value="${esc(it.cod + SEP + it.texto)}"></option>`).join('');
  }

  /** Texto completo "COD · Desc" a partir de un código, para mostrar al cargar
   *  una remisión existente. Si el código ya no está en el catálogo, se deja
   *  como está en vez de borrarlo: el dato histórico manda. */
  function textoDe(items, cod) {
    if (!cod) return '';
    const it = items.find(x => String(x.cod) === String(cod));
    return it ? it.cod + SEP + it.texto : String(cod);
  }
  function fmtNum(v, d) {
    const n = num(v);
    return n ? n.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: d == null ? 2 : d }) : '—';
  }
  function hoyISO() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }); }



  /** Confirmación. pedirMotivo=true muestra un input y resuelve con el texto. */
  function confirmar({ titulo = 'Confirmar', mensaje, btnOk = 'Confirmar', peligro = false, pedirMotivo = false }) {
    return new Promise(resolve => {
      $('confirmTitle').textContent = titulo;
      $('confirmMsg').textContent = mensaje;
      $('confirmInputWrap').classList.toggle('oculto', !pedirMotivo);
      $('confirmInput').value = '';
      const ok = $('confirmOk'), cancel = $('confirmCancel'), modal = $('modalConfirm');
      ok.textContent = btnOk;
      ok.style.background = peligro ? '#DC2626' : '';
      ok.style.borderColor = peligro ? '#DC2626' : '';
      modal.classList.remove('hidden');
      if (pedirMotivo) setTimeout(() => $('confirmInput').focus(), 50);
      const cerrar = (val) => {
        modal.classList.add('hidden'); ok.onclick = null; cancel.onclick = null;
        resolve(val);
      };
      ok.onclick = () => cerrar(pedirMotivo ? ($('confirmInput').value.trim() || '(sin motivo)') : true);
      cancel.onclick = () => cerrar(false);
    });
  }

  // ============================================================
  // ARRANQUE
  // ============================================================

  // Asignaciones tolerantes: si a la plantilla le falta un id opcional, no debe
  // tumbarse el módulo entero. Antes un $('userName') inexistente lanzaba y la
  // lista nunca se pintaba.
  function txt(id, valor) { const el = $(id); if (el) el.textContent = valor; }
  function onClick(id, fn) { const el = $(id); if (el) el.addEventListener('click', fn); }

  txt('userName', session.nombre || '');
  onClick('logoutBtn', async () => {
    if (await confirmar({ titulo: 'Cerrar sesión', mensaje: '¿Cerrar tu sesión actual?', btnOk: 'Cerrar sesión' })) {
      clearSession(); window.location.replace('index.html');
    }
  });

  // 'input' y 'change' burbujean hasta #vistaEditor incluso desde inputs
  // dentro de la tabla de ítems, que se reconstruye en cada render — por eso
  // basta un único listener puesto una vez, en vez de reatarlo cada vez.
  $('vistaEditor').addEventListener('input', marcarSucio);
  $('vistaEditor').addEventListener('change', marcarSucio);

  // Cubre cerrar la pestaña, recargar o navegar a otro módulo con un enlace
  // (eso descarga la página; Volver no — por eso ese botón se confirma aparte).
  window.addEventListener('beforeunload', (e) => {
    if (!dirty || $('vistaEditor').classList.contains('oculto')) return;
    e.preventDefault();
    e.returnValue = '';
  });

  async function cargarMaestros(refrescar) {
    const res = await apiRemMaestros(token, refrescar);
    M = res;
    // Remisiones = Ver (PLAN_PERMISOS fase 2): sin "Nueva". El servidor lo
    // rechaza igual; esto es para no ofrecer lo que no se puede.
    if ($('btnNueva')) $('btnNueva').classList.toggle('oculto', M.puedeEditar === false);
    prodIdx = {}; cliIdx = {};
    (M.productos || []).forEach(p => { prodIdx[p.id] = p; });
    (M.clientes || []).forEach(c => { cliIdx[c.cod] = c; });
    // El índice de candidatos para reconocer texto pegado se arma sobre el
    // catálogo: si el catálogo se refresca, hay que rearmarlo (si no, "↻
    // Catálogo" traería productos nuevos que el importador no reconocería).
    candidatosCache = null;
    poblarBuscadores();
  }

  // LA CARGA DEL CATÁLOGO, EN VUELO.
  //
  // Se guarda la promesa y no un booleano, y es la pieza que hace que el
  // paralelismo de `init()` sea seguro: quien abra el editor antes de que el
  // catálogo llegue **espera solo lo que falte**, sin botones deshabilitados
  // que haya que acordarse de volver a habilitar y sin una carrera en la que
  // el editor se pinta con `M` vacío.
  //
  // Con `M` vacío el editor no revienta —arranca con listas vacías— pero sale
  // MAL callado: `esAdmin` es `false` de entrada, así que un admin vería
  // escondidos Conciliar, Rechazar y Anular y pensaría que no tiene permiso.
  let maestrosEnVuelo = null;

  /** Espera el catálogo. Devuelve false si no se pudo traer. */
  async function catalogoListo() {
    try { await maestrosEnVuelo; return true; }
    catch (e) {
      toast('El catálogo no cargó. Toca "↻ Catálogo" y vuelve a intentar.', 'error', 4000);
      return false;
    }
  }

  (async function init() {
    // Las fechas van ANTES de cualquier llamada, porque `cargarLista()` las lee
    // de los inputs. Antes se ponían después del `await` del catálogo, que es
    // parte de por qué la lista no podía arrancar primero.
    const hoy = hoyISO();
    $('fHasta').value = hoy;
    $('fDesde').value = hoy.slice(0, 8) + '01';

    // LAS DOS EN PARALELO, Y LA TABLA NO ESPERA AL CATÁLOGO.
    //
    // Estaban en serie: `await cargarMaestros()` y sólo después `cargarLista()`.
    // Son dos viajes a Apps Script encadenados, y el de arriba trae ~58 KB de
    // catálogo (la mitad son los 1.123 municipios) que la tabla **no usa**:
    // `renderLista` no toca `M`, sólo campos que vienen en la respuesta de
    // `remision_list`.
    //
    // Y el `Cargando…` de la tabla es el placeholder estático de
    // `remisiones.html`, así que cubría los DOS viajes sin distinguirlos: se
    // veía una sola espera larga donde había dos, una de ellas innecesaria.
    maestrosEnVuelo = cargarMaestros();
    // `?doc=<docId>` abre ese documento directo. Lo usa la hoja de vida del
    // proyecto, que lista sus remisiones: sin esto, cada enlace dejaba a la
    // persona en la lista del mes buscando el consecutivo a mano. Los permisos
    // no cambian — `remDetalle` decide qué se puede ver y editar, igual que
    // al abrirlo desde la lista.
    // Desde el 11-dic también lo usa Ctrl+clic en la lista: cada pestaña abre
    // UNA remisión, así que la lista no se carga hasta que se vuelve a ella
    // ("← Volver" la carga siempre). Una lectura menos por pestaña.
    const docQS = new URLSearchParams(location.search).get('doc');
    if (docQS) abrirRemision(docQS);
    else cargarLista();
    // El error del catálogo se reporta una vez, acá; `catalogoListo()` no lo
    // vuelve a mostrar como error de red, solo dice qué hacer.
    maestrosEnVuelo.catch((e) => manejarError(e, 'maestros'));
  })();

  // El catálogo (productos/clientes/municipios) se cachea 6 h en el backend
  // (ver remMaestros en Remisiones.gs) para no releer las hojas en cada carga.
  // Sin este botón, un cliente o producto nuevo no aparecía hasta que el
  // caché expirara solo.
  onClick('btnRefrescarCatalogo', async () => {
    const btn = $('btnRefrescarCatalogo');
    btn.disabled = true; btn.textContent = 'Actualizando…';
    // Se reemplaza la promesa en vuelo: si la carga inicial falló, este botón
    // es el reintento, y `catalogoListo()` tiene que empezar a decir que sí.
    maestrosEnVuelo = cargarMaestros(true);
    try {
      await maestrosEnVuelo;
      toast('Catálogo actualizado.', 'success');
    } catch (e) { manejarError(e, 'maestros'); }
    finally { btn.disabled = false; btn.textContent = '↻ Catálogo'; }
  });

  // Listas de los tres buscadores. Se arman una vez al cargar los maestros.
  let itemsClientes = [], itemsProductos = [], itemsMunicipios = [];

  function poblarBuscadores() {
    // String(...) por si `nombre`/`desc` llega como número desde la hoja (una
    // celda con solo dígitos, p.ej. si un pegado corrido puso el código de
    // cliente en la columna del nombre): sin esto, .localeCompare() no existe
    // en un number y el error tumbaba TODO el catálogo, no solo esa fila.
    itemsClientes = (M.clientes || [])
      .map(c => ({ cod: c.cod, texto: String(c.nombre || '(sin nombre)') }))
      .sort((a, b) => a.texto.localeCompare(b.texto));
    poblarDatalist('listaClientes', itemsClientes);

    itemsProductos = (M.productos || [])
      .map(p => ({ cod: p.id, texto: String(p.desc || '') }))
      .sort((a, b) => a.texto.localeCompare(b.texto));
    poblarDatalist('listaProductos', itemsProductos);

    // Llegan compactos: '05001|Medellín|Antioquia'
    itemsMunicipios = (M.municipios || []).map(s => {
      const p = String(s).split('|');
      return { cod: p[0], texto: p[1] + (p[2] ? ', ' + p[2] : '') };
    });
    poblarDatalist('listaMunicipios', itemsMunicipios);
  }

  // ============================================================
  // VISTA: LISTADO
  // ============================================================

  // ── La lista con la forma de Programación y Facturación (16-oct) ──
  // Tarjetas arriba (lo pendiente y el cobro), píldoras por estado con su
  // conteo, y el total de lo que se ve. El estado se filtra AQUÍ: la lista se
  // pide una vez —sin estado— y los conteos salen de ella. Buscar sigue yendo
  // al servidor, que ignora las fechas cuando hay texto (remList).
  let filtroEstado = '';
  let buscarTimer = null;
  $('fBuscar').addEventListener('input', () => {
    // El backend ignora Desde/Hasta cuando hay texto en Buscar (remList en
    // Remisiones.gs) — quien busca un consecutivo no piensa en de qué mes es.
    // Se avisa acá para que no parezca que el filtro de fecha sigue aplicando.
    const activo = !!$('fBuscar').value.trim();
    ['fDesde', 'fHasta'].forEach(id => {
      $(id).style.opacity = activo ? '0.45' : '';
      $(id).title = activo ? 'Ignorado mientras haya texto en Buscar' : '';
    });
    clearTimeout(buscarTimer);
    buscarTimer = setTimeout(cargarLista, 400);   // busca mientras se escribe
  });
  $('fBuscar').addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(buscarTimer); cargarLista(); } });
  $('fDesde').addEventListener('change', cargarLista);
  $('fHasta').addEventListener('change', cargarLista);
  $('chipsEstado').addEventListener('click', e => {
    const b = e.target.closest('[data-festado]');
    if (b) fijarFiltroEstado(b.getAttribute('data-festado'));
  });

  async function cargarLista() {
    $('bodyLista').innerHTML = '<tr><td colspan="9" class="empty">Cargando…</td></tr>';
    try {
      const res = await apiRemList(token, {
        estado: '', desde: $('fDesde').value,
        hasta: $('fHasta').value, buscar: $('fBuscar').value.trim(),
      });
      renderLista(res.remisiones || []);
    } catch (e) {
      manejarError(e, 'lista');
      $('bodyLista').innerHTML = '<tr><td colspan="9" class="empty">No se pudo cargar.</td></tr>';
    }
  }

  // Las píldoras. "Sin facturar" junta despachadas y entregadas: es lo que ya
  // salió y todavía no se cobra.
  const FILTROS_ESTADO = [
    ['', 'Todas'], ['BORRADOR', 'Borrador'], ['POR_CONCILIAR', 'Por conciliar'],
    ['SIN_FACTURAR', 'Sin facturar'], ['FACTURADA', 'Facturada'], ['ANULADA', 'Anulada'],
  ];
  /** FUNCIÓN PURA: las remisiones de un filtro de estado ('' = todas). */
  function filtrarRemisiones(rows, filtro) {
    if (!filtro) return rows.slice();
    if (filtro === 'SIN_FACTURAR') return rows.filter(r => r.estado === 'DESPACHADA' || r.estado === 'ENTREGADA');
    return rows.filter(r => r.estado === filtro);
  }
  /** FUNCIÓN PURA: los números de las tarjetas y las píldoras. `hoy` en
   *  aaaa-mm-dd. Los kg se leen como los escribe la hoja ("500,5" incluido). */
  function resumenRemisiones(rows, hoy) {
    const kg = (r) => parseFloat(String(r.pesoTotalKg == null ? '' : r.pesoTotalKg).replace(',', '.')) || 0;
    const suma = (l) => Math.round(l.reduce((s, r) => s + kg(r), 0) * 100) / 100;
    const porFiltro = {};
    ['', 'BORRADOR', 'POR_CONCILIAR', 'SIN_FACTURAR', 'FACTURADA', 'ANULADA']
      .forEach((k) => { porFiltro[k] = filtrarRemisiones(rows, k).length; });
    const pc = filtrarRemisiones(rows, 'POR_CONCILIAR').map(r => r.fecha).filter(Boolean).sort();
    const dias = pc.length ? Math.floor((new Date(hoy) - new Date(pc[0])) / 86400000) : null;
    return {
      porFiltro: porFiltro,
      diasPorConciliar: dias,
      kgSinFacturar: suma(filtrarRemisiones(rows, 'SIN_FACTURAR')),
      kgFacturadas: suma(filtrarRemisiones(rows, 'FACTURADA')),
    };
  }
  function fijarFiltroEstado(f) {
    filtroEstado = f || '';
    renderLista(ultimasRows);
  }
  function renderFiltrosLista(rows) {
    const s = resumenRemisiones(rows, hoyISO());
    $('chipsEstado').innerHTML = FILTROS_ESTADO.map(([k, txt]) =>
      `<button type="button" class="fchip" data-festado="${k}" aria-pressed="${filtroEstado === k}">${txt} <span class="n-chip">${s.porFiltro[k]}</span></button>`
    ).join('');
    // Las tarjetas: lo que hay que hacer y lo que hay que cobrar. "Por
    // conciliar" se pone roja con 2 días o más: una remisión ahí es un
    // despacho sin documento firme (el aviso que antes era una franja).
    const n = s.porFiltro;
    const tarjeta = (filtro, cls, lbl, val, sub) =>
      `<button type="button" class="corte ${cls}" data-corte-estado="${filtro}" aria-pressed="${filtroEstado === filtro}">` +
      `<div class="lbl">${lbl}</div><div class="val">${val}</div><div class="sub">${sub}</div></button>`;
    $('remCortes').innerHTML =
      tarjeta('BORRADOR', n.BORRADOR ? 'a' : 'b', 'Borradores', n.BORRADOR ? n.BORRADOR + (n.BORRADOR === 1 ? ' borrador' : ' borradores') : 'Ninguno',
              'sin enviar a conciliar') +
      tarjeta('POR_CONCILIAR', !n.POR_CONCILIAR ? 'b' : (s.diasPorConciliar >= 2 ? 'd' : 'c'), 'Por conciliar',
              n.POR_CONCILIAR ? n.POR_CONCILIAR + ' esperando' : 'Al día',
              n.POR_CONCILIAR ? (s.diasPorConciliar >= 1 ? 'la más antigua, hace ' + s.diasPorConciliar + (s.diasPorConciliar === 1 ? ' día' : ' días') : 'de hoy') : 'nada esperando conciliación') +
      tarjeta('SIN_FACTURAR', n.SIN_FACTURAR ? 'c' : 'b', 'Despachadas sin facturar',
              n.SIN_FACTURAR ? n.SIN_FACTURAR + ' · ' + fmtNum(s.kgSinFacturar) + ' kg' : 'Ninguna', 'despachadas o entregadas, en el rango') +
      tarjeta('FACTURADA', 'b', 'Facturadas', n.FACTURADA + ' · ' + fmtNum(s.kgFacturadas) + ' kg', 'en el rango');
    $('remCortes').querySelectorAll('[data-corte-estado]').forEach(b => {
      b.onclick = () => {
        const f = b.getAttribute('data-corte-estado');
        fijarFiltroEstado(filtroEstado === f ? '' : f);
      };
    });
  }

  // ── El orden de la lista: por número de remisión (16-oct) ──
  // La lista salía en el orden en que se CREARON las filas, y el número RM- se
  // pone al conciliar, que no va en ese orden: los números quedaban salteados.
  // Ahora va por el número —como número, para que RM-1002 vaya después de
  // RM-0999—. Lo sin numerar (borradores y por conciliar) es trabajo pendiente:
  // arriba cuando van las más nuevas primero, al final al revés; entre ellas,
  // por fecha. FUNCIÓN PURA: no toca la lista que recibe.
  function ordenarRemisiones(rows, sentido) {
    const asc = sentido === 'asc';
    const num = (r) => { const m = String(r.consecutivo || '').match(/\d+/); return m ? parseInt(m[0], 10) : null; };
    return rows.slice().sort((a, b) => {
      const na = num(a), nb = num(b);
      if (na === null || nb === null) {
        if (na === null && nb === null) {
          const f = String(a.fecha || '').localeCompare(String(b.fecha || ''));
          return asc ? f : -f;
        }
        // Sin numerar: arriba con las más nuevas primero, al final al revés.
        return (na === null) === asc ? 1 : -1;
      }
      return asc ? na - nb : nb - na;
    });
  }
  // El sentido se recuerda en este navegador: clic en "Remisión" lo invierte.
  let ordenLista = (() => { try { return localStorage.getItem('cf_rem_orden') === 'asc' ? 'asc' : 'desc'; } catch (e) { return 'desc'; } })();
  let ultimasRows = [];
  function pintarEncabezadoOrden() {
    const th = $('thRemision');
    if (!th) return;
    th.textContent = 'Remisión ' + (ordenLista === 'asc' ? '↑' : '↓');
    th.title = ordenLista === 'asc' ? 'De la más vieja a la más nueva. Clic para invertir.'
                                    : 'De la más nueva a la más vieja. Clic para invertir.';
  }
  if ($('thRemision')) {
    pintarEncabezadoOrden();
    $('thRemision').addEventListener('click', () => {
      ordenLista = ordenLista === 'asc' ? 'desc' : 'asc';
      try { localStorage.setItem('cf_rem_orden', ordenLista); } catch (e) { /* sin almacenamiento: solo esta vez */ }
      pintarEncabezadoOrden();
      renderLista(ultimasRows);
    });
  }

  function renderLista(todas) {
    ultimasRows = todas;
    renderFiltrosLista(todas);
    const rows = filtrarRemisiones(todas, filtroEstado);
    // El total de lo que se ve: cuántas y cuántos kg.
    const kg = rows.reduce((s, r) => s + (parseFloat(String(r.pesoTotalKg == null ? '' : r.pesoTotalKg).replace(',', '.')) || 0), 0);
    $('remTotal').innerHTML = rows.length
      ? `<strong>${rows.length}</strong>${filtroEstado ? ' de ' + todas.length : ''} ${rows.length === 1 && !filtroEstado ? 'remisión' : 'remisiones'} · <strong>${fmtNum(kg)}</strong> kg`
      : '';
    if (!rows.length) {
      $('bodyLista').innerHTML = '<tr><td colspan="9" class="empty">Sin remisiones para el filtro.</td></tr>';
      return;
    }
    $('bodyLista').innerHTML = ordenarRemisiones(rows, ordenLista).map(r => {
      const consec = r.consecutivo
        ? `<span class="rem-consec">${esc(r.consecutivo)}</span>`
        : '<span class="rem-consec sin">sin numerar</span>';
      return `<tr data-doc="${esc(r.docId)}">
        <td>${consec}</td>
        <td>${esc(r.fecha)}</td>
        <td><span class="rem-badge ${esc(r.estado)}">${esc(String(r.estado).replace('_', ' '))}</span></td>
        <td>${esc(r.razonSocial || r.codCliente || '—')}</td>
        <td>${esc(r.destinatario || '—')}<div style="font-size:0.72rem;color:var(--cf-gray-text);">${esc(r.municipio || '')}</div></td>
        <td>${esc(r.proyecto || '—')}${r.cb ? `<div style="font-size:0.72rem;color:var(--cf-gray-text);">CB ${esc(r.cb)}</div>` : ''}</td>
        <td class="rem-num">${fmtNum(r.pesoTotalKg)}</td>
        <td class="rem-num">${r.nCajas || '—'}</td>
        <td style="text-align:right;"><a class="btn btn-ghost btn-sm btn-abrir" href="${esc(enlaceRemision(r.docId))}">Abrir</a></td>
      </tr>`;
    }).join('');
    // "Abrir" es un ENLACE (11-dic): Ctrl+clic, clic con la rueda o "abrir en
    // pestaña nueva" abren la remisión en otra pestaña (la página ya sabe abrir
    // `?doc=`). El clic normal sigue abriéndola aquí mismo, sin recargar.
    $('bodyLista').querySelectorAll('.btn-abrir').forEach(b => {
      b.onclick = (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        abrirRemision(b.closest('tr').dataset.doc);
      };
    });
  }

  function enlaceRemision(docId) {
    return location.pathname + '?doc=' + encodeURIComponent(docId);
  }

  // ============================================================
  // VISTA: EDITOR
  // ============================================================

  function mostrarVista(cual) {
    $('vistaLista').classList.toggle('oculto', cual !== 'lista');
    $('vistaEditor').classList.toggle('oculto', cual !== 'editor');
    if (cual === 'lista') window.scrollTo(0, 0);
  }

  /** Confirma si hay cambios sin guardar. Si no hay nada pendiente, resuelve
   *  true de inmediato sin mostrar el modal. */
  async function confirmarDescartar() {
    if (!dirty) return true;
    return await confirmar({
      titulo: 'Salir sin guardar',
      mensaje: 'Hay cambios sin guardar en esta remisión. Si sales ahora se pierden.',
      btnOk: 'Salir sin guardar', peligro: true,
    });
  }

  $('btnVolver').addEventListener('click', async () => {
    if (!await confirmarDescartar()) return;
    dirty = false;
    // La dirección vuelve a ser la de la lista: recargar no reabre la remisión.
    try { history.replaceState(null, '', location.pathname); } catch (x) { /* sin history */ }
    mostrarVista('lista'); cargarLista();
  });
  // Igual que `abrirRemision`: el borrador nuevo se prellena con los productos
  // `frecuente` del catálogo, así que sin catálogo saldría vacío y en silencio.
  $('btnNueva').addEventListener('click', async () => {
    if (!(await catalogoListo())) return;
    nuevaRemision();
  });

  function nuevaRemision() {
    // Se prellena con los ítems típicos (marca `frecuente` del catálogo, ver
    // FASE0_CATALOGO.md §1: aparecen en la mayoría de los despachos). Solo la
    // cantidad y el peso quedan vacíos — es lo que cambia en cada envío.
    // _precargado=true: si queda así, sin cantidad, guardar() la quita sola
    // en vez de bloquear con un error — el checklist original (FASE0 §umbral)
    // era "aparece, se descarta si no aplica", no "hay que borrarla a mano".
    const detalle = (M.productos || []).filter(p => p.frecuente).map(p => ({
      idProducto: p.id, _libre: false, descripcion: p.desc, unidad: p.und || '',
      cantidad: '', pesoKg: '', cajaNum: '', _precargado: true,
    }));
    doc = { docId: '', estado: 'BORRADOR', fecha: hoyISO(), _detalle: detalle, _cajas: [], _puedeEditar: true };
    editandoDesc.clear();
    dirty = false;
    pintarEditor();
    mostrarVista('editor');
    if (detalle.length) toast(`Precargados ${detalle.length} ítems típicos. Escribe cantidad a los que apliquen — los demás se descartan solos al guardar.`, 'info', 5000);
  }

  async function abrirRemision(docId) {
    // El editor SÍ necesita el catálogo (descripciones de producto, `esAdmin`
    // para los botones de conciliar/anular). Si la lista llegó primero —que es
    // lo normal desde que las dos cargas van en paralelo— acá se espera lo que
    // falte, que casi siempre es nada.
    if (!(await catalogoListo())) return;
    try {
      const res = await apiRemDetalle(token, docId);
      doc = Object.assign({}, res.remision, {
        _detalle: res.detalle || [], _cajas: res.cajas || [], _puedeEditar: !!res.puedeEditar,
        // Versión de los campos resguardados con la que se abrió el editor
        // (R4-06). Viaja de vuelta en cada guardado; los tres endpoints que
        // tocan esos campos devuelven la nueva para no chocar consigo mismos.
        _huella: res.huella || '',
      });
      editandoDesc.clear();
      dirty = false;
      pintarEditor();
      mostrarVista('editor');
      // La dirección dice qué remisión está abierta: recargar la página o
      // copiar el enlace lleva a esta misma. replaceState: no llena el "Atrás".
      try { history.replaceState(null, '', enlaceRemision(doc.docId)); } catch (x) { /* sin history */ }
    } catch (e) { manejarError(e, 'detalle'); }
  }

  // ── La remisión de al lado (11-dic) ─────────────────────────────────────
  // Por NÚMERO, no por la lista filtrada: de la RM-0344 a la RM-0345 aunque
  // sea de otro mes. Los números que no existen se saltan (lo hace el backend).
  async function irVecina(dir) {
    if (!doc || !doc.consecutivo) return;
    if (!await confirmarDescartar()) return;
    const btn = $(dir > 0 ? 'btnSiguiente' : 'btnAnterior');
    btn.disabled = true;
    try {
      const res = await apiRemVecina(token, doc.consecutivo, dir);
      if (res.fin) { toast(dir > 0 ? 'Esta es la última remisión.' : 'Esta es la primera remisión.', 'info'); return; }
      dirty = false;
      await abrirRemision(res.docId);
    } catch (e) { manejarError(e, 'vecina'); }
    finally { btn.disabled = false; }
  }
  onClick('btnAnterior', () => irVecina(-1));
  onClick('btnSiguiente', () => irVecina(1));

  // ── Copiar una remisión ─────────────────────────────────────────────────
  //
  // Un proyecto de N casas iguales son N despachos con el mismo cliente, la
  // misma obra y el mismo kit. Rehacerlos a mano era teclear dos veces lo que
  // ya estaba escrito una.

  /** Las dos marcas que el backend anexa a `observaciones` al corregir un
   *  documento ya firme: `remItemsAjustar` escribe "[Ajuste de ítems …]" y
   *  `remGuardar` sobre una remisión firme escribe "[Corrección post-despacho
   *  …]" (R4-02). El banner de ajustes las muestra y la copia las descarta —
   *  con la MISMA expresión, para que no haya dos ideas de qué es una marca. */
  const RE_MARCA_AJUSTE = /^\[(Ajuste de ítems|Corrección post-despacho)/;

  /**
   * Los campos de cabecera que SÍ viajan en una copia.
   *
   * Es una lista de lo que se conserva y no de lo que se descarta, y la
   * dirección importa: el día que `Remisiones` gane una columna, con esta
   * lista la copia la deja vacía —alguien la nota y la escribe— y con la
   * lista contraria se copiaría sola. En un documento que mueve inventario y
   * termina en una factura, un campo heredado sin querer es un número que
   * después no cuadra contra el papel.
   */
  const COPIA_CAMPOS = [
    // Quién compra y a nombre de quién se factura.
    'codCliente', 'nit', 'razonSocial', 'direccion', 'ciudad', 'telefono',
    // A dónde va. Es el bloque que más se reteclea: N casas iguales van a la
    // misma obra, con el mismo contacto.
    'destinatario', 'direccionEnvio', 'contacto', 'telefonoDestino',
    'municipio', 'codDane',
    // El proyecto. `envioId` NO está acá, a propósito (ver copiarRemision).
    'cotizacionArchivo', 'cb', 'version', 'proyecto',
    // Términos comerciales del proyecto, no de este despacho.
    'ordenCompra', 'noContrato', 'representanteComercial', 'doctoAlt',
    // Acuerdos que duran más que un viaje: quién transporta, y si el cliente
    // recoge en planta.
    'recogeEnPlanta', 'transportadora',
  ];

  /**
   * Deja en el editor un BORRADOR nuevo con los datos de la remisión abierta.
   *
   * NO ESCRIBE NADA. Carga el formulario sin guardar y quien copia revisa y le
   * da a "Guardar borrador" como en cualquier otra. Se hizo así —y no con un
   * endpoint `remision_copiar`— porque eso sería una segunda ruta de creación
   * de documentos al lado de `remGuardar`, y la lección de R4-02 es justamente
   * que la segunda puerta es la que se queda sin los frenos de la primera. Por
   * el camino normal la copia pasa por las mismas validaciones (producto
   * conocido, peso del kit obligatorio) y queda auditada como REMISION_CREADA.
   *
   * LO QUE NO SE HEREDA:
   *
   *   consecutivo · estado · creadoPor/Ts · enviadoTs · conciliadoPor/Ts ·
   *   despachadoTs · motivoRechazo · pdfUrl · acuse*
   *       Son el rastro de la OTRA remisión. El consecutivo, además, solo lo
   *       asigna `remConciliar`.
   *
   *   facturaNumero · facturaCufe · facturaFecha
   *       Una remisión no se reparte entre dos facturas. Heredar el número le
   *       cobraría dos veces al mismo comprobante en `_factCotizsPorFactura`,
   *       y esa es la fuente FUERTE del puente factura↔cotización.
   *
   *   envioId
   *       Es CUÁL parte del proyecto sale, o sea justo lo que cambia entre dos
   *       despachos del mismo proyecto. Heredarlo le sumaría los kg del
   *       segundo envío al primero sin decir nada, y de ahí salen el
   *       "despachado" de la hoja de vida y el "cobrado sin salir" de
   *       facturación. Se deja en blanco: el selector queda en "Todo el
   *       proyecto", que se ve.
   *
   *   conductor · cédula · placa · teléfono del conductor
   *       Son de ESE viaje. Un dato de transporte viejo es peor que uno
   *       vacío: el papel viaja con la mercancía identificando a quien no la
   *       lleva. La transportadora sí se hereda — esa suele ser la misma.
   *
   *   las marcas de ajuste de `observaciones`
   *       Explican una corrección que le pasó a la otra remisión.
   *
   *   `item` y `pesoSugeridoKg` de cada línea
   *       El `item` es la llave de la fila del OTRO documento. Y la sugerencia
   *       se calculó neta de lo despachado ANTES de ese envío, así que en la
   *       copia mediría una desviación contra un número que ya no aplica.
   */
  async function copiarRemision() {
    if (!doc || !doc.docId) return;
    if (dirty && !await confirmar({
      titulo: 'Copiar con cambios sin guardar',
      mensaje: 'Esta remisión tiene cambios sin guardar. La copia parte de lo que ves en ' +
               'pantalla, y los cambios de la original se pierden.',
      btnOk: 'Copiar igual', peligro: true,
    })) return;

    const origen = { docId: doc.docId, consecutivo: doc.consecutivo || '' };

    // Se lee del FORMULARIO, no de `doc`: los campos de cabecera solo bajan a
    // `doc` cuando se guarda, así que copiando de `doc` la copia se llevaba lo
    // último guardado y perdía lo que se acabara de escribir en pantalla —
    // justo lo contrario de lo que dice el aviso de arriba. De paso, esto
    // hereda las normalizaciones de leerCabecera(): placa en mayúsculas, y el
    // municipio resuelto a su nombre con el código DANE aparte.
    const enPantalla = leerCabecera();

    const copia = {
      docId: '', estado: 'BORRADOR', fecha: hoyISO(),
      envioId: '', _cajas: [], _puedeEditar: true,
    };
    COPIA_CAMPOS.forEach(k => { if (enPantalla[k] !== undefined) copia[k] = enPantalla[k]; });

    copia.observaciones = String(enPantalla.observaciones || '').split(' | ')
      .filter(t => t.trim() && !RE_MARCA_AJUSTE.test(t.trim()))
      .join(' | ');

    // Las líneas: producto, cantidad, peso y caja. El empaque de dos despachos
    // iguales es el mismo, así que la caja se hereda; `nCajas` lo recalcula
    // solo `leerCabecera()` a partir del detalle.
    copia._detalle = (doc._detalle || []).map(l => ({
      idProducto: l.idProducto || '',
      // `_libre` se fija explícito y no se deja inferir: renderLineas() solo
      // infiere cuando llega `undefined`, y pide que el caso `false` sea
      // siempre explícito para no convertir en libre una línea de catálogo.
      _libre: !l.idProducto && !!l.descripcion,
      descripcion: l.descripcion || '',
      unidad: l.unidad || '',
      cantidad: (l.cantidad === '' || l.cantidad == null) ? '' : l.cantidad,
      pesoKg: (l.pesoKg === '' || l.pesoKg == null) ? '' : l.pesoKg,
      cajaNum: (l.cajaNum === '' || l.cajaNum == null) ? '' : l.cajaNum,
      observacionLinea: l.observacionLinea || '',
      atributos: l.atributos,
      // El peso salió de pesar OTRO despacho: es un punto de partida bueno y
      // no un hecho de este. `COPIADO` lo dice en la fila y, de paso, hace que
      // autoPesoSiAplica() no lo pise — esa solo toca '' y CALCULADO_UNITARIO.
      pesoFuente: (num(l.pesoKg) > 0) ? 'COPIADO' : '',
    }));

    doc = copia;
    doc._copiadaDe = origen;
    editandoDesc.clear();
    // Sucio desde el primer segundo: hay un documento en pantalla que no está
    // en ninguna hoja, y salir sin guardar lo pierde.
    dirty = true;
    pintarEditor();
    window.scrollTo(0, 0);
    toast('Copia de ' + (origen.consecutivo || 'la remisión') + ' lista. Revísala y guárdala.',
          'success', 5000);
  }

  onClick('btnCopiar', copiarRemision);

  function pintarEditor() {
    const nuevo = !doc.docId;
    const est = String(doc.estado || 'BORRADOR').toUpperCase();
    $('edTitulo').innerHTML = nuevo
      ? 'Nueva remisión'
      : `${esc(doc.consecutivo || 'Borrador')} <span class="rem-badge ${esc(est)}" style="vertical-align:middle;margin-left:8px;">${esc(est.replace('_', ' '))}</span>`;

    // Campos
    const set = (id, v) => { const el = $(id); if (el) el.value = v == null ? '' : v; };
    set('edFecha', doc.fecha || hoyISO());
    set('edCb', doc.cb); set('edVersion', doc.version); set('edProyecto', doc.proyecto);
    // Envíos del proyecto vinculado: hacen falta para poder MOSTRAR a qué envío
    // apunta la remisión, porque el id guardado no le dice nada a nadie. Se piden
    // solo si hay proyecto vinculado, y si la consulta falla el resto del
    // formulario sigue funcionando: el envío ya está guardado en doc.envioId.
    enviosCache = [];
    asignandoEnvio = false;
    moviendo = false; moverA = null;
    $('edMover').classList.add('oculto');
    pintarEnvios();
    if (doc.cotizacionArchivo && doc.cb) {
      apiRemProyectos(token, String(doc.cb)).then(res => {
        const p = (res.proyectos || []).filter(x => x.archivo === doc.cotizacionArchivo)[0];
        enviosCache = (p && p.envios) || [];
        pintarEnvios();
      }).catch(() => {});
    }
    // Los buscadores muestran "CÓDIGO · Descripción"; el código real vive en doc.
    set('edCliente', textoDe(itemsClientes, doc.codCliente));
    ocultarFormCliNuevo();
    $('btnCliNuevo').classList.toggle('oculto', doc._puedeEditar === false);
    pintarNits(doc.codCliente, doc.nit);
    set('edRazon', doc.razonSocial); set('edDireccion', doc.direccion);
    set('edCiudad', doc.ciudad); set('edTelefono', doc.telefono);
    set('edDestinatario', doc.destinatario); set('edDirEnvio', doc.direccionEnvio);
    set('edContacto', doc.contacto); set('edTelDestino', doc.telefonoDestino);
    set('edMunicipio', doc.codDane ? textoDe(itemsMunicipios, doc.codDane) : (doc.municipio || ''));
    set('edOrdenCompra', doc.ordenCompra); set('edNoContrato', doc.noContrato);
    set('edRepresentante', doc.representanteComercial); set('edDoctoAlt', doc.doctoAlt);
    // Checkbox: es una etiqueta aparte, no controla si los campos de abajo
    // se llenan — por eso NO se toca su disabled/valor junto con los demás.
    $('edRecogeEnPlanta').checked = String(doc.recogeEnPlanta) === '1' || doc.recogeEnPlanta === true;
    set('edConductor', doc.conductor); set('edCedCond', doc.cedulaConductor);
    set('edPlaca', doc.placa); set('edTelCond', doc.telefonoConductor);
    set('edTransportadora', doc.transportadora);
    set('edObservaciones', doc.observaciones);

    renderLineas();

    // Trazabilidad: visible solo aquí (dentro del sistema, con sesión) —
    // nunca se imprime, para no exponerle a un cliente o transportador el
    // nombre o la cédula de un colaborador. El backend ya resuelve cédula →
    // nombre (remDetalle), así que si algo no cruzó se ve el crudo y no un
    // texto vacío — mejor una pista de que falta que silencio total.
    const traza = [];
    if (doc.creadoPorNombre) traza.push('Elaborada por ' + doc.creadoPorNombre);
    if (doc.conciliadoPorNombre) traza.push('conciliada por ' + doc.conciliadoPorNombre);
    $('edTrazabilidad').textContent = traza.join(' · ');

    // Ajustes de cantidad/peso (remItemsAjustar) van anexados a
    // observaciones, que es el último campo del formulario — sin esto, un
    // admin podría darle "Conciliar y despachar" sin haber bajado a leerlo,
    // justo el caso que más importa que no se le pase. Se parsean los
    // marcadores "[Ajuste de ítems — ...]: motivo" y se muestran arriba,
    // antes de que aparezca cualquier botón de conciliar.
    // Dos marcadores, no uno: remItemsAjustar escribe "[Ajuste de ítems …]" y
    // remGuardar sobre un documento ya firme escribe "[Corrección
    // post-despacho …]" (R4-02). Las dos son lo mismo para quien va a conciliar
    // —el pedido no sale como se cotizó— así que van al mismo banner.
    const ajustes = String(doc.observaciones || '').split(' | ')
      .filter(t => RE_MARCA_AJUSTE.test(t.trim()));
    const bannerAjuste = $('edAjusteBanner');
    if (ajustes.length) {
      bannerAjuste.innerHTML = '<span>⚠</span><div><strong>Esta remisión tiene ' + ajustes.length +
        ' ajuste(s) de cantidad o peso — el pedido no sale tal como se cotizó.</strong>' +
        ajustes.map(a => '<div style="margin-top:4px;">' + esc(a.trim()) + '</div>').join('') + '</div>';
      bannerAjuste.classList.remove('oculto');
    } else {
      bannerAjuste.classList.add('oculto');
    }

    // Banner de estado
    const banner = $('edEstadoBanner');
    if (est === 'POR_CONCILIAR') {
      banner.innerHTML = '<span>⏳</span><span>Esperando conciliación de un administrador. ' +
        'Mientras esté así, <strong>no es un documento válido para despacho</strong>.</span>';
      banner.classList.remove('oculto');
    } else if (doc.motivoRechazo) {
      // El mismo campo lleva el motivo de un rechazo y el de una anulación
      // (R4-07): lo que los distingue es el estado, no la celda. Antes anular no
      // escribía nada y tampoco limpiaba, así que una remisión devuelta y
      // después anulada mostraba acá el motivo del rechazo viejo como si fuera
      // el de la anulación.
      const anulada = est === 'ANULADA';
      banner.innerHTML = '<span>' + (anulada ? '⊘' : '↩') + '</span><span>' +
        (anulada ? 'Anulada' : 'Devuelta') + ': <strong>' + esc(doc.motivoRechazo) + '</strong></span>';
      banner.classList.remove('oculto');
    } else {
      banner.classList.add('oculto');
    }

    // Aviso de copia. Vive mientras el documento siga sin guardar: al guardar,
    // `doc.docId` deja de estar vacío y desaparece solo — desde ahí ya es una
    // remisión como cualquier otra y de dónde salió no cambia nada de lo que
    // hace. Dice lo que NO se trajo, que es justo lo que nadie va a echar de
    // menos mirando un formulario lleno.
    const bannerCopia = $('edCopiaBanner');
    if (nuevo && doc._copiadaDe) {
      bannerCopia.innerHTML = '<span>⧉</span><div>' +
        '<strong>Copia de ' + esc(doc._copiadaDe.consecutivo || 'una remisión sin numerar') +
        '</strong> — todavía sin guardar.' +
        '<div style="margin-top:4px;">No se copiaron <strong>el envío del proyecto</strong>, ' +
        '<strong>el conductor y la placa</strong> ni <strong>la factura</strong>. Los pesos ' +
        'vienen de la pesada de esa remisión: verifícalos antes de conciliar.</div></div>';
      bannerCopia.classList.remove('oculto');
    } else {
      bannerCopia.classList.add('oculto');
    }

    // Botones según estado y permisos
    const editable = doc._puedeEditar !== false;
    const puedeEnviar = editable && est === 'BORRADOR' && !nuevo;
    const puedeConciliar = M.esAdmin && (est === 'BORRADOR' || est === 'POR_CONCILIAR') && !nuevo;
    // El botón no puede seguir diciendo "Guardar borrador" sobre una remisión ya
    // despachada: no es un borrador, y lo que hace ahí es corregir un documento
    // firme —con motivo obligatorio y corrección del libro de inventario
    // (R4-02)—. La etiqueta es la única pista que tiene quien está a punto de
    // apretarlo.
    $('btnGuardar').classList.toggle('oculto', !editable);
    $('btnGuardar').textContent = esFirme() ? 'Guardar corrección' : 'Guardar borrador';
    // Agrupar reordena, y el orden solo lo guarda el botón de arriba.
    $('btnAgruparCajas').classList.toggle('oculto', !puedeAgrupar());
    $('btnEnviar').classList.toggle('oculto', !puedeEnviar);
    $('btnConciliar').classList.toggle('oculto', !puedeConciliar);
    $('btnRechazar').classList.toggle('oculto', !(M.esAdmin && est === 'POR_CONCILIAR'));
    $('btnAnular').classList.toggle('oculto', !(M.esAdmin && !nuevo && est !== 'ANULADA'));
    $('btnImprimir').classList.toggle('oculto', nuevo);
    // ‹ › solo con número: un borrador no tiene "la de al lado".
    $('btnAnterior').classList.toggle('oculto', !doc.consecutivo);
    $('btnSiguiente').classList.toggle('oculto', !doc.consecutivo);
    // Copiar se ofrece sobre cualquier remisión YA guardada, sin importar su
    // estado: la más común de copiar es una FACTURADA —esa casa ya salió, va
    // la siguiente— y una ANULADA se anuló por algo que no tiene que ver con
    // el kit. Lo único que no se puede copiar es un borrador sin guardar,
    // porque no hay de dónde.
    $('btnCopiar').classList.toggle('oculto', nuevo);
    $('btnSugerir').classList.toggle('oculto', !(editable && doc.cotizacionArchivo));
    // Importar cambia la lista entera de ítems (agrega líneas), así que exige
    // permiso completo — no el permiso suelto post-bloqueo de
    // transportador/cajas/ajuste.
    $('btnImportar').classList.toggle('oculto', !editable);

    // Campos de solo lectura cuando ya no se puede editar. Caja, Cantidad y
    // Peso de cada ítem quedan fuera de esta regla general — se administran
    // solos dentro de renderLineas(), con su propio permiso (ver más abajo),
    // así que aquí no se tocan sin importar cuántas veces se repinte la tabla.
    const CAMPOS_ITEM_APARTE = ['cajaNum', 'cantidad', 'pesoKg'];
    $('vistaEditor').querySelectorAll('input,select,textarea').forEach(el => {
      if (el.dataset && CAMPOS_ITEM_APARTE.includes(el.dataset.f)) return;
      el.disabled = !editable && el.tagName !== 'BUTTON';
    });
    // El buscador de cotización se quedaba activo en una remisión que ya no se
    // edita, y elegir ahí cambiaba la pantalla sin guardar nada. Ahora solo se
    // activa con "Mover a otra cotización" (26-oct).
    pintarMover();

    // El transportador tiene permiso propio, más suelto que el resto del
    // documento (ver remTransportadorSet en Remisiones.gs): el vehículo o el
    // conductor a veces se definen después de que el resto ya quedó
    // congelado para quien lo creó — no tiene sentido que quien despacha se
    // quede sin poder anotarlo solo porque no es su borrador o ya se envió a
    // conciliar. Se reactivan a mano encima del disabled general de arriba,
    // salvo en los dos estados donde el documento ya no debería moverse.
    const puedeTransportador = puedeEditarPostBloqueo();
    CAMPOS_TRANSPORTADOR.forEach(id => { $(id).disabled = !puedeTransportador; });
    // El botón general "Guardar borrador" ya cubre el transportador cuando
    // todo el formulario es editable — el botón aparte solo hace falta
    // cuando ESE botón está oculto pero el transportador sigue disponible.
    $('btnGuardarTransportador').classList.toggle('oculto', editable || !puedeTransportador);
    // Mismo criterio para la caja de cada ítem y para el ajuste de cantidad/peso.
    $('btnGuardarCajas').classList.toggle('oculto', editable || !puedeEditarPostBloqueo());
    $('btnGuardarAjusteItems').classList.toggle('oculto', editable || !puedeEditarPostBloqueo());
  }

  const CAMPOS_TRANSPORTADOR = ['edRecogeEnPlanta', 'edConductor', 'edCedCond', 'edPlaca', 'edTelCond', 'edTransportadora'];

  onClick('btnGuardarTransportador', async () => {
    const btn = $('btnGuardarTransportador');
    btn.disabled = true; btn.textContent = 'Guardando…';
    const transportador = {
      recogeEnPlanta: $('edRecogeEnPlanta').checked,
      conductor: $('edConductor').value.trim(), cedulaConductor: $('edCedCond').value.trim(),
      placa: $('edPlaca').value.trim().toUpperCase(), telefonoConductor: $('edTelCond').value.trim(),
      transportadora: $('edTransportadora').value.trim(),
    };
    try {
      const res = await apiRemTransportadorSet(token, doc.docId, transportador);
      Object.assign(doc, transportador);
      if (res && res.huella) doc._huella = res.huella;
      dirty = false;
      toast('Transportador guardado.', 'success');
    } catch (e) { manejarError(e, 'transportador'); }
    finally { btn.disabled = false; btn.textContent = 'Guardar transportador'; }
  });

  onClick('btnGuardarCajas', async () => {
    const btn = $('btnGuardarCajas');
    btn.disabled = true; btn.textContent = 'Guardando…';
    // item identifica la línea en la hoja — viene del backend en toda línea
    // ya guardada, que es la única situación en la que este botón aparece
    // (nuevaRemision() nunca llega a este estado: ahí _puedeEditar es true).
    const cajas = doc._detalle.map(l => ({ item: l.item, cajaNum: l.cajaNum === '' ? '' : l.cajaNum }));
    try {
      const res = await apiRemDetalleCajasSet(token, doc.docId, cajas);
      dirty = false;
      tomarRotuladas(res);
      toast('Cajas guardadas.', 'success');
    } catch (e) { manejarError(e, 'cajas'); }
    finally { btn.disabled = false; btn.textContent = 'Guardar cajas'; }
  });

  onClick('btnGuardarAjusteItems', async () => {
    // El motivo se pide SIEMPRE antes de guardar, no solo la primera vez que
    // se toca un campo — así no queda un cambio a medio explicar si cambian
    // varias líneas antes de decidirse a guardar.
    const motivo = await confirmar({
      titulo: 'Ajuste de cantidad o peso',
      mensaje: 'Vas a cambiar la cantidad o el peso de uno o más ítems — el pedido no va a salir tal como se cotizó.\n\n' +
               'Explica por qué (ej. "no había stock de IN-016, solo 8.000 de las 10.230 unidades").',
      btnOk: 'Guardar ajuste', peligro: true, pedirMotivo: true,
    });
    if (!motivo) return;
    const btn = $('btnGuardarAjusteItems');
    btn.disabled = true; btn.textContent = 'Guardando…';
    // Igual que en Cajas: se envían todas las líneas (no solo las que
    // cambiaron) — el backend las reescribe con el mismo valor si no hubo
    // cambio real, así que es inofensivo y evita rastrear "qué se tocó".
    const items = doc._detalle.map(l => ({
      item: l.item,
      cantidad: l.cantidad === '' ? '' : l.cantidad,
      pesoKg: l.pesoKg === '' ? '' : l.pesoKg,
    }));
    try {
      const res = await apiRemItemsAjustar(token, doc.docId, items, motivo);
      doc.pesoTotalKg = res.pesoTotalKg;
      doc.observaciones = res.observaciones;
      if (res.huella) doc._huella = res.huella;
      dirty = false;
      toast('Ajuste guardado · ' + fmtNum(res.pesoTotalKg) + ' kg', 'success', 5000);
    } catch (e) { manejarError(e, 'items-ajuste'); }
    finally { btn.disabled = false; btn.textContent = 'Guardar cambios en ítems'; }
  });

  // ── Cliente / NIT (relación 1:N) ─────────────────────────────
  // El campo es un buscador, así que se resuelve el código desde el texto.
  // Si lo escrito no corresponde a ningún cliente, se avisa en vez de fallar
  // en silencio: quedarse con un cliente inválido rompería la remisión al guardar.
  $('edCliente').addEventListener('change', () => {
    const cod = codDe($('edCliente').value);
    const c = cliIdx[cod];
    const aviso = $('edNitAviso');
    ocultarFormNitNuevo();
    if (c) ocultarFormCliNuevo();
    if (!cod) { pintarNits('', ''); return; }
    if (!c) {
      $('edNit').innerHTML = '<option value="">— Cliente no reconocido —</option>';
      aviso.textContent = 'No encontré ese cliente. Elige uno de la lista, o créalo con "+ Nuevo".';
      aviso.classList.remove('oculto');
      $('btnNitNuevo').classList.add('oculto');
      return;
    }
    // Normalizo lo escrito al formato canónico "COD · Nombre".
    $('edCliente').value = textoDe(itemsClientes, cod);
    pintarNits(cod, '');
    $('edCiudad').value = c.ciudad || '';
    if (c.nits && c.nits.length === 1) aplicarNit(c.nits[0]);
  });

  // Municipio: guarda el nombre visible y el código DANE aparte, que es lo que
  // la facturación electrónica necesita.
  $('edMunicipio').addEventListener('change', () => {
    const cod = codDe($('edMunicipio').value);
    const m = itemsMunicipios.find(x => x.cod === cod);
    doc.codDane = m ? m.cod : '';
    if (m) $('edMunicipio').value = m.cod + SEP + m.texto;
  });

  function pintarNits(cod, nitSel) {
    const c = cliIdx[cod];
    const sel = $('edNit'), aviso = $('edNitAviso');
    // El botón de agregar una entidad nueva depende solo de tener un cliente
    // resuelto (cod válido) — con o sin NITs previos. Un cliente como un fondo
    // que agrupa muchos constructores puede necesitar agregar el primero.
    $('btnNitNuevo').classList.toggle('oculto', !cod || doc._puedeEditar === false);
    if (!c || !c.nits || !c.nits.length) {
      sel.innerHTML = '<option value="">— Sin entidades registradas —</option>';
      aviso.textContent = cod ? 'Este cliente no tiene NIT registrado. Escribe la razón social a mano, o agrégala con "+ Nuevo".' : '';
      aviso.classList.toggle('oculto', !cod);
      return;
    }
    sel.innerHTML = c.nits.map(n =>
      `<option value="${esc(n.nit)}"${String(n.nit) === String(nitSel) ? ' selected' : ''}>` +
      `${esc(n.nit)} · ${esc(n.razon)}${n.principal ? ' (principal)' : ''}</option>`).join('');
    // Varios RUT: hay clientes que piden factura a una entidad distinta.
    if (c.nits.length > 1) {
      aviso.textContent = `Este cliente factura a ${c.nits.length} entidades. Verifica cuál corresponde.`;
      aviso.classList.remove('oculto');
    } else {
      aviso.classList.add('oculto');
    }
    const actual = c.nits.find(n => String(n.nit) === String(nitSel)) || c.nits.find(n => n.principal) || c.nits[0];
    if (actual && !nitSel) aplicarNit(actual);
  }

  $('edNit').addEventListener('change', () => {
    // $('edCliente').value es "COD · Nombre", no el código — hay que extraerlo
    // con codDe() igual que en todos los demás usos de este campo. Sin esto,
    // cliIdx[...] siempre daba undefined y elegir otro NIT no actualizaba
    // razón social/dirección, justo en los clientes con varios RUT que es el
    // caso que motivó tener la relación 1:N.
    const c = cliIdx[codDe($('edCliente').value)];
    const n = c && (c.nits || []).find(x => String(x.nit) === $('edNit').value);
    if (n) aplicarNit(n);
  });

  function aplicarNit(n) {
    $('edNit').value = n.nit;
    $('edRazon').value = n.razon || '';
    if (n.dir) $('edDireccion').value = n.dir;
    if (n.ciudad) $('edCiudad').value = n.ciudad;
  }

  // ── Crear un cliente sin salir de la remisión (30-dic) ───────────────────
  const CAMPOS_CLI = ['cnNombre', 'cnNit', 'cnRazon', 'cnDireccion', 'cnCiudad', 'cnTelefono', 'cnCodigo'];
  function ocultarFormCliNuevo() {
    $('edCliNuevoForm').classList.add('oculto');
    CAMPOS_CLI.forEach(id => { $(id).value = ''; });
  }

  /** Deja elegido un cliente del catálogo, como si se hubiera escogido de la lista. */
  function elegirCliente(cod) {
    $('edCliente').value = textoDe(itemsClientes, cod);
    $('edCliente').dispatchEvent(new Event('change', { bubbles: true }));
  }

  onClick('btnCliNuevo', () => {
    if (!$('edCliNuevoForm').classList.contains('oculto')) { ocultarFormCliNuevo(); return; }
    const escrito = $('edCliente').value.trim(), c = cliIdx[codDe(escrito)];
    // Lo que se alcanzó a escribir en el buscador se aprovecha. Un código que
    // está en la lista sin nombre también: guardar aquí le pone el nombre.
    if (c && !c.nombre) $('cnCodigo').value = c.cod;
    else if (!c) $(/^\d+$/.test(escrito) ? 'cnCodigo' : 'cnNombre').value = escrito;
    $('cnPista').textContent = doc && doc.cotizacionArchivo
      ? 'Sin código, toma el de la cotización vinculada.'
      : 'Si ya tiene cotización, vincúlala primero o escribe su código (546.2_192_… → 192). Si no, se asigna solo.';
    $('edCliNuevoForm').classList.remove('oculto');
    $('cnNombre').focus();
  });
  onClick('btnCnCancelar', ocultarFormCliNuevo);

  onClick('btnCnGuardar', async () => {
    const v = id => $(id).value.trim();
    if (!v('cnNombre')) { toast('Falta el nombre del cliente.', 'warning'); $('cnNombre').focus(); return; }
    const btn = $('btnCnGuardar'), abierta = doc;
    btn.disabled = true; btn.textContent = 'Creando…';
    try {
      const telefono = v('cnTelefono'), direccion = v('cnDireccion');
      const res = await apiRemClienteCrear(token, {
        nombre: v('cnNombre'), nit: v('cnNit'), razonSocial: v('cnRazon'), direccion, telefono,
        ciudad: v('cnCiudad'), codCliente: v('cnCodigo'), archivo: (doc && doc.cotizacionArchivo) || '',
      });
      const d = res.duplicado;
      if (d) {
        const porque = { nombre: 'Ya hay un cliente con ese nombre', nit: 'Ese NIT ya es de un cliente',
                         codigo: 'Ese código (el escrito o el de la cotización) ya es de otro cliente' }[d.motivo];
        const usar = await confirmar({ titulo: 'Ese cliente ya existe', btnOk: 'Usar ese cliente',
          mensaje: porque + ': ' + d.cod + SEP + (d.nombre || '(sin nombre)') + '.' });
        if (doc !== abierta) return;
        if (usar) {
          if (!cliIdx[d.cod]) await cargarMaestros(true);
          elegirCliente(d.cod);
        } else if (d.motivo === 'codigo' && d.libre) {
          $('cnCodigo').value = d.libre;
          toast('Si es otro cliente, créalo con el código ' + d.libre + ', que está libre.', 'info');
        }
        return;
      }
      // Entra a la lista sin volver a bajar todo el catálogo.
      const c = res.cliente;
      M.clientes = (M.clientes || []).filter(x => x.cod !== c.cod).concat([c]);
      cliIdx[c.cod] = c;
      poblarBuscadores();
      if (doc !== abierta) return;
      // Con otro cliente elegido antes, su dirección y su teléfono no pueden
      // quedar en la remisión del nuevo. Sin otro, lo escrito a mano se respeta.
      const antes = cliIdx[codDe($('edCliente').value)];
      const deOtro = !!antes && antes.cod !== c.cod;
      elegirCliente(c.cod);
      if (!c.nits.length) $('edRazon').value = c.nombre;
      if (direccion || deOtro) $('edDireccion').value = direccion;
      if (telefono || deOtro) $('edTelefono').value = telefono;
      marcarSucio();
      toast((res.completado ? 'Cliente completado: ' : 'Cliente creado: ') + c.cod + SEP + c.nombre, 'success');
    } catch (e) { manejarError(e, 'cliente-nuevo'); }
    finally { btn.disabled = false; btn.textContent = 'Crear cliente'; }
  });

  // ── Agregar entidad de facturación nueva (NIT/razón social) ──────────────
  // Casos como un cliente-fondo que agrupa muchos constructores: cada despacho
  // puede facturar a una entidad que todavía no está en el catálogo. Se agrega
  // aquí mismo, sin salir del formulario ni esperar a que alguien la precargue
  // en la hoja de clientes.
  function ocultarFormNitNuevo() {
    $('edNitNuevoForm').classList.add('oculto');
    ['edNitNuevoNit', 'edNitNuevoRazon', 'edNitNuevoDireccion', 'edNitNuevoCiudad'].forEach(id => { $(id).value = ''; });
  }

  onClick('btnNitNuevo', () => {
    const abierto = !$('edNitNuevoForm').classList.contains('oculto');
    if (abierto) { ocultarFormNitNuevo(); return; }
    $('edNitNuevoForm').classList.remove('oculto');
    $('edNitNuevoNit').focus();
  });
  onClick('btnNitNuevoCancelar', ocultarFormNitNuevo);

  onClick('btnNitNuevoGuardar', async () => {
    const cod = codDe($('edCliente').value);
    const c = cliIdx[cod];
    if (!c) { toast('Selecciona primero un cliente reconocido.', 'warning'); return; }
    const nit = $('edNitNuevoNit').value.trim();
    const razonSocial = $('edNitNuevoRazon').value.trim();
    if (!nit) { toast('Falta el NIT o CC.', 'warning'); $('edNitNuevoNit').focus(); return; }
    if (!razonSocial) { toast('Falta la razón social.', 'warning'); $('edNitNuevoRazon').focus(); return; }

    const btn = $('btnNitNuevoGuardar');
    btn.disabled = true; btn.textContent = 'Agregando…';
    try {
      const res = await apiRemClienteNitAgregar(token, cod, {
        nit, razonSocial,
        direccion: $('edNitNuevoDireccion').value.trim(),
        ciudad: $('edNitNuevoCiudad').value.trim(),
      });
      // El catálogo se cachea 6 h en el backend: sin refrescar, la entidad
      // recién agregada no aparecería en el select hasta que expire solo.
      await cargarMaestros(true);
      pintarNits(cod, res.nit);
      // pintarNits() solo llama aplicarNit() cuando NO se pide un nit puntual
      // (para no pisar el snapshot de una remisión ya guardada al reabrirla,
      // ver pintarEditor). Aquí SÍ hay que aplicarlo a mano: es una entidad
      // recién creada y sus campos (razón social, dirección, ciudad) todavía
      // no están en ningún lado del formulario.
      const nuevo = ((cliIdx[cod] || {}).nits || []).find(n => String(n.nit) === String(res.nit));
      if (nuevo) aplicarNit(nuevo);
      ocultarFormNitNuevo();
      marcarSucio();
      toast(res.yaExistia ? 'Esa entidad ya existía — seleccionada.' : 'Entidad agregada y seleccionada.', 'success');
    } catch (e) { manejarError(e, 'nit-nuevo'); }
    finally { btn.disabled = false; btn.textContent = 'Agregar entidad'; }
  });

  // ── Selector de cotización ───────────────────────────────────
  let tProy = null;
  $('edProyBuscar').addEventListener('input', () => {
    clearTimeout(tProy);
    tProy = setTimeout(buscarProyectos, 300);
  });

  async function buscarProyectos() {
    const q = $('edProyBuscar').value.trim();
    const sel = $('edProySelect');
    if (q.length < 2) { sel.style.display = 'none'; return; }
    try {
      const res = await apiRemProyectos(token, q);
      proyectosCache = res.proyectos || [];
      if (!proyectosCache.length) {
        sel.innerHTML = '<option disabled>Sin resultados</option>';
      } else {
        sel.innerHTML = proyectosCache.map((p, i) =>
          `<option value="${i}">CB ${esc(p.cb)}.${esc(p.version)} · ${esc(p.proyecto)} · ${fmtNum(p.mlTotal)} ml` +
          `${p.cantidad > 1 ? ' · ' + p.cantidad + ' casas' : ''}</option>`).join('');
      }
      sel.style.display = 'block';
    } catch (e) { manejarError(e, 'proyectos'); }
  }

  $('edProySelect').addEventListener('change', () => {
    const p = proyectosCache[parseInt($('edProySelect').value)];
    if (!p) return;
    if (vinculoFijo()) { if (moviendo) elegirDestino(p); return; }
    $('edCb').value = p.cb; $('edVersion').value = p.version;
    $('edProyecto').value = p.proyecto;
    doc.cotizacionArchivo = p.archivo;
    // Al cambiar de proyecto el envío anterior deja de tener sentido.
    doc.envioId = '';
    enviosCache = p.envios || [];
    pintarEnvios();
    $('edProySelect').style.display = 'none';
    $('edProyBuscar').value = '';
    $('btnSugerir').classList.remove('oculto');
    toast('Proyecto vinculado: CB ' + p.cb + '.' + p.version, 'success');
  });

  // ── Envío del proyecto que despacha esta remisión ──────────────────────
  // Producción parte los proyectos en envíos; el despacho se contabilizaba
  // contra el proyecto completo, así que la sugerencia de kg de acero salía
  // calculada sobre toda la obra (PLAN_PROGRAMACION §8). Eligiendo el envío,
  // el backend sugiere contra ESE envío y descuenta solo sus despachos.
  // Sin envío elegido todo se comporta como antes.

  function etiquetaEnvio(e) {
    const tam = (e.tipo === 'metros')
      ? fmtNum(e.valor) + ' ml'
      : e.valor + (e.valor > 1 ? ' casas' : ' casa');
    const est = e.estado === 'FINALIZADA' ? ' · ya producido'
              : (e.estado === 'PAUSADA'   ? ' · pausado' : '');
    return 'Envío ' + e.idx + ' de ' + e.total + ' · ' + tam + est;
  }

  // Uno o VARIOS (26-oct): `doc.envioId` es "e1" o "e1,e2". Ya no hay "Todo el
  // proyecto" en un proyecto partido: una remisión así no contaba para ningún
  // envío y Facturación decía "Despachado 0/6" (12 remisiones en 4 proyectos).
  function envioIdsDe(v) {
    const out = [];
    String(v || '').split(',').forEach(x => { x = x.trim(); if (x && out.indexOf(x) === -1) out.push(x); });
    return out;
  }
  // Mientras se asigna el envío a una remisión que ya no se edita.
  let asignandoEnvio = false;

  // En qué OTRAS remisiones ya está un envío (26-oct): "ya en RM-0841, RM-0845
  // y un borrador". No bloquea —un envío suele salir en varias remisiones—,
  // solo avisa. La remisión abierta no cuenta. FUNCIÓN PURA.
  function yaEnOtras(e, docIdActual) {
    const otras = ((e && e.remisiones) || []).filter(r => r.docId !== docIdActual);
    if (!otras.length) return '';
    const nums = otras.filter(r => r.consecutivo).map(r => r.consecutivo);
    const borr = otras.length - nums.length;
    const partes = nums.slice();
    if (borr) partes.push(borr === 1 ? 'un borrador' : borr + ' borradores');
    return 'ya en ' + (partes.length > 1
      ? partes.slice(0, -1).join(', ') + ' y ' + partes[partes.length - 1]
      : partes[0]);
  }

  function pintarEnvios() {
    const cont = $('edEnvioWrap'), caja = $('edEnvios'), aviso = $('edEnvioAviso');
    if (!cont || !caja) return;
    const btnAsig = $('btnAsignarEnvio'), btnGuardarEnv = $('btnGuardarEnvio');
    if (!enviosCache.length) {
      cont.classList.add('oculto'); caja.innerHTML = '';
      btnAsig.classList.add('oculto'); btnGuardarEnv.classList.add('oculto');
      return;
    }
    cont.classList.remove('oculto');
    const libre = !vinculoFijo();
    const est = String(doc.estado || '').toUpperCase();
    // Asignar es para una remisión con el vínculo fijo (firme, o que no se
    // edita): Dirección o Administrativo, y nunca sobre una anulada.
    const puedeAsignar = !libre && M.esAdmin && !!doc.docId && est !== 'ANULADA';
    const activos = libre || asignandoEnvio || moviendo;
    const ids = envioIdsDe(doc.envioId);
    caja.innerHTML = enviosCache.map(e => {
      const otras = yaEnOtras(e, doc.docId);
      return `<label><input type="checkbox" value="${esc(e.id)}"${ids.indexOf(e.id) !== -1 ? ' checked' : ''}` +
        `${activos ? '' : ' disabled'}> ${esc(etiquetaEnvio(e))}` +
        (otras ? ` <span class="envio-ya">· ${esc(otras)}</span>` : '') + `</label>`;
    }).join('');
    caja.querySelectorAll('input').forEach(el => el.addEventListener('change', () => {
      doc.envioId = Array.from(caja.querySelectorAll('input:checked')).map(x => x.value).join(',');
      if (libre) marcarSucio();
      pintarAvisoEnvio();
    }));
    btnAsig.classList.toggle('oculto', !puedeAsignar || asignandoEnvio || moviendo);
    btnAsig.textContent = ids.length ? 'Cambiar envío' : 'Asignar envío';
    btnGuardarEnv.classList.toggle('oculto', !asignandoEnvio || moviendo);
    const btnCancEnv = $('btnCancelarEnvio');
    if (btnCancEnv) btnCancEnv.classList.toggle('oculto', !asignandoEnvio || moviendo);
    pintarAvisoEnvio();
  }
  function pintarAvisoEnvio() {
    const aviso = $('edEnvioAviso');
    if (!aviso) return;
    const falta = enviosCache.length && !envioIdsDe(doc.envioId).length;
    aviso.classList.toggle('oculto', !falta);
    aviso.textContent = vinculoFijo() && !asignandoEnvio && !moviendo
      ? '⚠ Esta remisión no dice qué envío despacha: en Facturación no cuenta como despachado ninguno.'
      : 'Marca el envío (o los envíos) que lleva esta remisión.';
  }

  let envioAntesDeAsignar = '';
  onClick('btnAsignarEnvio', () => { envioAntesDeAsignar = doc.envioId || ''; asignandoEnvio = true; pintarEnvios(); });
  onClick('btnCancelarEnvio', () => { doc.envioId = envioAntesDeAsignar; asignandoEnvio = false; pintarEnvios(); });
  onClick('btnGuardarEnvio', async () => {
    const ids = envioIdsDe(doc.envioId);
    if (!ids.length) { toast('Marca al menos un envío.', 'warning'); return; }
    const btn = $('btnGuardarEnvio');
    btn.disabled = true; btn.textContent = 'Guardando…';
    try {
      const res = await apiRemEnvioAsignar(token, doc.docId, ids.join(','));
      doc.envioId = res.envioId;
      // R15-07/R17-01: la huella cubre el envío; sin la nueva, el siguiente
      // Guardar de este mismo editor chocaría contra su propio cambio.
      if (res.huella) doc._huella = res.huella;
      asignandoEnvio = false;
      toast('Envío asignado', 'success');
    } catch (e) {
      manejarError(e);
    } finally {
      btn.disabled = false; btn.textContent = 'Guardar envío';
      pintarEnvios();
    }
  });

  // ── Mover la remisión a otra cotización (26-oct) ────────────────────────
  // Una casa que se repite tiene varias cotizaciones (679.4, 679.5, 679.6…) y
  // una remisión puede quedar amarrada a la que no era. Esto la mueve SIN
  // cambiar la remisión: solo la cotización, y su envío si la nueva está
  // partida. Dirección o Administrativo, en una que ya no se edita (en un
  // borrador basta con elegir otra cotización y guardar).
  let moviendo = false, moverA = null, antesDeMover = null;

  // EL VÍNCULO FIJO. En una remisión firme (despachada, entregada, facturada)
  // la cotización y el envío se cambian SOLO con sus botones —Mover a otra
  // cotización, Asignar envío—, aunque el resto se pueda corregir. Antes la
  // regla era "si no se puede editar", y a Dirección y Administrativo el
  // sistema les deja editar todo lo que no esté anulado: justo a quienes
  // pueden usar los botones no les salían nunca (reportado el 26-oct).
  function vinculoFijo() {
    return !!doc.docId && (esFirme() || doc._puedeEditar === false);
  }
  function puedeMover() {
    const est = String(doc.estado || '').toUpperCase();
    return vinculoFijo() && !!M.esAdmin && est !== 'ANULADA';
  }
  function pintarMover() {
    $('edProyBuscar').disabled = vinculoFijo() ? !moviendo : doc._puedeEditar === false;
    $('btnMoverCotiz').classList.toggle('oculto', !puedeMover() || moviendo);
    $('edMover').classList.toggle('oculto', !moverA);
  }
  onClick('btnMoverCotiz', () => {
    moviendo = true;
    antesDeMover = { cotizacionArchivo: doc.cotizacionArchivo, cb: doc.cb, version: doc.version,
                     proyecto: doc.proyecto, envioId: doc.envioId, envios: enviosCache };
    pintarMover();
    $('edProyBuscar').focus();
    toast('Busca la cotización a la que pertenece esta remisión.', 'info');
  });
  function elegirDestino(p) {
    moverA = p;
    $('edProySelect').style.display = 'none';
    $('edProyBuscar').value = '';
    doc.envioId = '';
    enviosCache = p.envios || [];
    $('edMoverInfo').innerHTML =
      'Mover <strong>' + esc(doc.consecutivo || 'esta remisión') + '</strong> de CB ' +
      esc(antesDeMover.cb) + '.' + esc(antesDeMover.version) + ' a <strong>CB ' + esc(p.cb) + '.' +
      esc(p.version) + ' · ' + esc(p.proyecto) + '</strong>. La remisión no cambia: solo con qué cotización se relaciona.' +
      (enviosCache.length ? '<br>Esa cotización está partida: marca abajo el envío (o los envíos) que lleva.' : '');
    pintarEnvios();
    pintarMover();
  }
  function salirDeMover() {
    moviendo = false; moverA = null;
    pintarMover();
  }
  onClick('btnMoverCancelar', () => {
    if (antesDeMover) {
      Object.assign(doc, { cotizacionArchivo: antesDeMover.cotizacionArchivo, cb: antesDeMover.cb,
                           version: antesDeMover.version, proyecto: antesDeMover.proyecto,
                           envioId: antesDeMover.envioId });
      enviosCache = antesDeMover.envios || [];
    }
    salirDeMover();
    pintarEnvios();
  });
  onClick('btnMoverConfirmar', async () => {
    if (!moverA) return;
    const ids = envioIdsDe(doc.envioId);
    if (enviosCache.length && !ids.length) { toast('Marca el envío que lleva esta remisión.', 'warning'); return; }
    const btn = $('btnMoverConfirmar');
    btn.disabled = true; btn.textContent = 'Moviendo…';
    try {
      const res = await apiRemCotizacionCambiar(token, doc.docId, moverA.archivo, ids.join(','));
      Object.assign(doc, { cotizacionArchivo: res.archivo, cb: res.cb, version: res.version,
                           proyecto: res.proyecto, envioId: res.envioId });
      if (res.huella) doc._huella = res.huella;   // R15-07/R17-01: la huella cubre el vínculo
      $('edCb').value = res.cb; $('edVersion').value = res.version; $('edProyecto').value = res.proyecto;
      salirDeMover();
      pintarEnvios();
      toast('Remisión movida a CB ' + res.cb + '.' + res.version, 'success');
      // La plata no se mueve sola: lo repartido de su factura sigue donde estaba.
      if (res.facturaNumero) {
        toast('Su factura ' + res.facturaNumero + ' sigue repartida en la cotización anterior: revísala en Facturación.',
              'warning', 8000);
      }
    } catch (e) {
      manejarError(e);
    } finally {
      btn.disabled = false; btn.textContent = 'Mover remisión';
    }
  });

  // ── Sugerir detalle desde la cotización (§6.1.2 del plan) ────────────────
  // El backend ya multiplicó por número de casas y restó lo despachado en
  // remisiones firmes anteriores del mismo archivo; aquí solo se fusiona con
  // lo que ya haya en la tabla SIN pisar nada que el usuario haya escrito.
  $('btnSugerir').addEventListener('click', async () => {
    if (!doc.cotizacionArchivo) return;
    const btn = $('btnSugerir');
    btn.disabled = true; btn.textContent = 'Consultando…';
    try {
      const res = await apiRemSugerir(token, doc.cotizacionArchivo, doc.docId, doc.envioId);
      const lineas = res.lineas || [];
      if (!lineas.length) { toast('La cotización no tiene nada que sugerir.', 'info'); return; }
      marcarSucio();

      let nuevas = 0, actualizadas = 0, sinMapeo = 0;
      lineas.forEach(sug => {
        if (sug.sinMapeo) sinMapeo++;
        // Si el código no existe en el catálogo real, se agrega como línea
        // libre (con la referencia visible) en vez de perder el dato: es mejor
        // que quien despacha vea "REF_PLANTILLA_X" y decida, que no verlo.
        if (!sug.idProducto) {
          doc._detalle.push({
            idProducto: '', _libre: true,
            descripcion: `[código no reconocido: ${sug.descripcion || '?'}]`,
            unidad: sug.unidad || 'Un', cantidad: sug.cantidadSugerida || '',
            pesoKg: '', cajaNum: '',
          });
          nuevas++;
          return;
        }
        const existente = doc._detalle.find(l => String(l.idProducto) === String(sug.idProducto));
        if (existente) {
          // No se pisa un valor que el usuario ya puso: cantidad y peso solo se
          // completan si están vacíos. pesoSugeridoKg sí se guarda siempre, para
          // que se vea la desviación aunque el usuario ya haya escrito un peso.
          if (existente.cantidad === '' || existente.cantidad == null) existente.cantidad = sug.cantidadSugerida;
          if (sug.pesoSugeridoKg != null) existente.pesoSugeridoKg = sug.pesoSugeridoKg;
          actualizadas++;
        } else {
          const p = prodIdx[sug.idProducto];
          doc._detalle.push({
            idProducto: sug.idProducto, _libre: false,
            descripcion: sug.descripcion || (p ? p.desc : ''),
            unidad: sug.unidad || (p ? p.und : ''),
            cantidad: sug.cantidadSugerida || '',
            pesoKg: '', pesoSugeridoKg: sug.pesoSugeridoKg, pesoFuente: 'SUGERIDO',
            cajaNum: '',
          });
          nuevas++;
        }
      });

      renderLineas();
      const detFuente = res.fuente === 'remision_detalle' ? 'la remisión de la cotización' : 'los accesorios de la cotización';
      toast(`Sugeridas ${nuevas} línea(s) nueva(s) y ${actualizadas} completada(s), desde ${detFuente}` +
            (sinMapeo ? ` · ${sinMapeo} con código no reconocido (revísalas)` : '') +
            (res.cantidadCasas > 1 ? ` · × ${res.cantidadCasas} casas` : ''),
            sinMapeo ? 'warning' : 'success', 6000);
    } catch (e) { manejarError(e, 'sugerir'); }
    finally { btn.disabled = false; btn.textContent = 'Sugerir desde la cotización'; }
  });

  // ============================================================
  // ÍTEMS
  // ============================================================

  /** HTML del indicador de sugerencia/desviación de peso de la línea `i`.
   *  Extraído de renderLineas() para poder reusarlo en refrescarFilaVisual()
   *  sin reconstruir toda la fila. */
  function filaSugHtml(l, i) {
    if (l.pesoSugeridoKg && num(l.pesoSugeridoKg) > 0) {
      const d = num(l.pesoKg) - num(l.pesoSugeridoKg);
      return num(l.pesoKg) > 0
        ? `<div class="desv ${Math.abs(d) > num(l.pesoSugeridoKg) * 0.05 ? 'alta' : 'ok'}">${d >= 0 ? '+' : ''}${fmtNum(d)} vs sug.</div>`
        : `<div><span class="sug-chip" data-sug="${i}">usar ${fmtNum(l.pesoSugeridoKg)}</span></div>`;
    }
    if (l.pesoFuente === 'CALCULADO_UNITARIO' && num(l.pesoKg) > 0) {
      // Peso propuesto = cantidad × peso unitario de planta (ver
      // remCargarPesosUnitarios). Se marca como estimado porque no es una
      // pesada real: si se pesa la caja y difiere, basta con corregir el
      // campo — al tocarlo pasa a MANUAL y este aviso desaparece solo.
      return `<div class="desv" style="color:var(--cf-gray-text);font-style:italic;">≈ calculado</div>`;
    }
    if (l.pesoFuente === 'COPIADO' && num(l.pesoKg) > 0) {
      // Salió de pesar OTRO despacho. Se marca por lo mismo que "≈ calculado":
      // es un punto de partida plausible, no una pesada de esta remisión, y
      // quien concilia tiene que poder ver de un vistazo qué pesos nadie
      // verificó todavía en ESTE despacho. Al tocar el campo pasa a MANUAL y
      // la marca desaparece sola.
      return `<div class="desv" style="color:#1E40AF;font-style:italic;">⧉ copiado</div>`;
    }
    return '';
  }

  /** Aplica el chip de "usar sugerido" de la línea `i`, sea que venga del
   *  render completo o de refrescarFilaVisual(). */
  function aceptarSugerido(i) {
    doc._detalle[i].pesoKg = doc._detalle[i].pesoSugeridoKg;
    doc._detalle[i].pesoFuente = 'SUGERIDO_ACEPTADO';
    marcarSucio();
    const pesoInput = $('bodyLineas').querySelector(`input[data-f="pesoKg"][data-i="${i}"]`);
    if (pesoInput) pesoInput.value = doc._detalle[i].pesoKg;
    refrescarFilaVisual(i);
    actualizarTotales();
  }

  /** Actualiza SOLO los indicadores derivados (peso obligatorio, desviación)
   *  de la fila `i`, sin reconstruir el <tr> — así no se pierde el foco ni
   *  la posición del cursor cuando se está tabulando por la tabla. Reemplaza
   *  el renderLineas() completo que antes se disparaba en cada 'change' de
   *  cualquier campo: como ese evento dispara al salir del campo (blur), para
   *  cuando corría el navegador ya intentaba enfocar el siguiente input, que
   *  el renderLineas() completo acababa de destruir — el foco se perdía y
   *  capturar con teclado se volvía imposible en una tabla de 14+ líneas. */
  function refrescarFilaVisual(i) {
    const l = doc._detalle[i];
    const tb = $('bodyLineas');
    if (!l || !tb) return;
    const pesoInput = tb.querySelector(`input[data-f="pesoKg"][data-i="${i}"]`);
    if (!pesoInput) return;
    // No se pisa el valor mientras el usuario está tecleando justo ahí: se
    // movería el cursor. Sí se sincroniza cuando el cambio vino de OTRO campo
    // (p.ej. autoPesoSiAplica al escribir la cantidad).
    if (document.activeElement !== pesoInput) {
      const val = l.pesoKg == null ? '' : l.pesoKg;
      if (String(pesoInput.value) !== String(val)) pesoInput.value = val;
    }
    const p = l.idProducto ? prodIdx[l.idProducto] : null;
    const kitSinPeso = p && p.tipo === 'KIT' && !(num(l.pesoKg) > 0);
    pesoInput.classList.toggle('peso-req', !!kitSinPeso);
    pesoInput.title = kitSinPeso ? 'Obligatorio: es el dato que se factura' : '';

    // El indicador (desviación / chip / "≈ calculado") vive como hermano del
    // input dentro de la misma celda — se quita el anterior y se reinserta.
    const td = pesoInput.parentElement;
    let sib = pesoInput.nextElementSibling;
    while (sib) { const n = sib.nextElementSibling; sib.remove(); sib = n; }
    const html = filaSugHtml(l, i);
    if (html) {
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      const nodo = wrap.firstElementChild;
      td.appendChild(nodo);
      const chip = nodo.querySelector('.sug-chip');
      if (chip) chip.onclick = () => aceptarSugerido(i);
    }
  }

  /** Permiso compartido por transportador, caja de cada ítem, ajuste de
   *  cantidad/peso y división en cajas. Espejo EXACTO de _remVetoDespacho en
   *  Remisiones.gs — si los dos se separan, la pantalla habilita campos que
   *  el backend después rechaza al guardar, que es peor que tenerlos grises
   *  desde el principio:
   *
   *    BORRADOR · POR_CONCILIAR   cualquiera con sesión
   *    DESPACHADA · ENTREGADA     solo admin (el libro de inventario ya se
   *                               escribió al conciliar y es append-only)
   *    FACTURADA · ANULADA        nadie
   *
   *  Se calcula como función (no como variable en pintarEditor) porque
   *  renderLineas() se repinta desde varios lugares y los campos de la tabla
   *  necesitan quedar bien en todos, no solo al abrir el editor. */
  function puedeEditarPostBloqueo() {
    if (!doc.docId) return false;
    if (M.puedeEditar === false && !M.esAdmin) return false;   // Remisiones = Ver (PLAN_PERMISOS)
    const e = String(doc.estado || '').toUpperCase();
    if (e === 'BORRADOR' || e === 'POR_CONCILIAR') return true;
    if (e === 'DESPACHADA' || e === 'ENTREGADA') return !!M.esAdmin;
    return false;
  }

  // ============================================================
  // IMPORTAR PEGANDO UNA TABLA (Fase 1)
  // ============================================================
  // Reconoce tres formatos reales de la operación:
  //   A) DESCRIPCION · UNIDAD · CANTIDAD        → matchea por descripción
  //   B) ITEM · REF · DESCRIPCION · UND · CANT  → REF manda (la vía confiable)
  //   C) alias · cantidad                       → alias del maestro de cotiz.
  // Todo corre en el navegador: el catálogo ya está cargado para el datalist,
  // así que no hace falta ningún endpoint nuevo — las líneas resultantes
  // entran a doc._detalle como cualquier edición y se guardan con el
  // "Guardar borrador" de siempre.

  /** Normaliza para comparar: mayúsculas, sin acentos, sin comillas
   *  tipográficas, fracciones unicode a texto. */
  function normTxt(s) {
    return String(s == null ? '' : s)
      .toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[‘’“”]/g, '"')
      .replace(/½/g, '1/2').replace(/¼/g, '1/4').replace(/¾/g, '3/4')
      .replace(/×/g, 'X')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Clave de comparación: solo letras y dígitos. Es lo que hace que
   *  `1-1/2"`, `1 1/2"` y `1½"` se consideren iguales sin tener que
   *  enumerar cada variante de puntuación. */
  function claveTxt(s) { return normTxt(s).replace(/[^A-Z0-9]/g, ''); }

  // Alias conocidos → producto. Los primeros doce son los nombres de columna
  // del maestro de cotizaciones (formato C); siete de ellos ya estaban
  // hardcodeados en el array ACCESORIOS de remSugerirDetalle (Remisiones.gs)
  // y el resto se deduce cruzando las tres listas de ejemplo, que son la
  // misma remisión escrita de tres formas (las cantidades coinciden fila por
  // fila). En la Fase 2 esto pasa a la hoja AliasProductos y aprende solo.
  const ALIAS_SEMILLA_RAW = {
    'ACERO': 'EST-001',
    'CRUCES (m)': 'IN-001',
    'HOLD full': 'IN-002',
    'TENSORES Full': 'IN-003',
    'CARTELAS': 'IN-004',
    'ANGULOS': 'IN-005',
    'TORNILLO HEX #10 3/4': 'IN-010',
    'TORNILLO #12X1 1/2': 'IN-011',
    'REMACHES': 'IN-016',
    'PERNOS DE CUÑA': 'IN-026',
    'TORNILLO REX #10 3/4': 'IN-036',
    'TORNIILLO LENT #8 3/4': 'IN-052',
    // Confirmado 2026-08-18: es el mismo IN-003 — el tamaño del ángulo cambió
    // con el tiempo, así que la descripción vieja sigue apareciendo en las
    // listas que se pegan. Cierra la discrepancia que FASE0_SANEAMIENTO
    // §2.6.1 había dejado como "pendiente de confirmar".
    'TENSOR EN ANGULO DE 1-1/2" x 1-1/2" x 1/8"': 'IN-003',
  };
  const ALIAS_SEMILLA = {};
  Object.keys(ALIAS_SEMILLA_RAW).forEach(k => { ALIAS_SEMILLA[claveTxt(k)] = ALIAS_SEMILLA_RAW[k]; });

  // Candidatos de match: descripciones del catálogo + los alias. Tenerlos en
  // una sola lista hace que el paso exacto y el difuso recorran lo mismo, así
  // un alias con el tamaño cambiado ("TENSOR EN ANGULO DE 1-1/4…") también
  // se alcanza por similitud, no solo por coincidencia exacta.
  // (`candidatosCache` se declara arriba, con el estado del módulo: la toca
  // cargarMaestros(), que corre antes de llegar a esta parte del archivo.)
  function candidatosMatch() {
    if (candidatosCache) return candidatosCache;
    const out = [];
    (M.productos || []).forEach(p => { if (p.desc) out.push({ clave: claveTxt(p.desc), id: p.id }); });
    Object.keys(ALIAS_SEMILLA).forEach(k => out.push({ clave: k, id: ALIAS_SEMILLA[k] }));
    candidatosCache = out;
    return out;
  }

  function trigramas(s) {
    const out = [], p = '  ' + s + ' ';
    for (let i = 0; i < p.length - 2; i++) out.push(p.substr(i, 3));
    return out;
  }

  /** Similitud 0..1 (coeficiente de Dice sobre trigramas). */
  function similitud(a, b) {
    const A = trigramas(a), B = trigramas(b);
    if (!A.length || !B.length) return 0;
    const conteo = {};
    B.forEach(t => { conteo[t] = (conteo[t] || 0) + 1; });
    let hits = 0;
    A.forEach(t => { if (conteo[t] > 0) { hits++; conteo[t]--; } });
    return (2 * hits) / (A.length + B.length);
  }

  const IMP_UMBRAL = 0.72;    // por debajo, no se propone nada
  const IMP_MARGEN = 0.05;    // si el 1.º y el 2.º empatan, es ambiguo → sin resolver

  /** Mejor candidato por descripción. Devuelve {id, sim} o null.
   *  El margen contra el segundo lugar es lo que protege los casos como
   *  "TORNILLO REX #10 3/4" vs "TORNILLO HEX #10 3/4" — difieren en tres
   *  caracteres, apuntan a productos distintos, y cualquier algoritmo difuso
   *  los rankea casi igual. Ante el empate, mejor no adivinar. */
  function mejorPorDescripcion(desc) {
    const clave = claveTxt(desc);
    if (!clave) return null;
    let mejor = null, segundo = 0;
    candidatosMatch().forEach(c => {
      const s = similitud(clave, c.clave);
      if (!mejor || s > mejor.sim) { segundo = mejor ? mejor.sim : 0; mejor = { id: c.id, sim: s }; }
      else if (s > segundo) segundo = s;
    });
    if (!mejor || mejor.sim < IMP_UMBRAL) return null;
    if (mejor.sim - segundo < IMP_MARGEN) return null;
    return mejor;
  }

  /** Números que aparecen en un texto, ordenados. En estos nombres los
   *  números SON la parte que discrimina (calibre #8 vs #10, medida 5-1/2 vs
   *  3-3/4): dos descripciones que solo difieren en un dígito son productos
   *  distintos, aunque como cadenas se parezcan en un 97%. */
  function numerosDe(s) {
    return (normTxt(s).match(/\d+/g) || []).map(Number).sort((a, b) => a - b).join(',');
  }

  /** ¿La descripción pegada corresponde de verdad al producto del código?
   *  Se usa para avisar (no para bloquear) en el caso documentado de IN-009,
   *  cuyo código apunta al tornillo #10 mientras las plantillas lo rotulan
   *  como #8 (FASE0_SANEAMIENTO §2.6.1). Un alias conocido del mismo
   *  producto vale como confirmación: es el caso de IN-003, donde el nombre
   *  cambió de tamaño con los años y ya sabemos que es el mismo ítem. */
  function descCuadraConProducto(desc, prod) {
    if (!desc || !prod || !prod.desc) return true;
    if (ALIAS_SEMILLA[claveTxt(desc)] === prod.id) return true;
    if (numerosDe(desc) !== numerosDe(prod.desc)) return false;
    return similitud(claveTxt(desc), claveTxt(prod.desc)) >= 0.6;
  }

  const IMP_RE_COD = /^(EST|IN|VA)-\d+$/i;
  const IMP_ENCAB = ['DESCRIPCION', 'DESCRIPCIÓN', 'REF', 'REFERENCIA', 'CANTIDAD', 'UNIDAD', 'ITEM', 'CANT', 'UND', 'U.M.'];

  /** Convierte el texto pegado en una matriz de celdas. Excel y Sheets pegan
   *  con tabulador; de un PDF o Word suele venir con dos o más espacios. */
  function impPartirCeldas(texto) {
    return String(texto || '').split(/\r?\n/)
      .map(l => l.replace(/\s+$/, ''))
      .filter(l => l.trim())
      .map(l => (l.indexOf('\t') >= 0 ? l.split('\t') : l.split(/\s{2,}/)).map(c => c.trim()));
  }

  /** Cantidad tolerante al formato local: "10.230" es diez mil doscientos
   *  treinta (separador de miles), "1,5" es uno y medio. Vacío se conserva
   *  como vacío — no se convierte a 0 (regla R1: vacío ≠ cero). */
  function impParseCant(s) {
    let t = String(s == null ? '' : s).trim();
    if (!t) return '';
    if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
    else t = t.replace(',', '.');
    const n = parseFloat(t);
    return isNaN(n) ? '' : n;
  }

  /** Adivina qué columna es qué. Se muestra el resultado al usuario con
   *  opción de que lo lea, en vez de pedirle que declare el formato. */
  function impDetectar(matriz) {
    if (!matriz.length) return null;
    const hayEncab = matriz[0].some(c => IMP_ENCAB.includes(normTxt(c)));
    const datos = matriz.slice(hayEncab ? 1 : 0);
    if (!datos.length) return null;
    const nCols = Math.max.apply(null, datos.map(f => f.length));

    // Columna de código: la que más celdas con forma EST-/IN-/VA- tenga.
    let colRef = -1, hitsRef = 0;
    for (let c = 0; c < nCols; c++) {
      const h = datos.filter(f => IMP_RE_COD.test(String(f[c] || '').trim())).length;
      if (h > hitsRef) { hitsRef = h; colRef = c; }
    }
    if (hitsRef < datos.length * 0.5) colRef = -1;

    // Cantidad: de derecha a izquierda, la primera mayormente numérica. De
    // derecha porque en el formato B la columna ITEM también es numérica y
    // está a la izquierda — tomar "la primera numérica" traería el ITEM.
    let colCant = -1;
    for (let c = nCols - 1; c >= 0; c--) {
      if (c === colRef) continue;
      const conDato = datos.filter(f => String(f[c] == null ? '' : f[c]).trim() !== '');
      const nums = conDato.filter(f => /^-?[\d.,]+$/.test(String(f[c]).trim())).length;
      if (conDato.length && nums >= conDato.length * 0.8) { colCant = c; break; }
    }

    // Descripción: la columna con más texto acumulado entre las que sobran
    // (así se descarta sola la de UNIDAD, que viene vacía en los tres formatos).
    let colDesc = -1, mejorLargo = 0;
    for (let c = 0; c < nCols; c++) {
      if (c === colRef || c === colCant) continue;
      const largo = datos.reduce((s, f) => s + String(f[c] || '').trim().length, 0);
      if (largo > mejorLargo) { mejorLargo = largo; colDesc = c; }
    }
    return { datos, colRef, colCant, colDesc, hayEncab };
  }

  /** Resuelve una fila pegada a un producto del catálogo. */
  function impResolverFila(f, det) {
    const ref = det.colRef >= 0 ? String(f[det.colRef] || '').trim().toUpperCase() : '';
    const desc = det.colDesc >= 0 ? String(f[det.colDesc] || '').trim() : '';
    const cant = impParseCant(det.colCant >= 0 ? f[det.colCant] : '');
    const crudo = [ref, desc].filter(Boolean).join(' · ') || '(fila vacía)';
    const base = { crudo, desc, cant, idProducto: '', confianza: '', nota: '' };

    // 1. Código explícito — la vía confiable. Se avisa (sin bloquear) cuando
    // la descripción pegada no cuadra con la del catálogo: ver
    // descCuadraConProducto para el porqué y para los dos casos reales.
    if (ref && prodIdx[ref]) {
      const p = prodIdx[ref];
      const nota = descCuadraConProducto(desc, p)
        ? ''
        : 'Ojo: el código es ' + ref + ' («' + p.desc + '»), pero pegaste otra descripción';
      return Object.assign(base, { idProducto: ref, confianza: nota ? 'baja' : 'alta', nota });
    }
    if (ref && !prodIdx[ref]) base.nota = 'El código ' + ref + ' no está en el catálogo';

    // 2. Alias exacto (incluye los del maestro de cotizaciones).
    const porAlias = ALIAS_SEMILLA[claveTxt(desc)];
    if (porAlias && prodIdx[porAlias]) return Object.assign(base, { idProducto: porAlias, confianza: 'alta' });

    // 3. Descripción idéntica ya normalizada.
    const claveDesc = claveTxt(desc);
    const exacto = claveDesc && candidatosMatch().find(c => c.clave === claveDesc);
    if (exacto && prodIdx[exacto.id]) return Object.assign(base, { idProducto: exacto.id, confianza: 'alta' });

    // 4. Parecido — se propone, nunca se da por hecho.
    const aprox = mejorPorDescripcion(desc);
    if (aprox && prodIdx[aprox.id]) {
      return Object.assign(base, { idProducto: aprox.id, confianza: 'baja',
        nota: base.nota || 'Coincidencia aproximada — verifica que sea el correcto' });
    }
    return base;   // sin resolver
  }

  let impFilasCache = [];

  function abrirModalImportar() {
    $('impTexto').value = '';
    $('impFilas').innerHTML = '';
    $('impDeteccion').textContent = '';
    $('impResumen').textContent = '';
    $('impConfirmar').disabled = true;
    impFilasCache = [];
    // Si la remisión ya está ligada a una cotización, "Sugerir desde la
    // cotización" es estrictamente mejor que pegar: trae las cantidades ya
    // multiplicadas por número de casas y ya descuenta lo despachado antes.
    const pista = $('impPistaCotiz');
    if (doc.cotizacionArchivo) {
      pista.textContent = 'Esta remisión ya está ligada a ' +
        (doc.cb ? 'CB ' + doc.cb + (doc.version ? '.' + doc.version : '') : 'una cotización') +
        ' — "Sugerir desde la cotización" trae las cantidades ya multiplicadas por número de casas ' +
        'y descontando lo ya despachado. Pegar no puede hacer ninguna de las dos cosas.';
      pista.classList.remove('oculto');
    } else {
      pista.classList.add('oculto');
    }
    $('modalImportar').classList.remove('hidden');
    setTimeout(() => $('impTexto').focus(), 50);
  }

  function analizarPegado() {
    const det = impDetectar(impPartirCeldas($('impTexto').value));
    if (!det) {
      $('impDeteccion').textContent = '';
      $('impFilas').innerHTML = '';
      $('impResumen').textContent = '';
      $('impConfirmar').disabled = true;
      impFilasCache = [];
      return;
    }
    impFilasCache = det.datos.map(f => impResolverFila(f, det));
    $('impDeteccion').textContent = 'Detecté ' + det.datos.length + ' fila(s)' +
      (det.hayEncab ? ' (descarté el encabezado)' : '') +
      (det.colRef >= 0 ? ' · con código de referencia' : ' · sin código, reconociendo por descripción');
    renderImpFilas();
  }

  function renderImpFilas() {
    // Solo los productos remisionables, con el mismo texto "COD · Desc" que
    // el resto del módulo, para que el selector de corrección se lea igual
    // que el buscador de la tabla de ítems.
    const opciones = itemsProductos.map(p =>
      `<option value="${esc(p.cod)}">${esc(p.cod + SEP + p.texto)}</option>`).join('');

    $('impFilas').innerHTML = impFilasCache.map((f, i) => {
      const sinCant = f.cant === '' || num(f.cant) <= 0;
      const marca = f.idProducto
        ? (f.confianza === 'alta' ? '<span class="imp-ok">✓</span>' : '<span class="imp-duda">⚠</span>')
        : '<span class="imp-duda">⚠</span>';
      const celdaProd = sinCant
        ? `<span style="color:var(--cf-gray-text);">${f.cant === '' ? 'sin cantidad' : 'en cero'} — no se agrega</span>`
        : `${marca} <select data-i="${i}" class="imp-sel"><option value="">— elegir producto —</option>${opciones}</select>` +
          (f.nota ? `<div class="imp-nota">${esc(f.nota)}</div>` : '');
      return `<tr class="${sinCant ? 'imp-cero' : ''}">
        <td class="imp-crudo">${esc(f.crudo)}</td>
        <td>${celdaProd}</td>
        <td style="text-align:right;">${f.cant === '' ? '—' : fmtNum(f.cant, 2)}</td>
      </tr>`;
    }).join('');

    // El <select> se preselecciona por JS y no con `selected` en el HTML:
    // con ~66 opciones por fila, marcar el atributo obliga a reconstruir la
    // cadena completa por fila y se nota en listas largas.
    $('impFilas').querySelectorAll('.imp-sel').forEach(sel => {
      const f = impFilasCache[parseInt(sel.dataset.i)];
      if (f.idProducto) sel.value = f.idProducto;
      sel.addEventListener('change', () => {
        const fila = impFilasCache[parseInt(sel.dataset.i)];
        fila.idProducto = sel.value;
        fila.confianza = sel.value ? 'manual' : '';
        fila.nota = '';
        actualizarImpResumen();
      });
    });
    actualizarImpResumen();
  }

  function actualizarImpResumen() {
    let listas = 0, sinResolver = 0, ceros = 0, vacias = 0;
    impFilasCache.forEach(f => {
      if (f.cant === '') { vacias++; return; }
      if (num(f.cant) <= 0) { ceros++; return; }
      if (f.idProducto) listas++; else sinResolver++;
    });
    const partes = [listas + ' lista(s) para importar'];
    if (sinResolver) partes.push(sinResolver + ' sin reconocer (entran como línea libre)');
    if (ceros) partes.push(ceros + ' en cero');
    if (vacias) partes.push(vacias + ' sin cantidad');
    $('impResumen').textContent = partes.join(' · ');
    $('impResumen').className = listas ? 'div-ok' : 'div-mal';
    const total = listas + sinResolver;
    $('impConfirmar').disabled = total === 0;
    $('impConfirmar').textContent = total ? 'Importar ' + total + ' ítem(s)' : 'Importar';
  }

  onClick('btnImportar', abrirModalImportar);
  onClick('impCancelar', () => $('modalImportar').classList.add('hidden'));
  let tImp = null;
  const elImpTexto = $('impTexto');
  if (elImpTexto) elImpTexto.addEventListener('input', () => {
    clearTimeout(tImp);
    tImp = setTimeout(analizarPegado, 250);
  });

  onClick('impConfirmar', () => {
    const modo = (document.querySelector('input[name="impModo"]:checked') || {}).value || 'completar';
    // Solo entran las filas con cantidad real. Las de cero o vacías se
    // leyeron y se descartan a propósito (regla R1: vacío ≠ cero, y ninguno
    // de los dos es algo que se pueda despachar).
    const utiles = impFilasCache.filter(f => f.cant !== '' && num(f.cant) > 0);
    const nuevas = utiles.map(f => {
      const p = f.idProducto ? prodIdx[f.idProducto] : null;
      return p
        ? { idProducto: f.idProducto, _libre: false, descripcion: p.desc, unidad: p.und || '',
            cantidad: f.cant, pesoKg: '', cajaNum: '' }
        // Sin reconocer → línea libre con la descripción pegada, en vez de
        // perder el dato. Mismo criterio que ya usa "Sugerir desde la
        // cotización" con los códigos que no están en el catálogo.
        : { idProducto: '', _libre: true, descripcion: f.desc || f.crudo, unidad: 'Un',
            cantidad: f.cant, pesoKg: '', cajaNum: '' };
    });

    if (modo === 'reemplazar') {
      doc._detalle = nuevas;
    } else {
      // Completar sin pisar: si la línea ya existe, solo se llena la cantidad
      // cuando está vacía — igual que btnSugerir, para no borrar algo que
      // alguien ya digitó a mano.
      nuevas.forEach(n => {
        const ya = n.idProducto && doc._detalle.find(l => String(l.idProducto) === String(n.idProducto));
        if (ya) {
          if (ya.cantidad === '' || ya.cantidad == null) ya.cantidad = n.cantidad;
        } else {
          doc._detalle.push(n);
        }
      });
    }
    // Que el peso se proponga solo donde aplique, igual que al teclear.
    doc._detalle.forEach(autoPesoSiAplica);
    editandoDesc.clear();
    marcarSucio();
    renderLineas();
    $('modalImportar').classList.add('hidden');
    toast(`Importados ${nuevas.length} ítem(s). Revisa y guarda el borrador.`, 'success', 5000);
  });

  // ── Modal para dividir una línea entre varias cajas ──────────────────────
  // El dato que quien empaca SÍ conoce es la capacidad por caja (5.000
  // remaches por caja es una constante del empaque), no el número de partes
  // — así que la capacidad manda y el número de cajas se deduce. La última
  // fila nunca se digita: se calcula como el resto, de modo que la suma
  // siempre cuadre con la cantidad original sin que nadie reste a mano.
  const DIV_MAX_CAJAS = 20;
  let divIdx = null;          // índice en doc._detalle de la línea que se divide
  let divCantidades = [];     // una entrada por caja; la última se recalcula sola

  function divLinea() { return divIdx == null ? null : doc._detalle[divIdx]; }

  /** Deja el documento listo para partir `linea` en el servidor. `true` si se
   *  puede abrir el modal.
   *
   *  Dividir trabaja sobre la HOJA y la pantalla se queda con el detalle que el
   *  servidor devuelve. Así que nada puede quedar sin guardar: antes solo se
   *  guardaba si el documento era nuevo o la línea nunca se había guardado, y
   *  sobre una remisión ya guardada y vuelta a editar se perdían las otras
   *  cantidades, las líneas nuevas o quitadas y el orden de "Agrupar por caja"
   *  —reportado el 2-oct—. Donde el formulario no se guarda entero (ya no es
   *  borrador), no se parte con cambios pendientes: se pide guardarlos antes. */
  async function prepararDividir(linea) {
    if (!dirty && doc.docId && linea.item != null) return true;
    if (doc._puedeEditar === false) {
      toast('Hay cambios sin guardar en esta remisión. Guárdalos antes de dividir (Guardar cajas, ' +
            'Guardar cambios en ítems o Guardar transportador): dividir trabaja sobre lo guardado.', 'warning', 6000);
      return false;
    }
    return await guardar(true);
  }

  /** "Agrupar por caja" solo cambia el ORDEN, y el orden solo lo guarda
   *  "Guardar": donde ese botón no está, el reacomodo se perdería. */
  function puedeAgrupar() {
    return doc._puedeEditar !== false;
  }

  function abrirModalDividir(i) {
    const l = doc._detalle[i];
    if (!l) return;
    divIdx = i;
    const total = num(l.cantidad);
    if (!(total > 0)) { toast('Esta línea no tiene cantidad que repartir.', 'warning'); return; }

    $('divTitulo').textContent = 'Dividir ' + (l.descripcion || l.idProducto || 'ítem');
    $('divTotal').textContent = fmtNum(total, 2) + (l.unidad ? ' ' + l.unidad : '');
    const tienePeso = num(l.pesoKg) > 0;
    $('divTotalPesoWrap').classList.toggle('oculto', !tienePeso);
    if (tienePeso) $('divTotalPeso').textContent = fmtNum(l.pesoKg, 2) + ' kg';

    // Primera caja = la siguiente libre, para no pisar cajas que ya estén
    // usando otros ítems de la misma remisión. Editable por si sí van juntos.
    const usadas = doc._detalle.map(x => parseInt(x.cajaNum) || 0).filter(n => n > 0);
    $('divPrimeraCaja').value = usadas.length ? Math.max.apply(null, usadas) + 1 : 1;

    $('divPorCaja').value = '';
    $('divNumCajas').value = 2;
    generarDivPorNumCajas();      // arranca con algo válido ya confirmable
    $('modalDividir').classList.remove('hidden');
    setTimeout(() => $('divPorCaja').focus(), 50);
  }

  function cerrarModalDividir() {
    $('modalDividir').classList.add('hidden');
    divIdx = null; divCantidades = [];
  }

  /** Capacidad por caja → cuántas cajas hacen falta. Es la vía principal. */
  function generarDivPorCaja() {
    const l = divLinea(); if (!l) return;
    const total = num(l.cantidad), cap = num($('divPorCaja').value);
    if (!(cap > 0)) return;
    let n = Math.ceil(total / cap);
    if (n < 2) {
      $('divAviso').textContent = 'Con esa capacidad cabe todo en una sola caja — no hay nada que dividir.';
      $('divAviso').className = 'div-mal';
      $('divConfirmar').disabled = true;
      $('divFilas').innerHTML = '';
      return;
    }
    if (n > DIV_MAX_CAJAS) n = DIV_MAX_CAJAS;
    divCantidades = [];
    for (let k = 0; k < n - 1; k++) divCantidades.push(cap);
    divCantidades.push(0);       // la última la calcula renderDivFilas()
    $('divNumCajas').value = n;
    renderDivFilas();
  }

  /** N cajas iguales — alternativa para cuando no hay una capacidad fija. */
  function generarDivPorNumCajas() {
    const l = divLinea(); if (!l) return;
    const total = num(l.cantidad);
    let n = parseInt($('divNumCajas').value) || 0;
    if (n < 2) n = 2;
    if (n > DIV_MAX_CAJAS) n = DIV_MAX_CAJAS;
    $('divNumCajas').value = n;
    // Con cantidades enteras (tornillos, remaches) se reparte en enteros y el
    // sobrante cae en la última — repartir 4.687,5 remaches no significa nada.
    const base = Number.isInteger(total)
      ? Math.floor(total / n)
      : Math.floor((total / n) * 100) / 100;
    divCantidades = [];
    for (let k = 0; k < n - 1; k++) divCantidades.push(base);
    divCantidades.push(0);
    renderDivFilas();
  }

  /** Peso de cada parte, proporcional a su cantidad. El de la última sale por
   *  resta (no proporcional) para que la suma dé exactamente el peso original
   *  y el total de la remisión no se mueva por redondeos. */
  function divPesos(total, totalPeso) {
    if (!(totalPeso > 0)) return divCantidades.map(() => null);
    const out = []; let acum = 0;
    divCantidades.forEach((c, k) => {
      if (k < divCantidades.length - 1) {
        const p = Math.round(totalPeso * (num(c) / total) * 1000) / 1000;
        out.push(p); acum += p;
      } else {
        out.push(Math.round((totalPeso - acum) * 1000) / 1000);
      }
    });
    return out;
  }

  function renderDivFilas() {
    const l = divLinea(); if (!l) return;
    const total = num(l.cantidad), totalPeso = num(l.pesoKg);
    const primera = parseInt($('divPrimeraCaja').value) || 1;
    const n = divCantidades.length;

    // La última siempre es el resto: así la suma cuadra por construcción.
    const sumaOtras = divCantidades.slice(0, n - 1).reduce((s, c) => s + num(c), 0);
    divCantidades[n - 1] = Math.round((total - sumaOtras) * 100) / 100;

    const pesos = divPesos(total, totalPeso);
    $('divFilas').innerHTML = divCantidades.map((c, k) => {
      const ultima = k === n - 1;
      const peso = pesos[k];
      return `<tr>
        <td style="font-weight:700;">Caja ${primera + k}</td>
        <td>${ultima
          ? `<span class="div-auto">${fmtNum(c, 2)}</span><span class="div-auto-lbl">el resto</span>`
          : `<input type="number" class="div-cant" data-k="${k}" min="0" step="0.01" value="${esc(c)}">`}</td>
        <td style="text-align:right;color:var(--cf-gray-text);">${peso == null ? '—' : fmtNum(peso, 2)}</td>
      </tr>`;
    }).join('');

    $('divFilas').querySelectorAll('.div-cant').forEach(inp => {
      inp.addEventListener('input', () => {
        divCantidades[parseInt(inp.dataset.k)] = inp.value === '' ? 0 : num(inp.value);
        // Solo se repinta la última fila y el aviso: repintar todo le quitaría
        // el foco al campo que se está digitando (mismo criterio que la tabla
        // de ítems, ver refrescarFilaVisual).
        actualizarDivResto();
      });
    });
    actualizarDivResto();
  }

  /** Recalcula la última fila (el resto) y el estado del botón, sin repintar
   *  los campos editables — para no perder el foco mientras se teclea. */
  function actualizarDivResto() {
    const l = divLinea(); if (!l) return;
    const total = num(l.cantidad), totalPeso = num(l.pesoKg);
    const n = divCantidades.length;
    const sumaOtras = divCantidades.slice(0, n - 1).reduce((s, c) => s + num(c), 0);
    const resto = Math.round((total - sumaOtras) * 100) / 100;
    divCantidades[n - 1] = resto;

    const filas = $('divFilas').querySelectorAll('tr');
    const ultimaFila = filas[n - 1];
    if (ultimaFila) {
      const auto = ultimaFila.querySelector('.div-auto');
      if (auto) auto.textContent = fmtNum(resto, 2);
      const pesos = divPesos(total, totalPeso);
      const celdaPeso = ultimaFila.children[2];
      if (celdaPeso) celdaPeso.textContent = pesos[n - 1] == null ? '—' : fmtNum(pesos[n - 1], 2);
    }

    const aviso = $('divAviso'), btn = $('divConfirmar');
    if (resto > 0) {
      aviso.textContent = `✓ Las ${n} cajas suman ${fmtNum(total, 2)} ${l.unidad || ''}`.trim();
      aviso.className = 'div-ok';
      btn.disabled = false;
      btn.textContent = `Dividir en ${n} cajas`;
    } else {
      const exceso = fmtNum(Math.abs(resto), 2);
      aviso.textContent = resto === 0
        ? 'Las cajas de arriba ya cubren todo — a la última no le queda nada. Baja alguna cantidad.'
        : `Te pasaste por ${exceso} ${l.unidad || ''}`.trim();
      aviso.className = 'div-mal';
      btn.disabled = true;
      btn.textContent = 'Dividir';
    }
  }

  onClick('divCancelar', cerrarModalDividir);
  // Cada generador limpia el otro campo: son dos formas de llegar al mismo
  // reparto y dejar los dos con valor hace creer que ambos aplican a la vez.
  const elPorCaja = $('divPorCaja'), elNumCajas = $('divNumCajas'), elPrimera = $('divPrimeraCaja');
  if (elPorCaja) elPorCaja.addEventListener('input', () => { elNumCajas.value = ''; generarDivPorCaja(); });
  if (elNumCajas) elNumCajas.addEventListener('input', () => { elPorCaja.value = ''; generarDivPorNumCajas(); });
  if (elPrimera) elPrimera.addEventListener('input', renderDivFilas);

  onClick('divConfirmar', async () => {
    const l = divLinea(); if (!l) return;
    const total = num(l.cantidad), totalPeso = num(l.pesoKg);
    const primera = parseInt($('divPrimeraCaja').value) || 1;
    const pesos = divPesos(total, totalPeso);
    const partes = divCantidades.map((c, k) => {
      const p = { cajaNum: primera + k, cantidad: num(c) };
      if (pesos[k] != null) p.pesoKg = pesos[k];
      return p;
    });
    const btn = $('divConfirmar');
    btn.disabled = true; btn.textContent = 'Dividiendo…';
    try {
      const res = await apiRemItemDividir(token, doc.docId, l.item, partes);
      doc._detalle = res.detalle;
      doc.nCajas = res.nCajas;
      doc.pesoTotalKg = res.pesoTotalKg;
      if (res.cajasRotuladas !== undefined) doc.cajasRotuladas = res.cajasRotuladas;
      editandoDesc.clear();
      dirty = false;
      cerrarModalDividir();
      renderLineas();
      toast(`Línea dividida en ${partes.length} cajas.`, 'success');
    } catch (e) {
      manejarError(e, 'dividir');
      btn.disabled = false; btn.textContent = 'Dividir';
    }
  });

  function renderLineas() {
    const tb = $('bodyLineas');
    if (!doc._detalle.length) {
      tb.innerHTML = '<tr><td colspan="7" class="empty" style="padding:20px;">Sin ítems. Agrega uno abajo.</td></tr>';
      actualizarTotales();
      return;
    }
    // Si el resto del formulario ya es editable, Caja/Cantidad/Peso se
    // comportan como cualquier otro campo (el disable general de
    // pintarEditor no los toca, así que aquí quedan habilitados). Si NO lo
    // es, solo se salvan con su propio permiso — nunca al revés. Cantidad y
    // peso SÍ exigen motivo al guardar (ver btnGuardarAjusteItems) porque,
    // a diferencia de la caja, cambian lo que se factura.
    const limitadosDeshabilitados = doc._puedeEditar === false && !puedeEditarPostBloqueo();
    // Dividir necesita que la línea exista en la hoja (el backend trabaja sobre
    // su número de ítem), pero eso NO es razón para esconder el botón mientras
    // el borrador está sin guardar: al tocarlo se guarda primero
    // (ver `abrirModalDividir`).
    //
    // Antes el botón exigía `doc.docId` —por `puedeEditarPostBloqueo`— y además
    // `l.item != null`. Sobre una remisión recién creada eso no se cumplía
    // nunca, ni después de guardar, porque el cliente no recibía los ítems
    // asignados. Lo único que lo destrababa era salir a la lista y volver a
    // abrir el documento.
    //
    // `!doc.docId` cubre el documento nuevo, que por definición es un borrador
    // editable: `nuevaRemision()` lo crea con estado BORRADOR. No se toca
    // `puedeEditarPostBloqueo()`, que es el espejo exacto de `_remVetoDespacho`
    // y no debe divergir.
    const puedeDividirItems = puedeEditarPostBloqueo() || !doc.docId;
    tb.innerHTML = doc._detalle.map((l, i) => {
      // Una línea es LIBRE si se creó como tal (_libre === true), o si viene del
      // backend (_libre undefined) sin producto pero con descripción.
      // El caso `_libre === false` es explícito y NUNCA se infiere: si no, al
      // rechazar un producto inválido la línea se convertía en libre porque
      // conservaba la descripción del producto anterior.
      const libre = (l._libre === true) ||
                    (l._libre === undefined && !l.idProducto && !!l.descripcion);
      const p = l.idProducto ? prodIdx[l.idProducto] : null;
      const kitSinPeso = p && p.tipo === 'KIT' && !(num(l.pesoKg) > 0);
      // Buscador (no <select>): se escribe parte del código o de la descripción
      // y el navegador filtra. Con 66 productos y una tabla con scroll, un
      // desplegable nativo es incómodo y se recorta.
      // Para un ítem del catálogo, por defecto solo se ve el buscador — el
      // seleccionable. La descripción (lo que sale impreso) aparece debajo
      // como texto, con un lápiz que la abre para editar TEMPORALMENTE: al
      // confirmar (✓) vuelve a ser solo texto. Así "KIT ESTRUCTURAL" se puede
      // volver "KIT ESTRUCTURAL CASA 244-245-246" sin ensuciar la fila con un
      // segundo campo siempre abierto, y sin perder el vínculo con EST-001
      // (y su tipo_item = KIT, que es lo que exige el peso).
      let prodCell;
      if (libre) {
        prodCell = `<input type="text" data-f="descripcion" data-i="${i}" value="${esc(l.descripcion)}" placeholder="Descripción del ítem">`;
      } else {
        const buscador = `<input type="text" data-f="idProducto" data-i="${i}" list="listaProductos" autocomplete="off"
                  value="${esc(textoDe(itemsProductos, l.idProducto))}" placeholder="Código o nombre…">`;
        const descLinea = editandoDesc.has(i)
          ? `<div style="display:flex;gap:4px;margin-top:4px;">
               <input type="text" data-f="descripcion" data-i="${i}" value="${esc(l.descripcion)}"
                      placeholder="Descripción" style="flex:1;font-size:0.76rem;">
               <button type="button" class="btn-icon btn-desc-ok" data-i="${i}" title="Listo">✓</button>
             </div>`
          : `<div style="display:flex;align-items:center;gap:4px;margin-top:3px;">
               <span style="flex:1;font-size:0.72rem;color:var(--cf-gray-text);font-style:italic;
                            overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(l.descripcion)}</span>
               <button type="button" class="btn-icon btn-desc-edit" data-i="${i}" title="Editar descripción">✎</button>
             </div>`;
        prodCell = buscador + descLinea;
      }
      const sug = filaSugHtml(l, i);
      return `<tr class="${libre ? 'lin-libre' : ''}">
        <td>
          <input type="number" class="orden-input" data-i="${i}" min="1" max="${doc._detalle.length}"
                 value="${i + 1}" title="Cambia el número para mover el ítem a esa posición">
        </td>
        <td>${prodCell}</td>
        <td><input type="text" data-f="unidad" data-i="${i}" value="${esc(l.unidad)}"></td>
        <td><input type="number" step="0.01" min="0" data-f="cantidad" data-i="${i}" value="${esc(l.cantidad)}" ${limitadosDeshabilitados ? 'disabled' : ''}>
            <div class="cant-total" data-tot="${i}" title="Suma de este ítem en toda la remisión"></div></td>
        <td><input type="number" step="0.01" min="0" data-f="pesoKg" data-i="${i}" value="${esc(l.pesoKg)}"
                   class="${kitSinPeso ? 'peso-req' : ''}"
                   title="${kitSinPeso ? 'Obligatorio: es el dato que se factura' : ''}" ${limitadosDeshabilitados ? 'disabled' : ''}>${sug}</td>
        <td><input type="number" step="1" min="1" data-f="cajaNum" data-i="${i}" value="${esc(l.cajaNum)}" ${limitadosDeshabilitados ? 'disabled' : ''}></td>
        <td style="white-space:nowrap;">
          ${puedeDividirItems ? `<button type="button" class="btn-icon btn-dividir" data-i="${i}" title="Dividir en varias cajas (ej. no cabe todo por peso)" style="color:#1D4ED8;">⊞</button>` : ''}
          <button class="btn-icon btn-del" data-i="${i}" title="Quitar" style="color:#DC2626;">✕</button>
        </td>
      </tr>`;
    }).join('');

    // .orden-input queda afuera: no es un campo del documento (data-f), es la
    // posición en la tabla — lo maneja reordenarLinea(), no onCambioLinea.
    tb.querySelectorAll('input:not(.orden-input),select').forEach(el => {
      el.addEventListener('change', onCambioLinea);
      if (el.tagName === 'INPUT') el.addEventListener('input', onCambioLineaSuave);
    });
    tb.querySelectorAll('.btn-del').forEach(b => {
      b.onclick = async () => {
        const i = parseInt(b.dataset.i);
        const l = doc._detalle[i];
        // Una línea vacía (precargada y sin tocar, o recién agregada) se
        // quita sin preguntar — no hay nada que perder. Con datos, sí.
        const tieneDatos = l && (num(l.cantidad) > 0 || num(l.pesoKg) > 0 || (l.descripcion && !l._precargado));
        if (tieneDatos && !await confirmar({
          titulo: 'Quitar ítem', mensaje: `¿Quitar "${l.descripcion || l.idProducto || 'este ítem'}" de la remisión?`,
          btnOk: 'Quitar', peligro: true,
        })) return;
        doc._detalle.splice(i, 1);
        editandoDesc.clear();
        marcarSucio();
        renderLineas();
      };
    });
    tb.querySelectorAll('.btn-dividir').forEach(b => {
      b.onclick = async () => {
        const i = parseInt(b.dataset.i);
        // GUARDAR PRIMERO SI HACE FALTA. `remItemDividir` trabaja sobre la hoja:
        // necesita el docId del documento y el número de ítem de la línea, y una
        // recién tecleada no tiene ninguno de los dos.
        //
        // Es el mismo patrón que ya usan Enviar y Conciliar —`if (!await
        // guardar(true)) return;`— en vez de repartir la lógica de partir entre
        // el navegador y el backend, que es como dos reglas iguales empiezan a
        // divergir (R2-15, R5-04).
        //
        // `guardar(true)` es silencioso pero NO calla sus errores: si falta el
        // cliente o el destinatario, sale su propio aviso y esto se detiene sin
        // abrir un modal que no iba a poder guardar nada.
        //
        // SE GUARDA LA LÍNEA, NO SU ÍNDICE. `guardar()` arranca con
        // `quitarPrecargadasVacias()`, que REASIGNA `doc._detalle` con un
        // filtro: los 8 típicos que `nuevaRemision()` prellena y que sigan sin
        // cantidad desaparecen, y todo lo que venía después se corre. Con el
        // índice capturado antes, `abrirModalDividir(i)` caía en `undefined` y
        // su `if (!l) return` no abría nada NI DECÍA NADA — el mismo síntoma
        // que este arreglo vino a quitar, pero solo cuando la línea que se
        // parte no era la primera.
        //
        // `filter` conserva las referencias, así que la línea se vuelve a
        // ubicar por identidad.
        //
        // Y GUARDAR SI HAY CUALQUIER CAMBIO, no solo si la línea es nueva: ver
        // `prepararDividir`.
        const linea = doc._detalle[i];
        if (!linea) return;
        if (!await prepararDividir(linea)) return;
        const j = doc._detalle.indexOf(linea);
        if (j < 0) return;   // la quitó el guardado: no hay nada que partir
        abrirModalDividir(j);
      };
    });
    // Reordenar escribiendo el número destino, en vez de flechas: con listas
    // largas, mover un ítem del final al principio a golpe de clic era muy
    // engorroso. Se confirma con Enter o al salir del campo (evento 'change'),
    // no en cada tecla, para no reordenar a medio escribir un número de 2 cifras.
    tb.querySelectorAll('.orden-input').forEach(inp => {
      inp.addEventListener('change', () => reordenarLinea(parseInt(inp.dataset.i), inp.value));
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); });
    });
    tb.querySelectorAll('.btn-desc-edit').forEach(b => {
      b.onclick = () => {
        editandoDesc.add(parseInt(b.dataset.i));
        renderLineas();
        // El foco se pone a mano tras redibujar: el atributo autofocus no se
        // respeta de forma confiable al insertar HTML dinámicamente.
        const inp = tb.querySelector(`input[data-f="descripcion"][data-i="${b.dataset.i}"]`);
        if (inp) { inp.focus(); inp.select(); }
      };
    });
    tb.querySelectorAll('.btn-desc-ok').forEach(b => {
      b.onclick = () => { editandoDesc.delete(parseInt(b.dataset.i)); renderLineas(); };
    });
    tb.querySelectorAll('.sug-chip').forEach(c => {
      c.onclick = () => aceptarSugerido(parseInt(c.dataset.sug));
    });
    actualizarTotales();
  }

  /**
   * Propone el peso de una línea como cantidad × peso unitario de planta
   * (columna `pesoUnitarioKg` del catálogo, ver remCargarPesosUnitarios en
   * Remisiones.gs). Solo actúa si nadie ha puesto ya un peso real:
   *   - pesoFuente vacío  → primera vez que hay cantidad, se propone
   *   - pesoFuente CALCULADO_UNITARIO → ya era una propuesta; si la cantidad
   *     cambió, se recalcula
   *   - cualquier otro valor (MANUAL, SUGERIDO_ACEPTADO) → el usuario ya puso
   *     un peso con criterio propio (tecleado o de una pesada real); no se
   *     pisa. Basta con tocar el campo de peso una vez para que quede así.
   * Devuelve true si cambió algo (para saber si hay que refrescar el input).
   */
  function autoPesoSiAplica(l) {
    if (l.pesoFuente && l.pesoFuente !== 'CALCULADO_UNITARIO') return false;
    const p = l.idProducto ? prodIdx[l.idProducto] : null;
    if (!p || !(p.pesoUnitarioKg > 0)) return false;
    // El kit estructural (y cualquier ítem a medida) no tiene un peso fijo
    // por unidad — varía según el proyecto (una casa de 200 m² no pesa lo
    // mismo que una de 80). "cantidad × peso unitario" solo tiene sentido
    // para ítems de catálogo fijo (tornillos, anclajes, conectores). Si de
    // todos modos quedó un pesoUnitarioKg cargado para un EST- por error de
    // captura, esta línea evita que se proponga solo — el peso del kit sale
    // de "Sugerir desde la cotización" o se digita a mano, nunca de aquí.
    if (p.tipo === 'KIT' || p.tipo === 'A_MEDIDA') return false;
    const cant = num(l.cantidad);
    if (!(cant > 0)) {
      // Cantidad borrada: si el peso mostrado era una propuesta, se borra con
      // ella; si era manual, se deja intacto (ya se filtró arriba).
      if (l.pesoFuente === 'CALCULADO_UNITARIO') { l.pesoKg = ''; l.pesoFuente = ''; return true; }
      return false;
    }
    const nuevo = Math.round(cant * p.pesoUnitarioKg * 1000) / 1000;
    if (String(nuevo) === String(l.pesoKg)) return false;
    l.pesoKg = nuevo;
    l.pesoFuente = 'CALCULADO_UNITARIO';
    return true;
  }

  function onCambioLinea(e) {
    const i = parseInt(e.target.dataset.i), f = e.target.dataset.f;
    const l = doc._detalle[i]; if (!l) return;
    // Una línea precargada deja de ser "descartable en silencio" en cuanto
    // alguien la toca: si la tocó, la intención de usarla es explícita, y un
    // valor vacío después de eso debe volver a ser el error normal.
    if (l._precargado) delete l._precargado;

    if (f === 'idProducto') {
      // El campo trae "COD · Descripción" o lo que el usuario haya tecleado.
      const cod = codDe(e.target.value);
      const p = prodIdx[cod];
      if (!cod) { l.idProducto = ''; renderLineas(); return; }
      if (!p) {
        // No se acepta un código inexistente: el backend lo rechazaría al
        // guardar y el usuario no sabría por qué.
        toast(`No encontré el producto "${cod}". Elígelo de la lista.`, 'warning', 4500);
        l.idProducto = '';
        l.descripcion = '';   // no dejar la descripción del producto anterior
        renderLineas();
        return;
      }
      l.idProducto = cod;
      l.unidad = p.und || '';
      l.descripcion = p.desc || '';
      // Si la línea ya traía cantidad (p.ej. viene de "sugerir" o de los
      // ítems típicos) y el producto elegido tiene peso unitario, se propone
      // de una vez — no hay que esperar a retocar la cantidad.
      autoPesoSiAplica(l);
      renderLineas();
      // Elegir el producto reconstruye toda la fila (cambia descripción y
      // unidad), así que el foco se pierde igual que con cualquier re-render
      // completo. Se manda a mano al siguiente campo lógico (Cantidad) para
      // no dejar la captura colgada ahí.
      const cantInp = $('bodyLineas').querySelector(`input[data-f="cantidad"][data-i="${i}"]`);
      if (cantInp) cantInp.focus();
      avisarAcompanamiento(p);
      return;
    }

    l[f] = e.target.value;
    if (f === 'pesoKg') l.pesoFuente = 'MANUAL';
    if (f === 'cantidad') autoPesoSiAplica(l);
    // Solo idProducto necesita reconstruir la fila entera (cambia descripción,
    // unidad y buscador). Los demás campos solo afectan indicadores derivados
    // (peso obligatorio, desviación) y el total — un renderLineas() completo
    // aquí destruiría el input que el navegador está a punto de enfocar al
    // salir del campo con Tab, y el foco se perdía en toda la tabla.
    refrescarFilaVisual(i);
    actualizarTotales();
  }

  /** Actualiza totales sin re-render, para no perder el foco al teclear.
   *  Se excluye idProducto: ese se resuelve solo al confirmar (change), porque
   *  a medio escribir el texto todavía no corresponde a ningún código. */
  function onCambioLineaSuave(e) {
    const i = parseInt(e.target.dataset.i), f = e.target.dataset.f;
    if (f === 'idProducto') return;
    const l = doc._detalle[i];
    if (!l) return;
    if (l._precargado) delete l._precargado;
    l[f] = e.target.value;
    if (f === 'pesoKg') l.pesoFuente = 'MANUAL';
    if (f === 'cantidad') autoPesoSiAplica(l);
    // Se refleja en vivo mientras se teclea, sin renderLineas() completo (eso
    // le quitaría el foco al campo que se está editando) — mismo criterio que
    // ya usa actualizarTotales().
    refrescarFilaVisual(i);
    actualizarTotales();
  }

  /** Regla de acompañamiento: hay ítems que no pueden salir solos.
   *  Ej. la punta REX debe ir siempre que se envíen tornillos REX. */
  function avisarAcompanamiento(p) {
    if (!p.acompana) return;
    const req = prodIdx[p.acompana];
    if (!req) return;
    const ya = doc._detalle.some(l => String(l.idProducto) === String(p.acompana));
    if (ya) return;
    toast(`${p.desc} normalmente va con ${req.desc}. Considera agregarlo.`, 'warning', 6000);
  }

  /** El mismo ítem partido en varias líneas (una por caja): cuánto suma en toda
   *  la remisión. Devuelve una entrada por línea: { total, lineas }, o null si
   *  el ítem no está repartido. Un ítem es el mismo si coinciden el producto (o
   *  la descripción, en una línea libre) y la unidad: 5 m no se suman con 5 un.
   *  Solo cuentan las líneas con cantidad, pero la que aún está vacía también
   *  recibe el total: es la que se está por llenar. */
  function totalesPorItem(detalle) {
    const clave = l => {
      const que = l.idProducto ? 'P|' + String(l.idProducto).trim()
        : (normTxt(l.descripcion) ? 'L|' + normTxt(l.descripcion) : '');
      return que && que + '|' + normTxt(l.unidad);
    };
    const suma = new Map();
    detalle.forEach(l => {
      const k = clave(l), c = num(l.cantidad);
      if (!k || !(c > 0)) return;
      const s = suma.get(k) || { total: 0, lineas: 0 };
      s.total += c; s.lineas++;
      suma.set(k, s);
    });
    return detalle.map(l => {
      const s = suma.get(clave(l));
      return s && s.lineas > 1 ? s : null;
    });
  }

  /** Pinta esos totales bajo cada cantidad, sin rehacer la fila (el foco). */
  function pintarTotalesPorItem() {
    const tot = totalesPorItem(doc._detalle);
    $('bodyLineas').querySelectorAll('[data-tot]').forEach(el => {
      const t = tot[parseInt(el.dataset.tot)];
      el.textContent = t ? 'Total ' + fmtNum(t.total) + ' en ' + t.lineas + ' líneas' : '';
    });
  }

  function actualizarTotales() {
    pintarTotalesPorItem();
    let peso = 0, faltan = 0;
    doc._detalle.forEach(l => {
      peso += num(l.pesoKg);
      const p = l.idProducto ? prodIdx[l.idProducto] : null;
      if (p && p.tipo === 'KIT' && !(num(l.pesoKg) > 0)) faltan++;
    });
    // En el total sí se muestra 0: un guión ahí se lee como "sin dato".
    $('edPesoTotal').textContent = peso ? fmtNum(peso) : '0';
    const av = $('edPesoAviso');
    if (faltan) {
      av.textContent = `Falta el peso en kg de ${faltan} línea(s) de kit estructural. ` +
                       'Es el dato que se factura, así que no se puede guardar sin él.';
      av.classList.remove('oculto');
    } else { av.classList.add('oculto'); }
    renderCajasResumen();
  }

  function renderCajasResumen() {
    const cont = $('cajasResumen');
    const porCaja = {};
    doc._detalle.forEach(l => {
      const c = parseInt(l.cajaNum);
      if (c > 0) { porCaja[c] = porCaja[c] || { n: 0, peso: 0 }; porCaja[c].n++; porCaja[c].peso += num(l.pesoKg); }
    });
    const nums = Object.keys(porCaja).map(Number).sort((a, b) => a - b);
    const sinAsignar = doc._detalle.filter(l => !(parseInt(l.cajaNum) > 0)).length;
    if (!nums.length) {
      cont.innerHTML = `<span style="font-size:0.82rem;color:var(--cf-gray-text);">Ningún ítem asignado a caja${sinAsignar ? ' (' + sinAsignar + ' sin asignar)' : ''}.</span>`;
      return;
    }
    // Botones de LOTE, antes de las cajas una por una: con siete cajas, sacar
    // las etiquetas de a una eran siete descargas y siete hojas. Acá salen en un
    // solo PDF y, con 2 o 3 por hoja, en dos o tres hojas en total. Los botones
    // por caja se quedan para cuando hay que reimprimir una sola.
    // Rótulos (PLAN_DESPACHO.md): se pegan al separar, antes de conciliar. El
    // número de una caja rotulada ya está escrito en el cartón.
    const rotuladas = new Set(String(doc.cajasRotuladas || '').match(/\d+/g) || []);
    const conRotulo = n => rotuladas.has(String(n));
    const faltanRotulo = nums.filter(n => !conRotulo(n)).length;
    const huecos = [];
    for (let n = 1; n <= nums.length; n++) if (!porCaja[n]) huecos.push(n);
    const pasar = nums.filter(n => n > nums.length);
    const avisoHuecos = huecos.length ? `
      <div style="flex-basis:100%;border:1px solid #DC2626;border-radius:8px;padding:8px 10px;
                  font-size:0.78rem;color:#B91C1C;background:#FEF2F2;">
        <strong>Falta${huecos.length > 1 ? 'n las cajas' : ' la caja'} ${huecos.join(', ')}.</strong>
        Para conciliar, las cajas van de 1 a ${nums.length} sin saltos: pasa
        ${pasar.map((n, i) => 'la ' + n + ' a la ' + huecos[i]).join(', ')}
        y reimprime ${huecos.length > 1 ? 'esos rótulos' : 'ese rótulo'}.
      </div>` : '';
    const barraRotulos = doc.docId ? `
      <div style="flex-basis:100%;display:flex;gap:8px;align-items:center;flex-wrap:wrap;
                  padding:8px 10px;margin-bottom:4px;border:1px solid var(--cf-gray-mid);
                  border-radius:8px;background:var(--cf-gray-soft,#F8FAFC);">
        <strong style="font-size:0.8rem;" title="La etiqueta que se pega al separar: número de caja, proyecto y destinatario. El número de remisión se pega después, con el sticker de la SATO.">Rótulos:</strong>
        <button class="btn btn-primary btn-sm" id="btnRotulosFaltan" style="font-size:0.74rem;" ${faltanRotulo ? '' : 'disabled'}>
          ${faltanRotulo ? 'Imprimir los que faltan (' + faltanRotulo + ')' : 'Todas tienen rótulo'}</button>
        <button class="btn btn-ghost btn-sm" id="btnRotulosTodos" style="font-size:0.74rem;">Todos otra vez</button>
        <label style="display:flex;align-items:center;gap:4px;font-size:0.72rem;color:var(--cf-gray-text);">
          <select id="selRotulosPorHoja" style="padding:2px 4px;border:1px solid var(--cf-gray-mid);border-radius:4px;">
            <option value="1">1</option><option value="2">2</option><option value="3" selected>3</option>
          </select>
          por hoja
        </label>
      </div>` : '';
    const lote = doc.docId && nums.length > 1 ? `
      <div style="flex-basis:100%;display:flex;gap:8px;align-items:center;flex-wrap:wrap;
                  padding:8px 10px;margin-bottom:4px;border:1px solid var(--cf-gray-mid);
                  border-radius:8px;background:var(--cf-gray-soft,#F8FAFC);">
        <strong style="font-size:0.8rem;">Las ${nums.length} cajas de una vez:</strong>
        <button class="btn btn-primary btn-sm" id="btnTodasEtiquetas" style="font-size:0.74rem;">
          Todas las etiquetas</button>
        <label style="display:flex;align-items:center;gap:4px;font-size:0.72rem;color:var(--cf-gray-text);"
               title="Cuántas etiquetas caben en cada hoja. A 2 o 3 por hoja el texto se achica, pero el número de caja y el consecutivo siguen legibles de lejos.">
          <select id="selEtiquetasPorHoja" style="padding:2px 4px;border:1px solid var(--cf-gray-mid);border-radius:4px;">
            <option value="1">1</option>
            <option value="2" selected>2</option>
            <option value="3">3</option>
          </select>
          por hoja
        </label>
        <button class="btn btn-ghost btn-sm" id="btnTodosManifiestos" style="font-size:0.74rem;">
          Todos los manifiestos</button>
      </div>` : '';
    cont.innerHTML = avisoHuecos + barraRotulos + lote + nums.map(n =>
      `<div style="border:1px solid var(--cf-gray-mid);border-radius:8px;padding:8px 12px;font-size:0.8rem;">
        <strong>Caja ${n}</strong>
        ${doc.docId ? (conRotulo(n)
          ? '<span style="font-size:0.68rem;color:#15803D;margin-left:4px;">✓ rótulo</span>'
          : '<span style="font-size:0.68rem;color:#B45309;margin-left:4px;">sin rótulo</span>') : ''}
        <div style="color:var(--cf-gray-text);">${porCaja[n].n} ítem(s) · ${fmtNum(porCaja[n].peso)} kg</div>
        ${doc.docId ? `<div style="display:flex;gap:4px;margin-top:6px;align-items:center;flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm btn-caja-pdf" data-caja="${n}" data-tipo="rotulo" style="font-size:0.7rem;padding:3px 8px;">Rótulo</button>
          <button class="btn btn-ghost btn-sm btn-caja-pdf" data-caja="${n}" data-tipo="etiqueta" style="font-size:0.7rem;padding:3px 8px;">Etiqueta</button>
          <button class="btn btn-ghost btn-sm btn-caja-pdf" data-caja="${n}" data-tipo="manifiesto" style="font-size:0.7rem;padding:3px 8px;">Manifiesto</button>
          <label style="display:flex;align-items:center;gap:4px;font-size:0.68rem;color:var(--cf-gray-text);margin-left:2px;"
                 title="Si el contenido de esta caja no cabe en un solo bulto físico, imprime una etiqueta por bulto (Paquete 1 de N, 2 de N…)">
            en
            <input type="number" class="caja-paquetes" data-caja="${n}" min="1" max="20" value="1"
                   style="width:38px;padding:2px 4px;border:1px solid var(--cf-gray-mid);border-radius:4px;text-align:center;">
            paquete(s)
          </label>
        </div>` : ''}
      </div>`).join('') +
      (sinAsignar ? `<div style="border:1px dashed #DC2626;border-radius:8px;padding:8px 12px;font-size:0.8rem;color:#B91C1C;">
        <strong>${sinAsignar} sin asignar</strong></div>` : '');
    cont.querySelectorAll('.btn-caja-pdf').forEach(b => {
      b.onclick = () => {
        const n = parseInt(b.dataset.caja);
        // Los paquetes solo aplican a la etiqueta: el manifiesto describe el
        // contenido de la caja una sola vez, sin importar en cuántos bultos
        // físicos haya tocado repartirla.
        const paqInput = cont.querySelector(`.caja-paquetes[data-caja="${n}"]`);
        const paquetes = b.dataset.tipo === 'etiqueta' ? (parseInt(paqInput && paqInput.value) || 1) : 1;
        imprimir(b.dataset.tipo, n, paquetes);
      };
    });
    const btnEtiq = $('btnTodasEtiquetas');
    if (btnEtiq) btnEtiq.onclick = () => {
      const porHoja = parseInt(($('selEtiquetasPorHoja') || {}).value) || 1;
      imprimir('etiquetas', null, 1, porHoja);
    };
    const btnMan = $('btnTodosManifiestos');
    if (btnMan) btnMan.onclick = () => imprimir('manifiestos');
    const porHojaRot = () => parseInt(($('selRotulosPorHoja') || {}).value) || 3;
    const btnRotF = $('btnRotulosFaltan');
    if (btnRotF) btnRotF.onclick = () => imprimir('rotulos', null, 1, porHojaRot(), true);
    const btnRotT = $('btnRotulosTodos');
    if (btnRotT) btnRotT.onclick = () => imprimir('rotulos', null, 1, porHojaRot(), false);
  }

  /** Las cajas con rótulo, como las devolvió el servidor ("1 2 5"). */
  function tomarRotuladas(res) {
    if (res && res.cajasRotuladas !== undefined) {
      doc.cajasRotuladas = res.cajasRotuladas;
      renderCajasResumen();
    }
  }

  // El PDF de la remisión imprime el detalle en el mismo orden en que quedó
  // guardado (RemisionDetalle.item) — no lee la asignación de cajas para
  // reordenar por su cuenta. Este botón hace ese reacomodo una sola vez, en
  // vez de mover línea por línea con el campo "#": junta todos los ítems de
  // la caja 1, luego los de la 2, etc., y deja los sin asignar al final
  // (donde ya se destacan en rojo en el resumen de cajas). Sigue haciendo
  // falta "Guardar" después para que el PDF salga en este orden — reordenar
  // no escribe la hoja por sí solo.
  onClick('btnAgruparCajas', () => {
    if (!puedeAgrupar()) return;
    const conCaja = doc._detalle.filter(l => parseInt(l.cajaNum) > 0);
    const sinCaja = doc._detalle.filter(l => !(parseInt(l.cajaNum) > 0));
    if (!conCaja.length) { toast('Ningún ítem tiene caja asignada todavía.', 'info'); return; }
    // Array.prototype.sort es estable (ES2019+): dentro de la misma caja
    // conserva el orden en que se capturaron los ítems.
    conCaja.sort((a, b) => parseInt(a.cajaNum) - parseInt(b.cajaNum));
    doc._detalle = conCaja.concat(sinCaja);
    editandoDesc.clear();
    marcarSucio();
    renderLineas();
    toast('Ítems reordenados por caja. Guarda para que el PDF salga en este orden.', 'success', 4500);
  });

  /** Cambia el orden de dos líneas contiguas. El número de ítem que se guarda
   *  al final (item = i+1) sale de la posición en el arreglo, así que mover
   *  aquí es lo único que hace falta para que la remisión salga renumerada. */
  /** Mueve la línea `i` (0-based) a la posición `destino1based` (1-based, la
   *  que el usuario tecleó). Se recorta a un rango válido en vez de rechazar
   *  un número fuera de rango — es más natural que escribir "99" en una lista
   *  de 5 ítems simplemente la mande al final, y no que marque error. */
  function reordenarLinea(i, destino1based) {
    const n = doc._detalle.length;
    let destino = parseInt(destino1based, 10);
    if (!destino || destino < 1) destino = 1;
    if (destino > n) destino = n;
    const destino0 = destino - 1;
    if (destino0 === i) { renderLineas(); return; }   // sin cambio real: solo repinta el numero
    const [item] = doc._detalle.splice(i, 1);
    doc._detalle.splice(destino0, 0, item);
    editandoDesc.clear();
    renderLineas();
  }

  $('btnAddLinea').addEventListener('click', () => {
    doc._detalle.push({ idProducto: '', descripcion: '', unidad: '', cantidad: '', pesoKg: '', cajaNum: '', _libre: false });
    editandoDesc.clear();
    marcarSucio();
    renderLineas();
    const buscador = $('bodyLineas').querySelector(`input[data-f="idProducto"][data-i="${doc._detalle.length - 1}"]`);
    if (buscador) buscador.focus();
  });
  $('btnAddLibre').addEventListener('click', () => {
    doc._detalle.push({ idProducto: '', descripcion: '', unidad: 'Un', cantidad: '', pesoKg: '', cajaNum: '', _libre: true });
    editandoDesc.clear();
    marcarSucio();
    renderLineas();
    const desc = $('bodyLineas').querySelector(`input[data-f="descripcion"][data-i="${doc._detalle.length - 1}"]`);
    if (desc) desc.focus();
  });

  // ============================================================
  // GUARDAR Y CAMBIOS DE ESTADO
  // ============================================================

  function leerCabecera() {
    const v = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
    return {
      docId: doc.docId || '',
      // Antes siempre era la fecha de HOY, sin campo en la UI para cambiarla:
      // una remisión documentada al día siguiente del despacho quedaba con
      // fecha equivocada y sin arreglo. Ahora es editable (mientras el estado
      // lo permita, igual que el resto del formulario).
      fecha: v('edFecha') || doc.fecha || hoyISO(),
      cotizacionArchivo: doc.cotizacionArchivo || '',
      envioId: doc.envioId || '',
      cb: v('edCb'), version: v('edVersion'), proyecto: v('edProyecto'),
      // De los buscadores se envía el CÓDIGO, nunca el texto visible. Si lo
      // escrito no resuelve a un cliente real del catálogo, se manda vacío en
      // vez del texto tecleado — de lo contrario esa basura entra al maestro
      // que la Fase 0 acaba de limpiar. La razón social manual sigue viajando
      // igual, que es la salida que ya ofrece el aviso de "cliente no
      // reconocido" (pintarNits).
      codCliente: cliIdx[codDe(v('edCliente'))] ? codDe(v('edCliente')) : '',
      nit: v('edNit'), razonSocial: v('edRazon'),
      direccion: v('edDireccion'), ciudad: v('edCiudad'), telefono: v('edTelefono'),
      destinatario: v('edDestinatario'), direccionEnvio: v('edDirEnvio'),
      contacto: v('edContacto'), telefonoDestino: v('edTelDestino'),
      // municipio va como nombre legible (sale impreso en la remisión) y el
      // código DANE aparte, que es lo que exige la facturación electrónica.
      municipio: (function () {
        const cod = codDe(v('edMunicipio'));
        const m = itemsMunicipios.find(x => x.cod === cod);
        return m ? m.texto : v('edMunicipio');
      })(),
      codDane: (function () {
        const cod = codDe(v('edMunicipio'));
        return itemsMunicipios.some(x => x.cod === cod) ? cod : '';
      })(),
      ordenCompra: v('edOrdenCompra'), noContrato: v('edNoContrato'),
      representanteComercial: v('edRepresentante'), doctoAlt: v('edDoctoAlt'),
      // Es una etiqueta informativa, no un interruptor: aunque esté marcada,
      // conductor/placa/transportadora se guardan igual si se llenaron.
      recogeEnPlanta: $('edRecogeEnPlanta').checked,
      conductor: v('edConductor'), cedulaConductor: v('edCedCond'),
      placa: v('edPlaca').toUpperCase(), telefonoConductor: v('edTelCond'),
      transportadora: v('edTransportadora'),
      observaciones: v('edObservaciones'),
      nCajas: new Set(doc._detalle.map(l => parseInt(l.cajaNum)).filter(n => n > 0)).size,
    };
  }

  $('btnGuardar').addEventListener('click', () => guardar());

  /** Quita del documento las líneas precargadas que nadie tocó (sin cantidad).
   *  Son los ítems "típicos" que nuevaRemision() agrega de una vez para no
   *  teclearlos siempre — si el despacho no los lleva, no debe ser el usuario
   *  quien las borre una por una para poder guardar. Devuelve cuántas quitó. */
  function quitarPrecargadasVacias() {
    const antes = doc._detalle.length;
    doc._detalle = doc._detalle.filter(l => !(l._precargado && (l.cantidad === '' || l.cantidad == null)));
    return antes - doc._detalle.length;
  }

  /** ¿El documento ya es firme? Sobre uno firme, guardar deja de ser "guardar un
   *  borrador": si el cambio mueve cantidades o pesos, el backend exige motivo y
   *  corrige el libro de inventario (ver remGuardar, hallazgo R4-02). */
  function esFirme() {
    return ['DESPACHADA', 'ENTREGADA', 'FACTURADA']
      .indexOf(String(doc.estado || '').toUpperCase()) !== -1;
  }

  /** El editor, quieto mientras se guarda (reportado el 2-oct). `guardarAhora`
   *  manda una FOTO del formulario y al volver repinta la pantalla desde ella y
   *  la marca limpia: lo tecleado en el intervalo desaparecía de la cabecera sin
   *  guardarse, o quedaba en las líneas sin guardar y sin aviso al salir.
   *  `inert` impide escribir, hacer clic y enfocar —también "Volver"—; la clase
   *  pone el aviso. Solo el editor: el resto del sistema sigue igual. */
  function bloquearEditor(si) {
    const ed = $('vistaEditor');
    if (!ed) return;
    ed.inert = !!si;
    ed.classList.toggle('guardando', !!si);
    ed.setAttribute('aria-busy', si ? 'true' : 'false');
  }

  // UN SOLO GUARDADO A LA VEZ. ⊞ Dividir, Enviar y Conciliar guardan antes con
  // `guardar(true)`, y sus botones no se apagan mientras tanto: un doble toque
  // lanzaba dos guardados en paralelo. Sobre una remisión nueva cada uno creaba
  // su borrador (dos duplicados); sobre una guardada, el segundo mandaba la
  // huella vieja y podía saltar el aviso falso de "alguien más la cambió". El
  // segundo llamado espera al que está en curso y devuelve lo mismo.
  let guardando = null;
  async function guardar(silencioso) {
    if (guardando) return guardando;
    guardando = guardarAhora(silencioso);
    try { return await guardando; } finally { guardando = null; }
  }

  async function guardarAhora(silencioso) {
    // A medio asignar envío o mover: "Guardar" no lleva ni el envío ni la
    // cotización —en una firme el backend conserva los de la fila (R15-07)—,
    // así que guardar ahora dejaría creer que sí. Primero se termina o se
    // cancela eso, con sus botones.
    if (asignandoEnvio || moviendo) {
      if (!silencioso) toast(moviendo ? 'Primero confirma o cancela el cambio de cotización.'
                                      : 'Primero guarda o cancela el envío.', 'warning');
      return false;
    }
    const quitadas = quitarPrecargadasVacias();
    if (quitadas) {
      editandoDesc.clear();
      renderLineas();
      toast(`${quitadas} ítem(s) típico(s) sin cantidad se omitieron (no aplican a este despacho).`, 'info', 4500);
    }
    if (!doc._detalle.length) {
      toast('Agrega al menos un ítem con cantidad antes de guardar.', 'warning');
      return false;
    }
    // Proyecto partido: hay que decir qué envío(s) lleva (26-oct). El backend
    // también lo exige; aquí se dice antes de pedir el motivo o mandar nada.
    if (enviosCache.length && !envioIdsDe(doc.envioId).length) {
      toast(vinculoFijo()
        ? 'Esta remisión no dice qué envío despacha: asígnaselo con "Asignar envío" antes de guardar la corrección.'
        : 'Este proyecto está partido en envíos: marca cuál o cuáles despacha esta remisión.', 'warning', 6000);
      pintarAvisoEnvio();
      return false;
    }

    // El motivo se pide SIEMPRE que el documento sea firme, aunque el backend
    // solo lo exija cuando de verdad cambien cantidades o pesos: acá no se sabe
    // qué se movió —el delta se calcula por producto contra lo que hay en la
    // hoja— y preguntar de más es preferible a que el guardado se rechace
    // después de que la persona ya creyó haber guardado.
    let motivo = '';
    if (esFirme()) {
      motivo = await confirmar({
        titulo: 'Corregir una remisión ya despachada',
        mensaje: 'Esta remisión ya está ' + String(doc.estado).toLowerCase() + ' y sus salidas de ' +
                 'inventario ya están registradas.\n\n' +
                 'Si cambias cantidades o pesos, el libro se corrige con la diferencia y el motivo ' +
                 'queda en el documento. Explica qué pasó (ej. "el kit pesó 3.800 kg reales, no los ' +
                 '4.000 calculados").',
        btnOk: 'Guardar corrección', peligro: true, pedirMotivo: true,
      });
      if (!motivo) return false;
    }

    const btn = $('btnGuardar');
    const etiqueta = btn.textContent;
    btn.disabled = true; btn.textContent = 'Guardando…';
    // El formulario no se toca hasta que vuelva (2-oct): lo de abajo manda una
    // FOTO y al volver repinta desde ella. Va después del motivo, que es un modal
    // fuera del editor.
    bloquearEditor(true);
    try {
      // LA CABECERA SE GUARDA EN UNA VARIABLE PORQUE HAY QUE VOLCARLA A `doc`.
      //
      // Sin esto, guardar BORRABA DE LA PANTALLA lo que se acababa de guardar
      // bien. El recorrido era:
      //
      //   1. `leerCabecera()` lee los inputs y los manda; el backend los graba.
      //   2. Nada de eso vuelve a `doc`: `remGuardar` solo devuelve docId,
      //      estado, pesoTotalKg, lineas y observaciones.
      //   3. `pintarEditor()` repinta TODOS los inputs desde `doc`, y su `set()`
      //      escribe '' cuando el valor es null **o undefined**.
      //
      // Resultado: cada campo de cabecera volvía al valor que `doc` traía desde
      // que el documento se ABRIÓ, no al que se acababa de grabar. En un campo
      // que ya tenía valor no se nota —vuelve al mismo— pero en uno que se
      // acaba de llenar por primera vez el input queda VACÍO, y la hoja con el
      // dato: exactamente "me borró el transportador y en el Sheet sí está".
      //
      // Le pasa a toda la cabecera (conductor, placa, orden de compra,
      // contacto, dirección de envío…), y se notaba en el transportador porque
      // es lo último que se llena, sobre un documento que ya existía sin él.
      //
      // El molde ya estaba en este archivo: `btnGuardarTransportador` hace su
      // `Object.assign(doc, transportador)` justo por esto. Ese botón solo se
      // ve cuando el documento ya NO es editable, así que mientras se llena el
      // borrador el único camino era este, que era el que no lo hacía.
      const cab = leerCabecera();
      const res = await apiRemGuardar(token, cab, doc._detalle, motivo, doc._huella);
      // Primero lo que se persistió, después lo que el backend corrige encima.
      Object.assign(doc, cab);
      doc.docId = res.docId;
      doc.pesoTotalKg = res.pesoTotalKg;
      if (res.estado) doc.estado = res.estado;
      // El backend pudo anexar la marca del motivo a observaciones: se refleja
      // acá para que el banner de ajustes la muestre y para que el próximo
      // guardado no la mande de vuelta sin ella.
      if (res.observaciones !== undefined) doc.observaciones = res.observaciones;
      if (res.huella) doc._huella = res.huella;
      if (res.cajasRotuladas !== undefined) doc.cajasRotuladas = res.cajasRotuladas;
      // Y los números de ítem que el backend acaba de asignar, por la misma
      // razón que la cabecera de arriba: sin esto `doc._detalle` se queda sin
      // saber cómo se llaman las líneas que se acaban de guardar, y el botón
      // "⊞ Dividir en varias cajas" —que solo se pinta con `l.item != null`—
      // no aparecía hasta salir a la lista y volver a abrir el documento.
      //
      // El orden es 1:1 con lo que se mandó: el backend numera por posición y
      // NO filtra líneas (una inválida aborta el guardado entero), así que el
      // índice i de acá es el mismo de allá.
      if (res.items && res.items.length === doc._detalle.length) {
        doc._detalle.forEach(function (l, i) { l.item = res.items[i]; });
      }
      dirty = false;
      if (!silencioso) {
        toast((esFirme() ? 'Corrección guardada' : 'Borrador guardado') +
              ' · ' + res.lineas + ' línea(s) · ' + fmtNum(res.pesoTotalKg) + ' kg' +
              (res.movsCorreccion ? ' · ' + res.movsCorreccion + ' corrección(es) de inventario' : ''),
              'success', res.movsCorreccion ? 6000 : 3500);
      }
      pintarEditor();
      return true;
    } catch (e) { manejarError(e, 'guardar'); return false; }
    finally { bloquearEditor(false); btn.disabled = false; btn.textContent = etiqueta; }
  }

  $('btnEnviar').addEventListener('click', async () => {
    if (!await guardar(true)) return;
    if (!await confirmar({
      titulo: 'Enviar a conciliar',
      mensaje: 'La remisión pasa a revisión de un administrador y ya no la podrás editar.\n\n' +
               'El número RM- se asigna cuando la concilien.',
      btnOk: 'Enviar',
    })) return;
    try {
      await apiRemEnviar(token, doc.docId);
      toast('Enviada a conciliación.', 'success');
      mostrarVista('lista'); cargarLista();
    } catch (e) { manejarError(e, 'enviar'); }
  });

  $('btnConciliar').addEventListener('click', async () => {
    if (doc._puedeEditar !== false && !await guardar(true)) return;
    if (!await confirmar({
      titulo: 'Conciliar y despachar',
      mensaje: 'Se asigna el consecutivo definitivo y se registran las salidas de inventario.\n\n' +
               'Es la transición que vuelve la remisión un documento firme.',
      btnOk: 'Conciliar',
    })) return;
    const btn = $('btnConciliar');
    btn.disabled = true; btn.textContent = 'Conciliando…';
    try {
      const res = await apiRemConciliar(token, doc.docId);
      if (res.yaConciliada) toast('Ya estaba conciliada como ' + res.consecutivo, 'info');
      else toast(`✓ ${res.consecutivo} despachada · ${res.movimientos} movimiento(s) de inventario` +
                 // R11-12: la remisión reemplazó al despacho sin remisión de su envío.
                 ((res.reemplazados || []).length ? ' · reemplazó el despacho sin remisión de este envío' : ''),
                 'success', 5000);
      await abrirRemision(doc.docId);
    } catch (e) { manejarError(e, 'conciliar'); }
    finally { btn.disabled = false; btn.textContent = '✓ Conciliar y despachar'; }
  });

  $('btnRechazar').addEventListener('click', async () => {
    const motivo = await confirmar({
      titulo: 'Devolver a borrador',
      mensaje: 'Vuelve a manos de quien la creó para que la corrija.',
      btnOk: 'Devolver', peligro: true, pedirMotivo: true,
    });
    if (!motivo) return;
    try {
      await apiRemRechazar(token, doc.docId, motivo);
      toast('Devuelta a borrador.', 'success');
      mostrarVista('lista'); cargarLista();
    } catch (e) { manejarError(e, 'rechazar'); }
  });

  $('btnAnular').addEventListener('click', async () => {
    const motivo = await confirmar({
      titulo: 'Anular remisión',
      mensaje: 'La remisión queda marcada como ANULADA y no se puede volver a editar. La fila no se borra, queda como registro.',
      btnOk: 'Anular', peligro: true, pedirMotivo: true,
    });
    if (!motivo) return;
    try {
      await apiRemAnular(token, doc.docId, motivo);
      toast('Remisión anulada.', 'success');
      mostrarVista('lista'); cargarLista();
    } catch (e) { manejarError(e, 'anular'); }
  });

  // ============================================================
  // IMPRESIÓN
  // ============================================================

  $('btnImprimir').addEventListener('click', () => imprimir('remision'));

  async function imprimir(tipo, caja, paquetes, porHoja, soloFaltantes) {
    // El rótulo sale de las cajas GUARDADAS y las deja anotadas: con cambios
    // sin guardar, saldría (y quedaría anotado) un número que no es.
    if ((tipo === 'rotulo' || tipo === 'rotulos') && dirty) {
      toast('Guarda las cajas antes de imprimir los rótulos.', 'error', 5000);
      return;
    }
    toast('Generando documento…', 'info', 2500);
    try {
      const res = await apiRemPdf(token, doc.docId, tipo, caja, paquetes, porHoja, soloFaltantes);
      tomarRotuladas(res);
      if (!res.base64) { toast('El servidor no devolvió el documento.', 'error'); return; }
      descargarBase64(res.base64, res.nombre || ((doc.consecutivo || 'remision') + '.pdf'));
    } catch (e) { manejarError(e, 'pdf'); }
  }

  // ============================================================
  // VARIAS REMISIONES EN UN ZIP (11-dic)
  // ============================================================
  // Para completar la carpeta donde se archivan las remisiones cuando se
  // quedaron algunas sin guardar: "344-345, 349". Cada PDF es el mismo del
  // botón Imprimir, con el mismo nombre (RM-0344 - CLIENTE.pdf).
  onClick('btnLote', async () => {
    const texto = $('loteNumeros').value.trim();
    if (!texto) { toast('Escribe qué remisiones: 344, o 344-349, o 344, 345, 349.', 'info', 5000); $('loteNumeros').focus(); return; }
    const btn = $('btnLote');
    btn.disabled = true; btn.textContent = 'Generando ZIP…';
    toast('Generando el ZIP: cada remisión tarda unos segundos.', 'info', 6000);
    try {
      const res = await apiRemPdfLote(token, texto);
      descargarBase64(res.base64, res.nombre, 'application/zip');
      const faltan = (res.faltan || []).length
        ? ' No existen: ' + res.faltan.join(', ') + '.' : '';
      toast('ZIP con ' + res.incluidas + ' remisión(es).' + faltan, faltan ? 'info' : 'success', faltan ? 9000 : 4000);
    } catch (e) { manejarError(e, 'lote'); }
    finally { btn.disabled = false; btn.textContent = 'Descargar varias (ZIP)'; }
  });
  $('loteNumeros').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('btnLote').click(); } });
})();
