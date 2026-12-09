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

function app(state) {
  const f = new Function("S", `
    let currentUser = S.user, meta = S.meta, myPicks = S.myPicks, myPicksBase = S.base, myPicksLoadFailed = !!S.loadFailed;
    let myPicksBaseOwner = S.base === null ? null : "slug|" + S.user.id, allPicksLoadFailed = !!S.allFailed;
    const picksOwnerKey = (pid) => "slug|" + pid, picksJson = (v) => JSON.stringify(v === undefined ? null : v);
    const serverNow = () => S.now, isLg = (r) => r.stage === "liguilla", roundTitle = (r) => "Cuartos";
    const isRoundLocked = (r) => new Date(r.deadline).getTime() <= S.now;
    const visibleRounds = () => meta.rounds, classifyRound = (r) => isRoundLocked(r) ? "envivo" : "porjugar";
    const tableShowsScores = () => meta.rounds.some(r => r.resultsPublished);
    const standingsList = () => S.standings.slice().sort((a, b) => b.pts - a.pts);
    const tzShortName = () => "GMT-6", fmtWhenTz = (iso) => "FECHA(" + iso + ")";
    const esc = (s) => String(s);
    const lgGen = 0, lgQueue = new Map(), lgTimers = {}, lgInFlightJobs = new Set();
    const lgAccepted = (r, mid) => (S.lgAccepted || {})[mid] || null, lgUnsavedKeys = () => new Set(S.lgUnsaved || []);
    const picksPendingFor = () => S.pending || 0;
    const document = { getElementById: (id) => S.dom[id] || null };
    ${PTS}
    ${DENSE}
    ${BLOCK}
    return { jornadaCloseText, jornadaMineState, jornadaSummaryRound, jornadaSummaryLine1, jornadaSummaryLine2, paintJornadaSummary,
      ready(v){ jornadaStandingsReady = v; } };
  `);
  return f(state);
}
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
  const b = app(state({ myPicks: mine, pending: 1 }));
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
    const b = app(state({ base: JSON.parse(JSON.stringify(full)), myPicks: changed, pending }));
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
  const b = app(state({ rounds: [lg], lgAccepted: { qa: { a: 1, b: 0 }, qb: { a: 2, b: 2 } }, lgUnsaved: ["q1|qa"] }));
  const h = b.jornadaSummaryLine1(lg).html;
  assert.doesNotMatch(h, /Todo guardado/);
  assert.match(h, /Enviaste 2 de 2 pronósticos · 1 cambio sin guardar/);
});

const table = (beto) => [{ id: "ana", pts: 9 }, { id: "p1", pts: 8 }, { id: "p2", pts: 7 }, { id: "p3", pts: 7 }, { id: "p4", pts: 5 }, { id: "beto", pts: beto }];
const official = [{ id: "r1", number: 1, resultsPublished: true, deadline: new Date(NOW - 864e5).toISOString(), matches: [] }];

test("cómo voy: posición, puntos y desempate de la Tabla; distancia al podio", () => {
  const roundsWith = [official[0], open(new Date(NOW + 3600e3).toISOString())];
  const a = app(state({ rounds: roundsWith, standings: table(4) })); a.ready(true);
  assert.equal(a.jornadaSummaryLine2(), "Vas 5.º · 4 pts · a 3 puntos del podio");
  const b = app(state({ rounds: roundsWith, standings: table(5) })); b.ready(true);
  assert.equal(b.jornadaSummaryLine2(), "Vas 4.º (empatado) · 5 pts · a 2 puntos del podio");
  const c = app(state({ rounds: roundsWith, standings: table(7) })); c.ready(true);
  assert.equal(c.jornadaSummaryLine2(), "Vas 3.º (empatado) · 7 pts", "en el podio: sin distancia");
  const d = app(state({ rounds: roundsWith, standings: table(10) })); d.ready(true);
  assert.equal(d.jornadaSummaryLine2(), "Vas 1.º · 10 pts");
});

test("sin posiciones oficiales, sin los pronósticos de todos o con su carga fallida: no hay segunda línea", () => {
  const a = app(state({ standings: table(4) })); a.ready(true);
  assert.equal(a.jornadaSummaryLine2(), "", "sin resultados publicados");
  const roundsWith = [official[0], open(new Date(NOW + 3600e3).toISOString())];
  const b = app(state({ rounds: roundsWith, standings: table(4) }));
  assert.equal(b.jornadaSummaryLine2(), "", "todavía cargando");
  const c = app(state({ rounds: roundsWith, standings: table(4), allFailed: true })); c.ready(true);
  assert.equal(c.jornadaSummaryLine2(), "", "la carga falló");
});

test("en la pantalla: antes de los partidos, sin otra pestaña y sin guardar nada", () => {
  const j = sliceFn(html, "async function renderJornada(main)");
  const i = j.indexOf('id="qz-jornada-summary"'), k = j.indexOf('id="qz-jornada-filters"'), l = j.indexOf('id="qz-jornada-list"');
  assert.ok(i > 0 && i < k && k < l, "arriba de las jornadas y sus partidos");
  assert.doesNotMatch(BLOCK, /setPicksWithError|attemptSavePicks|lgEnqueue|setMeta|kvSet|fetch\(/, "sólo lectura");
  assert.match(j, /jornadaStandingsReady = false;\s*paintJornadaSummary\(\);\s*if\(tableShowsScores\(\)\)\{\s*ensureAllPicksLoaded\(\)\.then/);
  // Se repinta cuando cambia un guardado, sin tocar cómo se guarda.
  assert.equal((html.match(/if\(typeof paintJornadaSummary === "function"\) paintJornadaSummary\(\);/g) || []).length, 3);
  // Las mismas funciones de la Tabla.
  assert.match(BLOCK, /const list = standingsList\(\);\s*const ranks = computeDenseRanks\(list\);/);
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
