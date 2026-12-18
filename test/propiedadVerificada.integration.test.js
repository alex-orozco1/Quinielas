// propiedadVerificada.integration.test.js — #49 · opción B, en el SERVIDOR REAL.
//
// Una quiniela antigua (sin creatorId) que todavía no tiene contraseña de
// administrador no tiene un dueño verificable. Antes, cualquier admin con su
// PIN o su sesión creaba esa contraseña y con ella se quedaba la quiniela:
// cerraba o reiniciaba el torneo (borrando los pronósticos de todos), cambiaba
// nombre, cuota y puntos, y nombraba o quitaba admins. Ahora la PRIMERA
// contraseña de esas quinielas sólo la pone Plataforma, tras verificar al
// organizador. Los admins conservan lo operativo (liguilla, jornadas,
// resultados, pagos). Las contraseñas que ya existen y las quinielas nuevas
// siguen igual.
const assert = require("node:assert/strict");
const test = require("node:test");
const { itest, setup, teardown, dbQuery, call, kvPath, quiniela, closeWithSnapshot, setLiguillaRules, PLATFORM_PASSWORD } = require("./helpers/realServer");

const pin = (who) => ({ "X-Qracks-Auth": who.pin, "X-Qracks-Participant": who.id });
const stored = async (q) => (await dbQuery("SELECT value FROM kv WHERE key = $1", [q.metaKey])).rows[0].value;
const entryOf = async (q) => (await dbQuery("SELECT value FROM kv WHERE key = 'platform_index'")).rows[0].value.quinielas.find((x) => x.slug === q.slug);
const picksRows = async (q) => (await dbQuery("SELECT key, value FROM kv WHERE key LIKE $1 ORDER BY key", [`quiniela:${q.slug}:picks:%`])).rows;
const intentId = (t) => t + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const RULES = { capture: "score", resultPoints: 2, exactBonus: 1 };

// Escribe la meta como lo hace la pantalla: lee, cambia y guarda con la misma
// credencial (PIN en cabecera o sesión del navegador).
async function writeAs(q, auth, mutate) {
  const opts = auth.browser ? { ip: auth.browser.ip, cookie: auth.browser.cookie } : { headers: auth.headers };
  const view = await call("GET", kvPath(q.slug), opts);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const value = view.body.value;
  mutate(value);
  return call("POST", kvPath(q.slug), { ...opts, body: { value } });
}

