// torneoNuevo.integration.test.js — P1 · empezar un torneo nuevo deja el
// tablero VACÍO, en el SERVIDOR REAL con PostgreSQL.
//
//   pg_ctlcluster 16 main start
//   QRACKS_TEST_DATABASE_URL=postgres://localhost:5432/postgres \
//     node --test test/torneoNuevo.integration.test.js
//
// Cerrar ("closed") y empezar sin cierre formal ("interrupted") son la misma
// operación atómica: archivo + tablero vacío + pronósticos borrados + pagos,
// descuentos y preguntas reiniciados + reglas de liguilla archivadas +
// competencia a confirmar + ciclo nuevo. Un interrumpido nunca tiene campeón.
const test = require("node:test");
const assert = require("node:assert/strict");
const { itest, setup, teardown, dbQuery, call, kvPath, quiniela, closeWithSnapshot, setLiguillaRules, PLATFORM_PASSWORD } = require("./helpers/realServer");

const own = (q) => ({ "X-Qracks-Auth": q.owner });
const read = async (q) => (await call("GET", kvPath(q.slug), { headers: own(q) })).body.value;
const write = (q, value) => call("POST", kvPath(q.slug), { headers: own(q), body: { value } });
const stored = async (q) => (await dbQuery("SELECT value FROM kv WHERE key = $1", [q.metaKey])).rows[0].value;
const picksRows = async (q) => Number((await dbQuery("SELECT count(*) FROM kv WHERE key LIKE $1", [`quiniela:${q.slug}:picks:%`])).rows[0].count);
const entryOf = async (q) => (await dbQuery("SELECT value FROM kv WHERE key = 'platform_index'")).rows[0].value.quinielas.find((x) => x.slug === q.slug);
const enHoras = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const RULES = { capture: "score", resultPoints: 1, exactBonus: 1 };
const intentId = (t) => t + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const pickAs = (q, who, value) => call("POST", "/api/kv/" + encodeURIComponent(`quiniela:${q.slug}:picks:${who.id}`), {
  headers: { "X-Qracks-Auth": who.pin, "X-Qracks-Participant": who.id }, body: { value },
});

// Torneo jugado: r1 regular publicada con resultados (Beto acertó), r2 publicada
// abierta, r3 borrador; partidos pendientes de colocar; Beto pagó; descuentos.
async function jugado(tag, { league = null, liguilla = false } = {}) {
  const q = await quiniela(tag, league ? { league } : {});
  // Las reglas de liguilla se guardan por su ruta (las de un guardado general no cuentan).
  if (liguilla) {
    const g = await setLiguillaRules(q, RULES);
    assert.equal(g.status, 200, JSON.stringify(g.body));
  }
  let v = await read(q);
  v.rounds = [
    { id: "r1", number: 1, deadline: enHoras(24), results: {}, resultsPublished: false, published: true, matches: [{ id: "m1", teamA: "León", teamB: "Santos" }] },
    { id: "r2", number: 2, deadline: enHoras(48), results: {}, resultsPublished: false, published: true, matches: [{ id: "m2", teamA: "Pumas", teamB: "Toluca" }] },
    { id: "r3", number: 3, deadline: enHoras(72), results: {}, resultsPublished: false, published: false, matches: [{ id: "m3", teamA: "Atlas", teamB: "Chivas" }] },
  ];
  if (liguilla) {
    v.rounds.push({ id: "q1", number: 18, deadline: enHoras(96), results: {}, resultsPublished: false, published: false, stage: "liguilla",
      phase: { round: "quarter", leg: "ida", source: "admin" }, matches: [{ id: "x1", teamA: "Club A", teamB: "Club B" }] });
  }
  assert.equal((await write(q, v)).status, 200);
  if (liguilla) {
    v = await read(q); v.rounds.find((r) => r.id === "q1").published = true;
    const p = await write(q, v); assert.equal(p.status, 200, JSON.stringify(p.body));
  }
  assert.equal((await pickAs(q, q.beto, { r1: { m1: "A" }, r2: { m2: "D" } })).status, 200);
  // r1 cierra y se publican sus resultados; Beto pagó; partidos pendientes.
  const st = await stored(q);
  st.rounds.find((r) => r.id === "r1").deadline = new Date(Date.now() - 60e3).toISOString();
  st.stagedFixtures = [{ providerFixtureId: "f9", teamA: "X", teamB: "Y", kickoffAt: enHoras(200) }];
  await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st)]);
  v = await read(q);
  Object.assign(v.rounds.find((r) => r.id === "r1"), { results: { m1: "A" }, resultsPublished: true });
  v.participants.find((p) => p.id === q.beto.id).paid = true;
  const w = await write(q, v); assert.equal(w.status, 200, JSON.stringify(w.body));
  return q;
}
const standingsOf = (st, q) => [{ id: q.beto.id, name: "Beto", pts: 1 }, { id: st.participants.find((p) => p.id !== q.beto.id).id, name: "Ana", pts: 0 }];
async function terminar(q, kind, extra = {}) {
  const e = await entryOf(q);
  return closeWithSnapshot(q.slug, own(q), {
    expectedCycle: e.tournamentScope.editionSeq, closeIntentId: extra.closeIntentId || intentId(kind),
    // Sin tabla explícita, el helper la arma como la pantalla (standings.js).
    interrupt: kind === "interrupted", standings: extra.standings, ...extra.body,
  });
}
// Lo que tiene que quedar SIEMPRE al empezar un torneo nuevo.
async function tableroVacio(q, cycleBefore) {
  const st = await stored(q);
  assert.deepEqual(st.rounds, [], "cero jornadas activas (también borradores)");
  assert.deepEqual(st.stagedFixtures, [], "sin partidos pendientes de colocar");
  assert.equal(await picksRows(q), 0, "pronósticos individuales reiniciados");
  assert.ok(st.participants.length >= 2 && st.participants.every((p) => p.paid === false), "participantes conservados; nadie pagado");
  assert.ok(st.participants.every((p) => !p.penalizedRounds || Object.keys(p.penalizedRounds).length === 0), "descuentos reiniciados");
  assert.deepEqual(st.customBets || [], [], "preguntas extra reiniciadas");
  assert.equal(st.settings.liguilla, undefined, "liguilla sin configurar");
  assert.equal(st.settings.sportsdbLeagueId, undefined, "competencia por confirmar");
  const e = await entryOf(q);
  assert.equal(e.tournamentScope.editionSeq, cycleBefore + 1, "un solo ciclo nuevo");
  assert.equal(e.entitlement.plan, "FREE", "el plan anterior no se transfiere");
  return st;
}

