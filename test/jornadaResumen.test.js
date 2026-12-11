// Jornada · resumen personal del participante (sólo lectura).
// Ejecuta las funciones REALES del resumen con un estado simulado: qué falta
// (sólo lo confirmado por el servidor), el cierre y la posición de la Tabla
// (las mismas funciones standingsList/computeDenseRanks que usa la Tabla).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
function sliceFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, "no está " + signature);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}
const BLOCK = html.slice(html.indexOf("  // ---- Resumen personal en Jornada (sólo lectura)"), html.indexOf("  function currentRoundContext(){"));
const DENSE = sliceFn(html, "function computeDenseRanks(list)");
const PTS = sliceFn(html, "function ptsText(n)");

const app = (S) => app2(S);
// 9 dic 2026, 12:00 en Ciudad de México (UTC-6) = 18:00 UTC. La prueba corre con TZ del proceso.
const NOW = Date.parse("2026-12-09T18:00:00Z");
const M8 = Array.from({ length: 8 }, (_, i) => ({ id: "m" + (i + 1) }));
const open = (deadline) => ({ id: "r3", number: 3, deadline, matches: M8 });
const base6 = { r3: Object.fromEntries(M8.slice(0, 6).map((m) => [m.id, "A"])) };
const state = (o = {}) => ({ user: { id: "beto" }, now: NOW, dom: {}, standings: [],
  meta: { rounds: o.rounds || [open(new Date(NOW + 3 * 3600e3).toISOString())] },
  myPicks: o.myPicks || JSON.parse(JSON.stringify(base6)), base: o.base === undefined ? JSON.parse(JSON.stringify(base6)) : o.base, ...o });

test("cuenta sólo lo que el servidor confirmó, con el cierre de Jornada", () => {
  const a = app(state());
  const l1 = a.jornadaSummaryLine1(a.jornadaSummaryRound());
  assert.match(l1.html, /^Jornada 3: Te faltan <strong>2 de 8<\/strong> pronósticos · Cierra /);
  assert.match(l1.html, /Cierra (hoy|mañana) a las .+ GMT-6$/);
  // Elegido aquí pero sin confirmar: no cuenta y no es «Todo guardado».
  const mine = JSON.parse(JSON.stringify(base6)); mine.r3.m7 = "B"; mine.r3.m8 = "D";
  const b = app(state({ myPicks: mine, pending: 1, saving: { r3: 1 }, inflight: { r3: 1 } }));
  assert.match(b.jornadaSummaryLine1(b.jornadaSummaryRound()).html, /Te faltan <strong>2 de 8<\/strong> pronósticos · Guardando… · Cierra/);
  const c = app(state({ myPicks: mine, pending: 0 }));
  assert.match(c.jornadaSummaryLine1(c.jornadaSummaryRound()).html, /Te faltan <strong>2 de 8<\/strong> pronósticos · 2 cambios sin guardar · Cierra/);
});

test("completa: «Todo guardado» sólo sin cambios pendientes ni fallidos sobre lo guardado", () => {
  const full = { r3: Object.fromEntries(M8.map((m) => [m.id, "A"])) };
  const a = app(state({ base: JSON.parse(JSON.stringify(full)), myPicks: JSON.parse(JSON.stringify(full)) }));
  assert.match(a.jornadaSummaryLine1(a.jornadaSummaryRound()).html, /^Jornada 3: ✓ Todo guardado · 8 de 8 pronósticos · Cierra/);
  const changed = JSON.parse(JSON.stringify(full)); changed.r3.m1 = "B";
  for (const [pending, txt] of [[1, "Guardando…"], [0, "1 cambio sin guardar"]]) {
    const b = app(state({ base: JSON.parse(JSON.stringify(full)), myPicks: changed, pending, saving: pending ? { r3: 1 } : {} }));
    const h = b.jornadaSummaryLine1(b.jornadaSummaryRound()).html;
    assert.doesNotMatch(h, /Todo guardado/);
    assert.match(h, new RegExp("Enviaste 8 de 8 pronósticos · " + txt));
  }
});

