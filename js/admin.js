// ============================================================
// admin.js — Lógica del panel de administración
// ============================================================
//
// ESTRUCTURA GENERAL (todo dentro de un IIFE para no contaminar el scope global):
//
//  ┌─ initData()          Carga horarios + operarios en paralelo al arrancar
//  ├─ TAB: Registros      Tabla de marcaciones con filtros y export CSV
//  ├─ TAB: Horas Extra    Resumen calculado por el backend (HED/HEN/HEDD/HEND)
//  ├─ TAB: Programación   Grilla semanal de turnos; modal para editar celda
//  ├─ TAB: Asistencia     Sesiones de trabajo (detalle o agrupado por semana ISO)
//  ├─ TAB: Operarios      CRUD de operarios + panel de sesiones abiertas
//  ├─ TAB: Auditoría      Log inmutable de acciones admin
//  └─ UTILS               confirmar(), toast(), manejarError(), fmtHora(), esc()…
//
// DEPENDENCIAS (deben cargarse antes en el HTML):
//   config.js  →  CONFIG.APPS_SCRIPT_URL
//   api.js     →  apiAdmin*(), getSession(), clearSession()
//   geo.js     →  validarEnPlanta()
//
// CONVENCIÓN DE ERRORES:
//   Todas las llamadas a la API usan manejarError(e, 'contexto').
//   Si el error es de tipo 'auth' → logout automático.
//   Si es de otro tipo → toast de error visible.
// ============================================================