test.describe("P1 · torneo nuevo con el tablero vacío (servidor real)", () => {
  test.before(setup);
  test.after(teardown);

  itest("Liga MX con liguilla → interrumpido → torneo nuevo de Premier: sin campeón, tabla al interrumpir, nada activo", async () => {
    const q = await jugado("tn-lmx", { league: "4350", liguilla: true });
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    assert.equal(await picksRows(q), 1);
    const r = await terminar(q, "interrupted");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.kind, r.body.champion], ["interrupted", null]);
    const st = await tableroVacio(q, c0);
    assert.equal(st.pastTournaments.length, 1);
    const past = st.pastTournaments[0];
    assert.equal(past.kind, "interrupted");
    assert.equal(past.champion, null, "nunca un campeón inventado");
    assert.equal(past.standings, null, "nunca tabla final");
    assert.deepEqual(past.interruptedStandings.map((x) => [x.name, x.pts]), [["Beto", 1], ["Ana", 0]], "tabla al interrumpir");
    assert.ok(Date.parse(past.interruptedAt) > Date.now() - 120e3, "fecha de interrupción");
    assert.deepEqual(past.rounds.map((x) => x.id).sort(), ["q1", "r1", "r2"], "publicadas al historial; el borrador no");
    assert.deepEqual(past.rounds.find((x) => x.id === "r1").results, { m1: "A" }, "con sus resultados");
    assert.deepEqual(past.liguillaRules, RULES, "reglas de liguilla con su torneo");
    assert.equal(st.liguillaLocks.length, 1, "el candado anterior queda asociado a su ciclo");
    assert.equal(st.settings.previousCompetition.sportsdbLeagueId, "4350", "la competencia anterior, como sugerencia");
    // El organizador elige Premier: permitido aunque el anterior tuvo liguilla.
    const v = await read(q);
    v.settings.sportsdbLeagueId = "4328"; delete v.settings.previousCompetition;
    const w = await write(q, v);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal((await stored(q)).settings.sportsdbLeagueId, "4328");
    // Participantes y anónimos leen el historial.
    const asBeto = (await call("GET", kvPath(q.slug), { headers: { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id } })).body.value;
    assert.equal(asBeto.pastTournaments[0].kind, "interrupted");
    assert.equal(asBeto.pastTournaments[0].rounds.length, 3);
  });

  itest("torneo regular cerrado formalmente → campeón y tabla final; el torneo nuevo puede ser Liga MX con liguilla", async () => {
    const q = await jugado("tn-reg");
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const r = await terminar(q, "closed");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.kind, r.body.champion], ["closed", { name: "Beto", pts: 1 }]);
    const st = await tableroVacio(q, c0);
    const past = st.pastTournaments[0];
    assert.deepEqual([past.kind, past.champion, past.standings.length], ["closed", { name: "Beto", pts: 1 }, 2]);
    assert.equal(past.interruptedStandings, undefined);
    assert.equal(st.settings.previousCompetition, undefined, "sin competencia anterior, no hay sugerencia");
    let v = await read(q);
    v.settings.sportsdbLeagueId = "4350";
    assert.equal((await write(q, v)).status, 200);
    const g = await setLiguillaRules(q, RULES);
    assert.deepEqual([g.status, g.body.mode], [200, "configure"], "el torneo nuevo no tiene candado: " + JSON.stringify(g.body));
    v = await read(q);
    v.rounds = [{ id: "n1", number: 18, deadline: enHoras(24), results: {}, resultsPublished: false, published: true, stage: "liguilla",
      phase: { round: "quarter", leg: "ida", source: "admin" }, matches: [{ id: "nm1", teamA: "A", teamB: "B" }] }];
    const w = await write(q, v);
    assert.equal(w.status, 200, JSON.stringify(w.body));
  });

  itest("interrumpido sin actividad: no se crea una entrada vacía; igual queda el tablero vacío", async () => {
    const q = await quiniela("tn-vacio");
    let v = await read(q);
    v.rounds = [{ id: "d1", number: 1, deadline: enHoras(24), results: {}, resultsPublished: false, published: false, matches: [{ id: "dm", teamA: "A", teamB: "B" }] }];
    assert.equal((await write(q, v)).status, 200);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const r = await terminar(q, "interrupted");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const st = await tableroVacio(q, c0);
    assert.equal((st.pastTournaments || []).length, 0, "sin entrada vacía en el historial");
  });

  itest("dos pestañas a la vez y reintentos: un solo torneo nuevo, un solo archivo; la misma intención responde lo mismo", async () => {
    const q = await jugado("tn-conc");
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const [a, b] = await Promise.all([terminar(q, "interrupted"), terminar(q, "interrupted")]);
    const statuses = [a.status, b.status].sort();
    assert.ok(statuses[0] === 200 && (statuses[1] === 409 || statuses[1] === 400), JSON.stringify([a.body, b.body]));
    const st = await stored(q);
    assert.equal(st.pastTournaments.length, 1, "un solo archivo");
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0 + 1, "un solo ciclo");
    // La respuesta perdida: la misma intención otra vez → lo que pasó, sin otro torneo.
    const id = intentId("replay");
    const q2 = await jugado("tn-replay");
    const c2 = (await entryOf(q2)).tournamentScope.editionSeq;
    const first = await terminar(q2, "interrupted", { closeIntentId: id });
    assert.equal(first.status, 200);
    const again = await call("POST", `/api/quinielas/${q2.slug}/tournament/new-cycle`, { headers: own(q2), body: { expectedCycle: c2, closeIntentId: id, standings: [], basis: "0".repeat(64) } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual([again.body.replayed, again.body.kind], [true, "interrupted"]);
    assert.equal((await entryOf(q2)).tournamentScope.editionSeq, c2 + 1, "no se creó otro");
    assert.equal((await stored(q2)).pastTournaments.length, 1);
  });

  itest("un fallo de la base a mitad del cierre no deja nada a medias; la misma intención, después, cierra una sola vez", async () => {
    // El borrado de pronósticos es el último paso antes del COMMIT, después de
    // escribir la meta y el índice. Un trigger (sólo en la base de prueba y
    // sólo para esta quiniela) lo hace fallar: todo debe volver atrás.
    const q = await jugado("tn-mitad");
    const metaBefore = JSON.stringify(await stored(q));
    const entryBefore = JSON.stringify(await entryOf(q));
    const picksBefore = await picksRows(q);
    assert.ok(picksBefore > 0);
    const fn = "qa_falla_" + q.slug.replace(/[^a-z0-9]/g, "_");
    await dbQuery(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.key LIKE 'quiniela:${q.slug}:picks:%' THEN RAISE EXCEPTION 'fallo simulado a mitad del cierre'; END IF; RETURN OLD; END $$`);
    await dbQuery(`CREATE TRIGGER ${fn} BEFORE DELETE ON kv FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    const id = intentId("mitad");
    let r;
    try {
      r = await terminar(q, "closed", { closeIntentId: id });
    } finally {
      await dbQuery(`DROP TRIGGER ${fn} ON kv`);
      await dbQuery(`DROP FUNCTION ${fn}()`);
    }
    assert.ok(r.status >= 500, "el cierre falló: " + r.status + " " + JSON.stringify(r.body));
    assert.equal(JSON.stringify(await stored(q)), metaBefore, "la meta (tablero, archivo, pagos, reglas) sigue igual");
    assert.equal(JSON.stringify(await entryOf(q)), entryBefore, "el índice (ciclo, historial, registro del cierre) sigue igual");
    assert.equal(await picksRows(q), picksBefore, "los pronósticos siguen ahí");
    // Reintento con la MISMA intención: ahora sí, una sola vez.
    const c0 = JSON.parse(entryBefore).tournamentScope.editionSeq;
    const ok = await terminar(q, "closed", { closeIntentId: id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.notEqual(ok.body.replayed, true, "es el cierre real: el intento fallido no quedó registrado");
    const again = await terminar(q, "closed", { closeIntentId: id });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.replayed, true, "la misma intención responde lo mismo");
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0 + 1, "un solo ciclo nuevo");
    const st = await stored(q);
    assert.equal(st.pastTournaments.length, 1, "un solo archivo");
    assert.deepEqual(st.rounds, []);
    assert.equal(await picksRows(q), 0);
  });

  itest("si la validación falla, no se borra nada ni se avanza: tabla vieja, incompleta, sin huella o cliente anterior", async () => {
    const q = await jugado("tn-fail");
    const e = await entryOf(q);
    const c0 = e.tournamentScope.editionSeq;
    // Cliente con la versión anterior: sólo expectedCycle.
    const old = await call("POST", `/api/quinielas/${q.slug}/tournament/new-cycle`, { headers: own(q), body: { expectedCycle: c0 } });
    assert.deepEqual([old.status, old.body.error], [400, "invalid_close_intent"]);
    // Sin huella.
    const nob = await call("POST", `/api/quinielas/${q.slug}/tournament/new-cycle`, { headers: own(q), body: { expectedCycle: c0, closeIntentId: intentId("nob"), standings: [] } });
    assert.deepEqual([nob.status, nob.body.error], [400, "close_basis_required"]);
    // Tabla incompleta.
    const inc = await terminar(q, "interrupted", { standings: [{ id: q.beto.id, name: "Beto", pts: 1 }] });
    assert.deepEqual([inc.status, inc.body.error], [400, "close_standings_incomplete"]);
    // Huella vieja: algo cambió entre la lectura y el envío.
    const snap = await call("POST", `/api/quinielas/${q.slug}/admin-snapshot`, { headers: own(q), body: {} });
    const chg = await read(q);
    chg.participants.find((p) => p.id === q.beto.id).paid = false;   // un pago cambia la huella
    assert.equal((await write(q, chg)).status, 200);
    const stale = await call("POST", `/api/quinielas/${q.slug}/tournament/new-cycle`, { headers: own(q),
      body: { expectedCycle: c0, closeIntentId: intentId("stale"), standings: standingsOf(await stored(q), q), basis: snap.body.basis } });
    assert.deepEqual([stale.status, stale.body.error], [409, "close_basis_stale"]);
    const after = await stored(q);
    assert.equal(after.rounds.length, 3, "nada se archivó ni se vació");
    assert.equal((after.pastTournaments || []).length, 0);
    assert.equal(await picksRows(q), 1, "ningún pronóstico se borró");
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0, "el torneo no avanzó");
  });

  itest("una pestaña del torneo anterior no repone jornadas, competencia ni reglas de liguilla", async () => {
    // Con jornadas, la pestaña vieja ya choca con rounds_conflict y no escribe.
    const q = await jugado("tn-stale", { league: "4350", liguilla: true });
    const pre = await read(q);
    assert.equal((await terminar(q, "interrupted")).status, 200);
    pre.groupName = "Desde la pestaña vieja";
    const w = await write(q, pre);
    assert.deepEqual([w.status, w.body.error], [409, "rounds_conflict"]);
    // Sin jornadas (el tablero ya estaba vacío) su guardado SÍ pasa: lo de la
    // competencia y la liguilla lo decide lo guardado, no esa pestaña.
    const q2 = await quiniela("tn-stale2", { league: "4350" });
    const g2 = await setLiguillaRules(q2, RULES);           // reglas guardadas de verdad (por su ruta)
    assert.equal(g2.status, 200, JSON.stringify(g2.body));
    const pre2 = await read(q2);
    assert.deepEqual(pre2.settings.liguilla, RULES, "la pestaña vieja las trae");
    assert.equal((await terminar(q2, "interrupted")).status, 200);
    pre2.groupName = "Desde la pestaña vieja";
    const w2 = await write(q2, pre2);
    assert.equal(w2.status, 200, JSON.stringify(w2.body));
    const st = await stored(q2);
    assert.equal(st.groupName, "Desde la pestaña vieja", "el resto del guardado sí aplica");
    assert.deepEqual(st.rounds, []);
    assert.equal(st.settings.sportsdbLeagueId, undefined, "la competencia sigue por confirmar");
    assert.equal(st.settings.liguilla, undefined, "las reglas archivadas no vuelven");
    assert.equal(st.settings.previousCompetition.sportsdbLeagueId, "4350");
  });

  itest("Technical QA P1: sólo la contraseña de administrador termina el torneo; un PIN de admin (co-admin o creadora) no", async () => {
    const q = await jugado("tn-pin");
    let v = await read(q);
    v.participants.find((p) => p.id === q.beto.id).isAdmin = true;   // Beto co-admin
    assert.equal((await write(q, v)).status, 200);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const before = JSON.stringify(await stored(q));
    const st = await stored(q);
    for (const [name, headers] of [
      ["PIN del co-admin", { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id }],
      ["PIN de la creadora", { "X-Qracks-Auth": q.ana.pin, "X-Qracks-Participant": q.ana.id }],
    ]) {
      for (const interrupt of [true, false]) {
        const r = await closeWithSnapshot(q.slug, headers, { expectedCycle: c0, closeIntentId: intentId("pin"), interrupt, standings: standingsOf(st, q) });
        assert.deepEqual([r.status, r.body.error], [403, "tournament_owner_password_required"], name + " " + JSON.stringify(r.body));
      }
    }
    assert.equal(JSON.stringify(await stored(q)), before, "nada cambió");
    assert.equal(await picksRows(q), 1, "ningún pronóstico se borró");
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0);
    const ok = await terminar(q, "interrupted");
    assert.equal(ok.status, 200, "con la contraseña de administrador sí: " + JSON.stringify(ok.body));
  });

  itest("Technical QA P2: una tabla con puntos que no salen de los pronósticos se rechaza y no se borra nada", async () => {
    const q = await jugado("tn-tabla");
    const st = await stored(q);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const ana = st.participants.find((p) => p.id !== q.beto.id);
    for (const interrupt of [true, false]) {
      const r = await closeWithSnapshot(q.slug, own(q), { expectedCycle: c0, closeIntentId: intentId("forge"), interrupt,
        standings: [{ id: ana.id, name: "Ana", pts: 999 }, { id: q.beto.id, name: "Beto", pts: 0 }] });
      assert.deepEqual([r.status, r.body.error], [409, "close_standings_mismatch"], JSON.stringify(r.body));
    }
    assert.equal(await picksRows(q), 1, "ningún pronóstico se borró");
    assert.equal((await stored(q)).rounds.length, 3);
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0);
    // La tabla verdadera (la de standings.js) sí pasa y queda archivada.
    const ok = await terminar(q, "closed", { standings: [{ id: q.beto.id, name: "Beto", pts: 1 }, { id: ana.id, name: "Ana", pts: 0 }] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.champion, { name: "Beto", pts: 1 });
  });

  itest("Technical QA P2 (587d1d8): jornada con resultados y cierre en el futuro → error que la nombra, nada cambia; con la fecha corregida, se cierra", async () => {
    const q = await jugado("tn-open");
    // Datos antiguos: r1 con resultados publicados, y su cierre vuelve al futuro.
    const m = await stored(q);
    m.rounds.find((r) => r.id === "r1").deadline = enHoras(240);
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    for (const kind of ["interrupted", "closed"]) {
      const r = await terminar(q, kind);
      assert.deepEqual([r.status, r.body.error, r.body.roundNumber], [409, "close_round_results_open", 1], JSON.stringify(r.body));
    }
    assert.equal(await picksRows(q), 1, "ningún pronóstico se borró");
    assert.equal((await stored(q)).rounds.length, 3);
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0);
    // La salida que indica el mensaje (Technical QA P2 de db5bb9f): el
    // organizador edita esa jornada y le pone un cierre que ya pasó — por la
    // API normal, como el editor de Jornadas (que lo permite con resultados).
    const v2 = await read(q);
    v2.rounds.find((r) => r.id === "r1").deadline = new Date(Date.now() - 60e3).toISOString();
    const moved = await write(q, v2);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const ok = await terminar(q, "closed");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.champion, { name: "Beto", pts: 1 });
  });

  // P2-C: los borradores administrativos (draftResults, draftScores,
  // draftMatchStatus) de una jornada ARCHIVADA son del admin, como los de una
  // jornada activa; el resultado oficial y el resto del historial se ven.
  itest("P2-C · un participante o un anónimo no reciben los borradores de una jornada archivada; el resultado oficial sí", async () => {
    const q = await jugado("tn-borr");
    const m = await stored(q);
    Object.assign(m.rounds.find((r) => r.id === "r1"), {
      draftResults: { m1: "B" }, draftScores: { m1: { a: 0, b: 3 } }, draftMatchStatus: { m1: "played" },
    });
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
    assert.equal((await terminar(q, "closed")).status, 200);
    const asBeto = (await call("GET", kvPath(q.slug), { headers: { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id } })).body.value;
    const asAnon = (await call("GET", kvPath(q.slug), {})).body.value;
    for (const [who, v] of [["participante", asBeto], ["anónimo", asAnon]]) {
      const r1 = v.pastTournaments.at(-1).rounds.find((r) => r.id === "r1");
      assert.deepEqual(r1.results, { m1: "A" }, who + ": el resultado oficial se conserva");
      assert.equal(r1.resultsPublished, true);
      for (const f of ["draftResults", "draftScores", "draftMatchStatus"]) assert.ok(!(f in r1), `${who} no recibe ${f}`);
      assert.equal(v.pastTournaments.at(-1).champion.name, "Beto", who + ": el historial sigue completo");
    }
    // El admin sí (son suyos) y lo guardado no cambia.
    const asAdmin = (await read(q)).pastTournaments.at(-1).rounds.find((r) => r.id === "r1");
    assert.deepEqual(asAdmin.draftResults, { m1: "B" });
    assert.deepEqual((await stored(q)).pastTournaments.at(-1).rounds.find((r) => r.id === "r1").draftScores, { m1: { a: 0, b: 3 } });
  });

  // P2-D: la clasificación archivada lista a TODOS (los pronósticos se borran
  // al cerrar); nada de recortar a 500.
  for (const kind of ["closed", "interrupted"]) {
    itest(`P2-D · ${kind} · con 501 participantes nadie queda fuera de la clasificación archivada`, async () => {
      const q = await jugado("tn-501" + kind[0]);
      const m = await stored(q);
      const base = m.participants.find((p) => p.id === q.beto.id);
      for (let i = 0; m.participants.length < 501; i++) {
        m.participants.push({ ...JSON.parse(JSON.stringify(base)), id: `p_501_${kind[0]}_${i}`, name: `Persona ${i + 1}`, paid: false, rev: 0 });
      }
      await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
      const r = await terminar(q, kind);
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
      const arch = (await stored(q)).pastTournaments.at(-1);
      const table = kind === "closed" ? arch.standings : arch.interruptedStandings;
      assert.equal(table.length, 501, "los 501, ninguno recortado");
      assert.deepEqual(new Set(table.map((x) => x.name)).size, 501);
      assert.ok(table.some((x) => x.name === "Persona 499"), "el último en entrar también");
      assert.equal(await picksRows(q), 0);
    });
  }

  // Pestaña del torneo ANTERIOR: un participante con paid=false; la pestaña A
  // se abrió antes de empezar el torneo nuevo (pestaña B) y después marca el
  // pago. Ese cambio era del torneo anterior: no llega al nuevo.
  itest("pestaña del torneo anterior · marcar «pagó» después de empezar el torneo nuevo no afecta al nuevo", async () => {
    const q = await quiniela("tn-pago");                 // sin jornadas activas
    const tabA = await read(q);
    assert.equal(tabA.participants.find((p) => p.id === q.beto.id).paid, false);
    const b = await terminar(q, "interrupted");           // pestaña B: torneo nuevo
    assert.equal(b.status, 200, JSON.stringify(b.body));
    tabA.participants.find((p) => p.id === q.beto.id).paid = true;
    const w = await write(q, tabA);                       // pestaña A, atrasada
    assert.ok(w.status === 200 || w.status === 409, JSON.stringify(w.body));
    const after = await stored(q);
    assert.equal(after.participants.find((p) => p.id === q.beto.id).paid, false, "el pago del torneo anterior no pasa al nuevo");
    // En el torneo nuevo, una pestaña al día sí lo marca.
    const fresh = await read(q);
    fresh.participants.find((p) => p.id === q.beto.id).paid = true;
    assert.equal((await write(q, fresh)).status, 200);
    assert.equal((await stored(q)).participants.find((p) => p.id === q.beto.id).paid, true);
  });

  // P2-A (Product): con empates, el orden sale de la tabla OFICIAL del
  // servidor (puntos de mayor a menor; en empate, el orden de la lista de
  // participantes, sólo para mostrar), nunca del orden que mande la petición.
  // #49: un empate arriba ya no elige a nadie: son campeones compartidos.
  async function empatados(tag, conPunto) {
    const q = await jugado(tag);            // Beto acertó r1 (1 punto); Ana, 0
    const m = await stored(q);
    const base = m.participants.find((p) => p.id === q.beto.id);
    const extra = ["Carla", "Dani"].map((name) => ({ ...JSON.parse(JSON.stringify(base)), id: "p_" + tag + name.toLowerCase(), name, paid: false }));
    m.participants.push(...extra);
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
    for (const p of extra.filter((x) => conPunto.includes(x.name))) {
      await dbQuery("INSERT INTO kv(key, value) VALUES ($1, $2)", [`quiniela:${q.slug}:picks:${p.id}`, JSON.stringify({ r1: { m1: "A" } })]);
    }
    const ids = Object.fromEntries([["Ana", q.ana.id], ["Beto", q.beto.id], ...extra.map((p) => [p.name, p.id])]);
    return { q, ids };
  }
  const fila = (ids, name, pts) => ({ id: ids[name], name, pts });

  for (const kind of ["closed", "interrupted"]) {
    itest(`P2-A · ${kind} · dos empatados arriba: una petición que los invierte no cambia el orden archivado; son campeones compartidos`, async () => {
      const { q, ids } = await empatados("tn-e2" + kind[0], ["Carla"]);   // Beto 1, Carla 1, Ana 0, Dani 0
      const manipulada = [fila(ids, "Carla", 1), fila(ids, "Beto", 1), fila(ids, "Dani", 0), fila(ids, "Ana", 0)];
      const r = await terminar(q, kind, { standings: manipulada });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const arch = (await stored(q)).pastTournaments.at(-1);
      const table = kind === "closed" ? arch.standings : arch.interruptedStandings;
      assert.deepEqual(table.map((x) => [x.name, x.pts]), [["Beto", 1], ["Carla", 1], ["Ana", 0], ["Dani", 0]], "el orden oficial, no el de la petición");
      if (kind === "closed") {
        assert.equal(arch.champion, null, "ninguno de los dos es «el» campeón");
        assert.deepEqual(arch.champions, [{ name: "Beto", pts: 1 }, { name: "Carla", pts: 1 }]);
        assert.deepEqual([r.body.champion, r.body.champions], [null, arch.champions]);
      } else assert.deepEqual([arch.champion, arch.champions, r.body.champions], [null, undefined, []]);
    });
  }

  itest("P2-A · tres empatados arriba (y uno abajo): la petición manipulada no elige campeón; los tres comparten; la pantalla y el servidor coinciden", async () => {
    const { q, ids } = await empatados("tn-e3", ["Carla", "Dani"]);      // Beto, Carla, Dani 1; Ana 0
    const manipulada = [fila(ids, "Dani", 1), fila(ids, "Carla", 1), fila(ids, "Beto", 1), fila(ids, "Ana", 0)];
    const r = await terminar(q, "closed", { standings: manipulada });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const arch = (await stored(q)).pastTournaments.at(-1);
    assert.deepEqual(arch.standings.map((x) => x.name), ["Beto", "Carla", "Dani", "Ana"]);
    assert.equal(arch.champion, null);
    assert.deepEqual(arch.champions.map((x) => x.name), ["Beto", "Carla", "Dani"], "los tres, sin desempate; Ana no");
    // Sin manipular (la tabla como la arma la pantalla) el resultado es el mismo.
    const { q: q2 } = await empatados("tn-e3b", ["Carla", "Dani"]);
    const r2 = await terminar(q2, "closed");
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.deepEqual((await stored(q2)).pastTournaments.at(-1).standings.map((x) => x.name), ["Beto", "Carla", "Dani", "Ana"]);
  });

  itest("P2-A · una petición con puntos cambiados entre empatados sigue rechazada (no se normaliza lo que no es sólo orden)", async () => {
    const { q, ids } = await empatados("tn-e4", ["Carla"]);
    const mala = [fila(ids, "Carla", 2), fila(ids, "Beto", 0), fila(ids, "Ana", 0), fila(ids, "Dani", 0)];
    const r = await terminar(q, "closed", { standings: mala });
    assert.deepEqual([r.status, r.body.error], [409, "close_standings_mismatch"]);
    assert.deepEqual((await stored(q)).pastTournaments || [], []);
  });

  itest("Product QA P2 (heredado de main): con resultados y cierre en el futuro, la Tabla de los demás sí trae sus pronósticos; y el cierre no se mueve al futuro", async () => {
    const q = await jugado("tn-tabla");
    // Datos antiguos: r1 con resultados y cierre en el futuro (directo en la base).
    const m = await stored(q);
    m.rounds.find((r) => r.id === "r1").deadline = enHoras(240);
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
    // Ana (otra participante) lee los pronósticos de Beto: r1 ya se jugó → visible; r2 abierta → no.
    const batch = await call("POST", "/api/picks-batch", { headers: { "X-Qracks-Auth": q.ana.pin, "X-Qracks-Participant": q.ana.id }, body: { metaKey: q.metaKey, participantIds: [q.beto.id] } });
    assert.equal(batch.status, 200, JSON.stringify(batch.body));
    const beto = JSON.stringify(batch.body);
    assert.ok(/"r1":\{"m1":"A"\}/.test(beto), "la jornada jugada se ve (sus puntos cuentan en la Tabla): " + beto);
    assert.ok(!/"m2":"D"/.test(beto), "la jornada abierta sigue oculta: " + beto);
    // El organizador no puede mover al futuro el cierre de una jornada jugada…
    const v = await read(q);
    v.rounds.find((r) => r.id === "r1").deadline = enHoras(500);
    const w = await write(q, v);
    assert.equal(w.status, 400, JSON.stringify(w.body));
    assert.deepEqual([w.body.error, w.body.roundNumber], ["results_round_deadline_future", 1]);
    // …pero el cierre futuro heredado que no cambia no bloquea otros cambios.
    const v2 = await read(q);
    v2.participants.find((p) => p.id === q.beto.id).paid = false;
    assert.equal((await write(q, v2)).status, 200);
  });

  itest("Technical QA P1 (heredado de main): con resultados publicados, un cierre en el futuro no reabre los pronósticos de esa jornada", async () => {
    const q = await jugado("tn-reabre");
    const m = await stored(q);
    m.rounds.find((r) => r.id === "r1").deadline = enHoras(240);
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
    const pickRow = async () => (await dbQuery("SELECT value FROM kv WHERE key = $1", [`quiniela:${q.slug}:picks:${q.beto.id}`])).rows[0].value;
    const before = await pickRow();
    // Con la base correcta (como la pantalla): lo único que lo frena es la regla.
    const changed = await call("POST", "/api/kv/" + encodeURIComponent(`quiniela:${q.slug}:picks:${q.beto.id}`), {
      headers: { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id }, body: { value: { r1: { m1: "B" } }, base: { r1: before.r1 } },
    });
    assert.notEqual(changed.status, 200, "no se cambia un pronóstico viendo el resultado: " + JSON.stringify(changed.body));
    assert.notEqual(changed.body.reason, "picks_reload_required", "lo frena la regla, no la concurrencia");
    // Control: la jornada abierta (r2), con la misma forma de guardar, sí cambia.
    const open = await call("POST", "/api/kv/" + encodeURIComponent(`quiniela:${q.slug}:picks:${q.beto.id}`), {
      headers: { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id }, body: { value: { r2: { m2: "A" } }, base: { r2: before.r2 } },
    });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    before.r2 = { m2: "A" };
    // Un guardado que no la incluye se combina con lo guardado: tampoco la borra.
    await pickAs(q, q.beto, { r2: before.r2 });
    assert.deepEqual(await pickRow(), before, "el pronóstico guardado no cambió");
  });

  itest("Product: la regla de descuentos por no pagar NO pasa al torneo nuevo; queda en el archivo con sus descuentos", async () => {
    for (const kind of ["interrupted", "closed"]) {
      const q = await jugado("tn-pen-" + kind[0]);
      // Regla activa desde la Jornada 1, 2 puntos; Ana no ha pagado y ya tiene un descuento registrado.
      const m = await stored(q);
      m.paymentPenalty = { enabled: true, startsAtRound: 1, pointsPerRound: 2 };
      const ana = m.participants.find((p) => p.id !== q.beto.id);
      ana.penalizedRounds = { r1: 2 };
      await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(m)]);
      const r = await terminar(q, kind);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const st = await stored(q);
      assert.equal(st.paymentPenalty, undefined, "el torneo nuevo empieza sin regla de descuentos (desactivada, sin puntos)");
      assert.ok(st.participants.every((p) => !p.penalizedRounds || Object.keys(p.penalizedRounds).length === 0), "sin descuentos acumulados");
      const past = st.pastTournaments[0];
      assert.deepEqual(past.paymentPenaltyRules, { enabled: true, startsAtRound: 1, pointsPerRound: 2 }, "la regla queda en el archivo");
      assert.equal(past.penalties[ana.id].r1, 2, "y los descuentos históricos también");
      // Un guardado normal del organizador no la revive sola: hay que configurarla otra vez.
      const v = await read(q);
      v.groupName = "Otra";
      assert.equal((await write(q, v)).status, 200);
      assert.equal((await stored(q)).paymentPenalty, undefined);
    }
  });

  itest("Product: el cierre formal sin resultados publicados se bloquea; «sin cierre formal» sí funciona", async () => {
    const q = await quiniela("tn-nores");
    let v = await read(q);
    v.rounds = [{ id: "p1", number: 1, deadline: enHoras(24), results: {}, resultsPublished: false, published: true, matches: [{ id: "pm", teamA: "A", teamB: "B" }] }];
    assert.equal((await write(q, v)).status, 200);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const r = await terminar(q, "closed");
    assert.deepEqual([r.status, r.body.error], [409, "close_requires_results"], JSON.stringify(r.body));
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0, "no avanzó");
    assert.equal((await stored(q)).rounds.length, 1, "nada se archivó ni se vació");
    const ok = await terminar(q, "interrupted");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const st = await stored(q);
    assert.deepEqual([st.rounds.length, st.pastTournaments[0].kind, st.pastTournaments[0].champion], [0, "interrupted", null]);
  });

  // #49 · Empate en el primer lugar: campeones compartidos, sin desempate.
  // Ana y Beto aciertan lo mismo; los historiales anteriores no se tocan.
  async function empateArriba(tag, { anaPick = "A", betoPick = "A", resultado = "A" } = {}) {
    const q = await quiniela(tag);
    let v = await read(q);
    v.rounds = [{ id: "e1", number: 1, deadline: enHoras(24), results: {}, resultsPublished: false, published: true, matches: [{ id: "em1", teamA: "León", teamB: "Santos" }] }];
    assert.equal((await write(q, v)).status, 200);
    assert.equal((await pickAs(q, q.ana, { e1: { em1: anaPick } })).status, 200);
    assert.equal((await pickAs(q, q.beto, { e1: { em1: betoPick } })).status, 200);
    const st = await stored(q);
    st.rounds[0].deadline = new Date(Date.now() - 60e3).toISOString();
    // Un torneo cerrado ANTES de este cambio: sólo `champion`. No se toca.
    st.pastTournaments = [{ closedAt: "2025-05-01T00:00:00.000Z", kind: "closed", champion: { name: "Caro", pts: 9 }, standings: [{ name: "Caro", pts: 9 }, { name: "Ana", pts: 9 }], rounds: [], cycle: 0 }];
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st)]);
    v = await read(q);
    Object.assign(v.rounds[0], { results: { em1: resultado }, resultsPublished: true });
    assert.equal((await write(q, v)).status, 200);
    return q;
  }

  itest("#49 · empate en el primer lugar: campeones compartidos en la respuesta, el archivo y la repetición; lo anterior no cambia", async () => {
    const q = await empateArriba("tn-empate");
    const before = (await stored(q)).pastTournaments[0];
    const id = intentId("tie");
    const r = await terminar(q, "closed", { closeIntentId: id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const names = (list) => list.map((c) => c.name).sort();
    assert.deepEqual(names(r.body.champions), ["Ana", "Beto"], "los dos, sin desempate");
    assert.ok(r.body.champions.every((c) => c.pts === 1));
    assert.equal(r.body.champion, null, "nadie es «el» campeón de un empate");
    const st = await stored(q);
    assert.equal(st.pastTournaments.length, 2);
    assert.deepEqual(st.pastTournaments[0], before, "el historial anterior queda exactamente igual");
    const arch = st.pastTournaments[1];
    assert.deepEqual([arch.kind, arch.champion, names(arch.champions)], ["closed", null, ["Ana", "Beto"]]);
    assert.deepEqual(arch.standings.map((x) => x.pts), [1, 1], "la tabla final sigue completa");
    // La misma intención otra vez: lo registrado, con los dos.
    const again = await terminar(q, "closed", { closeIntentId: id, body: { expectedCycle: 1 } });
    assert.equal(again.body.replayed, true, JSON.stringify(again.body));
    assert.deepEqual(names(again.body.champions), ["Ana", "Beto"]);
    assert.equal(again.body.champion, null);
  });

  itest("#49 · nadie sumó puntos: cierre formal sin campeón y con la tabla; con un ganador claro, uno solo", async () => {
    const q = await empateArriba("tn-empate0", { anaPick: "B", betoPick: "D", resultado: "A" });
    const r = await terminar(q, "closed");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.champion, r.body.champions, r.body.noPoints], [null, [], true], "sin campeón, ni compartido");
    const a0 = (await stored(q)).pastTournaments[1];
    assert.deepEqual([a0.kind, a0.champion, a0.champions, a0.noPoints], ["closed", null, [], true]);
    assert.deepEqual(a0.standings.map((x) => x.pts), [0, 0], "la tabla se conserva");
    const solo = await empateArriba("tn-solo", { anaPick: "B", betoPick: "A", resultado: "A" });
    const s = await terminar(solo, "closed");
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.deepEqual([s.body.champion, s.body.champions], [{ name: "Beto", pts: 1 }, [{ name: "Beto", pts: 1 }]]);
    const arch = (await stored(solo)).pastTournaments[1];
    assert.deepEqual([arch.champion, arch.champions], [{ name: "Beto", pts: 1 }, [{ name: "Beto", pts: 1 }]]);
    // Interrumpido: nunca hay campeón, tampoco compartido.
    const i = await empateArriba("tn-empate-int");
    const ri = await terminar(i, "interrupted");
    assert.equal(ri.status, 200, JSON.stringify(ri.body));
    assert.deepEqual([ri.body.champion, ri.body.champions], [null, []]);
    const ai = (await stored(i)).pastTournaments[1];
    assert.deepEqual([ai.kind, ai.champion, ai.champions], ["interrupted", null, undefined]);
  });

  // #49 · Quiniela antigua sin contraseña de administrador (y sin creador): no
  // hay dueño verificable. Ningún PIN ni sesión de admin cierra ni reinicia;
  // se explica cómo resolverlo. La liguilla la siguen configurando los admins.
  itest("#49 · sin contraseña de administrador: ningún PIN ni sesión cierra ni reinicia; con la que pone Plataforma, sí; la liguilla sigue igual", async () => {
    const q = await quiniela("tn-legacy", { league: "4350" });
    let st = await stored(q);
    delete st.creatorId;
    delete st.settings.ownerPassword;
    st.participants.find((p) => p.id === q.beto.id).isAdmin = true;   // Beto co-admin
    st.rounds = [{ id: "l1", number: 1, deadline: new Date(Date.now() - 60e3).toISOString(), results: { lm1: "A" }, resultsPublished: true, published: true, matches: [{ id: "lm1", teamA: "A", teamB: "B" }] }];
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st)]);
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const anaPin = { "X-Qracks-Auth": q.ana.pin, "X-Qracks-Participant": q.ana.id };
    const betoPin = { "X-Qracks-Auth": q.beto.pin, "X-Qracks-Participant": q.beto.id };
    const before = JSON.stringify(await stored(q));
    const standings = [{ id: q.ana.id, name: "Ana", pts: 0 }, { id: q.beto.id, name: "Beto", pts: 0 }];
    for (const [name, headers] of [["PIN del co-admin", betoPin], ["PIN de la admin original", anaPin]]) {
      for (const interrupt of [true, false]) {
        const r = await closeWithSnapshot(q.slug, headers, { expectedCycle: c0, closeIntentId: intentId("leg"), interrupt, standings });
        assert.deepEqual([r.status, r.body.error], [403, "tournament_owner_password_missing"], name + " " + JSON.stringify(r.body));
      }
    }
    // Sesión del navegador del co-admin (cookie), sin cabeceras.
    const sess = await call("POST", `/api/quinielas/${q.slug}/tournament/new-cycle`, { ip: q.betoPhone.ip, cookie: q.betoPhone.cookie,
      body: { expectedCycle: c0, closeIntentId: intentId("ses"), standings, basis: "0".repeat(64) } });
    assert.equal(sess.status, 403, JSON.stringify(sess.body));
    assert.ok(["tournament_owner_password_missing", "forbidden"].includes(sess.body.error), JSON.stringify(sess.body));
    // Anónimo, o una «contraseña» inventada: lo de siempre, sin explicar nada.
    for (const headers of [{}, { "X-Qracks-Auth": "inventada-123" }]) {
      const r = await call("POST", `/api/quinielas/${q.slug}/tournament/close`, { headers, body: { expectedCycle: c0, closeIntentId: intentId("anon"), standings } });
      assert.deepEqual([r.status, r.body.error], [403, "forbidden"], JSON.stringify(r.body));
    }
    assert.equal(JSON.stringify(await stored(q)), before, "nada cambió");
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0, "el ciclo no avanzó");
    // Los admins siguen configurando la liguilla con su PIN, como antes.
    const lg = await setLiguillaRules(q, RULES, { headers: betoPin });
    assert.equal(lg.status, 200, "el co-admin configura la liguilla: " + JSON.stringify(lg.body));
    // #49 · opción B: un PIN de admin no crea la contraseña de dueño…
    const pw = "dueña-" + Date.now().toString(36);
    const v = await call("GET", kvPath(q.slug), { headers: anaPin });
    const value = v.body.value; value.settings.ownerPassword = pw;
    await call("POST", kvPath(q.slug), { headers: anaPin, body: { value } });
    assert.equal((await stored(q)).settings.ownerPassword, undefined, "un PIN no crea la contraseña de dueño");
    // …la pone Plataforma tras verificar al organizador, y con ella se cierra.
    const set = await call("POST", `/api/platform/quinielas/${q.slug}/settings`, { headers: { "X-Qracks-Platform-Auth": PLATFORM_PASSWORD }, body: { ownerPassword: pw } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const still = await closeWithSnapshot(q.slug, betoPin, { expectedCycle: c0, closeIntentId: intentId("pin2"), interrupt: true });
    assert.deepEqual([still.status, still.body.error], [403, "tournament_owner_password_required"], "con contraseña, el PIN sigue sin bastar");
    const ok = await closeWithSnapshot(q.slug, { "X-Qracks-Auth": pw }, { expectedCycle: c0, closeIntentId: intentId("own"), interrupt: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0 + 1);
  });
});