test("sin datos todavía: no hay un cero provisional; si falló la carga, se dice", () => {
  const a = app(state({ base: null }));
  const h = a.jornadaSummaryLine1(a.jornadaSummaryRound()).html;
  assert.equal(h, "Jornada 3: cargando tus pronósticos…");
  const b = app(state({ base: null, loadFailed: true }));
  assert.match(b.jornadaSummaryLine1(b.jornadaSummaryRound()).html, /no pudimos cargar tus pronósticos guardados/);
  assert.doesNotMatch(b.jornadaSummaryLine1(b.jornadaSummaryRound()).html, /\d de \d/);
});

test("cerrada: lo que quedó enviado, sin invitar a capturar", () => {
  const a = app(state({ rounds: [open(new Date(NOW - 60e3).toISOString())] }));
  const h = a.jornadaSummaryLine1(a.jornadaSummaryRound()).html;
  assert.equal(h, "Jornada 3 ya cerró · enviaste 6 de 8 pronósticos.");
  assert.doesNotMatch(h, /Te faltan|Cierra/);
});

test("liguilla: cuenta lo aceptado; con un cambio pendiente no dice «Todo guardado»", () => {
  const lg = { id: "q1", number: 18, stage: "liguilla", deadline: new Date(NOW + 3600e3).toISOString(), matches: [{ id: "qa" }, { id: "qb" }] };
  const a = app(state({ rounds: [lg], lgAccepted: { qa: { a: 1, b: 0 }, qb: { a: 2, b: 2 } } }));
  assert.match(a.jornadaSummaryLine1(lg).html, /^Cuartos: ✓ Todo guardado · 2 de 2/);
  const b = app(state({ rounds: [lg], lgAccepted: { qa: { a: 1, b: 0 }, qb: { a: 2, b: 2 } }, lgDrafts: { qa: { a: "3", b: "0" } } }));
  const h = b.jornadaSummaryLine1(lg).html;
  assert.doesNotMatch(h, /Todo guardado/);
  assert.match(h, /Enviaste 2 de 2 pronósticos · 1 cambio sin guardar/);
});

const table = (beto) => [{ id: "ana", pts: 9 }, { id: "p1", pts: 8 }, { id: "p2", pts: 7 }, { id: "p3", pts: 7 }, { id: "p4", pts: 5 }, { id: "beto", pts: beto }];
const official = [{ id: "r1", number: 1, resultsPublished: true, deadline: new Date(NOW - 864e5).toISOString(), matches: [] }];

test("cómo voy: posición, puntos y desempate de la Tabla; distancia al podio", () => {
  const roundsWith = [official[0], open(new Date(NOW + 3600e3).toISOString())];
  const a = app(state({ rounds: roundsWith, standings: table(4) }));
  assert.equal(a.jornadaSummaryLine2(), "Vas 5.º · 4 pts · a 3 puntos del podio");
  const b = app(state({ rounds: roundsWith, standings: table(5) }));
  assert.equal(b.jornadaSummaryLine2(), "Vas 4.º (empatado) · 5 pts · a 2 puntos del podio");
  const c = app(state({ rounds: roundsWith, standings: table(7) }));
  assert.equal(c.jornadaSummaryLine2(), "Vas 3.º (empatado) · 7 pts", "en el podio: sin distancia");
  const d = app(state({ rounds: roundsWith, standings: table(10) }));
  assert.equal(d.jornadaSummaryLine2(), "Vas 1.º · 10 pts");
});

test("sin posiciones oficiales, sin los pronósticos de todos o con su carga fallida: no hay segunda línea", () => {
  const a = app(state({ standings: table(4) }));
  assert.equal(a.jornadaSummaryLine2(), "", "sin resultados publicados");
  const roundsWith = [official[0], open(new Date(NOW + 3600e3).toISOString())];
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const b = app(state({ rounds: roundsWith, standings: table(4), dom: { "qz-jornada-summary": box } }));
  b.refresh({ isConnected: true });                      // la lectura sigue en camino
  assert.doesNotMatch(box.innerHTML, /Vas/, "todavía cargando: sin línea");
  const c = app(state({ rounds: roundsWith, standings: table(4), allFailed: true }));
  assert.equal(c.jornadaSummaryLine2(), "", "la carga falló");
});