(function () {
  // Guard: solo admins. La verificación real está en el backend;
  // esta es solo UX para no mostrar la UI a operarios normales.
  const session = getSession();
  // Asistencia, turnos y usuarios (PLAN_PERMISOS): quien no tenga ninguno de
  // los tres va a su inicio.
  if (!session || !session.token || !puedeAbrir(session, 'admin.html')) {
    window.location.replace(session && session.token ? paginaInicio(session) : 'index.html');
    return;
  }

  const { token } = session;

  // Estado global del módulo
  let horariosList   = [];  // lista completa de horarios definidos en Sheets
  let horarioMap     = {};  // índice nombre → { inicio, fin } para render rápido
  let operariosCache = [];  // operarios activos, usado para poblar filtros de tabs

  // ── LOS DATOS DE CADA FILA NO VIAJAN EN EL HTML (hallazgo R6-01) ─────────
  //
  // Estas cuatro listas guardan lo que cada fila pintada necesita, y el HTML
  // solo lleva el ÍNDICE en un `data-i`. Antes los argumentos se serializaban
  // dentro de un `onclick`:
  //
  //     const opJson = JSON.stringify(op).replace(/"/g, '&quot;');
  //     `<button onclick="abrirEditar(${opJson})">`
  //
  // y eso era ejecutable. `JSON.stringify` escapa `"` y `\`, pero **nadie
  // escapaba el `&`** — y el parser de HTML decodifica las entidades del
  // atributo ANTES de que el motor de JS evalúe el `onclick`, así que el texto
  // literal `&quot;` dentro de un nombre se convertía en una comilla real ya
  // dentro del código:
  //
  //     nombre:  x&quot;+alert(1)+&quot;
  //     ejecuta: abrirEditar({"cedula":"1","nombre":"x"+alert(1)+""})
  //
  // Con un índice no hay nada que escapar: el dato nunca sale de memoria. Es el
  // patrón que `remisiones.js` ya usaba (`impFilasCache[parseInt(sel.dataset.i)]`).
  let registrosRender  = [];   // filas visibles de la tabla de registros
  let operariosRender  = [];   // filas visibles de la tabla de operarios
  let sesionesRender   = [];   // tarjetas de sesiones abiertas
  let celdasTurno      = [];   // argumentos de cada celda de la grilla de programación
  let operarioEditar = null; // operario que está siendo editado en el modal
  let progCargada    = false; // flag para lazy-load de la pestaña Programación

  // Carga horarios y operarios en paralelo al iniciar.
  // Se usan en varios tabs, por eso se cargan una sola vez aquí.
  (async function initData() {
    try {
      const [resHor, resOp] = await Promise.all([
        apiAdminHorariosList(token),
        apiAdminOperariosList(token),
      ]);
      if (resHor.ok) {
        horariosList = resHor.horarios || [];
        horariosList.forEach(h => { horarioMap[h.nombre] = h; });
        poblarSelectHorario(document.getElementById('opHorario'), horariosList);
      }
      if (resOp.ok) {
        operariosCache = (resOp.operarios || []).filter(o => o.activo);
        poblarFiltrosOperario();
      }
    } catch (e) { console.error('initData', e); }
  })();

  // ── Logout ──
  document.getElementById('logoutBtn').addEventListener('click', async () => {
    if (await confirmar({ titulo: 'Cerrar sesión', mensaje: '¿Estás seguro que deseas cerrar sesión?', btnOk: 'Cerrar sesión' })) {
      clearSession(); window.location.replace('index.html');
    }
  });

  // ── Tabs ──
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      // Carga lazy de programación y sesiones abiertas
      if (btn.dataset.tab === 'programacion' && !progCargada) cargarProgramacion();
      if (btn.dataset.tab === 'operarios' && puede(session, 'asis', 'V')) cargarSesionesAbiertas();
      if (btn.dataset.tab === 'tardanzas' && !tardanzasCargado) cargarTardanzas();
      if (btn.dataset.tab === 'permisos' && !permisosCargado) cargarPermisos();
    });
  });

  // ── Permisos por módulo (PLAN_PERMISOS fase 2) ──
  // Cada pestaña es de un módulo: sin Ver, no está. Sin Editar, la clase
  // `sin-<módulo>-e` en el body esconde los botones de cambiar (CSS de
  // admin.html). Solo comodidad: el servidor rechaza igual.
  const TAB_MODULO = { registros: 'asis', asistencia: 'asis', tardanzas: 'asis', 'horas-extra': 'asis',
                       programacion: 'turnos', operarios: 'usuarios', permisos: 'usuarios', auditoria: 'usuarios' };
  document.querySelectorAll('.tab-btn').forEach(b => {
    if (!puede(session, TAB_MODULO[b.dataset.tab], 'V')) b.remove();
  });
  ['asis', 'turnos', 'usuarios'].forEach(m => {
    if (!puede(session, m, 'E')) document.body.classList.add('sin-' + m + '-e');
  });
  if (!document.querySelector('.tab-btn.active')) {
    const primera = document.querySelector('.tab-btn');
    if (primera) primera.click();
  }

  // ============================================================
  // TAB: REGISTROS
  // ============================================================

  const btnCargarRegistros = document.getElementById('btnCargarRegistros');
  const bodyRegistros      = document.getElementById('bodyRegistros');
  let registrosData = [];

  btnCargarRegistros.addEventListener('click', cargarRegistros);

  // Default range: current month
  (function setDefaultDates() {
    const hoy   = new Date();
    const inicio = new Date(hoy.getFullYear(), hoy.getMonth(), 1);
    document.getElementById('regDesde').value = fmtDate(inicio);
    document.getElementById('regHasta').value = fmtDate(hoy);
    document.getElementById('heDesde').value  = fmtDate(inicio);
    document.getElementById('heHasta').value  = fmtDate(hoy);
    document.getElementById('asDesde').value  = fmtDate(inicio);
    document.getElementById('asHasta').value  = fmtDate(hoy);
  })();

  async function cargarRegistros() {
    const desde = document.getElementById('regDesde').value;
    const hasta = document.getElementById('regHasta').value;
    btnCargarRegistros.disabled = true;
    btnCargarRegistros.textContent = 'Buscando...';
    try {
      const res = await apiAdminReporte(token, desde, hasta);
      registrosData = res.registros || [];
      renderRegistros(registrosData);
    } catch (e) { manejarError(e, 'cargarRegistros'); }
    finally {
      btnCargarRegistros.disabled = false;
      btnCargarRegistros.textContent = 'Buscar';
    }
  }

  function renderRegistros(rows) {
    const filtro = document.getElementById('filtroOpReg').value;
    const rowsFil = filtro ? rows.filter(r => String(r.cedula) === filtro) : rows;
    const entradas = rowsFil.filter(r => r.tipo === 'ENTRADA').length;
    const salidas  = rowsFil.filter(r => r.tipo === 'SALIDA').length;
    document.getElementById('sumTotal').textContent    = rowsFil.length;
    document.getElementById('sumEntradas').textContent = entradas;
    document.getElementById('sumSalidas').textContent  = salidas;

    if (!rowsFil.length) {
      bodyRegistros.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--cf-gray-text);padding:32px;">Sin registros para el período seleccionado</td></tr>';
      return;
    }
    registrosRender = rowsFil;
    bodyRegistros.innerHTML = rowsFil.map((r, i) => {
      const adminBadge = badgeOrigen(origenMarcacion(r.marcadoPor));
      return `
      <tr>
        <td><strong>${esc(r.nombre)}</strong>${adminBadge}</td>
        <td style="color:var(--cf-gray-text);">${esc(String(r.cedula))}</td>
        <td><span class="badge badge-${(r.tipo === 'ENTRADA' ? 'entrada' : 'salida')}">${esc(r.tipo)}</span></td>
        <td>${esc(r.fecha)}</td>
        <td style="font-weight:700;">${fmtHora(r.hora)}</td>
        <td style="text-align:right;">
          ${r.timestamp ? `<button class="btn btn-ghost btn-sm" data-acc="eliminar" data-i="${i}" style="color:#DC2626;border-color:#FECACA;padding:3px 8px;font-size:0.72rem;">🗑</button>` : ''}
        </td>
      </tr>`;
    }).join('');
  }

  // ── Los cuatro despachadores de clic (R6-01) ───────────────────────────
  //
  // Uno por contenedor, puesto UNA vez sobre un elemento que no se repinta. El
  // `innerHTML` de adentro se reemplaza entero en cada render, así que enganchar
  // botón por botón después de pintar obligaría a acordarse de volver a hacerlo
  // en cada sitio que repinta — y olvidarse deja un botón mudo, sin error.
  //
  // `closest('[data-acc]')` en vez de `e.target.dataset`: varios botones tienen
  // hijos (el emoji del 🗑, los spans de la celda de turno) y el clic llega en
  // el hijo, no en el botón.
  function alHacerClic(idContenedor, acciones) {
    const cont = document.getElementById(idContenedor);
    if (!cont) return;
    cont.addEventListener('click', (e) => {
      const el = e.target.closest('[data-acc]');
      if (!el || !cont.contains(el)) return;
      const fn = acciones[el.dataset.acc];
      if (fn) fn(parseInt(el.dataset.i, 10));
    });
  }

  alHacerClic('bodyRegistros', {
    eliminar: (i) => { const r = registrosRender[i]; if (r) eliminarRegistro(r.timestamp); },
  });
  alHacerClic('bodyProgramacion', {
    turno: (i) => { const a = celdasTurno[i]; if (a) editarTurno(a[0], a[1], a[2], a[3], a[4]); },
  });
  alHacerClic('bodyOperarios', {
    editar:      (i) => { const op = operariosRender[i]; if (op) abrirEditar(op); },
    marcar:      (i) => { const op = operariosRender[i]; if (op) abrirMarcar(op); },
    reporte:     (i) => { const op = operariosRender[i]; if (op) abrirReporte(op); },
    desbloquear: (i) => { const op = operariosRender[i]; if (op) desbloquearOperario(op); },
  });
  alHacerClic('sesionesAbiertasBody', {
    cerrar: (i) => {
      const ses = sesionesRender[i];
      if (ses) abrirMarcar({ cedula: ses.cedula, nombre: ses.nombre });
    },
  });

  document.getElementById('btnExportReg').addEventListener('click', () => {
    const filtro = document.getElementById('filtroOpReg').value;
    const data = filtro ? registrosData.filter(r => String(r.cedula) === filtro) : registrosData;
    exportCSV(data, ['nombre','cedula','tipo','fecha','hora'], 'registros');
  });
  document.getElementById('filtroOpReg').addEventListener('change', () => {
    if (registrosData.length) renderRegistros(registrosData);
  });

  // ============================================================
  // TAB: HORAS EXTRA
  // ============================================================

  const btnCargarHE = document.getElementById('btnCargarHE');
  const bodyHE      = document.getElementById('bodyHE');
  let heData = [];

  btnCargarHE.addEventListener('click', cargarHorasExtra);

  async function cargarHorasExtra() {
    const desde = document.getElementById('heDesde').value;
    const hasta = document.getElementById('heHasta').value;
    btnCargarHE.disabled = true;
    btnCargarHE.textContent = 'Buscando...';
    try {
      const res = await apiAdminHorasExtra(token, desde, hasta);
      heData = res.registros || [];
      renderHorasExtra(heData);
    } catch (e) { manejarError(e, 'cargarHorasExtra'); }
    finally {
      btnCargarHE.disabled = false;
      btnCargarHE.textContent = 'Buscar';
    }
  }

  // Tipos que corresponden a recargos ORDINARIOS (no horas extra)
  const TIPOS_ORDINARIOS = ['Recargo Nocturno Ordinario', 'Recargo Dominical/Festivo Ordinario', 'Recargo Nocturno Dominical/Festivo Ordinario'];

  function renderHorasExtra(rows) {
    const filtroOp    = document.getElementById('filtroOpHE').value;
    const filtroCateg = document.getElementById('filtroCategHE').value;

    let rows2 = filtroOp ? rows.filter(r => String(r.cedula) === filtroOp) : rows;
    if (filtroCateg === 'extra')     rows2 = rows2.filter(r => !TIPOS_ORDINARIOS.includes(r.tipo));
    if (filtroCateg === 'ordinario') rows2 = rows2.filter(r =>  TIPOS_ORDINARIOS.includes(r.tipo));

    let totalH = 0, hed = 0, hen = 0, df = 0, rn = 0, ordinDF = 0;
    rows2.forEach(r => {
      const h = parseFloat(r.horas) || 0;
      totalH += h;
      const t = r.tipo || '';
      if      (t === 'Hora Extra Diurna')                           hed     += h;
      else if (t === 'Hora Extra Nocturna')                         hen     += h;
      else if (t.startsWith('Hora Extra') && t.includes('Dominical')) df    += h;
      else if (t === 'Recargo Nocturno Ordinario')                  rn      += h;
      else if (t.startsWith('Recargo') && t.includes('Dominical'))  ordinDF += h;
    });

    document.getElementById('sumHorasTotal').textContent = totalH.toFixed(1) + 'h';
    document.getElementById('sumHED').textContent        = hed.toFixed(1) + 'h';
    document.getElementById('sumHEN').textContent        = hen.toFixed(1) + 'h';
    document.getElementById('sumDF').textContent         = df.toFixed(1) + 'h';
    document.getElementById('sumRN').textContent         = rn.toFixed(1) + 'h';
    document.getElementById('sumOrdinDF').textContent    = ordinDF.toFixed(1) + 'h';

    if (!rows2.length) {
      bodyHE.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--cf-gray-text);padding:32px;">Sin registros con recargo para el período seleccionado</td></tr>';
      return;
    }

    // Color de fila: azul claro para recargos ordinarios, fondo normal para extras
    bodyHE.innerHTML = rows2.map(r => {
      const esOrd    = TIPOS_ORDINARIOS.includes(r.tipo);
      const rowStyle = esOrd ? 'background:rgba(14,165,233,0.06);' : '';
      // Si la fecha de salida es distinta a la de entrada, marcarla en naranja
      const fechaSal     = r.fechaSal || r.fecha;
      const cruceMed     = fechaSal !== r.fecha;
      const fechaSalHtml = cruceMed
        ? `<span style="color:var(--cf-warning);font-weight:700;">${esc(fechaSal)} ↑</span>`
        : esc(fechaSal);
      return `
      <tr style="${rowStyle}">
        <td><strong>${esc(r.nombre)}</strong></td>
        <td style="white-space:nowrap;">${esc(r.fecha)}</td>
        <td style="white-space:nowrap;">${fmtHora(r.horaEnt)}</td>
        <td style="white-space:nowrap;">${fechaSalHtml}</td>
        <td style="white-space:nowrap;">${fmtHora(r.horaSal)}</td>
        <td>${fmtHorario(r.horario)}</td>
        <td style="font-weight:800;color:var(--cf-dark);">${parseFloat(r.horas).toFixed(2)}h</td>
        <td style="font-size:0.8rem;">${esc(r.tipo)}</td>
        <td style="font-weight:700;color:${esOrd ? '#0EA5E9' : 'var(--cf-blue)'};">+${esc(r.porcentaje)}</td>
      </tr>`;
    }).join('');
  }

  document.getElementById('btnExportHE').addEventListener('click', () => {
    const filtroHE = document.getElementById('filtroOpHE').value;
    const data = filtroHE ? heData.filter(r => String(r.cedula) === filtroHE) : heData;
    exportCSV(data, ['nombre','cedula','fecha','horaEnt','horaSal','horario','horas','tipo','porcentaje'], 'horas-extra');
  });
  document.getElementById('filtroOpHE').addEventListener('change', () => {
    if (heData.length) renderHorasExtra(heData);
  });
  document.getElementById('filtroCategHE').addEventListener('change', () => {
    if (heData.length) renderHorasExtra(heData);
  });

  // ============================================================
  // TAB: PROGRAMACIÓN SEMANAL
  // ============================================================

  const DIAS_CORTO  = ['Lun','Mar','Mié','Jue','Vie','Sáb','Dom'];
  const MESES_CORTO = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];

  let semanaActual = lunesDe(new Date()); // Date: lunes de la semana actual
  let progDatos    = { programacion: [], sesiones: [], operarios: [] };

  function lunesDe(fecha) {
    const d   = new Date(fecha);
    const dia = d.getDay();
    d.setDate(d.getDate() - (dia === 0 ? 6 : dia - 1));
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function diasDeSemana(lunes) {
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(lunes);
      d.setDate(lunes.getDate() + i);
      return d;
    });
  }

  function actualizarLabelSemana(dias) {
    const d0 = dias[0], d6 = dias[6];
    document.getElementById('semanaLabel').textContent =
      `${d0.getDate()} ${MESES_CORTO[d0.getMonth()]} – ${d6.getDate()} ${MESES_CORTO[d6.getMonth()]} ${d6.getFullYear()}`;
    document.getElementById('semanaNum').textContent =
      'Semana ' + isoWeek(fmtDate(d0));
  }

  document.getElementById('btnSemAnt').addEventListener('click', () => {
    semanaActual.setDate(semanaActual.getDate() - 7);
    cargarProgramacion();
  });
  document.getElementById('btnSemSig').addEventListener('click', () => {
    semanaActual.setDate(semanaActual.getDate() + 7);
    cargarProgramacion();
  });
  document.getElementById('btnSemHoy').addEventListener('click', () => {
    semanaActual = lunesDe(new Date());
    cargarProgramacion();
  });

  document.getElementById('btnLimpiarSemana').addEventListener('click', async () => {
    const dias  = diasDeSemana(semanaActual);
    const desde = fmtDate(dias[0]);
    const hasta = fmtDate(dias[6]);
    const btn   = document.getElementById('btnLimpiarSemana');

    const ok = await confirmar({
      titulo:  'Limpiar semana',
      mensaje: `¿Eliminar toda la programación de la semana ${desde} al ${hasta}?\n\nEsta acción borra los turnos de todos los operarios para esos días. Las novedades (incapacidades, permisos, etc.) no se eliminan.`,
      btnOk:   'Sí, limpiar',
      peligro: true,
    });
    if (!ok) return;

    btn.disabled = true;
    btn.textContent = 'Limpiando...';
    try {
      const res = await apiAdminLimpiarSemana(token, desde, hasta);
      await cargarProgramacion();
      if (res.eliminadas === 0) {
        toast('La semana ya estaba vacía. No había turnos que eliminar.', 'info');
      } else {
        toast(`Se eliminaron ${res.eliminadas} turno${res.eliminadas !== 1 ? 's' : ''} de la semana.`, 'success');
      }
    } catch (e) { manejarError(e, 'limpiarSemana'); }
    finally {
      btn.disabled = false;
      btn.textContent = '🗑 Limpiar semana';
    }
  });

  document.getElementById('btnPoblarSemana').addEventListener('click', async () => {
    const dias  = diasDeSemana(semanaActual);
    const desde = fmtDate(dias[0]);  // lunes
    const hasta = fmtDate(dias[5]);  // sábado (omite domingo por defecto)
    const btn   = document.getElementById('btnPoblarSemana');

    const ok = await confirmar({
      titulo: 'Aplicar predeterminados',
      mensaje: 'Se asignará el horario predeterminado a cada operario en los días vacíos de la semana. Los turnos ya existentes no serán modificados. ¿Continuar?',
      btnOk: 'Continuar',
    });
    if (!ok) return;

    const incDom = await confirmar({
      titulo:     '¿Incluir el domingo?',
      mensaje:    'Por defecto se programa de Lunes a Sábado. Puedes incluir también el domingo.',
      btnOk:      'Incluir domingo',
      btnCancel:  'Solo Lun–Sáb',
    });
    const hastaFinal = incDom ? fmtDate(dias[6]) : hasta;

    btn.disabled = true;
    btn.textContent = 'Aplicando...';
    try {
      const res = await apiAdminPoblarSemana(token, desde, hastaFinal, incDom);
      const festMsg = res.festivosSaltados ? ` (${res.festivosSaltados} día${res.festivosSaltados !== 1 ? 's' : ''} festivo${res.festivosSaltados !== 1 ? 's' : ''} omitido${res.festivosSaltados !== 1 ? 's' : ''})` : '';
      if (res.creadas === 0) {
        toast('Todos los días ya tienen turno asignado. No se realizaron cambios.' + festMsg, 'info');
      } else {
        await cargarProgramacion();
        toast(`Se asignaron ${res.creadas} turno${res.creadas !== 1 ? 's' : ''} para ${res.operarios} operario${res.operarios !== 1 ? 's' : ''}${festMsg}.`, 'success');
      }
    } catch (e) {
      manejarError(e, 'poblarSemana');
    } finally {
      btn.disabled = false;
      btn.textContent = '✦ Aplicar predeterminados';
    }
  });

  async function cargarProgramacion() {
    const dias  = diasDeSemana(semanaActual);
    const desde = fmtDate(dias[0]);
    const hasta = fmtDate(dias[6]);
    actualizarLabelSemana(dias);

    document.getElementById('bodyProgramacion').innerHTML =
      `<tr><td colspan="9" style="text-align:center;padding:40px;">
        <span class="spinner" style="border-color:rgba(0,0,0,0.1);border-top-color:var(--cf-blue);"></span>
      </td></tr>`;

    try {
      const res = await apiAdminProgramacionGet(token, desde, hasta);
      progDatos  = res;
      progCargada = true;
      renderProgramacion(dias);
    } catch (e) { manejarError(e, 'cargarProgramacion'); }
  }

  function renderProgramacion(dias) {
    const hoy = fmtDate(new Date());
    // Se vacía acá y no en `celdaTurno`: esa se llama una vez por celda, y
    // limpiarla adentro borraría las anteriores de la misma grilla.
    celdasTurno = [];

    // Header
    document.getElementById('progHead').innerHTML = `<tr>
      <th style="min-width:130px;position:sticky;left:0;background:#fff;z-index:1;">Operario</th>
      ${dias.map((d, i) => {
        const f = fmtDate(d);
        const esHoy = f === hoy;
        return `<th style="text-align:center;min-width:105px;${esHoy ? 'background:#EFF6FF;color:var(--cf-blue);' : ''}">
          ${DIAS_CORTO[i]}<br>
          <span style="font-weight:${esHoy ? 700 : 400};font-size:0.72rem;">${d.getDate()} ${MESES_CORTO[d.getMonth()]}</span>
        </th>`;
      }).join('')}
      <th style="text-align:center;min-width:90px;">Semana</th>
    </tr>`;

    // Mapas para acceso rápido
    const progMap = {}, sesMap = {};
    progDatos.programacion.forEach(p => { progMap[p.cedula + '|' + p.fecha] = p; });
    progDatos.sesiones.forEach(s => {
      const k = s.cedula + '|' + s.fecha;
      if (!sesMap[k]) sesMap[k] = [];
      sesMap[k].push(s);
    });
    const novMap = indiceNovedades(progDatos.novedades);

    const operarios = progDatos.operarios;
    if (!operarios.length) {
      document.getElementById('bodyProgramacion').innerHTML =
        '<tr><td colspan="9" style="text-align:center;padding:32px;color:var(--cf-gray-text);">No hay operarios activos</td></tr>';
      return;
    }

    let sumProg = 0, sumTrab = 0, ausencias = 0;

    const filas = operarios.map(op => {
      let opProg = 0, opTrab = 0, opTurnos = 0;

      const celdas = dias.map(dia => {
        const fecha   = fmtDate(dia);
        const esFuturo = fecha > hoy;
        const esHoy   = fecha === hoy;
        const prog    = progMap[op.cedula + '|' + fecha];
        const sess    = sesMap[op.cedula + '|' + fecha] || [];
        const nov     = novMap[op.cedula + '|' + fecha] || null;
        const trabH   = sess.reduce((s, r) => s + (r.horas || 0), 0);
        const tard    = sess.some(r => r.tardanzaMin > 0);
        // Horas justificadas: null en novedad = cubre todo el turno.
        // Fallback sin programación: 7h = jornada de 42h (Ley 2101) en 6 días.
        const novH    = nov ? (nov.horas != null ? nov.horas : (prog ? prog.horas : 7)) : 0;

        if (prog) { opProg += prog.horas; sumProg += prog.horas; opTurnos++; }
        opTrab += trabH; sumTrab += trabH;

        // Solo es "ausencia sin justificar" si no hay novedad
        if (prog && !esFuturo && !esHoy && trabH === 0 && !nov) ausencias++;

        return celdaTurno(op, fecha, prog, nov, novH, trabH, tard, esFuturo, esHoy);
      });

      // Calcular novedades del operario en la semana para el déficit
      const novOpTotal = dias.reduce((acc, dia) => {
        const fecha = fmtDate(dia);
        const nov   = novMap[op.cedula + '|' + fecha];
        const prog  = progMap[op.cedula + '|' + fecha];
        if (!nov) return acc;
        return acc + (nov.horas != null ? nov.horas : (prog ? prog.horas : 7));   // 7h = 42h/6 días (Ley 2101)
      }, 0);
      const deficit  = opTrab + novOpTotal - opProg;
      const defColor = deficit >= 0 ? '#16A34A' : '#DC2626';
      const defLabel = opProg === 0 && opTrab === 0 && novOpTotal === 0
        ? '<span style="color:var(--cf-gray-text);font-size:0.7rem;">sin prog.</span>'
        : deficit >= 0
          ? `<span style="color:#16A34A;font-size:0.7rem;font-weight:700;">✓ ${opTrab.toFixed(1)}h</span>`
          : `<span style="color:#DC2626;font-size:0.7rem;font-weight:700;">${deficit.toFixed(1)}h</span>`;

      // Control Ley 2101: avisar si la PROGRAMACIÓN de la semana supera la
      // jornada máxima legal (prevención — mejor verlo al planear que al pagar).
      // La jornada ordinaria descuenta los 15 min de alimentación de cada turno.
      const maxSemana   = jornadaMaxSemanal(fmtDate(dias[dias.length - 1]));
      const progOrdin   = opProg - opTurnos * PAUSA_ALIMENTACION_H;
      const progExceso  = progOrdin - maxSemana;
      const progDetalle = `${opProg.toFixed(1)}h programadas − ${(opTurnos * PAUSA_ALIMENTACION_H * 60).toFixed(0)} min de alimentación = ${progOrdin.toFixed(1)}h ordinarias (máx. legal ${maxSemana}h)`;
      const progLabel  = progExceso > 0.05
        ? `<span style="color:#DC2626;font-weight:800;" title="${progDetalle}. Lo que exceda el límite es trabajo suplementario (Ley 2101).">${opProg.toFixed(1)}h ⚠</span>`
        : `<span style="color:var(--cf-gray-text);" title="${progDetalle}">${opProg.toFixed(1)}h</span>`;

      return `<tr>
        <td style="font-weight:600;font-size:0.85rem;position:sticky;left:0;background:#fff;z-index:1;border-right:1px solid #E2E8F0;">
          ${esc(op.nombre)}<br>${defLabel}
        </td>
        ${celdas.join('')}
        <td style="text-align:center;font-size:0.82rem;color:var(--cf-dark);">
          <strong>${opTrab.toFixed(1)}h</strong>
          <span style="color:var(--cf-gray-text);"> / </span>${progLabel}
        </td>
      </tr>`;
    });

    document.getElementById('bodyProgramacion').innerHTML = filas.join('');

    // Summary cards
    const deficit = sumTrab - sumProg;
    document.getElementById('progHorasProg').textContent = sumProg.toFixed(1) + 'h';
    document.getElementById('progHorasTrab').textContent = sumTrab.toFixed(1) + 'h';
    const defEl = document.getElementById('progDeficit');
    defEl.textContent = (deficit >= 0 ? '+' : '') + deficit.toFixed(1) + 'h';
    defEl.style.color = deficit >= 0 ? '#16A34A' : '#DC2626';
    document.getElementById('progAusencias').textContent = ausencias;
  }

  // Colores y etiquetas por tipo de novedad
  const NOV_STYLE = {
    'Incapacidad médica':      { bg:'#F5F3FF', color:'#7C3AED', icono:'🏥' },
    'Día de la familia':       { bg:'#F0FDF4', color:'#059669', icono:'🏠' },
    'Vacaciones':              { bg:'#EFF6FF', color:'#2563EB', icono:'🌴' },
    'Licencia remunerada':     { bg:'#F0FDFA', color:'#0D9488', icono:'📋' },
    'Licencia no remunerada':  { bg:'#F9FAFB', color:'#6B7280', icono:'📋' },
    'Permiso — Votación':      { bg:'#FFFBEB', color:'#D97706', icono:'🗳️' },
    'Permiso — Otro':          { bg:'#FFFBEB', color:'#D97706', icono:'🗳️' },
    'Calamidad doméstica':     { bg:'#FFF7ED', color:'#EA580C', icono:'🚨' },
    'Suspensión disciplinaria':{ bg:'#FEF2F2', color:'#991B1B', icono:'⛔' },
  };

  function celdaTurno(op, fecha, prog, nov, novH, trabH, tard, esFuturo, esHoy) {
    let bg = '#F9FAFB', contenido = `<span style="color:#CBD5E1;font-size:1.2rem;">+</span>`;

    // Badge de novedad (siempre visible si existe)
    let novBadge = '';
    if (nov) {
      const ns = NOV_STYLE[nov.tipo] || { bg:'#F9FAFB', color:'#6B7280', icono:'📌' };
      const hLabel = nov.horas != null ? ` ${nov.horas}h` : ' día';
      novBadge = `<div style="font-size:0.6rem;font-weight:700;color:${ns.color};margin-top:2px;line-height:1.2;">
        ${ns.icono}${hLabel}</div>`;
    }

    if (prog) {
      bg = '#EFF6FF';
      let estado = '';
      if (!esFuturo) {
        const justificado = trabH + novH >= (prog.horas - 0.25);
        if (trabH > 0) {
          const ok = trabH >= (prog.horas - 0.25);
          bg = ok ? '#F0FDF4' : (nov ? '#F5F3FF' : '#FFFBEB');
          estado = ok
            ? `<div style="color:#16A34A;font-size:0.68rem;font-weight:700;margin-top:1px;">✓ ${trabH.toFixed(1)}h</div>`
            : `<div style="color:#D97706;font-size:0.68rem;font-weight:700;margin-top:1px;">⚠ ${trabH.toFixed(1)}h</div>`;
          if (tard) estado += `<div style="color:#D97706;font-size:0.6rem;">tarde</div>`;
        } else if (!esHoy) {
          if (nov) {
            const ns = NOV_STYLE[nov.tipo] || { bg:'#F5F3FF', color:'#7C3AED' };
            bg = ns.bg;
            estado = `<div style="color:${ns.color};font-size:0.68rem;font-weight:700;margin-top:1px;">Justificado</div>`;
          } else {
            bg = '#FEF2F2';
            estado = `<div style="color:#DC2626;font-size:0.68rem;font-weight:700;margin-top:1px;">✗ Ausente</div>`;
          }
        }
      }
      contenido = `
        <div style="font-size:0.78rem;font-weight:700;color:var(--cf-dark);line-height:1.3;">${prog.horaInicio}–${prog.horaFin}</div>
        <div style="color:var(--cf-gray-text);font-size:0.65rem;">${prog.horas.toFixed(1)}h</div>
        ${estado}${novBadge}`;
    } else if (nov) {
      // Novedad sin turno programado
      const ns = NOV_STYLE[nov.tipo] || { bg:'#F5F3FF', color:'#7C3AED', icono:'📌' };
      bg = ns.bg;
      contenido = `<div style="font-size:0.7rem;font-weight:700;color:${ns.color};line-height:1.4;">${ns.icono}<br>${esc(nov.tipo.split(' — ')[0])}</div>`;
    } else if (trabH > 0) {
      bg = '#FFFBEB';
      contenido = `<div style="color:#D97706;font-size:0.75rem;font-weight:700;">Sin prog.<br>${trabH.toFixed(1)}h</div>`;
    }

    // Los argumentos NO viajan en el HTML: se guardan acá y la celda solo lleva
    // el índice (R6-01). `celdasTurno` lo vacía el render en cada repintado.
    const i = celdasTurno.push([
      { cedula: op.cedula, nombre: op.nombre },
      fecha,
      prog ? prog.horaInicio : '',
      prog ? prog.horaFin    : '',
      nov || null,
    ]) - 1;
    return `<td style="padding:3px;">
      <div data-acc="turno" data-i="${i}"
           style="background:${bg};border-radius:7px;padding:5px 4px;text-align:center;
                  cursor:pointer;min-height:58px;display:flex;flex-direction:column;
                  align-items:center;justify-content:center;transition:filter 0.1s;"
           onmouseenter="this.style.filter='brightness(0.95)'"
           onmouseleave="this.style.filter=''">
        ${contenido}
      </div>
    </td>`;
  }

  // ── Modal turno ──
  let turnoEditando = null;
  const modalTurno     = document.getElementById('modalTurno');
  const turnoAlert     = document.getElementById('turnoAlert');
  const turnoInicioEl  = document.getElementById('turnoInicio');
  const turnoFinEl     = document.getElementById('turnoFin');
  const turnoHorasCalc = document.getElementById('turnoHorasCalc');

  function actualizarCalcHoras() {
    const ini = turnoInicioEl.value, fin = turnoFinEl.value;
    if (!ini || !fin) { turnoHorasCalc.textContent = ''; return; }
    const [h1, m1] = ini.split(':').map(Number);
    const [h2, m2] = fin.split(':').map(Number);
    let min = (h2 * 60 + m2) - (h1 * 60 + m1);
    if (min < 0) min += 1440;
    turnoHorasCalc.textContent = `Duración: ${(min / 60).toFixed(1)} horas`;
  }

  turnoInicioEl.addEventListener('change', () => { document.getElementById('turnoPreset').value = ''; actualizarCalcHoras(); });
  turnoFinEl.addEventListener('change',   () => { document.getElementById('turnoPreset').value = ''; actualizarCalcHoras(); });

  document.getElementById('novedadTipo').addEventListener('change', (e) => {
    const ext = document.getElementById('novedadExtras');
    if (e.target.value) {
      ext.classList.remove('hidden');
      ext.style.display = 'flex';
    } else {
      ext.classList.add('hidden');
      ext.style.display = 'none';
    }
  });

  document.getElementById('turnoPreset').addEventListener('change', (e) => {
    if (!e.target.value) return;
    const [ini, fin] = e.target.value.split('|');
    turnoInicioEl.value = ini;
    turnoFinEl.value    = fin;
    actualizarCalcHoras();
  });

  /**
   * Las novedades por `cedula|fecha`, UNA por día. La hoja Novedades guarda
   * también la "Tardanza justificada" que escribe el operario; si un día tiene
   * las dos, gana la de RRHH (R10-06): es la que el modal del turno edita, y con
   * la tardanza en su lugar el modal decía "Sin novedad" y guardar el turno
   * borraba la incapacidad. Si el día solo tiene la tardanza, queda la tardanza.
   * FUNCIÓN PURA.
   */
  function indiceNovedades(lista) {
    const out = {};
    (lista || []).forEach(function (n) {
      const k = n.cedula + '|' + n.fecha;
      const esTardanza = n.tipo === 'Tardanza justificada';
      if (out[k] && esTardanza && out[k].tipo !== 'Tardanza justificada') return;
      out[k] = n;
    });
    return out;
  }

  function editarTurno(op, fecha, horaInicio, horaFin, novExistente) {
    // El modal guarda el turno Y la novedad del día: pide Turnos y Asistencia = Editar.
    if (!puede(session, 'turnos', 'E') || !puede(session, 'asis', 'E')) return;
    turnoEditando = { ...op, fecha };
    const d = new Date(fecha + 'T00:00:00');
    const fechaLabel = DIAS_CORTO[(d.getDay() + 6) % 7] + ' ' +
      d.getDate() + ' ' + MESES_CORTO[d.getMonth()] + ' ' + d.getFullYear();
    const tieneturno = !!(horaInicio && horaFin);

    // Título y botón Guardar según si es creación o edición
    document.getElementById('modalTurnoTitle').textContent =
      (tieneturno ? 'Editar turno' : 'Nuevo turno') + ' — ' + fechaLabel;
    document.getElementById('turnoSaveText').textContent =
      tieneturno ? 'Guardar cambios' : 'Agregar turno';

    // "Quitar turno" solo tiene sentido si ya existe un turno
    document.getElementById('btnTurnoLibre').style.display = tieneturno ? '' : 'none';

    document.getElementById('turnoInfo').innerHTML = `<strong>${esc(op.nombre)}</strong>`;

    const sel = document.getElementById('turnoPreset');
    sel.innerHTML = '<option value="">— Personalizado —</option>';
    horariosList.forEach(h => {
      const opt = document.createElement('option');
      opt.value = h.inicio + '|' + h.fin;
      opt.textContent = h.nombre + ' (' + h.inicio + '–' + h.fin + ')';
      sel.appendChild(opt);
    });

    turnoInicioEl.value = horaInicio || '';
    turnoFinEl.value    = horaFin    || '';
    actualizarCalcHoras();

    // Cargar novedad existente
    const novTipo  = document.getElementById('novedadTipo');
    const novDesc  = document.getElementById('novedadDesc');
    const novHoras = document.getElementById('novedadHoras');
    const novExtra = document.getElementById('novedadExtras');
    novTipo.value  = novExistente ? novExistente.tipo : '';
    novDesc.value  = novExistente ? (novExistente.descripcion || '') : '';
    novHoras.value = novExistente && novExistente.horas != null ? novExistente.horas : '';
    novExtra.classList.toggle('hidden', !novExistente || !novExistente.tipo);
    novExtra.style.display = (novExistente && novExistente.tipo) ? 'flex' : 'none';

    turnoAlert.classList.add('hidden');
    modalTurno.classList.remove('hidden');
  }

  function cerrarModalTurno() { modalTurno.classList.add('hidden'); turnoEditando = null; }

  document.getElementById('modalTurnoClose').addEventListener('click', cerrarModalTurno);
  document.getElementById('btnTurnoCancel').addEventListener('click', cerrarModalTurno);
  modalTurno.addEventListener('click', e => { if (e.target === modalTurno) cerrarModalTurno(); });

  document.getElementById('btnTurnoLibre').addEventListener('click', async () => {
    if (!turnoEditando) return;
    if (!await confirmar({ titulo: 'Quitar turno', mensaje: `¿Quitar el turno de ${turnoEditando.nombre} del ${turnoEditando.fecha}? Esta acción no se puede deshacer.`, btnOk: 'Sí, quitar', peligro: true })) return;
    await guardarTurno('', '');
  });

  document.getElementById('btnTurnoSave').addEventListener('click', async () => {
    const ini = turnoInicioEl.value, fin = turnoFinEl.value;
    if (!ini || !fin) {
      turnoAlert.textContent = 'Ingresa la hora de inicio y fin';
      turnoAlert.className = 'alert alert-error';
      turnoAlert.classList.remove('hidden');
      return;
    }
    await guardarTurno(ini, fin);
  });

  async function guardarTurno(horaInicio, horaFin) {
    if (!turnoEditando) return;
    const saveText  = document.getElementById('turnoSaveText');
    const saveLoad  = document.getElementById('turnoSaveLoad');
    const saveBtn   = document.getElementById('btnTurnoSave');
    const novTipo   = document.getElementById('novedadTipo').value;
    const novDesc   = document.getElementById('novedadDesc').value.trim();
    const novHStr   = document.getElementById('novedadHoras').value;
    const novH      = novHStr !== '' ? parseFloat(novHStr) : '';

    saveText.classList.add('hidden');
    saveLoad.classList.remove('hidden');
    saveBtn.disabled = true;
    turnoAlert.classList.add('hidden');
    try {
      // Guardar turno y novedad en paralelo
      const promesas = [
        apiAdminProgramacionSet(
          token, turnoEditando.cedula, turnoEditando.nombre,
          turnoEditando.fecha, horaInicio, horaFin
        ),
        apiAdminNovedadSet(
          token, turnoEditando.cedula, turnoEditando.nombre,
          turnoEditando.fecha, novTipo, novDesc, novH
        ),
      ];
      await Promise.all(promesas);
      cerrarModalTurno();
      await cargarProgramacion();
    } catch (e) {
      const msg = (e && e.name === 'ApiError') ? e.message : 'Error de conexión. Intenta de nuevo.';
      turnoAlert.textContent = msg;
      turnoAlert.className = 'alert alert-error';
      turnoAlert.classList.remove('hidden');
      console.error('guardarTurno', e);
    } finally {
      saveText.classList.remove('hidden');
      saveLoad.classList.add('hidden');
      saveBtn.disabled = false;
    }
  }

  // ============================================================
  // TAB: ASISTENCIA
  // ============================================================

  const btnCargarAsistencia = document.getElementById('btnCargarAsistencia');
  const bodyAsistencia      = document.getElementById('bodyAsistencia');
  const asistenciaHead      = document.getElementById('asistenciaHead');
  let asistenciaData = [];

  btnCargarAsistencia.addEventListener('click', cargarAsistencia);

  async function cargarAsistencia() {
    const desde = document.getElementById('asDesde').value;
    const hasta = document.getElementById('asHasta').value;
    btnCargarAsistencia.disabled = true;
    btnCargarAsistencia.textContent = 'Buscando...';
    try {
      const res = await apiAdminAsistencia(token, desde, hasta);
      asistenciaData = res.sesiones || [];
      renderAsistencia(asistenciaData);
    } catch (e) { manejarError(e, 'cargarAsistencia'); }
    finally {
      btnCargarAsistencia.disabled = false;
      btnCargarAsistencia.textContent = 'Buscar';
    }
  }

  document.getElementById('asVista').addEventListener('change', () => {
    if (asistenciaData.length) renderAsistencia(asistenciaData);
  });
  document.getElementById('filtroOpAs').addEventListener('change', () => {
    if (asistenciaData.length) renderAsistencia(asistenciaData);
  });

  function renderAsistencia(rows) {
    const filtroAs = document.getElementById('filtroOpAs').value;
    const rowsAs = filtroAs ? rows.filter(r => String(r.cedula) === filtroAs) : rows;

    const totalHoras   = rowsAs.reduce((s, r) => s + (r.horas || 0), 0);
    const tardanzas    = rowsAs.filter(r => r.tardanzaMin > 0).length;
    const promedio     = rowsAs.length ? totalHoras / rowsAs.length : 0;

    document.getElementById('asSumHoras').textContent = totalHoras.toFixed(1) + 'h';

    const vista = document.getElementById('asVista').value;
    if (vista === 'semana') {
      const semanasUnicas = new Set(rowsAs.map(r => isoWeek(r.fecha))).size;
      const diasUnicos    = new Set(rowsAs.map(r => r.fecha)).size;
      document.getElementById('asSumSesionesLabel').textContent = 'Semanas';
      document.getElementById('asSumPromedioLabel').textContent = 'Días trabajados';
      document.getElementById('asSumSesiones').textContent  = semanasUnicas;
      document.getElementById('asSumTardanzas').textContent = tardanzas;
      document.getElementById('asSumPromedio').textContent  = diasUnicos;
      renderAsistenciaSemana(rowsAs);
    } else {
      document.getElementById('asSumSesionesLabel').textContent = 'Sesiones';
      document.getElementById('asSumPromedioLabel').textContent = 'Prom. horas/sesión';
      document.getElementById('asSumSesiones').textContent  = rowsAs.length;
      document.getElementById('asSumTardanzas').textContent = tardanzas;
      document.getElementById('asSumPromedio').textContent  = promedio.toFixed(1) + 'h';
      renderAsistenciaDetalle(rowsAs);
    }
  }

  function renderAsistenciaDetalle(rows) {
    document.getElementById('asTituloTabla').textContent = 'Detalle por sesión';
    asistenciaHead.innerHTML = `<tr>
      <th>Nombre</th><th>Fecha</th><th>Entrada</th><th>Salida</th>
      <th>Horas</th><th>Tardanza</th><th>Horario</th><th></th>
    </tr>`;
    if (!rows.length) {
      bodyAsistencia.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--cf-gray-text);padding:32px;">Sin sesiones para el período seleccionado</td></tr>';
      return;
    }
    bodyAsistencia.innerHTML = rows.map((r, idx) => {
      const tarde = r.tardanzaMin > 0;
      const rowStyle = tarde ? 'background:#FFF7ED;' : '';
      const tardLabel = tarde
        ? `<span style="color:#D97706;font-weight:700;">+${r.tardanzaMin} min</span>`
        : '<span style="color:var(--cf-gray-text);">—</span>';
      return `<tr style="${rowStyle}">
        <td><strong>${esc(r.nombre)}</strong></td>
        <td>${esc(r.fecha)}</td>
        <td style="font-weight:700;">${fmtHora(r.horaEnt)}</td>
        <td style="font-weight:700;">${fmtHora(r.horaSal)}</td>
        <td style="font-weight:800;color:var(--cf-dark);">${(r.horas||0).toFixed(2)}h</td>
        <td>${tardLabel}</td>
        <td>${fmtHorario(r.horario)}</td>
        <td>
          <button class="btn btn-ghost btn-sm btn-edit-sesion" data-idx="${idx}"
            style="padding:4px 10px;font-size:0.75rem;">✏️</button>
        </td>
      </tr>`;
    }).join('');
  }

  // ── Modal editar sesión ──────────────────────────────────────
  const modalEditSesion    = document.getElementById('modalEditSesion');
  const editSesionError    = document.getElementById('editSesionError');
  let   sesionEditando     = null; // fila original que se está editando

  function abrirEditSesion(idx) {
    if (!puede(session, 'asis', 'E')) return;   // corregir la hora es Asistencia = Editar
    const r = asistenciaData[idx];
    if (!r) return;
    sesionEditando = r;

    // Detectar si la sesión cruzó medianoche (horaSal < horaEnt)
    const horaEntStr = (r.horaEnt || '').slice(0, 5);
    const horaSalStr = (r.horaSal || '').slice(0, 5);
    const cruceMedNoche = horaSalStr && horaEntStr && horaSalStr < horaEntStr;
    const fechaSalDefecto = cruceMedNoche
      ? (() => { const d = new Date(r.fecha + 'T12:00:00'); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); })()
      : r.fecha;

    document.getElementById('editSesionInfo').innerHTML =
      `<strong>${esc(r.nombre)}</strong> · ${esc(r.fecha)}<br>` +
      `Horario detectado: <em>${fmtHorario(r.horario)}</em>` +
      (cruceMedNoche ? ' <span style="color:var(--cf-warning);font-size:0.78rem;">· turno nocturno</span>' : '');

    document.getElementById('editSesionFechaEnt').value = r.fecha;
    document.getElementById('editSesionHoraEnt').value  = horaEntStr;
    document.getElementById('editSesionFechaSal').value = fechaSalDefecto;
    document.getElementById('editSesionHoraSal').value  = horaSalStr;
    editSesionError.classList.add('hidden');
    modalEditSesion.classList.remove('hidden');
  }

  function cerrarEditSesion() {
    modalEditSesion.classList.add('hidden');
    sesionEditando = null;
  }

  document.getElementById('modalEditSesionClose').addEventListener('click', cerrarEditSesion);
  document.getElementById('modalEditSesionCancel').addEventListener('click', cerrarEditSesion);

  document.getElementById('modalEditSesionSave').addEventListener('click', async () => {
    if (!sesionEditando) return;
    const horaEnt = document.getElementById('editSesionHoraEnt').value;
    const horaSal = document.getElementById('editSesionHoraSal').value;
    if (!horaEnt || !horaSal) {
      editSesionError.textContent = 'Completa ambas horas.';
      editSesionError.classList.remove('hidden');
      return;
    }
    editSesionError.classList.add('hidden');
    const btnSave = document.getElementById('modalEditSesionSave');
    btnSave.disabled = true; btnSave.textContent = 'Guardando...';
    try {
      const fechaSal = document.getElementById('editSesionFechaSal').value;
      if (!fechaSal) {
        editSesionError.textContent = 'Completa la fecha de salida.';
        editSesionError.classList.remove('hidden');
        return;
      }
      const res = await apiAdminSesionUpdate(
        token,
        sesionEditando.cedula,
        sesionEditando.fecha,
        sesionEditando.horaEnt,   // hora original para identificar la sesión (backend slice(0,5))
        horaEnt,                  // HH:MM del input, sin :00
        horaSal,                  // HH:MM del input, sin :00
        fechaSal,                 // fecha de salida (puede ser día siguiente)
      );
      if (res.error) throw new Error(res.error);
      cerrarEditSesion();
      toast('Sesión actualizada correctamente', 'success');
      await cargarAsistencia(); // refresca la tabla
    } catch (e) {
      editSesionError.textContent = e.message || 'Error al guardar.';
      editSesionError.classList.remove('hidden');
    } finally {
      btnSave.disabled = false; btnSave.textContent = 'Guardar';
    }
  });

  // Delegación de eventos para los botones ✏️ (generados dinámicamente)
  bodyAsistencia.addEventListener('click', e => {
    const btn = e.target.closest('.btn-edit-sesion');
    if (btn) abrirEditSesion(parseInt(btn.dataset.idx, 10));
  });

  function renderAsistenciaSemana(rows) {
    document.getElementById('asTituloTabla').textContent = 'Resumen por semana';
    asistenciaHead.innerHTML = `<tr>
      <th>Nombre</th><th>Semana</th><th>Días trab.</th>
      <th>Horas totales</th><th>Máx. legal</th><th>Jornada</th><th>Tardanzas</th>
    </tr>`;
    if (!rows.length) {
      bodyAsistencia.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--cf-gray-text);padding:32px;">Sin sesiones para el período seleccionado</td></tr>';
      return;
    }

    // Agrupar por operario + semana ISO
    const grupos = {};
    rows.forEach(r => {
      const sem   = isoWeek(r.fecha);
      const key   = r.cedula + '|' + sem;
      if (!grupos[key]) grupos[key] = { nombre: r.nombre, cedula: r.cedula, semana: sem, fechaRef: r.fecha, sesiones: [] };
      grupos[key].sesiones.push(r);
      if (r.fecha > grupos[key].fechaRef) grupos[key].fechaRef = r.fecha;   // semana de transición → aplica el máx más reciente
    });

    const filas = Object.values(grupos).sort((a, b) =>
      a.semana.localeCompare(b.semana) || a.nombre.localeCompare(b.nombre)
    );

    bodyAsistencia.innerHTML = filas.map(g => {
      const horas     = g.sesiones.reduce((s, r) => s + (r.horas || 0), 0);
      const { horasLimpias, diasPausa, horasOrdin } = jornadaOrdinariaSemana(g.sesiones, PAUSA_ALIMENTACION_H);
      const maxLegal   = jornadaMaxSemanal(g.fechaRef);
      const exceso     = horasOrdin - maxLegal;
      const desglose   = `${horasLimpias.toFixed(1)}h de presencia − ${(diasPausa * PAUSA_ALIMENTACION_H * 60).toFixed(0)} min de alimentación = ${horasOrdin.toFixed(1)}h ordinarias`;
      const jornadaLabel = exceso > 0.05
        ? `<span style="color:#DC2626;font-weight:800;" title="${desglose}. Lo que excede el máximo legal es trabajo suplementario (Ley 2101).">+${exceso.toFixed(1)}h sobre el máx.</span>`
        : `<span style="color:#16A34A;font-weight:700;" title="${desglose}">✓ dentro</span>`;
      const tardes    = g.sesiones.filter(r => r.tardanzaMin > 0).length;
      const diasUnicos = [...new Set(g.sesiones.map(r => r.fecha))].length;
      const rowStyle  = exceso > 0.05 ? 'background:#FEF2F2;' : (tardes > 0 ? 'background:#FFF7ED;' : '');
      const tardeLabel = tardes > 0
        ? `<span style="color:#D97706;font-weight:700;">${tardes}</span>`
        : '<span style="color:var(--cf-gray-text);">0</span>';
      const horasTitle = ` title="${desglose}"`;
      return `<tr style="${rowStyle}">
        <td><strong>${esc(g.nombre)}</strong></td>
        <td style="font-size:0.85rem;color:var(--cf-gray-text);">${esc(g.semana)}</td>
        <td style="font-weight:700;">${diasUnicos}</td>
        <td style="font-weight:800;color:var(--cf-dark);"${horasTitle}>${horas.toFixed(1)}h</td>
        <td style="color:var(--cf-gray-text);">${maxLegal}h</td>
        <td>${jornadaLabel}</td>
        <td>${tardeLabel}</td>
      </tr>`;
    }).join('');
  }

  // Pausa de alimentación: 15 min por turno que NO computan como jornada.
  // Con los turnos actuales (7,5h L-V + 6h sáb = 43,5h de presencia), descontando
  // la pausa quedan exactamente 42h ordinarias — el máximo legal vigente.
  const PAUSA_ALIMENTACION_H = 0.25;

  // La jornada ordinaria de una semana, para el control legal. Base: horas
  // LIMPIAS — se excluyen mispunches evidentes (sesiones ≥16h = salida del día
  // siguiente; <2 min = marcación duplicada) para no declarar un "exceso de
  // jornada" por un error de marcación. Jornada ordinaria = presencia limpia −
  // la pausa de alimentación UNA vez por día trabajado, no por sesión: salir y
  // volver a entrar el mismo día no es otra pausa, y contarla así escondía
  // exceso (+3,8h en vez de +5,0h con cada día partido en dos, R13-11).
  function jornadaOrdinariaSemana(sesiones, pausaH) {
    let horasLimpias = 0;
    const dias = new Set();
    sesiones.forEach(r => {
      const h = r.horas || 0;
      if (h >= 16 || h * 60 < 2) return;
      horasLimpias += h; dias.add(r.fecha);
    });
    return { horasLimpias, diasPausa: dias.size, horasOrdin: horasLimpias - dias.size * pausaH };
  }

  // Ley 2101 de 2021 — jornada máxima legal semanal (espejo de getJornadaMaxSemanal
  // en Code.gs; fechas fijadas por la ley, última fase: 42h desde 15-jul-2026).
  function jornadaMaxSemanal(fechaISO) {
    if (fechaISO >= '2026-07-15') return 42;
    if (fechaISO >= '2025-07-15') return 44;
    if (fechaISO >= '2024-07-15') return 46;
    if (fechaISO >= '2023-07-15') return 47;
    return 48;
  }

  function isoWeek(dateStr) {
    const d    = new Date(dateStr + 'T00:00:00');
    const thu  = new Date(d);
    thu.setDate(d.getDate() - ((d.getDay() + 6) % 7) + 3); // Jueves de la semana ISO
    const jan4 = new Date(thu.getFullYear(), 0, 4);
    const wk   = 1 + Math.round((thu - jan4) / 604800000);
    return thu.getFullYear() + '-S' + String(wk).padStart(2, '0');
  }

  document.getElementById('btnExportAs').addEventListener('click', () => {
    const vista = document.getElementById('asVista').value;
    if (vista === 'semana') {
      // Exportar resumen semanal
      const grupos = {};
      asistenciaData.forEach(r => {
        const sem = isoWeek(r.fecha);
        const key = r.cedula + '|' + sem;
        if (!grupos[key]) grupos[key] = { nombre: r.nombre, cedula: r.cedula, semana: sem, horas: 0, dias: new Set(), tardanzas: 0 };
        grupos[key].horas += r.horas || 0;
        grupos[key].dias.add(r.fecha);
        if (r.tardanzaMin > 0) grupos[key].tardanzas++;
      });
      const flat = Object.values(grupos).map(g => ({
        nombre: g.nombre, cedula: g.cedula, semana: g.semana,
        diasTrabajados: g.dias.size, horasTotales: g.horas.toFixed(2), tardanzas: g.tardanzas,
      }));
      exportCSV(flat, ['nombre','cedula','semana','diasTrabajados','horasTotales','tardanzas'], 'asistencia-semana');
    } else {
      exportCSV(asistenciaData, ['nombre','cedula','fecha','horaEnt','horaSal','horas','tardanzaMin','horario'], 'asistencia-detalle');
    }
  });

  // ============================================================
  // TAB: OPERARIOS
  // ============================================================

  let sesionesAbiertasData = [];   // se rellena en cargarSesionesAbiertas()
  let sedesActivas = [];           // nombres de las sedes activas, de la misma respuesta (24-nov)

  async function cargarOperarios() {
    try {
      const resOp = await apiAdminOperariosList(token);
      avisarSiBackendSinRoles(resOp.operarios || []);
      renderOperarios(resOp.operarios || []);
    } catch (e) { manejarError(e, 'cargarOperarios'); }
  }

  /**
   * El backend con roles devuelve `rol` en cada usuario. Si no viene, la Web App
   * está sirviendo una versión VIEJA del código —el editor tiene la nueva, pero
   * nadie publicó "Nueva versión"— y cambiar a alguien a Administrativo lo deja
   * como Operario sin ningún error: el backend viejo no conoce `rol`, escribe
   * `admin = falso`, y así se lee al volver. Pasó en producción el 25-sep. Se
   * dice en la pantalla en vez de dejar que parezca un fallo del formulario.
   */
  function avisarSiBackendSinRoles(operarios) {
    const el = document.getElementById('avisoSinRoles');
    if (!el) return;
    const sinRoles = operarios.length > 0 && operarios.every((o) => !('rol' in o));
    el.classList.toggle('hidden', !sinRoles);
    if (sinRoles) {
      el.innerHTML = '<strong>El servidor todavía no tiene los roles.</strong> La Web App está en una versión ' +
        'anterior del código, así que cambiar a alguien a Administrativo no se guarda. En Apps Script: ' +
        '<em>Implementar → Administrar implementaciones → editar → Nueva versión → Implementar</em>.';
    }
  }

  function renderOperarios(operarios) {
    document.getElementById('operariosCount').textContent = operarios.length + ' operarios';
    const body = document.getElementById('bodyOperarios');
    if (!operarios.length) {
      body.innerHTML = '<tr><td colspan="6"><div class="empty-state"><p>No hay operarios. Agrega el primero.</p></div></td></tr>';
      return;
    }
    operariosRender = operarios;
    body.innerHTML = operarios.map((op, i) => {
      const bloqueadoBadge = op.bloqueado
        ? '<span class="badge badge-inactive" style="margin-left:6px;font-size:0.65rem;background:#FEF2F2;color:#DC2626;border:1px solid #FECACA;">BLOQUEADO</span>'
        : '';
      const rol = rolDeSesion(op);
      const adminBadge = rol === 'DIRECCION'
        ? '<span class="badge badge-active" style="margin-left:6px;font-size:0.65rem;">DIRECCIÓN</span>'
        : (rol === 'ADMINISTRATIVO'
          ? '<span class="badge" style="margin-left:6px;font-size:0.65rem;background:#EDE9FE;color:#6D28D9;">ADMINISTRATIVO</span>'
          : '');
      const btnDesbloquear = op.bloqueado
        ? `<button class="btn btn-ghost btn-sm" data-acc="desbloquear" data-i="${i}" style="color:#DC2626;border-color:#FECACA;">Desbloquear</button>`
        : '';
      return `
      <tr>
        <td>
          <strong>${esc(op.nombre)}</strong>${adminBadge}${bloqueadoBadge}
        </td>
        <td style="color:var(--cf-gray-text);">${esc(String(op.cedula))}</td>
        <td>${esc(op.cargo || '—')}</td>
        <td>${fmtHorario(op.horario)}</td>
        <td><span class="badge ${op.activo ? 'badge-active' : 'badge-inactive'}">${op.activo ? 'Activo' : 'Inactivo'}</span></td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm" data-acc="editar" data-i="${i}">Editar</button>
          <button class="btn btn-primary btn-sm" data-acc="marcar" data-i="${i}" style="background:var(--cf-dark);border-color:var(--cf-dark);">Asistencia</button>
          <button class="btn btn-ghost btn-sm" data-acc="reporte" data-i="${i}">Reporte</button>
          ${btnDesbloquear}
        </td>
      </tr>`;
    }).join('');
  }

  function poblarFiltrosOperario() {
    ['filtroOpReg', 'filtroOpAs', 'filtroOpHE'].forEach(id => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const actual = sel.value;
      sel.innerHTML = '<option value="">Todos los operarios</option>';
      operariosCache.forEach(op => {
        const opt = document.createElement('option');
        opt.value = String(op.cedula);
        opt.textContent = op.nombre;
        sel.appendChild(opt);
      });
      if (actual) sel.value = actual;
    });
  }

  function poblarSelectHorario(sel, horarios) {
    const current = sel.value;
    sel.innerHTML = '<option value="">Sin asignar</option>';
    horarios.forEach(h => {
      const opt = document.createElement('option');
      opt.value = h.nombre;
      opt.textContent = h.nombre + ' (' + h.inicio + '–' + h.fin + ')';
      sel.appendChild(opt);
    });
    if (current) sel.value = current;
  }

  cargarOperarios();
  // sesionesAbiertasData se carga al hacer clic en el tab Operarios (lazy)

  // ── Modal operario ──
  const modal        = document.getElementById('modalOperario');
  const formOperario = document.getElementById('formOperario');
  const modalTitle   = document.getElementById('modalTitle');
  const modalError   = document.getElementById('modalError');

  function abrirModal(operario) {
    operarioEditar = operario || null;
    modalTitle.textContent = operario ? 'Editar operario' : 'Nuevo operario';
    document.getElementById('opFila').value   = operario ? operario.fila : '';
    document.getElementById('opNombre').value = operario ? operario.nombre : '';
    document.getElementById('opCedula').value = operario ? operario.cedula : '';
    document.getElementById('opCargo').value  = operario ? (operario.cargo || '') : '';
    document.getElementById('opEmail').value  = operario ? (operario.email || '') : '';
    document.getElementById('opActivo').checked = operario ? operario.activo : true;
    // Sin el dato (backend viejo, o nuevo usuario) se muestra marcada: vacía es sí.
    document.getElementById('opRecibeReporte').checked = operario ? operario.recibeReporte !== false : true;
    document.getElementById('opRol').value      = operario ? rolDeSesion(operario) : 'OPERARIO';
    poblarSelectHorario(document.getElementById('opHorario'), horariosList);
    document.getElementById('opHorario').value = operario ? (operario.horario || '') : '';
    modalError.classList.add('hidden');
    // La clave (PLAN_ACCESO paso 2): al crear, la genera el sistema; al editar,
    // el botón genera una temporal. A uno mismo no: para eso está "Cambiar clave".
    const propio = !!operario && String(operario.cedula) === String(session.cedula);
    document.getElementById('opClaveNuevo').classList.toggle('hidden', !!operario);
    document.getElementById('btnClaveTemporal').classList.toggle('hidden', !operario || propio);
    actualizarEmailVisible();
    modal.classList.remove('hidden');
    document.getElementById('opNombre').focus();
  }

  function cerrarModal() { modal.classList.add('hidden'); operarioEditar = null; }

  /** Muestra una clave temporal UNA vez. `prompt` y no `alert`: deja el texto
   *  seleccionado para copiarlo, que es lo que hay que hacer con él. */
  function mostrarClaveTemporal(nombre, clave) {
    window.prompt('Clave temporal de ' + nombre + '. Cópiala y dásela: no se vuelve a mostrar.\n' +
                  'Al entrar con ella, tendrá que poner la suya.', clave);
  }

  document.getElementById('btnClaveTemporal').addEventListener('click', async () => {
    if (!operarioEditar) return;
    if (!await confirmar({
      titulo: 'Generar clave temporal',
      mensaje: 'La clave actual de ' + operarioEditar.nombre + ' deja de servir y se cierran sus sesiones. ' +
               'Le darás la temporal, y al entrar tendrá que poner la suya.',
      btnOk: 'Generar',
    })) return;
    try {
      const r = await apiAdminClaveTemporal(token, operarioEditar.cedula);
      mostrarClaveTemporal(operarioEditar.nombre, r.clave);
    } catch (e) {
      modalError.textContent = (e && e.name === 'ApiError') ? e.message : 'Error de conexión';
      modalError.classList.remove('hidden');
    }
  });

  // El correo: obligatorio para quien no es operario —con él recupera la clave—
  // y opcional para el operario, que sin él la recupera con Recursos Humanos.
  const rolElegido = () => document.getElementById('opRol').value || 'OPERARIO';
  function actualizarEmailVisible() {
    const rol = rolElegido();
    document.getElementById('opEmailGroup').style.display = '';
    // El reporte diario lo recibe solo Dirección, y cada directivo elige.
    document.getElementById('opRecibeGroup').style.display = rol === 'DIRECCION' ? '' : 'none';
    document.getElementById('opEmailPara').textContent = rol === 'DIRECCION'
      ? '(obligatorio: reporte diario y recuperar la clave)'
      : (rol === 'ADMINISTRATIVO' ? '(obligatorio: para recuperar la clave)' : '(opcional: para recuperar la clave)');
  }
  document.getElementById('opRol').addEventListener('change', actualizarEmailVisible);

  function abrirEditar(op) { abrirModal(op); }

  // ── Marcar por operario ──
  let operarioMarcar = null;
  const modalMarcar        = document.getElementById('modalMarcar');
  const marcarAlert        = document.getElementById('marcarAlert');
  const marcarBtnText      = document.getElementById('marcarBtnText');
  const marcarBtnLoading   = document.getElementById('marcarBtnLoading');
  const btnMarcarConfirm   = document.getElementById('btnMarcarConfirm');

  function abrirModalMarcar(op) {
    operarioMarcar = op;
    const inicial = op.nombre.trim()[0] || '?';
    document.getElementById('marcarAvatar').textContent  = inicial.toUpperCase();
    document.getElementById('marcarNombre').textContent  = op.nombre;
    document.getElementById('marcarCedula').textContent  = 'Cédula: ' + op.cedula;

    // Pre-fill fecha y hora con el momento actual
    const ahora = new Date();
    document.getElementById('marcarFecha').value = fmtDate(ahora);
    document.getElementById('marcarHora').value  =
      String(ahora.getHours()).padStart(2, '0') + ':' + String(ahora.getMinutes()).padStart(2, '0');

    // Inferir el estado desde sesionesAbiertasData si ya fue cargado
    const sesionAbierta = sesionesAbiertasData.find(s => String(s.cedula) === String(op.cedula));
    let estadoHtml;
    if (sesionAbierta) {
      estadoHtml = `Tiene sesión <strong>abierta</strong> desde las ${esc(sesionAbierta.hora.slice(0,5))} del ${esc(sesionAbierta.fecha)}. Se registrará <strong style="color:#DC2626;">SALIDA</strong>.`;
    } else if (sesionesAbiertasData.length > 0 || sesionesAbiertasData._loaded) {
      estadoHtml = `Sin sesión activa. Se registrará <strong style="color:#16A34A;">ENTRADA</strong>.`;
    } else {
      estadoHtml = `El sistema registrará <strong>Entrada</strong> o <strong>Salida</strong> automáticamente según el último registro del operario.`;
    }
    document.getElementById('marcarEstado').innerHTML = estadoHtml +
      ' <span style="color:var(--cf-gray-text);font-size:0.78rem;">Ajusta la fecha/hora si el operario olvidó marcar a tiempo.</span>';

    // La sede (24-nov): con una sola activa no se pregunta (el servidor usa
    // esa). Con varias se elige; una salida propone la sede de su entrada.
    const selSede = document.getElementById('marcarSede');
    const wrapSede = document.getElementById('marcarSedeWrap');
    const propuesta = sesionAbierta && sesionAbierta.sede ? sesionAbierta.sede : '';
    selSede.innerHTML = '<option value="">Elige la sede…</option>' +
      sedesActivas.map(n => `<option value="${esc(n)}"${n === propuesta ? ' selected' : ''}>${esc(n)}</option>`).join('');
    wrapSede.classList.toggle('hidden', sedesActivas.length < 2);

    marcarAlert.classList.add('hidden');
    marcarBtnText.classList.remove('hidden');
    marcarBtnLoading.classList.add('hidden');
    btnMarcarConfirm.disabled = false;
    modalMarcar.classList.remove('hidden');
  }

  function cerrarModalMarcar() {
    modalMarcar.classList.add('hidden');
    operarioMarcar = null;
  }

  function abrirMarcar(op) { abrirModalMarcar(op); }

  document.getElementById('modalMarcarClose').addEventListener('click', cerrarModalMarcar);
  document.getElementById('btnMarcarCancel').addEventListener('click', cerrarModalMarcar);
  modalMarcar.addEventListener('click', (e) => { if (e.target === modalMarcar) cerrarModalMarcar(); });

  btnMarcarConfirm.addEventListener('click', async () => {
    if (!operarioMarcar) return;
    const sede = document.getElementById('marcarSede').value;
    if (sedesActivas.length > 1 && !sede) {
      marcarAlert.textContent = 'Elige en qué sede está el operario.';
      marcarAlert.className = 'alert alert-error';
      return;
    }
    marcarAlert.classList.add('hidden');
    marcarBtnText.classList.add('hidden');
    marcarBtnLoading.classList.remove('hidden');
    btnMarcarConfirm.disabled = true;

    const fechaOverride = document.getElementById('marcarFecha').value;
    const horaOverride  = document.getElementById('marcarHora').value;

    try {
      const res = await apiAdminMarcarPorOperario(token, operarioMarcar.cedula, fechaOverride, horaOverride, sede);
      cerrarModalMarcar();
      const horaMsg = res.horaAjustada
        ? ` (hora ajustada: ${horaOverride} del ${fechaOverride})`
        : '';
      toast(`${res.nombre}: ${res.tipo} registrada a las ${String(res.hora).slice(0,5)} del ${res.fecha}${horaMsg}`, 'success');
      await cargarOperarios();
      cargarSesionesAbiertas();
    } catch (e) {
      const msg = (e && e.name === 'ApiError') ? e.message : 'Error de conexión. Intenta de nuevo.';
      marcarAlert.textContent = msg;
      marcarAlert.className = 'alert alert-error';
      marcarAlert.classList.remove('hidden');
      console.error('marcarPorOperario', e);
    } finally {
      marcarBtnText.classList.remove('hidden');
      marcarBtnLoading.classList.add('hidden');
      btnMarcarConfirm.disabled = false;
    }
  });

  // ── Desbloquear operario ──
  async function desbloquearOperario(op) {
    if (!await confirmar({ titulo: 'Desbloquear operario', mensaje: `¿Desbloquear la cuenta de ${op.nombre}? El operario podrá volver a iniciar sesión.`, btnOk: 'Desbloquear' })) return;
    try {
      await apiAdminDesbloquear(token, op.cedula);
      toast(`Cuenta de ${op.nombre} desbloqueada correctamente.`, 'success');
      await cargarOperarios();
    } catch (e) { manejarError(e, 'desbloquearOperario'); }
  }

  // ── Modal reporte PDF ──
  let operarioParaReporte = null;
  const modalReporte = document.getElementById('modalReporte');

  function abrirReporte(op) {
    operarioParaReporte = op;
    document.getElementById('reporteOperarioInfo').innerHTML =
      '<strong>' + esc(op.nombre) + '</strong> &nbsp;·&nbsp; Cédula: ' + esc(String(op.cedula));
    const ahora = new Date();
    document.getElementById('reporteMes').value =
      ahora.getFullYear() + '-' + String(ahora.getMonth() + 1).padStart(2, '0');
    modalReporte.classList.remove('hidden');
  }

  function cerrarModalReporte() { modalReporte.classList.add('hidden'); operarioParaReporte = null; }
  document.getElementById('modalReporteClose').addEventListener('click', cerrarModalReporte);
  document.getElementById('btnReporteCancel').addEventListener('click', cerrarModalReporte);
  modalReporte.addEventListener('click', e => { if (e.target === modalReporte) cerrarModalReporte(); });

  document.getElementById('btnReporteGenerar').addEventListener('click', async () => {
    if (!operarioParaReporte) return;
    const mes = document.getElementById('reporteMes').value;
    if (!mes) { toast('Selecciona un mes', 'warning'); return; }
    const btnText    = document.getElementById('reporteBtnText');
    const btnLoading = document.getElementById('reporteBtnLoading');
    const btn        = document.getElementById('btnReporteGenerar');
    btn.disabled = true;
    btnText.classList.add('hidden');
    btnLoading.classList.remove('hidden');
    try {
      const res = await apiAdminReportePdf(token, operarioParaReporte.cedula, mes);
      descargarBase64(res.pdf, res.filename);
      cerrarModalReporte();
      toast('Reporte descargado: ' + res.filename, 'success');
    } catch (e) { manejarError(e, 'reportePdf'); }
    finally {
      btn.disabled = false;
      btnText.classList.remove('hidden');
      btnLoading.classList.add('hidden');
    }
  });

  document.getElementById('btnNuevoOperario').addEventListener('click', () => abrirModal(null));
  document.getElementById('modalClose').addEventListener('click', cerrarModal);
  document.getElementById('btnModalCancel').addEventListener('click', cerrarModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) cerrarModal(); });

  formOperario.addEventListener('submit', async (e) => {
    e.preventDefault();
    modalError.classList.add('hidden');

    const nombre  = document.getElementById('opNombre').value.trim();
    const cedula  = document.getElementById('opCedula').value.trim();
    const cargo   = document.getElementById('opCargo').value.trim();
    const horario = document.getElementById('opHorario').value;
    const email   = document.getElementById('opEmail').value.trim();
    const activo  = document.getElementById('opActivo').checked;
    const recibeReporte = document.getElementById('opRecibeReporte').checked;
    const rol     = rolElegido();
    const fila    = document.getElementById('opFila').value;

    if (!nombre || !cedula) {
      modalError.textContent = 'Nombre y cédula son obligatorios';
      modalError.classList.remove('hidden');
      return;
    }
    // El correo: obligatorio para quien no es operario (con él recupera la clave).
    // El backend lo valida igual, y además que sea único; aquí se dice antes.
    if (rol !== 'OPERARIO' && !email) {
      modalError.textContent = 'Dirección y Administrativo necesitan correo: con él recuperan la clave.';
      modalError.classList.remove('hidden');
      return;
    }

    const saveText = document.querySelector('.btn-save-text');
    const saveLoad = document.querySelector('.btn-save-loading');
    saveText.classList.add('hidden');
    saveLoad.classList.remove('hidden');
    document.getElementById('btnModalSave').disabled = true;

    try {
      // `esAdmin` va en espejo del rol: un backend todavía sin roles lo entiende.
      const operario = { nombre, cedula, cargo, horario, email, activo, rol, esAdmin: rol === 'DIRECCION',
                         // Solo cuenta para Dirección; a los demás no se les manda y queda como está.
                         recibeReporte: rol === 'DIRECCION' ? recibeReporte : undefined };
      if (operarioEditar) {
        // cedulaOriginal identifica la FILA; `cedula` es el valor nuevo (el campo
        // es editable, así que pueden diferir cuando se corrige un dígito). El
        // backend rechaza el guardado si la fila dejó de corresponder a esta
        // cédula — sin eso, una lista desactualizada sobrescribía a otra persona
        // (hallazgo R3-08).
        await apiAdminOperarioUpdate(token, {
          ...operario,
          fila: parseInt(fila),
          cedulaOriginal: operarioEditar.cedula,
        });
      } else {
        const r = await apiAdminOperarioAdd(token, operario);
        // La clave temporal se muestra UNA vez (PLAN_ACCESO §5.3): después del
        // guardado, para que el modal ya no esté encima.
        if (r && r.claveTemporal) setTimeout(() => mostrarClaveTemporal(nombre, r.claveTemporal), 0);
      }
      cerrarModal();
      await cargarOperarios();
      // Refrescar cache de filtros
      try {
        const resOp = await apiAdminOperariosList(token);
        if (resOp.ok) {
          operariosCache = (resOp.operarios || []).filter(o => o.activo);
          poblarFiltrosOperario();
        }
      } catch { /* silent — no crítico */ }
    } catch (e) {
      const msg = (e && e.name === 'ApiError') ? e.message : 'Error de conexión';
      modalError.textContent = msg;
      modalError.classList.remove('hidden');
      console.error('formOperario', e);
    } finally {
      saveText.classList.remove('hidden');
      saveLoad.classList.add('hidden');
      document.getElementById('btnModalSave').disabled = false;
    }
  });

  // ============================================================
  // TAB: OPERARIOS — Sesiones abiertas
  // ============================================================

  async function cargarSesionesAbiertas() {
    const body = document.getElementById('sesionesAbiertasBody');
    body.innerHTML = '<span style="color:var(--cf-gray-text);font-size:0.82rem;">Cargando...</span>';
    try {
      const res = await apiAdminSesionesAbiertas(token);
      sesionesAbiertasData = res.sesiones || [];
      sesionesAbiertasData._loaded = true; // marca que ya fue consultado
      if (res.sedes && res.sedes.length) sedesActivas = res.sedes;
      renderSesionesAbiertas(sesionesAbiertasData);
    } catch (e) {
      body.innerHTML = '<span style="color:#DC2626;font-size:0.82rem;">Error al cargar sesiones abiertas.</span>';
    }
  }

  function renderSesionesAbiertas(sesiones) {
    const body    = document.getElementById('sesionesAbiertasBody');
    const counter = document.getElementById('sesionesCount');
    counter.textContent = sesiones.length;
    counter.style.background = sesiones.length > 0 ? '#FEF9C3' : '#F0FDF4';
    counter.style.color      = sesiones.length > 0 ? '#92400E' : '#15803D';

    if (!sesiones.length) {
      body.innerHTML = '<div style="padding:10px 14px;background:#F0FDF4;border-radius:8px;color:#15803D;font-size:0.82rem;font-weight:600;">✓ Sin sesiones abiertas. Todos los operarios marcaron salida.</div>';
      return;
    }

    const ahora = new Date();
    sesionesRender = sesiones;
    // Cuántos hay en cada sede (24-nov). Las entradas de antes de las sedes no
    // dicen dónde: van aparte, sin adivinar.
    const porSede = {};
    sesiones.forEach(s => { const k = s.sede || 'Sede sin registrar'; porSede[k] = (porSede[k] || 0) + 1; });
    const resumenSedes = '<div style="font-size:0.8rem;font-weight:700;color:var(--cf-dark);margin-bottom:8px;">' +
      Object.keys(porSede).sort().map(k => '📍 ' + esc(k) + ': ' + porSede[k]).join(' &nbsp;·&nbsp; ') + '</div>';
    body.innerHTML = resumenSedes + '<div style="display:flex;flex-wrap:wrap;gap:10px;">' +
      sesiones.map((s, i) => {
        const entradaDt = new Date(s.fecha + 'T' + (s.hora.length === 5 ? s.hora + ':00' : s.hora));
        const diffMs = ahora - entradaDt;
        const diffH  = Math.max(0, Math.floor(diffMs / 3600000));
        const diffM  = Math.max(0, Math.floor((diffMs % 3600000) / 60000));
        const tiempoLabel = diffH > 0 ? `${diffH}h ${diffM}m` : `${diffM}m`;
        const esLargo = diffH >= 10;
        const bgCard  = esLargo ? '#FEF2F2' : '#FFFBEB';
        const bdCard  = esLargo ? '#FECACA' : '#FDE68A';
        const colorT  = esLargo ? '#DC2626' : '#D97706';
        const bgAv    = esLargo ? '#DC2626' : '#D97706';
        const inicial = esc((s.nombre.trim()[0] || '?').toUpperCase());
        return `<div style="background:${bgCard};border:1px solid ${bdCard};border-radius:10px;padding:10px 14px;display:flex;align-items:center;gap:12px;min-width:230px;max-width:280px;">
          <div style="width:36px;height:36px;border-radius:50%;background:${bgAv};color:#fff;font-weight:800;font-size:0.9rem;display:flex;align-items:center;justify-content:center;flex-shrink:0;">${inicial}</div>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:0.85rem;color:var(--cf-dark);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(s.nombre)}</div>
            <div style="font-size:0.72rem;color:var(--cf-gray-text);">Entró: ${esc(s.fecha)} ${esc(s.hora.slice(0,5))}</div>
            <div style="font-size:0.72rem;font-weight:700;color:var(--cf-dark);">📍 ${s.sede ? esc(s.sede) : 'Sede sin registrar'}</div>
            <div style="font-size:0.75rem;font-weight:700;color:${colorT};">⏱ ${tiempoLabel}${esLargo ? ' ⚠ larga' : ''}</div>
          </div>
          <button class="btn btn-primary btn-sm" data-acc="cerrar" data-i="${i}" style="font-size:0.72rem;padding:5px 10px;background:var(--cf-dark);border-color:var(--cf-dark);flex-shrink:0;">Cerrar</button>
        </div>`;
      }).join('') + '</div>';
  }

  document.getElementById('btnRefreshSesiones').addEventListener('click', cargarSesionesAbiertas);

  // ── Eliminar registro individual ──
  async function eliminarRegistro(timestampReg) {
    // Busca los datos de display en el array ya cargado (evita pasar strings al onclick)
    const r = registrosData.find(x => x.timestamp === timestampReg);
    const nombre = r ? r.nombre : '(operario)';
    const tipo   = r ? r.tipo   : '';
    const fecha  = r ? r.fecha  : '';
    const ok = await confirmar({
      titulo:  'Eliminar registro',
      mensaje: `¿Eliminar la marcación de ${nombre}?\n\nTipo: ${tipo} — Fecha: ${fecha}\n\nEsta acción borrará también la sesión de trabajo y horas extra de ese día. Podrás volver a marcar con la fecha y hora correcta usando "Marcar por operario".`,
      btnOk:   'Sí, eliminar',
      peligro: true,
    });
    if (!ok) return;
    try {
      const res = await apiAdminEliminarRegistro(token, timestampReg);
      toast(`Registro de ${res.nombre} (${res.tipo} del ${res.fecha}) eliminado.`, 'success');
      await cargarRegistros();
    } catch (e) { manejarError(e, 'eliminarRegistro'); }
  }

  // ============================================================
  // TAB: TARDANZAS — dashboard de análisis (réplica del análisis manual:
  // el backend re-deriva tardanzas con turno real + detección de anomalías;
  // el titular usa los números LIMPIOS, las anomalías se reportan aparte)
  // ============================================================

  let tardanzasCargado = false;

  (function setDefaultTardanzas() {
    const hoy = new Date();
    const hace60 = new Date(hoy.getTime() - 60 * 86400000);
    document.getElementById('tzDesde').value = fmtDate(hace60);
    document.getElementById('tzHasta').value = fmtDate(hoy);
  })();

  document.getElementById('btnCargarTardanzas').addEventListener('click', cargarTardanzas);

  async function cargarTardanzas() {
    const desde = document.getElementById('tzDesde').value;
    const hasta = document.getElementById('tzHasta').value;
    if (!desde || !hasta) { toast('Selecciona el rango de fechas', 'warning'); return; }
    const btn = document.getElementById('btnCargarTardanzas');
    btn.disabled = true; btn.textContent = 'Analizando…';
    try {
      const res = await apiAdminDashboardTardanzas(token, desde, hasta);
      tardanzasCargado = true;
      renderTardanzas(res);
    } catch (e) {
      manejarError(e, 'cargar tardanzas');
    } finally {
      btn.disabled = false; btn.textContent = 'Analizar';
    }
  }

  function renderTardanzas(res) {
    const k = res.kpis || {};
    document.getElementById('tzSumJornadas').textContent = k.jornadas != null ? k.jornadas : '—';
    document.getElementById('tzSumMin').textContent      = k.totalMinTarde != null ? k.totalMinTarde.toLocaleString('es-CO') : '—';
    document.getElementById('tzSumAnomalo').textContent  = k.pctAnomalo != null ? k.pctAnomalo + '%' : '—';
    document.getElementById('tzSumSinJust').textContent  = (k.sinJustificar != null)
      ? k.sinJustificar + (k.justificadas ? ' (' + k.justificadas + ' just.)' : '') : '—';
    const p = res.params || {};
    document.getElementById('tzParams').textContent =
      'Tolerancia ' + p.toleranciaMin + ' min · atípico > ' + p.umbralAtipicoMin + ' min';

    // Ranking (ordenado por promedio limpio, el número justo)
    const resumen = res.resumen || [];
    document.getElementById('tzBodyResumen').innerHTML = resumen.length ? resumen.map(r =>
      `<tr>
        <td>${r.ranking}</td>
        <td><strong>${esc(r.nombre)}</strong><br><span style="font-size:0.72rem;color:var(--cf-gray-text);">${esc(r.cargo)}</span></td>
        <td>${r.jornadas}</td>
        <td>${r.diasTarde}${r.anomalos ? ' <span style="color:var(--cf-gray-text);font-size:0.72rem;">(' + r.diasTardeLimpio + ' reales)</span>' : ''}</td>
        <td>${r.pctDiasTarde}%</td>
        <td>${r.promDiasTarde}</td>
        <td>${r.maxMin}</td>
        <td>${r.totalMin.toLocaleString('es-CO')}</td>
        <td>${r.anomalos || 0}</td>
        <td><strong>${r.promSinAnomalias}</strong> min</td>
      </tr>`).join('')
      : '<tr><td colspan="10" style="text-align:center;color:var(--cf-gray-text);padding:24px;">Sin jornadas en el periodo</td></tr>';

    // Anomalías por tipo
    const anom = res.anomalias || [];
    document.getElementById('tzBodyAnomalias').innerHTML = anom.length ? anom.map(a =>
      `<tr><td>${esc(a.label)}</td><td>${a.casos}</td><td>${a.minutos.toLocaleString('es-CO')}</td></tr>`).join('')
      : '<tr><td colspan="3" style="text-align:center;color:var(--cf-gray-text);padding:24px;">Sin anomalías en el periodo 🎉</td></tr>';
    document.getElementById('tzAnomNota').textContent = anom.length
      ? 'Estos minutos NO cuentan en el promedio limpio — son errores de marcación, no llegadas tarde' : '';

    // Detalle por jornada
    const det = res.detalle || [];
    document.getElementById('tzBodyDetalle').innerHTML = det.map(j => {
      let estado, color;
      if (j.anomalia)   { estado = '⚠ Anómala';   color = '#92400E'; }
      else if (j.tarde) { estado = 'Tarde';        color = 'var(--cf-error)'; }
      else              { estado = 'A tiempo';     color = 'var(--cf-success)'; }
      return `<tr${j.anomalia ? ' style="opacity:0.6;"' : ''}>
        <td>${esc(j.nombre)}</td>
        <td>${esc(j.fecha)}</td>
        <td>${esc(j.dia)}</td>
        <td>${esc(j.horaEnt)}</td>
        <td style="font-size:0.75rem;">${esc(j.turno)}</td>
        <td>${esc(j.horaEsperada)}</td>
        <td>${j.minTarde || 0}</td>
        <td style="color:${color};font-weight:700;">${estado}</td>
        <td style="font-size:0.75rem;">${esc(j.justificacion || '')}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="9" style="text-align:center;color:var(--cf-gray-text);padding:24px;">—</td></tr>';
  }

  // ============================================================
  // TAB: PERMISOS (PLAN_PERMISOS §5)
  // ============================================================
  // Una fila por persona y un desplegable por módulo. Se guarda persona por
  // persona; "Plantilla" borra su fila y vuelve a regir su rol. Los datos se
  // quedan en memoria y la tabla solo lleva índices (como operariosRender).
  let permisosCargado = false;
  let permDatos = null;        // respuesta de admin_permisos_list
  let permEdit = [];           // por persona: lo que se está editando
  const PERM_TXT = { E: 'Editar', V: 'Ver', '': '—' };
  const PAGOS_TXT = { '': '—', REGISTRA: 'Registra', TESORERIA: 'Tesorería' };

  document.getElementById('btnRecargarPermisos').addEventListener('click', cargarPermisos);
  document.getElementById('permBuscar').addEventListener('input', pintarPermisos);
  document.getElementById('permInactivos').addEventListener('change', pintarPermisos);

  async function cargarPermisos() {
    const body = document.getElementById('bodyPermisos');
    body.innerHTML = '<tr><td style="text-align:center;padding:32px;">Cargando...</td></tr>';
    try {
      const r = await apiAdminPermisosList(token);
      if (r.error) throw new Error(r.error);
      permDatos = r;
      permEdit = r.personas.map(p => Object.assign({}, p.perm));
      permisosCargado = true;
      pintarPermisos();
    } catch (e) {
      body.innerHTML = '<tr><td style="padding:24px;color:#B91C1C;">' + esc(e.message || 'No se pudo cargar') + '</td></tr>';
      manejarError(e, 'cargarPermisos');
    }
  }

  function permCambiada(i) {
    const a = permDatos.personas[i].perm, b = permEdit[i];
    return permDatos.modulos.some(m => (a[m.id] || '') !== (b[m.id] || '')) || (a.pagos || '') !== (b.pagos || '');
  }

  function pintarPermisos() {
    if (!permDatos) return;
    const edita = !!permDatos.puedeEditar;
    const q = document.getElementById('permBuscar').value.trim().toLowerCase();
    const inactivos = document.getElementById('permInactivos').checked;
    document.getElementById('headPermisos').innerHTML = '<tr><th>Persona</th>' +
      permDatos.modulos.map(m => '<th class="perm-mod" title="' + esc(m.nombre) + '">' + esc(m.nombre) + '</th>').join('') +
      '<th class="perm-mod">Pagos</th>' + (edita ? '<th></th>' : '') + '</tr>';
    const sel = (i, k, v, opciones) => '<select data-i="' + i + '" data-k="' + k + '" class="v-' + (v || '') + '"' + (edita ? '' : ' disabled') + '>' +
      Object.keys(opciones).map(o => '<option value="' + o + '"' + (o === (v || '') ? ' selected' : '') + '>' + opciones[o] + '</option>').join('') + '</select>';
    const filas = [];
    permDatos.personas.forEach((p, i) => {
      if (!p.activo && !inactivos) return;
      if (q && (p.nombre + ' ' + p.cargo).toLowerCase().indexOf(q) === -1) return;
      const cambio = permCambiada(i);
      const e = permEdit[i];
      filas.push('<tr class="' + (cambio ? 'perm-cambiada ' : '') + (p.activo ? '' : 'perm-inactivo') + '">' +
        '<td class="perm-persona"><div style="font-weight:700;font-size:0.84rem;">' + esc(p.nombre) + '</div>' +
        '<div style="font-size:0.72rem;color:var(--cf-gray-text);">' + esc(p.cargo || '') + ' · ' + esc(p.rol) + (p.activo ? '' : ' · inactivo') + '</div>' +
        '<span class="perm-origen ' + p.origen + '">' + (p.origen === 'hoja' ? 'Propio' : 'Plantilla') + '</span></td>' +
        permDatos.modulos.map(m => '<td>' + sel(i, m.id, e[m.id], PERM_TXT) + '</td>').join('') +
        '<td>' + sel(i, 'pagos', e.pagos, PAGOS_TXT) + '</td>' +
        (edita ? '<td style="white-space:nowrap;">' +
          '<button class="btn btn-primary btn-sm" data-perm-guardar="' + i + '"' + (cambio ? '' : ' disabled') + '>Guardar</button> ' +
          (cambio ? '<button class="btn btn-ghost btn-sm" data-perm-deshacer="' + i + '">Deshacer</button> ' : '') +
          (p.origen === 'hoja' && !cambio ? '<button class="btn btn-ghost btn-sm" data-perm-plantilla="' + i + '" title="Borra lo propio y vuelve a regir su rol">Volver a plantilla</button>' : '') +
          '</td>' : '') + '</tr>');
    });
    const cols = permDatos.modulos.length + 2 + (edita ? 1 : 0);
    document.getElementById('bodyPermisos').innerHTML = filas.join('') ||
      '<tr><td colspan="' + cols + '" style="text-align:center;padding:24px;color:var(--cf-gray-text);">Nadie coincide.</td></tr>';
  }

  document.getElementById('bodyPermisos').addEventListener('change', (ev) => {
    const s = ev.target.closest('select[data-i]');
    if (!s) return;
    permEdit[parseInt(s.dataset.i, 10)][s.dataset.k] = s.value;
    pintarPermisos();
  });

  document.getElementById('bodyPermisos').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.permDeshacer !== undefined) {
      const i = parseInt(b.dataset.permDeshacer, 10);
      permEdit[i] = Object.assign({}, permDatos.personas[i].perm);
      return pintarPermisos();
    }
    const guardar = b.dataset.permGuardar !== undefined, plantilla = b.dataset.permPlantilla !== undefined;
    if (!guardar && !plantilla) return;
    const i = parseInt(guardar ? b.dataset.permGuardar : b.dataset.permPlantilla, 10);
    const p = permDatos.personas[i];
    if (guardar && permEdit[i].usuarios === 'E' && p.perm.usuarios !== 'E') {
      const ok = await confirmar({ titulo: 'Usuarios = Editar', peligro: true, btnOk: 'Sí, dárselo',
        mensaje: 'Con Usuarios = Editar, ' + p.nombre + ' puede crear usuarios y darse cualquier permiso: equivale a tener todo. ¿Seguro?' });
      if (!ok) return;
    }
    if (plantilla) {
      const ok = await confirmar({ titulo: 'Volver a la plantilla', btnOk: 'Volver a la plantilla',
        mensaje: 'Se borran los permisos propios de ' + p.nombre + ' y vuelve a tener los de su rol (' + p.rol + ').' });
      if (!ok) return;
    }
    b.disabled = true;
    try {
      const r = await apiAdminPermisosSet(token, plantilla ? { cedula: p.cedula, plantilla: true } : { cedula: p.cedula, perm: permEdit[i] });
      if (r.error) throw new Error(r.error);
      permDatos.personas[i] = Object.assign({}, p, r.persona);
      permEdit[i] = Object.assign({}, r.persona.perm);
      toast('Permisos de ' + p.nombre + ' guardados. Rige en su siguiente acción.', 'success');
    } catch (e) {
      manejarError(e, 'guardarPermisos');
    }
    pintarPermisos();
  });

  // ============================================================
  // TAB: AUDITORÍA
  // ============================================================

  // Las 39 acciones que el backend escribe hoy (28 en Code.gs → hoja Auditoria,
  // 11 en Remisiones.gs → AuditoriaRemisiones). Antes el mapa conocía 12 y las
  // otras 27 caían al fallback: toda la actividad de producción, cotizaciones y
  // remisiones se auditaba bien en el backend y se veía como código crudo en gris
  // (hallazgo R3-04). El módulo más activo era el peor representado en su propia
  // auditoría.
  //
  // Convención de color: verde crear · azul actualizar · rojo eliminar/anular ·
  // violeta actuar en nombre de otro · ámbar mover/reprogramar · teal producción ·
  // índigo remisiones.
  const ACCION_LABEL = {
    // — Operarios y asistencia —
    OPERARIO_CREADO:            { txt: 'Operario creado',            color: '#16A34A', g: 'Operarios y asistencia' },
    OPERARIO_ACTUALIZADO:       { txt: 'Operario actualizado',       color: '#2563EB', g: 'Operarios y asistencia' },
    OPERARIO_ROL_CAMBIADO:      { txt: 'Rol cambiado',               color: '#7C3AED', g: 'Operarios y asistencia' },
    PERMISOS_CAMBIADOS:         { txt: 'Permisos cambiados',         color: '#5B21B6', g: 'Operarios y asistencia' },
    CLAVE_CAMBIADA:             { txt: 'Clave cambiada',             color: '#0F766E', g: 'Operarios y asistencia' },
    CLAVE_BLOQUEADA_AL_CAMBIAR: { txt: 'Bloqueo al cambiar la clave', color: '#DC2626', g: 'Operarios y asistencia' },
    CLAVE_TEMPORAL:             { txt: 'Clave temporal generada',    color: '#B45309', g: 'Operarios y asistencia' },
    CLAVE_CODIGO_PEDIDO:        { txt: 'Código de clave pedido',     color: '#0369A1', g: 'Operarios y asistencia' },
    CLAVE_CODIGO_FALLIDO:       { txt: 'Código de clave fallido',    color: '#DC2626', g: 'Operarios y asistencia' },
    CLAVE_RESTABLECIDA:         { txt: 'Clave restablecida',         color: '#0F766E', g: 'Operarios y asistencia' },
    ERROR_CORREO_CLAVE:         { txt: 'Error enviando el código',   color: '#DC2626', g: 'Operarios y asistencia' },
    DESBLOQUEO:                 { txt: 'Desbloqueo',                 color: '#D97706', g: 'Operarios y asistencia' },
    MARCACION_ADMIN:            { txt: 'Marcación por admin',        color: '#7C3AED', g: 'Operarios y asistencia' },
    REGISTRO_ELIMINADO:         { txt: 'Registro eliminado',         color: '#DC2626', g: 'Operarios y asistencia' },
    SESION_EDITADA:             { txt: 'Sesión editada',             color: '#7C3AED', g: 'Operarios y asistencia' },
    // — Turnos, programación y novedades —
    TURNO_CREADO:               { txt: 'Turno creado',               color: '#16A34A', g: 'Turnos, programación y novedades' },
    TURNO_ACTUALIZADO:          { txt: 'Turno actualizado',          color: '#2563EB', g: 'Turnos, programación y novedades' },
    TURNO_ELIMINADO:            { txt: 'Turno eliminado',            color: '#DC2626', g: 'Turnos, programación y novedades' },
    POBLAR_SEMANA:              { txt: 'Poblar semana',              color: '#0D9488', g: 'Turnos, programación y novedades' },
    NOVEDAD_CREADA:             { txt: 'Novedad creada',             color: '#16A34A', g: 'Turnos, programación y novedades' },
    NOVEDAD_ACTUALIZADA:        { txt: 'Novedad actualizada',        color: '#2563EB', g: 'Turnos, programación y novedades' },
    NOVEDAD_ELIMINADA:          { txt: 'Novedad eliminada',          color: '#DC2626', g: 'Turnos, programación y novedades' },
    // — Cotizaciones —
    COTIZ_MARCAR:               { txt: 'Cotización marcada',         color: '#0891B2', g: 'Cotizaciones' },
    COTIZ_VINCULAR:             { txt: 'Cotización vinculada',       color: '#0891B2', g: 'Cotizaciones' },
    // — Producción y cola —
    SCAN_PRODUCCION_MANUAL:     { txt: 'Escaneo manual',             color: '#0D9488', g: 'Producción y cola' },
    PROYECTO_ESTADO:            { txt: 'Estado de proyecto',         color: '#2563EB', g: 'Producción y cola' },
    PROD_COLA_INICIAR:          { txt: 'Producción iniciada',        color: '#16A34A', g: 'Producción y cola' },
    PROD_COLA_FINALIZAR:        { txt: 'Producción finalizada',      color: '#0D9488', g: 'Producción y cola' },
    PROD_COLA_REABRIR:          { txt: 'Producción reabierta',       color: '#D97706', g: 'Producción y cola' },
    PROD_COLA_REORDENAR:        { txt: 'Cola reordenada',            color: '#D97706', g: 'Producción y cola' },
    PROD_COLA_TOGGLE:           { txt: 'Entrada de cola alternada',  color: '#D97706', g: 'Producción y cola' },
    PROD_COLA_NOTA:             { txt: 'Nota de cola',               color: '#64748B', g: 'Producción y cola' },
    PROD_COLA_CONFIG:           { txt: 'Configuración de la cola',   color: '#2563EB', g: 'Producción y cola' },
    PROD_AJUSTES_SET:           { txt: 'Ajustes de proyecto',        color: '#2563EB', g: 'Producción y cola' },
    PROD_NOMBRE_ETIQUETA:       { txt: 'Nombre en la etiqueta',      color: '#2563EB', g: 'Producción y cola' },
    PROD_ENVIOS_SET:            { txt: 'Envíos redefinidos',         color: '#D97706', g: 'Producción y cola' },
    PROD_ENVIO_PARTIR:          { txt: 'Envío partido',              color: '#D97706', g: 'Producción y cola' },
    PROD_COLA_PAUSAR:           { txt: 'Producción pausada',        color: '#B45309', g: 'Producción y cola' },
    PROD_COLA_REANUDAR:         { txt: 'Producción reanudada',      color: '#16A34A', g: 'Producción y cola' },
    PROYECTO_CIERRE_AUTO:       { txt: 'Carpeta cerrada/reabierta sola', color: '#0891B2', g: 'Producción y cola' },
    ERROR_CIERRE_CARPETAS:      { txt: 'Falló el cierre de carpetas',  color: '#DC2626', g: 'Producción y cola' },
    PROD_ENTREGA:               { txt: 'Fecha de entrega',           color: '#2563EB', g: 'Producción y cola' },
    PROD_COLA_MAQUINA:          { txt: 'Máquina de una unidad',      color: '#2563EB', g: 'Producción y cola' },
    PROD_MAQUINA_SET:           { txt: 'Ritmo o activación de máquina', color: '#2563EB', g: 'Producción y cola' },
    PROD_CAL_EXCEPCION:         { txt: 'Excepción de calendario',    color: '#D97706', g: 'Producción y cola' },
    // — Facturación (PLAN_FACTURACION.md) —
    // Asignar es la decisión humana del módulo: la factura no dice a qué
    // cotización pertenece, así que alguien lo dice y queda registrado quién.
    FACTURA_ASIGNAR:            { txt: 'Factura asignada',           color: '#16A34A', g: 'Facturación' },
    // El resumen del lote. Las filas siguen saliendo una a una como
    // FACTURA_ASIGNAR —con `lote: true` en el detalle— porque un solo registro
    // que diga "se asignaron ocho" no sirve para deshacer una.
    FACTURA_ASIGNAR_LOTE:       { txt: 'Asignación en lote',         color: '#16A34A', g: 'Facturación' },
    FACTURA_ASIGNACION_ANULAR:  { txt: 'Asignación anulada',         color: '#DC2626', g: 'Facturación' },
    FACTURA_CIERRE:             { txt: 'Cobro cerrado',              color: '#0E7490', g: 'Facturación' },
    FACTURA_CIERRE_ANULAR:      { txt: 'Cobro reabierto',            color: '#DC2626', g: 'Facturación' },
    FACTURA_NC_RELACIONAR:      { txt: 'Nota crédito relacionada',   color: '#5B21B6', g: 'Facturación' },
    FACTURA_NC_RELACION_ANULAR: { txt: 'Relación de NC quitada',     color: '#DC2626', g: 'Facturación' },
    // — Remisiones (hoja AuditoriaRemisiones) —
    REMISION_CREADA:            { txt: 'Remisión creada',            color: '#4F46E5', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_EDITADA:           { txt: 'Remisión editada',           color: '#4F46E5', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ESTADO:            { txt: 'Cambio de estado',           color: '#4F46E5', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_CONCILIADA:        { txt: 'Remisión conciliada',        color: '#16A34A', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    // Inventario (Inventario.gs): van a la misma hoja AuditoriaRemisiones.
    RECEPCION_REGISTRADA:       { txt: 'Recepción registrada',       color: '#2563EB', g: 'Inventario (hoja AuditoriaRemisiones)' },
    RECEPCION_APROBADA:         { txt: 'Recepción aprobada',         color: '#16A34A', g: 'Inventario (hoja AuditoriaRemisiones)' },
    RECEPCION_RECHAZADA:        { txt: 'Recepción rechazada',        color: '#DC2626', g: 'Inventario (hoja AuditoriaRemisiones)' },
    // Parcial, Consumido, Descartado o la corrección de Dirección (25-nov): el detalle dice antes y después.
    FLEJE_MARCADO:              { txt: 'Fleje marcado al bajarlo',   color: '#D97706', g: 'Inventario (hoja AuditoriaRemisiones)' },
    FLEJE_DESHECHO:             { txt: 'Marca de fleje deshecha',    color: '#6B7280', g: 'Inventario (hoja AuditoriaRemisiones)' },
    FLEJE_AVISO_REVISADO:       { txt: 'Aviso de fleje revisado',    color: '#16A34A', g: 'Inventario (hoja AuditoriaRemisiones)' },
    BOBINA_MARCADA:             { txt: 'Bobina marcada',             color: '#D97706', g: 'Inventario (hoja AuditoriaRemisiones)' },
    // De una sede a otra (26-nov): el detalle dice antes y después.
    BOBINA_TRASLADADA:          { txt: 'Bobina trasladada',          color: '#2563EB', g: 'Inventario (hoja AuditoriaRemisiones)' },
    BOBINA_CORREGIDA:           { txt: 'Bobina corregida',           color: '#7C3AED', g: 'Inventario (hoja AuditoriaRemisiones)' },
    ACERO_OPCIONES:             { txt: 'Opciones del acero',         color: '#7C3AED', g: 'Inventario (hoja AuditoriaRemisiones)' },
    ACERO_CONTEO:               { txt: 'Conteo de acero cargado',    color: '#16A34A', g: 'Inventario (hoja AuditoriaRemisiones)' },
    INV_AJUSTE_GUARDADO:        { txt: 'Ajuste de acero guardado',   color: '#2563EB', g: 'Inventario (hoja AuditoriaRemisiones)' },
    INV_AJUSTE_QUITADO:         { txt: 'Ajuste de acero quitado',    color: '#DC2626', g: 'Inventario (hoja AuditoriaRemisiones)' },
    INV_AJUSTES_COPIADOS:       { txt: 'Ajustes de acero copiados',  color: '#2563EB', g: 'Inventario (hoja AuditoriaRemisiones)' },
    // Solo aparece cuando remConciliar encuentra un documento DESPACHADO sin
    // sus movimientos de inventario y los completa (R4-04). En rojo a
    // propósito: cada fila de estas es un despacho que estuvo sin registrar
    // en el libro, y vale la pena que salte a la vista en el filtro.
    REMISION_LIBRO_REPARADO:    { txt: 'Libro reparado',              color: '#DC2626', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    // El gemelo del anterior, por el otro lado: un ajuste post-despacho cuyo
    // delta NO se pudo escribir en el libro. La fila trae los deltas exactos,
    // que es lo que hace falta para repararlo a mano.
    REMISION_LIBRO_PENDIENTE:   { txt: 'Libro SIN corregir',          color: '#DC2626', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_FACTURADA:         { txt: 'Remisión facturada',        color: '#16A34A', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_DESFACTURADA:      { txt: 'Factura quitada',           color: '#DC2626', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ANTIGUA_AGREGADA:  { txt: 'Remisión antigua registrada', color: '#475569', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ENVIO_ASIGNADO:    { txt: 'Envío asignado a una remisión', color: '#0891B2', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_COTIZACION_CAMBIADA: { txt: 'Remisión movida a otra cotización', color: '#0891B2', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_PROYECTO_RESTAURADO: { txt: 'Nombre de proyecto restaurado en una remisión', color: '#0891B2', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    DESPACHO_SIN_REMISION:      { txt: 'Despacho sin remisión',      color: '#B45309', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    DESPACHO_SIN_REMISION_ANULADO: { txt: 'Despacho sin remisión quitado', color: '#DC2626', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ANTIGUA_ANULADA:   { txt: 'Remisión antigua quitada',  color: '#DC2626', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ITEMS_AJUSTADOS:   { txt: 'Ítems ajustados',            color: '#D97706', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ITEM_DIVIDIDO:     { txt: 'Ítem dividido en cajas',     color: '#64748B', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_ITEM_CAJAS:        { txt: 'Caja de ítems',              color: '#64748B', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_CAJAS:             { txt: 'Cajas de la remisión',       color: '#64748B', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_TRANSPORTADOR:     { txt: 'Transportador',              color: '#64748B', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    REMISION_IMPRESA:           { txt: 'Remisión impresa',           color: '#64748B', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    CLIENTE_NIT_AGREGADO:       { txt: 'NIT de cliente agregado',    color: '#16A34A', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    CLIENTE_CREADO:             { txt: 'Cliente creado',             color: '#16A34A', g: 'Remisiones (hoja AuditoriaRemisiones)' },
    // — Fallos del propio rastro —
    ERROR_AUDITORIA_REMISIONES: { txt: '⚠ Auditoría no registrada',  color: '#DC2626', g: 'Fallos del propio rastro' },
    ERROR_DETECCION_ANOMALIAS:  { txt: '⚠ Anomalías no detectadas',  color: '#DC2626', g: 'Fallos del propio rastro' },
  };

  let audData = [];
  const btnCargarAud = document.getElementById('btnCargarAud');

  // Fechas por defecto
  (function setDefaultDatesAud() {
    const hoy = new Date();
    const hace7 = new Date(hoy);
    hace7.setDate(hoy.getDate() - 7);
    document.getElementById('audDesde').value = fmtDate(hace7);
    document.getElementById('audHasta').value = fmtDate(hoy);
  })();

  btnCargarAud.addEventListener('click', cargarAuditoria);
  /**
   * Llena el desplegable de filtros desde ACCION_LABEL, agrupado por módulo.
   *
   * Antes el `<select>` traía 13 opciones escritas a mano en admin.html — o sea
   * una TERCERA copia de la lista de acciones, además del backend y de este mapa.
   * Estaba desactualizada: 26 de las 39 acciones no se podían filtrar aunque el
   * backend las auditara (hallazgo R3-04).
   *
   * El HTML conserva solo las dos opciones que no son acciones: "Todas" y el
   * filtro virtual de correcciones manuales.
   */
  function poblarFiltroAuditoria() {
    const sel = document.getElementById('audFiltroAccion');
    if (!sel) return;
    const grupos = {};
    Object.keys(ACCION_LABEL).forEach(k => {
      const g = ACCION_LABEL[k].g || 'Otras';
      (grupos[g] = grupos[g] || []).push(k);
    });
    Object.keys(grupos).forEach(g => {
      const og = document.createElement('optgroup');
      og.label = g;
      grupos[g].forEach(k => {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = ACCION_LABEL[k].txt;
        og.appendChild(o);
      });
      sel.appendChild(og);
    });
  }
  poblarFiltroAuditoria();

  document.getElementById('audFiltroAccion').addEventListener('change', () => {
    if (audData.length) renderAuditoria(audData);
  });

  async function cargarAuditoria() {
    const desde = document.getElementById('audDesde').value;
    const hasta = document.getElementById('audHasta').value;
    btnCargarAud.disabled = true;
    btnCargarAud.textContent = 'Buscando...';
    try {
      const res = await apiAdminAuditoriaGet(token, desde, hasta);
      audData = res.eventos || [];
      renderAuditoria(audData);
      // Una auditoría que se muestra incompleta sin decirlo es peor que una que
      // no se muestra: quien la revisa concluye que "no pasó nada".
      if (res.faltoRemisiones) {
        toast('No se pudo leer la auditoría de remisiones: la lista está incompleta.', 'warning');
      } else if (res.truncado) {
        toast('Se muestran los 500 eventos más recientes. Acota el rango de fechas para ver el resto.', 'warning');
      }
    } catch (e) { manejarError(e, 'cargarAuditoria'); }
    finally {
      btnCargarAud.disabled = false;
      btnCargarAud.textContent = 'Buscar';
    }
  }

  function renderAuditoria(rows) {
    const filtro = document.getElementById('audFiltroAccion').value;
    let filtradas;
    if (filtro === 'CORRECCIONES_MANUALES') {
      // Filtro virtual: marcaciones admin con hora ajustada manualmente
      filtradas = rows.filter(r => {
        if (r.accion !== 'MARCACION_ADMIN') return false;
        try { return JSON.parse(r.detalle).horaAjustada === true; } catch { return false; }
      });
    } else {
      filtradas = filtro ? rows.filter(r => r.accion === filtro) : rows;
    }

    document.getElementById('audSumTotal').textContent = filtradas.length;
    const adminsUnicos = new Set(filtradas.map(r => r.adminCedula));
    document.getElementById('audSumAdmins').textContent = adminsUnicos.size;

    const body = document.getElementById('bodyAud');
    if (!filtradas.length) {
      body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--cf-gray-text);padding:32px;">Sin eventos para los filtros seleccionados</td></tr>';
      return;
    }

    body.innerHTML = filtradas.map(r => {
      // El fallback va escapado: era la ÚNICA interpolación sin esc() de todo el
      // render (hallazgo R3-04). Con el mapa completo ya casi no se usa, pero una
      // acción nueva en el backend vuelve a caer aquí, y entonces el valor sale
      // de una hoja de cálculo que un admin puede editar a mano.
      const meta = ACCION_LABEL[r.accion] || { txt: esc(String(r.accion || '—')), color: '#6B7280' };
      const det  = formatDetalle(r.detalle);
      const ts   = formatTimestamp(r.timestamp);
      // Las remisiones traen el consecutivo (RM-0247) o el docId; los eventos de
      // la hoja principal no traen referencia y la pastilla se omite.
      const ref = r.ref
        ? `<div style="margin-top:3px;"><span style="font-family:ui-monospace,monospace;font-size:0.68rem;background:#EEF2FF;color:#4F46E5;border-radius:4px;padding:1px 5px;">${esc(r.ref)}</span></div>`
        : '';
      return `<tr>
        <td style="white-space:nowrap;font-size:0.82rem;">
          <strong>${ts.fecha}</strong><br>
          <span style="color:var(--cf-gray-text);font-size:0.75rem;">${ts.hora}</span>
        </td>
        <td>
          <strong>${esc(r.adminNombre || '—')}</strong><br>
          <span style="color:var(--cf-gray-text);font-size:0.75rem;">${esc(r.adminCedula)}</span>
        </td>
        <td><span style="display:inline-block;padding:3px 8px;border-radius:6px;background:${meta.color}15;color:${meta.color};font-weight:700;font-size:0.75rem;">${meta.txt}</span>${ref}</td>
        <td style="font-size:0.78rem;line-height:1.5;color:var(--cf-dark);">${det}</td>
      </tr>`;
    }).join('');
  }

  function formatTimestamp(iso) {
    try {
      const d = new Date(iso);
      return {
        fecha: d.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'America/Bogota' }),
        hora:  d.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'America/Bogota' }),
      };
    } catch { return { fecha: iso, hora: '' }; }
  }

  function formatDetalle(raw) {
    if (!raw) return '<span style="color:var(--cf-gray-text);">—</span>';
    let obj;
    try { obj = JSON.parse(raw); } catch { return esc(String(raw)); }
    // Render legible
    const partes = [];
    Object.keys(obj).forEach(k => {
      const v = obj[k];
      if (v == null || v === '') return;
      if (k === 'previo' && typeof v === 'object') {
        const subpartes = Object.entries(v).map(([sk, sv]) => `${esc(sk)}: ${esc(String(sv))}`).join(', ');
        partes.push(`<span style="color:var(--cf-gray-text);font-size:0.72rem;">antes → ${subpartes}</span>`);
      } else if (typeof v === 'object') {
        const subpartes = Object.entries(v).map(([sk, sv]) => `${esc(sk)}: ${esc(String(sv))}`).join(', ');
        partes.push(`<strong>${esc(k)}:</strong> ${subpartes}`);
      } else {
        partes.push(`<strong>${esc(k)}:</strong> ${esc(String(v))}`);
      }
    });
    return partes.join(' &middot; ');
  }

  document.getElementById('btnExportAud').addEventListener('click', () => {
    const filtro = document.getElementById('audFiltroAccion').value;
    let filtradas;
    if (filtro === 'CORRECCIONES_MANUALES') {
      filtradas = audData.filter(r => {
        if (r.accion !== 'MARCACION_ADMIN') return false;
        try { return JSON.parse(r.detalle).horaAjustada === true; } catch { return false; }
      });
    } else {
      filtradas = filtro ? audData.filter(r => r.accion === filtro) : audData;
    }
    exportCSV(filtradas, ['timestamp','adminCedula','adminNombre','accion','detalle'], 'auditoria');
  });

  // ============================================================
  // UTILS
  // Funciones reutilizadas en todos los tabs. Declaradas al final
  // para no interferir visualmente con la lógica de negocio,
  // pero son hoisted al scope del IIFE y accesibles desde arriba.
  // ============================================================

  // ── Modal de confirmación ──
  // Reemplaza window.confirm() (bloqueante, feo en móvil).
  // Uso: const ok = await confirmar({ titulo, mensaje, btnOk, peligro: true })
  // peligro: true pone el botón Ok en rojo.
  // btnCancel: permite texto personalizado (ej: 'Solo Lun–Sáb').
  function confirmar({ titulo = 'Confirmar', mensaje, btnOk = 'Confirmar', btnCancel = 'Cancelar', peligro = false }) {
    return new Promise(resolve => {
      document.getElementById('confirmTitle').textContent = titulo;
      document.getElementById('confirmMsg').textContent   = mensaje;
      const okBtn     = document.getElementById('confirmOk');
      const cancelBtn = document.getElementById('confirmCancel');
      okBtn.textContent     = btnOk;
      cancelBtn.textContent = btnCancel;
      okBtn.className = 'btn btn-sm btn-primary';
      okBtn.style.background  = peligro ? '#DC2626' : '';
      okBtn.style.borderColor = peligro ? '#DC2626' : '';
      const modal = document.getElementById('modalConfirm');
      modal.classList.remove('hidden');
      const cleanup = (val) => {
        modal.classList.add('hidden');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        cancelBtn.textContent = 'Cancelar'; // restablecer para próximas llamadas
        resolve(val);
      };
      okBtn.onclick     = () => cleanup(true);
      cancelBtn.onclick = () => cleanup(false);
    });
  }

  // ── Manejador unificado de errores ──

  // ── Notificación toast ──
  // tipos: 'info' | 'success' | 'warning' | 'error'
  // Se apilan en #toastContainer (esquina inferior derecha).

  // ── Helpers de formato ──

  // fmtHora: acepta 'HH:mm:ss', 'HH:mm' o ISO timestamp.
  // Los timestamps de Sheets a veces vienen como ISO UTC → convierte a Bogotá.
  function fmtHora(val) {
    if (!val) return '—';
    const s = String(val);
    // ISO timestamp (ej: 2026-05-18T05:00:00.000Z) → convierte a hora Bogotá
    if (s.length > 8 && (s.includes('T') || s.includes('Z'))) {
      try {
        return new Date(s).toLocaleTimeString('es-CO', {
          hour: '2-digit', minute: '2-digit', timeZone: 'America/Bogota',
        });
      } catch { return s.slice(11, 16); }
    }
    return s.slice(0, 5); // HH:mm:ss → HH:mm
  }

  function fmtHorario(nombre) {
    if (!nombre) return '<span style="color:var(--cf-gray-text);">—</span>';
    const h = horarioMap[nombre];
    if (h) {
      return `<span style="line-height:1.5;display:inline-block;">
        <span style="display:block;font-size:0.82rem;font-weight:600;color:var(--cf-dark);">${esc(nombre)}</span>
        <span style="display:block;font-size:0.75rem;font-weight:700;color:var(--cf-blue);letter-spacing:0.02em;">${h.inicio}&thinsp;–&thinsp;${h.fin}</span>
      </span>`;
    }
    return `<span style="font-size:0.82rem;">${esc(nombre)}</span>`;
  }

  // esc: escapar HTML antes de insertar en innerHTML.
  // SIEMPRE usar para datos que vienen del backend (nombres, cédulas, etc.)
  // para prevenir XSS si algún dato contiene < > & "
  /**
   * R8-04 — QUIÉN REGISTRÓ ESTA MARCACIÓN. Tres casos, no dos.
   *
   * `Registros.marcadoPor` guarda exactamente tres valores (Code.gs,
   * `_marcarRegistrar`):
   *
   *   OPERARIO         marcó él, en el momento, desde su celular
   *   OPERARIO:AJUSTE  ÉL MISMO corrigió una salida que se le olvidó
   *   ADMIN:<cédula>   un admin marcó por él desde este panel
   *
   * Esta pantalla pintaba `!== 'OPERARIO'`, así que rotulaba **ADMIN** la
   * autocorrección del operario: acusaba al panel de una marcación que nadie
   * del panel tocó. La pantalla del operario ya lo hacía bien —`handleHistorial`
   * usa `.startsWith('ADMIN')`— o sea que los dos lectores de la misma columna
   * no estaban de acuerdo, y el que se equivocaba era el que ve el admin.
   *
   * Se separan en vez de solo arreglar el `startsWith` porque las dos cosas SÍ
   * valen la pena verse, y no son la misma: una dice "otra persona registró
   * esto" y la otra "él lo registró tarde". Para revisar asistencia esa
   * diferencia es justo la que importa.
   *
   * La única fuente de verdad de si fue un admin es la auditoría: marcar por
   * otro escribe `MARCACION_ADMIN`, y autocorregirse no escribe nada ahí.
   */
  function origenMarcacion(marcadoPor) {
    const v = String(marcadoPor == null ? '' : marcadoPor);
    if (v.indexOf('ADMIN') === 0) return 'ADMIN';
    if (v === 'OPERARIO:AJUSTE')  return 'AJUSTE';
    return 'OPERARIO';            // incluye '' — las filas anteriores a la columna
  }

  /** La tabla va DENTRO y no en un `const` del IIFE a propósito: estas utils
   *  viven al final del archivo y `renderRegistros` está en la línea 149, así
   *  que un `const` de módulo dependería de que nada la use antes de que el
   *  cuerpo del IIFE llegue hasta acá. Una función declarada se iza; un `const`
   *  no. */
  function badgeOrigen(origen) {
    const b = {
      ADMIN:  { txt: 'ADMIN',  bg: '#EDE9FE', color: '#7C3AED', tit: 'La registró un administrador desde el panel' },
      AJUSTE: { txt: 'AJUSTE', bg: '#FEF3C7', color: '#B45309', tit: 'El operario corrigió una salida que olvidó marcar' },
    }[origen];
    if (!b) return '';
    return '<span title="' + esc(b.tit) + '" style="font-size:0.65rem;background:' + b.bg +
           ';color:' + b.color + ';border-radius:4px;padding:1px 5px;margin-left:4px;' +
           'font-weight:700;">' + b.txt + '</span>';
  }


  function fmtDate(d) {
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2,'0') + '-' +
      String(d.getDate()).padStart(2,'0');
  }

  /**
   * R8-01 — UNA CELDA DEL CSV, Y EL CERO SOBREVIVE.
   *
   * Era `String(r[c] || '')`: exactamente el `||` que R6-07 sacó de `esc()`
   * veinte líneas más abajo, por exactamente la misma razón, y que acá se
   * quedó. Las columnas que exporta este panel incluyen `tardanzaMin`,
   * `horas`, `diasTrabajados`, `horasTotales`, `tardanzas` y `porcentaje`:
   * con el `||`, **quien llegó a tiempo exportaba la celda de tardanza en
   * blanco**, no en cero.
   *
   * En una planilla que va a nómina "vacío" y "cero" son lecturas opuestas —
   * una dice "no hay dato", la otra "llegó puntual"— y quien recibe el CSV no
   * tiene cómo saber cuál de las dos le están diciendo.
   */
  function celdaCsv(v) {
    return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  }

  function exportCSV(data, cols, nombre) {
    if (!data.length) { toast('No hay datos para exportar', 'warning'); return; }
    const header = cols.join(',');
    const rows   = data.map(r => cols.map(c => celdaCsv(r[c])).join(','));
    const blob   = new Blob(['﻿' + header + '\n' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url    = URL.createObjectURL(blob);
    const a      = document.createElement('a');
    a.href = url; a.download = 'colframe-' + nombre + '-' + fmtDate(new Date()) + '.csv';
    a.click(); URL.revokeObjectURL(url);
  }
})();