// Quiniela antigua: sin creatorId ni contraseña; Ana y Beto admins; una
// jornada jugada con pronósticos de los dos.
async function antigua(tag, { password = null } = {}) {
  const q = await quiniela(tag, { league: "4350" });
  const st = await stored(q);
  delete st.creatorId;
  if (password) st.settings.ownerPassword = password; else delete st.settings.ownerPassword;
  st.participants.find((p) => p.id === q.beto.id).isAdmin = true;
  st.rounds = [{ id: "a1", number: 1, deadline: new Date(Date.now() + 3600e3).toISOString(), results: {}, resultsPublished: false, published: true, matches: [{ id: "am1", teamA: "León", teamB: "Santos" }] }];
  await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st)]);
  for (const who of [q.ana, q.beto]) {
    const r = await call("POST", "/api/kv/" + encodeURIComponent(`quiniela:${q.slug}:picks:${who.id}`), { headers: pin(who), body: { value: { a1: { am1: "A" } } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const s2 = await stored(q);
  s2.rounds[0].deadline = new Date(Date.now() - 60e3).toISOString();
  Object.assign(s2.rounds[0], { results: { am1: "A" }, resultsPublished: true });
  await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(s2)]);
  return q;
}

test.describe("#49 · propiedad verificada en quinielas antiguas (servidor real)", () => {
  test.before(setup);
  test.after(teardown);

  for (const kind of ["closed", "interrupted"]) {
    itest(`P1 · ${kind} · un co-admin no crea la contraseña de dueño con su PIN ni con su sesión, ni cierra con ella; nada se pierde`, async () => {
      const q = await antigua("pv-p1" + kind[0]);
      const c0 = (await entryOf(q)).tournamentScope.editionSeq;
      const picksBefore = await picksRows(q);
      assert.equal(picksBefore.length, 2);
      const pw = "clave-de-beto-" + kind;
      for (const auth of [{ headers: pin(q.beto) }, { browser: q.betoPhone }]) {
        const w = await writeAs(q, auth, (m) => { m.settings.ownerPassword = pw; });
        assert.ok(w.status === 200 || w.status === 403, JSON.stringify(w.body));
        assert.equal((await stored(q)).settings.ownerPassword, undefined, "la contraseña de dueño no se crea con un PIN ni una sesión");
      }
      // Con la contraseña que intentó poner, no hay nada que verificar.
      const withPw = await closeWithSnapshot(q.slug, { "X-Qracks-Auth": pw }, { expectedCycle: c0, closeIntentId: intentId("pw"), interrupt: kind === "interrupted" });
      assert.equal(withPw.status, 403, JSON.stringify(withPw.body));
      // Con su PIN: bloqueado y explicado.
      const withPin = await closeWithSnapshot(q.slug, pin(q.beto), { expectedCycle: c0, closeIntentId: intentId("pin"), interrupt: kind === "interrupted" });
      assert.deepEqual([withPin.status, withPin.body.error], [403, "tournament_owner_password_missing"], JSON.stringify(withPin.body));
      // Nada cambió: ciclo, archivo, jornadas y pronósticos de todos.
      assert.equal((await entryOf(q)).tournamentScope.editionSeq, c0);
      const st = await stored(q);
      assert.deepEqual([st.rounds.length, (st.pastTournaments || []).length], [1, 0]);
      assert.deepEqual(await picksRows(q), picksBefore, "ningún pronóstico se perdió");
    });
  }

  itest("P1 · sin dueño verificable, un PIN no cambia nombre, cuota ni puntos, ni nombra, quita o elimina admins", async () => {
    const q = await antigua("pv-reglas");
    const before = await stored(q);
    const r = await writeAs(q, { headers: pin(q.beto) }, (m) => { m.groupName = "De Beto"; m.settings.entryFee = 999; m.settings.pointsPerCorrectPick = 7; });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ruleFieldsKept, true, "se dice que no se guardaron");
    const after = await stored(q);
    assert.deepEqual([after.groupName, after.settings.entryFee, after.settings.pointsPerCorrectPick],
      [before.groupName, before.settings.entryFee, before.settings.pointsPerCorrectPick]);
    for (const [name, mutate] of [
      ["quitarle el admin a Ana", (m) => { m.participants.find((p) => p.id === q.ana.id).isAdmin = false; }],
      ["eliminar a Ana (admin)", (m) => { m.participants = m.participants.filter((p) => p.id !== q.ana.id); }],
    ]) {
      const w = await writeAs(q, { headers: pin(q.beto) }, mutate);
      assert.deepEqual([w.status, w.body.error], [403, "owner_verification_required"], name + " " + JSON.stringify(w.body));
    }
    const added = await writeAs(q, { headers: pin(q.beto) }, (m) => { m.participants.push({ id: "p_nuevoadmin", name: "Nuevo", isAdmin: true, paid: false, pin: null }); });
    assert.deepEqual([added.status, added.body.error], [403, "owner_verification_required"], JSON.stringify(added.body));
    const st = await stored(q);
    assert.ok(st.participants.find((p) => p.id === q.ana.id).isAdmin, "Ana sigue siendo admin");
    assert.equal(st.participants.some((p) => p.id === "p_nuevoadmin"), false);
  });

  itest("P1 (revisión técnica de 06cc64c) · un co-admin no resetea el PIN de otro admin ni le pone el primero; resetear a un participante sí", async () => {
    const q = await antigua("pv-pin");
    // 1) Resetear el PIN de Ana (admin) por una escritura de la meta.
    const reset = await writeAs(q, { headers: pin(q.beto) }, (m) => { m.participants.find((p) => p.id === q.ana.id).pin = null; });
    assert.deepEqual([reset.status, reset.body.error], [403, "owner_verification_required"], JSON.stringify(reset.body));
    for (const auth of [{ browser: q.betoPhone }]) {
      const r = await writeAs(q, auth, (m) => { m.participants.find((p) => p.id === q.ana.id).pin = null; });
      assert.deepEqual([r.status, r.body.error], [403, "owner_verification_required"], "por sesión: " + JSON.stringify(r.body));
    }
    const anaStill = await call("POST", "/api/verify-pin", { headers: pin(q.ana), body: { metaKey: q.metaKey, participantId: q.ana.id, pin: q.ana.pin } });
    assert.deepEqual([anaStill.status, anaStill.body.ok], [200, true], "el PIN de Ana sigue valiendo: " + JSON.stringify(anaStill.body));
    // 2) Un admin que ya no tiene PIN (p. ej. reseteado antes): el PIN de otro admin no autoriza ponerle el primero.
    const st = await stored(q);
    st.participants.find((p) => p.id === q.ana.id).pin = null;
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st)]);
    for (const headers of [{ "X-Qracks-Auth": q.beto.pin }, pin(q.beto)]) {
      const claim = await call("POST", "/api/set-pin", { headers, body: { metaKey: q.metaKey, participantId: q.ana.id, newPin: "9999" } });
      assert.equal(claim.status, 403, JSON.stringify(claim.body));
    }
    assert.equal((await stored(q)).participants.find((p) => p.id === q.ana.id).pin, null, "nadie se quedó con el asiento de Ana");
    // 3) Lo operativo: resetear el PIN de un participante que no es admin sigue igual.
    const st2 = await stored(q);
    st2.participants.push({ id: "p_jug", name: "Jugador", isAdmin: false, paid: false, pin: "1234" });
    await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(st2)]);
    const rj = await writeAs(q, { headers: pin(q.beto) }, (m) => { m.participants.find((p) => p.id === "p_jug").pin = null; });
    assert.equal(rj.status, 200, JSON.stringify(rj.body));
    assert.equal((await stored(q)).participants.find((p) => p.id === "p_jug").pin, null);
  });

  itest("lo operativo sigue con el PIN de un admin: liguilla, jornadas, resultados, pagos y participantes", async () => {
    const q = await antigua("pv-oper");
    const lg = await setLiguillaRules(q, RULES, { headers: pin(q.beto) });
    assert.equal(lg.status, 200, "liguilla: " + JSON.stringify(lg.body));
    const w = await writeAs(q, { headers: pin(q.beto) }, (m) => {
      m.rounds.push({ id: "a2", number: 2, deadline: new Date(Date.now() + 48 * 3600e3).toISOString(), results: {}, resultsPublished: false, published: true, matches: [{ id: "am2", teamA: "Pumas", teamB: "Toluca" }] });
      m.participants.find((p) => p.id === q.ana.id).paid = true;
      m.participants.push({ id: "p_jugador", name: "Jugador", isAdmin: false, paid: false, pin: null });
    });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const st = await stored(q);
    assert.deepEqual([st.rounds.length, st.participants.find((p) => p.id === q.ana.id).paid, st.participants.some((p) => p.id === "p_jugador")], [2, true, true]);
    assert.equal(st.settings.liguilla.resultPoints, 2);
  });

  itest("Plataforma pone la primera contraseña tras verificar al organizador; con ella el dueño cierra; el PIN sigue sin bastar", async () => {
    const q = await antigua("pv-plat");
    const c0 = (await entryOf(q)).tournamentScope.editionSeq;
    const pw = "dueno-verificado-" + Date.now().toString(36);
    const nope = await call("POST", `/api/platform/quinielas/${q.slug}/settings`, { headers: { "X-Qracks-Platform-Auth": "otra" }, body: { ownerPassword: pw } });
    assert.equal(nope.status, 403);
    const set = await call("POST", `/api/platform/quinielas/${q.slug}/settings`, { headers: { "X-Qracks-Platform-Auth": PLATFORM_PASSWORD }, body: { ownerPassword: pw } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const pinClose = await closeWithSnapshot(q.slug, pin(q.beto), { expectedCycle: c0, closeIntentId: intentId("pin"), interrupt: true });
    assert.deepEqual([pinClose.status, pinClose.body.error], [403, "tournament_owner_password_required"]);
    const ok = await closeWithSnapshot(q.slug, { "X-Qracks-Auth": pw }, { expectedCycle: c0, closeIntentId: intentId("own"), interrupt: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Con dueño, el dueño cambia lo suyo como siempre.
    const ren = await writeAs(q, { headers: { "X-Qracks-Auth": pw } }, (m) => { m.groupName = "Nombre del dueño"; });
    assert.equal(ren.status, 200, JSON.stringify(ren.body));
    assert.equal((await stored(q)).groupName, "Nombre del dueño");
  });

  itest("una contraseña que ya existía no cambia: sigue valiendo y un PIN no la reemplaza", async () => {
    const q = await antigua("pv-exist", { password: "ya-existia-123" });
    // Guardada como la guardó el sistema antiguo (texto): se respeta.
    const w = await writeAs(q, { headers: pin(q.beto) }, (m) => { m.settings.ownerPassword = "otra-de-beto"; });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const v = await call("POST", "/api/verify-owner", { body: { metaKey: q.metaKey, password: "ya-existia-123" } });
    assert.deepEqual(v.body, { ok: true }, "la contraseña de siempre sigue valiendo");
    const b = await call("POST", "/api/verify-owner", { body: { metaKey: q.metaKey, password: "otra-de-beto" } });
    assert.notDeepEqual(b.body, { ok: true });
  });
});