test("en la pantalla: antes de los partidos, sin otra pestaña y sin guardar nada", () => {
  const j = sliceFn(html, "async function renderJornada(main)");
  const i = j.indexOf('id="qz-jornada-summary"'), k = j.indexOf('id="qz-jornada-filters"'), l = j.indexOf('id="qz-jornada-list"');
  assert.ok(i > 0 && i < k && k < l, "arriba de las jornadas y sus partidos");
  assert.doesNotMatch(BLOCK, /setPicksWithError|attemptSavePicks|lgEnqueue|setMeta|kvSet|fetch\(/, "sólo lectura");
  assert.match(j, /paintJornadaSummary\(\);\s*scheduleJornadaSummaryTick\(\);\s*refreshJornadaRank\(main\);/, "en los tres filtros, antes de elegir qué pintar");
  // Se repinta cuando cambia un guardado, sin tocar cómo se guarda.
  assert.equal((html.match(/if\(typeof paintJornadaSummary === "function"\) paintJornadaSummary\(\);/g) || []).length, 4);
  // Las mismas funciones de la Tabla.
  assert.match(BLOCK, /const list = standingsList\(\);\s*const ranks = computeDenseRanks\(list\);/);
  // La contabilidad por jornada rodea el envío sin cambiar lo que se manda.
  assert.match(html, /const carried = typeof picksRoundsChanged === "function" \? picksRoundsChanged\(sent, picksDocForSave\(myPicksBase\)\) : \[\];[\s\S]{0,260}r = await kvSetWithError\(currentPicksKey\(pid\), sent, creds, \{ base: picksDocForSave\(myPicksBase\) \}, \{ timeoutMs: PICKS_SAVE_TIMEOUT_MS \}\);/);
});

test("pinta en su caja y la esconde sin jornadas", () => {
  const box = { hidden: true, innerHTML: "" };
  const a = app(state({ dom: { "qz-jornada-summary": box } }));
  a.paintJornadaSummary();
  assert.equal(box.hidden, false);
  assert.match(box.innerHTML, /^<p class="qz-js-line " id="qz-js-line1">Jornada 3: Te faltan/);
  const empty = app(state({ rounds: [], dom: { "qz-jornada-summary": box } }));
  empty.paintJornadaSummary();
  assert.equal(box.hidden, true);
});

// ---- Revisión de 16bf555 ----------------------------------------------------
// El arnés de arriba se amplía con el estado nuevo (envíos en camino por
// jornada, intentos por jornada, temporizador del cierre y la clasificación
// guardada), que el código de 16bf555 no tiene.
function app2(S) {
  S.inflight = S.inflight || {}; S.saving = S.saving || {}; S.timeouts = []; S.standingsCalls = 0;
  const f = new Function("S", `
    let currentUser = S.user, meta = S.meta, myPicks = S.myPicks, myPicksBase = S.base, myPicksLoadFailed = !!S.loadFailed;
    let myPicksBaseOwner = S.base === null ? null : "slug|" + S.user.id, allPicksLoadFailed = !!S.allFailed;
    let SLUG = "slug", activeTab = "jornada";
    const picksOwnerKey = (pid) => "slug|" + pid, picksJson = (v) => JSON.stringify(v === undefined ? null : v);
    const serverNow = () => S.now, isLg = (r) => r.stage === "liguilla", roundTitle = (r) => "Cuartos";
    const isRoundLocked = (r) => new Date(r.deadline).getTime() <= S.now;
    const visibleRounds = () => meta.rounds, classifyRound = (r) => isRoundLocked(r) ? "envivo" : "porjugar";
    const tableShowsScores = () => meta.rounds.some(r => r.resultsPublished);
    const standingsList = () => { S.standingsCalls++; return S.standings.slice().sort((a, b) => b.pts - a.pts); };
    const tzShortName = () => "GMT-6", fmtWhenTz = (iso) => "FECHA";
    const esc = (s) => String(s);
    let lgGen = 0; const lgQueue = new Map(), lgTimers = {}, lgInFlightJobs = new Set(), lgState = {};
    const lgSt = (rid, mid) => (S.lgSt || {})[mid] || null;
    const lgDraft = (rid, mid) => (S.lgDrafts || {})[mid] || null;
    const lgParseGoal = (v) => { const t = String(v == null ? "" : v).trim(); if (t === "") return null; return /^\\d{1,2}$/.test(t) ? Number(t) : NaN; };
    const LG = { isGoals: (n) => Number.isInteger(n) && n >= 0 && n <= 30 };
    const lgAccepted = (r, mid) => (S.lgAccepted || {})[mid] || null, lgUnsavedKeys = () => new Set(S.lgUnsaved || []);
    const lgScoreText = (s) => s ? s.a + "–" + s.b : "";
    const picksPendingFor = () => S.pending || 0;
    // Cada lectura queda pendiente; S.resolveLoad(false) la hace fallar (como la real).
    // Lectura compartida (la misma que usan Tabla y Jornada): cada una que
    // termina queda numerada, con su resultado y los datos con que se hizo.
    let allPicksLoadSeq = 0, allPicksLoadSig = null;
    const ensureAllPicksLoaded = () => new Promise((res) => { S.loads = (S.loads || 0) + 1; S.resolveLoad = (ok = true) => { allPicksLoadFailed = !ok; allPicksLoadSeq++; allPicksLoadSig = typeof jornadaRankKey === "function" ? jornadaRankKey() : null; res(); }; });
    const setTimeout = (fn, ms) => { S.timeouts.push({ fn, ms }); return S.timeouts.length; }, clearTimeout = () => {};
    const document = { getElementById: (id) => S.dom[id] || null };
    ${PTS}
    ${DENSE}
    ${BLOCK}
    // El estado de envíos de la prueba, en los mapas reales del bloque.
    Object.entries(S.inflight).forEach(([k, v]) => { if (v) picksInFlightRounds.set(k, v); });
    Object.entries(S.saving).forEach(([k, v]) => { if (v) picksRoundSaving.set(k, v); });
    return { jornadaSummaryRound, jornadaSummaryLine1, paintJornadaSummary,
      refresh: typeof refreshJornadaRank === "function" ? refreshJornadaRank : null,
      tick: typeof scheduleJornadaSummaryTick === "function" ? scheduleJornadaSummaryTick : null,
      setSession(gen, slug, uid){ lgGen = gen; SLUG = slug; currentUser = { id: uid }; },
      jornadaSummaryLine2: () => jornadaRankFromTable(),
      load: () => ensureAllPicksLoaded() };
  `);
  return f(S);
}
const R = (id, number, deadlineMs, extra = {}) => ({ id, number, deadline: new Date(deadlineMs).toISOString(), matches: M8, ...extra });

test("la jornada del resumen: la que cierra antes (el número sólo desempata); sin abiertas, la que cerró más recientemente", () => {
  const a = app2(state({ rounds: [R("r3", 3, NOW + 5 * 3600e3), R("r4", 4, NOW + 3600e3), R("r5", 5, NOW + 3600e3)] }));
  assert.equal(a.jornadaSummaryRound().id, "r4", "cierra antes aunque tenga número mayor; empate: el número menor");
  const b = app2(state({ rounds: [R("r1", 1, NOW - 3600e3), R("r2", 2, NOW - 2 * 3600e3), R("r0", 7, NOW - 9 * 3600e3)] }));
  assert.equal(b.jornadaSummaryRound().id, "r1", "la que cerró más recientemente");
});

test("cerrada y sin poder leer lo enviado: lo dice, sin «cuántos te faltan»", () => {
  const a = app2(state({ rounds: [R("r3", 3, NOW - 60e3)], base: null, loadFailed: true }));
  const h = a.jornadaSummaryLine1(a.jornadaSummaryRound()).html;
  assert.equal(h, "Jornada 3 ya cerró · no pudimos consultar lo que enviaste.");
  assert.doesNotMatch(h, /te faltan/i);
});

test("al llegar el cierre el resumen se actualiza solo (sin redibujar la pantalla)", () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const S = state({ rounds: [R("r3", 3, NOW + 30e3)], dom: { "qz-jornada-summary": box } });
  const a = app2(S);
  assert.ok(a.tick, "hay un temporizador del cierre");
  a.paintJornadaSummary(); a.tick();
  assert.match(box.innerHTML, /Te faltan/);
  const t = S.timeouts.at(-1);
  assert.ok(t.ms >= 30e3 && t.ms <= 32e3, "programado para el cierre");
  S.now = NOW + 31e3; t.fn();
  assert.match(box.innerHTML, /Jornada 3 ya cerró · enviaste 6 de 8 pronósticos\./);
});

test("fase regular: local confirmado → visita en camino → vuelve a local: nunca «Todo guardado» mientras ese envío pueda cambiarlo", () => {
  const full = { r3: Object.fromEntries(M8.map((m) => [m.id, "A"])) };
  const a = app2(state({ rounds: [R("r3", 3, NOW + 3600e3)], base: JSON.parse(JSON.stringify(full)), myPicks: JSON.parse(JSON.stringify(full)), pending: 2, inflight: { r3: 1 }, saving: { r3: 2 } }));
  const h = a.jornadaSummaryLine1(a.jornadaSummaryRound()).html;
  assert.doesNotMatch(h, /Todo guardado/);
  assert.match(h, /Enviaste 8 de 8 pronósticos · Guardando…/);
});

test("fase regular: un envío de otra jornada no hace que un fallo aquí parezca «Guardando…»", () => {
  const mine = JSON.parse(JSON.stringify(base6)); mine.r3.m7 = "B";
  const a = app2(state({ rounds: [R("r3", 3, NOW + 3600e3), R("r4", 4, NOW + 7200e3)], myPicks: mine, pending: 1, inflight: { r3: 1, r4: 1 }, saving: { r4: 1 } }));
  const h = a.jornadaSummaryLine1(a.jornadaSummaryRound()).html;
  assert.match(h, /Te faltan <strong>2 de 8<\/strong> pronósticos · 1 cambio sin guardar/);
  assert.doesNotMatch(h, /Guardando/);
});

test("liguilla: 2–1 confirmado y se borran los dos goles: el resumen dice lo mismo que el partido", () => {
  const lg = { id: "q1", number: 18, stage: "liguilla", deadline: new Date(NOW + 3600e3).toISOString(), matches: [{ id: "qa", teamA: "Club A", teamB: "Club B" }, { id: "qb" }] };
  const a = app2(state({ rounds: [lg], lgAccepted: { qa: { a: 2, b: 1 }, qb: { a: 0, b: 0 } }, lgDrafts: { qa: { a: "", b: "" } } }));
  const h = a.jornadaSummaryLine1(lg).html;
  assert.doesNotMatch(h, /Todo guardado/);
  assert.match(h, /cambio incompleto; sigue guardado 2–1/);
});

test("la posición se calcula una vez por carga: escribir o repintar no recalcula la Tabla; una respuesta tardía de otra sesión se descarta", async () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const roundsWith = [official[0], R("r3", 3, NOW + 3600e3)];
  const S = state({ rounds: roundsWith, standings: table(4), dom: { "qz-jornada-summary": box } });
  const a = app2(S);
  assert.ok(a.refresh, "carga de la clasificación aparte");
  const main = { isConnected: true };
  const p = a.refresh(main);
  S.resolveLoad(); await p;
  assert.match(box.innerHTML, /Vas 5\.º · 4 pts · a 3 puntos del podio/);
  const calls = S.standingsCalls;
  for (let i = 0; i < 5; i++) a.paintJornadaSummary();
  assert.equal(S.standingsCalls, calls, "repintar el contador no recalcula la Tabla");
  // Cambio de filtro: se reutiliza la clasificación vigente sin volver a pedirla.
  S.resolveLoad = null;
  await a.refresh(main);
  assert.equal(S.resolveLoad, null, "no se vuelve a leer");
  assert.match(box.innerHTML, /Vas 5\.º/);
  // Respuesta tardía: la sesión cambió mientras se leía.
  const S2 = state({ rounds: roundsWith, standings: table(4), dom: { "qz-jornada-summary": { hidden: true, innerHTML: "", isConnected: true } } });
  const b = app2(S2);
  const late = b.refresh(main);
  b.setSession(1, "slug", "otra");
  S2.resolveLoad(); await late;
  assert.doesNotMatch(S2.dom["qz-jornada-summary"].innerHTML, /Vas/, "no se pinta en la sesión nueva");
});


// ---- Revisión de e16c720: «Cómo voy» ----------------------------------------
test("la clasificación guardada se descarta cuando cambia un dato que la Tabla usa para puntuar (puntos por acierto 1 → 7)", async () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const roundsWith = [official[0], R("r3", 3, NOW + 3600e3)];
  const S = state({ rounds: roundsWith, standings: [{ id: "ana", pts: 3 }, { id: "beto", pts: 1 }], dom: { "qz-jornada-summary": box } });
  S.meta.settings = { pointsPerCorrectPick: 1 };
  const a = app2(S); const main = { isConnected: true };
  let p = a.refresh(main); S.resolveLoad(); await p;
  assert.match(box.innerHTML, /Vas 2\.º · 1 pt</);
  // El admin cambia la regla en esta misma sesión; la Tabla ya puntúa con 7.
  S.meta.settings.pointsPerCorrectPick = 7; S.standings = [{ id: "beto", pts: 7 }, { id: "ana", pts: 3 }];
  a.paintJornadaSummary();
  assert.doesNotMatch(box.innerHTML, /1 pt/, "el valor anterior ya no se muestra");
  p = a.refresh(main);
  assert.equal(S.loads, 2, "se vuelve a pedir");
  S.resolveLoad(); await p;
  assert.match(box.innerHTML, /Vas 1\.º · 7 pts</);
});

test("una lectura fallida no se guarda como válida: al volver a Jornada se reintenta y la posición reaparece; no se reintenta en cada tecla", async () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const roundsWith = [official[0], R("r3", 3, NOW + 3600e3)];
  const S = state({ rounds: roundsWith, standings: table(4), dom: { "qz-jornada-summary": box } });
  const a = app2(S); const main = { isConnected: true };
  let p = a.refresh(main); S.resolveLoad(false); await p;    // falla la primera consulta
  assert.doesNotMatch(box.innerHTML, /Vas/);
  for (let i = 0; i < 5; i++) a.paintJornadaSummary();      // escribir pronósticos
  assert.equal(S.loads, 1, "no se reintenta en cada tecla");
  p = a.refresh(main);                                       // vuelve a Jornada
  assert.equal(S.loads, 2, "se reintenta al volver");
  S.resolveLoad(true); await p;
  assert.match(box.innerHTML, /Vas 5\.º · 4 pts · a 3 puntos del podio/);
  await a.refresh(main);                                     // mismos datos: se reutiliza
  assert.equal(S.loads, 2);
});


// ---- Revisión de eed6bd4: Jornada → Tabla → Jornada --------------------------
test("Tabla lee pronósticos más recientes (2.º · 1 pt → 1.º · 3 pts): al volver, Jornada usa esa lectura sin otra consulta", async () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const roundsWith = [official[0], R("r3", 3, NOW + 3600e3)];
  const S = state({ rounds: roundsWith, standings: [{ id: "ana", pts: 2 }, { id: "beto", pts: 1 }], dom: { "qz-jornada-summary": box } });
  const a = app2(S); const main = { isConnected: true };
  let p = a.refresh(main); S.resolveLoad(); await p;
  assert.match(box.innerHTML, /Vas 2\.º · 1 pt</);
  // En Tabla: otra lectura, con pronósticos más recientes (mismas reglas y resultados).
  S.standings = [{ id: "beto", pts: 3 }, { id: "ana", pts: 2 }];
  p = a.load(); S.resolveLoad(true); await p;
  assert.equal(S.loads, 2);
  await a.refresh(main);                                    // vuelve a Jornada
  assert.equal(S.loads, 2, "sin otra consulta: la lectura válida ya está");
  assert.match(box.innerHTML, /Vas 1\.º · 3 pts</);
  for (let i = 0; i < 5; i++) a.paintJornadaSummary();      // teclear
  assert.equal(S.loads, 2);
});

test("Jornada carga bien, la siguiente consulta de Tabla falla: la posición anterior no se presenta como vigente; al volver con conexión se recupera", async () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const roundsWith = [official[0], R("r3", 3, NOW + 3600e3)];
  const S = state({ rounds: roundsWith, standings: table(4), dom: { "qz-jornada-summary": box } });
  const a = app2(S); const main = { isConnected: true };
  let p = a.refresh(main); S.resolveLoad(); await p;
  assert.match(box.innerHTML, /Vas 5\.º/);
  p = a.load(); S.resolveLoad(false); await p;              // falla la consulta de Tabla
  a.paintJornadaSummary();
  assert.doesNotMatch(box.innerHTML, /Vas/, "la anterior ya no se muestra como vigente");
  for (let i = 0; i < 5; i++) a.paintJornadaSummary();      // teclear: sin reintentos
  assert.equal(S.loads, 2);
  p = a.refresh(main);                                      // vuelve a Jornada: reintento
  assert.equal(S.loads, 3);
  S.resolveLoad(true); await p;
  assert.match(box.innerHTML, /Vas 5\.º · 4 pts · a 3 puntos del podio/);
  await a.refresh(main);                                    // mismo estado: nada más
  assert.equal(S.loads, 3);
});

// ---- Revisión de 27fa6e8: contexto de cada lectura ---------------------------
// Ejecuta el cargador REAL (ensureAllPicksLoaded + picksBatchFromResponse) con
// el bloque del resumen, un fetch controlado y una Tabla simulada que suma un
// punto por cada «A» guardada en r1.
const LOADER = sliceFn(html, "async function ensureAllPicksLoaded()");
const PARSE = sliceFn(html, "function picksBatchFromResponse(body, requestedIds)");
function app3(S) {
  S.reqs = [];
  const f = new Function("S", `
    let currentUser = S.user, meta = S.meta, myPicks = S.myPicks, myPicksBase = S.base, myPicksLoadFailed = false;
    let myPicksBaseOwner = "slug|" + S.user.id;
    let SLUG = "slug", activeTab = "jornada", lgGen = 0, currentUserPinCache = "2468";
    let allPicksCache = {}, allPicksLoadFailed = false, allPicksLoadInFlight = null;
    let allPicksLoadSeq = 0, allPicksLoadSig = null, allPicksLoadInFlightCtx = null, allPicksReadStarted = 0, allPicksAppliedRead = 0;
    const picksOwnerKey = (pid) => "slug|" + pid, picksJson = (v) => JSON.stringify(v === undefined ? null : v);
    const serverNow = () => S.now, isLg = () => false, roundTitle = () => "";
    const isRoundLocked = (r) => new Date(r.deadline).getTime() <= S.now;
    const visibleRounds = () => meta.rounds, classifyRound = (r) => isRoundLocked(r) ? "envivo" : "porjugar";
    const tableShowsScores = () => meta.rounds.some(r => r.resultsPublished);
    const standingsList = () => meta.participants.map(p => ({ id: p.id, pts: Object.values(((allPicksCache[p.id] || {}).r1) || {}).filter(v => v === "A").length })).sort((a, b) => b.pts - a.pts);
    const tzShortName = () => "GMT-6", fmtWhenTz = () => "FECHA", esc = (s) => String(s);
    const lgQueue = new Map(), lgTimers = {}, lgInFlightJobs = new Set();
    const lgSt = () => null, lgDraft = () => null, lgAccepted = () => null, lgParseGoal = () => null, lgScoreText = () => "";
    const LG = { isGoals: () => false };
    const picksPendingFor = () => 0;
    const adminOrOwnerCred = () => null, currentMetaKey = () => "quiniela:slug:meta";
    const setAuthHeaders = (h) => h;
    const kvGet = async () => ({ found: true, value: meta });
    const console = { error(){} };
    const fetch = (url, o) => new Promise((resolve) => {
      const ids = JSON.parse(o.body).participantIds;
      S.reqs.push({ ids, ok: () => resolve({ ok: true, json: async () => ({ ok: true, picks: Object.fromEntries(ids.map(id => [id, S.server[id] || {}])) }) }),
        fail: () => resolve({ ok: false, status: 500, json: async () => ({}) }) });
    });
    const setTimeout = () => 0, clearTimeout = () => {};
    const document = { getElementById: (id) => S.dom[id] || null };
    ${PTS}
    ${DENSE}
    ${PARSE}
    ${LOADER}
    ${BLOCK}
    return { refresh: refreshJornadaRank, paint: paintJornadaSummary, load: () => ensureAllPicksLoaded(),
      cache: () => allPicksCache, failed: () => allPicksLoadFailed };
  `);
  return f(S);
}
const r1 = (n) => ({ r1: Object.fromEntries(["a1", "a2", "a3"].map((m, i) => [m, i < n ? "A" : "B"])) });
const ctx = () => {
  const box = { hidden: true, innerHTML: "", isConnected: true };
  const S = state({ rounds: [official[0], R("r3", 3, NOW + 3600e3)], dom: { "qz-jornada-summary": box } });
  S.meta.participants = [{ id: "carla", name: "Carla" }, { id: "beto", name: "Beto" }];
  S.server = { carla: r1(1), beto: r1(2), ana: r1(3) };
  return { S, box, main: { isConnected: true } };
};
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const line = (box) => (box.innerHTML.match(/id="qz-js-line2">([^<]*)</) || [])[1] || "(sin línea)";

test("una consulta en camino de otro grupo no se reutiliza; el lote viejo no da posición al grupo nuevo", async () => {
  const { S, box, main } = ctx(); const a = app3(S);
  const p1 = a.refresh(main); await flush();
  assert.deepEqual(S.reqs.map((r) => r.ids), [["carla", "beto"]]);
  S.meta.participants.push({ id: "ana", name: "Ana" });   // se añade Ana antes de la respuesta
  const p2 = a.refresh(main); await flush();               // vuelve a Jornada
  assert.deepEqual(S.reqs.map((r) => r.ids), [["carla", "beto"], ["carla", "beto", "ana"]], "una consulta nueva que incluye a Ana");
  S.reqs[0].ok(); await flush(); a.paint();                // llega el lote viejo
  assert.equal(line(box), "(sin línea)", "el lote de Beto y Carla no da posición al grupo con Ana");
  S.reqs[1].ok(); await flush(); await p1; await p2; a.paint();
  assert.equal(line(box), "Vas 2.º · 2 pts", "con la lectura que incluye a Ana (Ana 3, Beto 2, Carla 1)");
  assert.ok(a.cache().ana, "la lectura vigente incluye a Ana");
});

test("si el lote viejo termina después del nuevo, no borra ni reemplaza la posición correcta (ni su éxito ni su fallo)", async () => {
  for (const late of ["ok", "fail"]) {
    const { S, box, main } = ctx(); const a = app3(S);
    a.refresh(main); await flush();
    S.meta.participants.push({ id: "ana", name: "Ana" });
    a.refresh(main); await flush();
    S.reqs[1].ok(); await flush(); a.paint();                // el nuevo primero
    assert.equal(line(box), "Vas 2.º · 2 pts");
    S.reqs[0][late](); await flush(); a.paint();             // el viejo, tarde
    assert.equal(line(box), "Vas 2.º · 2 pts", `lote viejo ${late}`);
    assert.ok(a.cache().ana, "la lectura vigente sigue siendo la que incluye a Ana");
    assert.equal(a.failed(), false);
  }
});

test("se conservan las garantías: sin consulta extra al volver de Tabla con datos vigentes; ningún reintento por tecla", async () => {
  const { S, box, main } = ctx(); const a = app3(S);
  a.refresh(main); await flush(); S.reqs[0].ok(); await flush();
  assert.equal(line(box), "Vas 1.º · 2 pts");
  const tabla = a.load(); await flush(); S.reqs[1].ok(); await tabla; // Tabla, mismo contexto
  await a.refresh(main); await flush();
  assert.equal(S.reqs.length, 2, "volver de Tabla: sin otra consulta");
  for (let i = 0; i < 5; i++) a.paint();
  assert.equal(S.reqs.length, 2, "teclear: sin consultas");
  const t2 = a.load(); await flush(); S.reqs[2].fail(); await t2;      // falla la de Tabla
  for (let i = 0; i < 5; i++) a.paint();
  assert.equal(line(box), "(sin línea)");
  assert.equal(S.reqs.length, 3, "sin reintento por tecla");
});
