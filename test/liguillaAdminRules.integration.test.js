// liguillaAdminRules.integration.test.js — cualquier ADMIN de la quiniela
// configura las reglas de liguilla antes de publicarla y corrige su
// puntuación después, con su propio acceso (PIN o sesión de admin, o la
// contraseña de administrador). En el SERVIDOR REAL con PostgreSQL.
//
//   pg_ctlcluster 16 main start
//   QRACKS_TEST_DATABASE_URL=postgres://localhost:5432/postgres \
//     node --test test/liguillaAdminRules.integration.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { itest, setup, teardown, dbQuery, call, kvPath, quiniela: quinielaBase, Browser, freshIp, PLATFORM_PASSWORD } = require("./helpers/realServer");
const L = require("../liguillaScoring");

const quiniela = (tag, opts) => quinielaBase(tag, { league: "4350", ...(opts || {}) });
const read = async (q) => (await call("GET", kvPath(q.slug), { headers: { "X-Qracks-Auth": q.owner } })).body.value;
const write = (q, value, headers) => call("POST", kvPath(q.slug), { headers: headers || { "X-Qracks-Auth": q.owner }, body: { value } });
const stored = async (q) => (await dbQuery("SELECT value FROM kv WHERE key = $1", [q.metaKey])).rows[0].value;
const storedPicks = async (q, pid) => {
  const r = await dbQuery("SELECT value FROM kv WHERE key = $1", [`quiniela:${q.slug}:picks:${pid}`]);
  return r.rows.length ? r.rows[0].value : null;
};
const rules = (q, headers, body, extra = {}) => call("POST", `/api/quinielas/${q.slug}/liguilla/rules`, { headers, body, ...extra });
const pin = (who) => ({ "X-Qracks-Auth": who.pin, "X-Qracks-Participant": who.id });
const errOf = (r) => [r.status, r.body && r.body.error];
const enHoras = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const s = (a, b) => ({ a, b });
const R = (resultPoints, exactBonus) => ({ resultPoints, exactBonus });

function lgRound(id, number, published = false) {
  return {
    id, number, deadline: enHoras(48), results: {}, resultsPublished: false, published,
    stage: "liguilla", phase: { round: "quarter", leg: "ida", source: "admin" },
    matches: [{ id: id + "_1", teamA: "Club A", teamB: "Club B" }, { id: id + "_2", teamA: "Club C", teamB: "Club D" }],
  };
}
// Ana (creadora, admin), Beto (co-admin: lo nombra el propietario) y Carla
// (participante). Una jornada regular y una de liguilla en borrador.
async function grupo(tag) {
  const q = await quiniela(tag);
  const carlaPhone = Browser(freshIp());
  const reg = carlaPhone.take(await call("POST", "/api/self-register", { ip: carlaPhone.ip, body: { metaKey: q.metaKey, name: "Carla", pin: "1357", slug: q.slug } }));
  assert.equal(reg.status, 200);
  q.carla = { id: reg.body.participant.id, pin: "1357" };
  q.carlaPhone = carlaPhone;
  let v = await read(q);
  v.participants.find((p) => p.id === q.beto.id).isAdmin = true;
  v.rounds = [
    { id: "r1", number: 1, deadline: enHoras(24), results: {}, resultsPublished: false, published: true, matches: [{ id: "m1", teamA: "León", teamB: "Santos" }] },
    lgRound("ida", 18),
  ];
  const w = await write(q, v);
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal((await stored(q)).participants.find((p) => p.id === q.beto.id).isAdmin, true, "Beto es co-admin");
  return q;
}
async function publicarIda(q) {
  const v = await read(q);
  v.rounds.find((r) => r.id === "ida").published = true;
  const w = await write(q, v);
  assert.equal(w.status, 200, JSON.stringify(w.body));
}
async function cerrar(q, ids) {
  const v = await stored(q);
  v.rounds.filter((r) => ids.includes(r.id)).forEach((r) => { r.deadline = new Date(Date.now() - 60e3).toISOString(); });
  await dbQuery("UPDATE kv SET value = $2 WHERE key = $1", [q.metaKey, JSON.stringify(v)]);
}

test.describe("liguilla: cualquier admin configura y corrige (servidor real)", () => {
  test.before(setup);
  test.after(teardown);

  itest("ANTES de publicar: dueño, creadora con PIN, co-admin con PIN y con sesión guardan; cada cambio queda registrado con quién y cómo", async () => {
    const q = await grupo("antes");
    const pasos = [
      ["co-admin con PIN", pin(q.beto), {}, null, R(2, 1), { participantId: q.beto.id, via: "admin_pin" }],
      ["co-admin con su sesión", {}, { cookie: q.betoPhone.cookie }, R(2, 1), R(3, 0), { participantId: q.beto.id, via: "admin_session" }],
      ["creadora con PIN", pin(q.ana), {}, R(3, 0), R(1, 2), { participantId: q.ana.id, via: "admin_pin" }],
      ["contraseña de administrador", { "X-Qracks-Auth": q.owner }, {}, R(1, 2), R(2, 2), { via: "admin_password" }],
    ];
    for (const [name, headers, extra, expected, next, by] of pasos) {
      const r = await rules(q, headers, { expected, rules: next }, extra);
      assert.deepEqual([r.status, r.body.mode], [200, "configure"], name + ": " + JSON.stringify(r.body));
      const st = await stored(q);
      assert.ok(L.sameRules(st.settings.liguilla, next), name);
      const h = st.liguillaRulesHistory.at(-1);
      assert.deepEqual([h.kind, h.by], ["configure", by], name);
      assert.ok(expected ? L.sameRules(h.from, expected) : h.from === null, name + " (de qué)");
      assert.ok(L.sameRules(h.to, next) && Date.parse(h.at) > Date.now() - 60e3, name + " (a qué y cuándo)");
    }
    assert.equal((await stored(q)).liguillaRulesHistory.length, 4);
    assert.equal((await stored(q)).liguillaLocks, undefined, "configurar no fija nada");
  });

  itest("DESPUÉS de publicar: un co-admin corrige puntos y bono con su PIN; se recalculan los puntos, sin tocar pronósticos, resultados ni la fase regular", async () => {
    const q = await grupo("despues");
    assert.equal((await rules(q, pin(q.ana), { expected: null, rules: R(1, 1) })).status, 200);
    await publicarIda(q);
    const pk = await call("POST", `/api/quinielas/${q.slug}/picks/${q.carla.id}/match`, { headers: pin(q.carla), body: { roundId: "ida", matchId: "ida_1", value: s(2, 1), expected: null } });
    assert.equal(pk.status, 200, JSON.stringify(pk.body));
    await cerrar(q, ["ida"]);
    let v = await read(q);
    Object.assign(v.rounds.find((r) => r.id === "ida"), { resultsPublished: true, results: { ida_1: "A", ida_2: "D" }, scores: { ida_1: s(2, 1), ida_2: s(0, 0) }, matchStatus: {} });
    assert.equal((await write(q, v)).status, 200);
    const scoreCarla = async () => L.scoreRound((await stored(q)).rounds.find((r) => r.id === "ida"), (await storedPicks(q, q.carla.id)).ida).total;
    assert.equal(await scoreCarla(), 1 + 1, "antes: 1 por ganador + 1 por exacto");
    const antes = await stored(q);
    const picksAntes = await storedPicks(q, q.carla.id);
    const r = await rules(q, pin(q.beto), { expected: R(1, 1), rules: R(3, 4) });
    assert.deepEqual([r.status, r.body.mode, r.body.rounds], [200, "correct", 1], JSON.stringify(r.body));
    assert.equal(await scoreCarla(), 3 + 4, "después: 3 por ganador + 4 por exacto");
    const st = await stored(q);
    const ida = st.rounds.find((x) => x.id === "ida"), idaAntes = antes.rounds.find((x) => x.id === "ida");
    assert.deepEqual([ida.results, ida.scores, ida.deadline], [idaAntes.results, idaAntes.scores, idaAntes.deadline], "resultados y cierre intactos");
    assert.deepEqual(st.rounds.find((x) => x.id === "r1"), antes.rounds.find((x) => x.id === "r1"), "fase regular intacta");
    assert.deepEqual(await storedPicks(q, q.carla.id), picksAntes, "pronósticos intactos");
    const h = st.liguillaRulesHistory.at(-1);
    assert.deepEqual([h.kind, h.by, h.rounds], ["correct", { participantId: q.beto.id, via: "admin_pin" }, ["ida"]]);
    // La captura cerrada no se reabre: la participante no puede cambiar su pronóstico.
    const tarde = await call("POST", `/api/quinielas/${q.slug}/picks/${q.carla.id}/match`, { headers: pin(q.carla), body: { roundId: "ida", matchId: "ida_1", value: s(0, 3), expected: s(2, 1) } });
    assert.equal(tarde.status, 403, JSON.stringify(tarde.body));
    assert.deepEqual(await storedPicks(q, q.carla.id), picksAntes);
    // La participante ve las reglas nuevas en su jornada, pero no la auditoría.
    const asCarla = (await call("GET", kvPath(q.slug), { headers: pin(q.carla) })).body.value;
    assert.ok(L.sameRules(asCarla.rounds.find((x) => x.id === "ida").scoring, { resultPoints: 3, exactBonus: 4 }));
    assert.equal(asCarla.liguillaRulesHistory, undefined);
  });

  itest("participante, admin revocado y admin de otra quiniela: 403, antes y después de publicar; nada cambia", async () => {
    const q = await grupo("negados");
    const otra = await grupo("negados-otra");
    const intentos = (who) => [
      ["participante con PIN", pin(q.carla), {}],
      ["participante con su sesión", {}, { cookie: q.carlaPhone.cookie }],
      ["admin de otra quiniela con su contraseña", { "X-Qracks-Auth": otra.owner }, {}],
      ["admin de otra quiniela con su PIN", pin(otra.ana), {}],
      ["co-admin de otra quiniela con su sesión", {}, { cookie: otra.betoPhone.cookie }],
      ...(who === "revocado" ? [["admin revocado con PIN", pin(q.beto), {}], ["admin revocado con su sesión", {}, { cookie: q.betoPhone.cookie }]] : []),
    ];
    const probar = async (expected, etapa, who) => {
      const antes = JSON.stringify(await stored(q));
      for (const [name, headers, extra] of intentos(who)) {
        const r = await rules(q, headers, { expected, rules: R(5, 1) }, extra);
        assert.deepEqual(errOf(r), [403, "liguilla_admin_required"], `${etapa} · ${name}: ${JSON.stringify(r.body)}`);
      }
      assert.equal(JSON.stringify(await stored(q)), antes, etapa + ": la fila no cambió");
    };
    await probar(null, "antes", "admin");
    assert.equal((await rules(q, pin(q.ana), { expected: null, rules: R(1, 1) })).status, 200);
    await publicarIda(q);
    // El propietario le quita el rol a Beto: su PIN y su sesión ya no sirven.
    const v = await read(q);
    v.participants.find((p) => p.id === q.beto.id).isAdmin = false;
    assert.equal((await write(q, v)).status, 200);
    assert.equal((await stored(q)).participants.find((p) => p.id === q.beto.id).isAdmin, false);
    await probar(R(1, 1), "después", "revocado");
    // El participante tampoco lo logra por el guardado general.
    const asCarla = (await call("GET", kvPath(q.slug), { headers: pin(q.carla) })).body.value;
    asCarla.settings.liguilla = { capture: "score", resultPoints: 9, exactBonus: 9 };
    await write(q, asCarla, pin(q.carla));
    assert.ok(L.sameRules((await stored(q)).settings.liguilla, R(1, 1)));
  });

  itest("cambios simultáneos: dos admins con las mismas reglas a la vista → uno gana, el otro recibe 409 con las vigentes y nada se sobrescribe (antes y después de publicar)", async () => {
    const q = await grupo("simul");
    for (const [etapa, expected, va, vb] of [["antes", null, R(2, 3), R(4, 5)], ["después", "won", R(6, 7), R(8, 9)]]) {
      let exp = null;
      if (expected === "won") {
        await publicarIda(q);
        exp = (await stored(q)).liguillaLocks[0].rules;
        exp = R(exp.resultPoints, exp.exactBonus);
      }
      const [a, b] = await Promise.all([
        rules(q, pin(q.ana), { expected: exp, rules: va }),
        rules(q, pin(q.beto), { expected: exp, rules: vb }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409], etapa + ": " + JSON.stringify([a.body, b.body]));
      const won = a.status === 200 ? a : b, lost = a.status === 200 ? b : a;
      assert.equal(lost.body.error, "liguilla_rules_changed", etapa);
      assert.ok(L.sameRules(lost.body.current, won.body.rules), etapa + ": el que pierde ve las vigentes");
      assert.ok(L.sameRules((await stored(q)).settings.liguilla, won.body.rules), etapa);
    }
  });

  itest("primera publicación SIN las reglas que vio el admin: 409 con las vigentes, sin publicar ni fijar; borradores y publicaciones posteriores no lo exigen", async () => {
    const q = await grupo("pubsinreglas");
    assert.equal((await rules(q, pin(q.ana), { expected: null, rules: R(2, 1) })).status, 200);
    const sinReglas = (v) => { delete v.settings.liguilla; return v; };
    // Guardar un borrador de liguilla sin las reglas: no se exige.
    let v = sinReglas(await read(q));
    v.rounds.push(lgRound("vta", 19));
    const borrador = await write(q, v, pin(q.beto));
    assert.equal(borrador.status, 200, "un borrador no lo exige: " + JSON.stringify(borrador.body));
    // Primera publicación sin las reglas: 409, nada publicado ni fijado.
    v = sinReglas(await read(q));
    v.rounds.find((r) => r.id === "ida").published = true;
    const pub = await write(q, v, pin(q.beto));
    assert.deepEqual(errOf(pub), [409, "liguilla_rules_changed"], JSON.stringify(pub.body));
    assert.ok(L.sameRules(pub.body.current, R(2, 1)), "trae las vigentes");
    let st = await stored(q);
    assert.equal(st.rounds.find((r) => r.id === "ida").published, false, "no se publicó");
    assert.equal(st.liguillaLocks, undefined, "no se fijó nada");
    assert.ok(L.sameRules(st.settings.liguilla, R(2, 1)), "las reglas guardadas siguen");
    // Con las vigentes a la vista: se publica y se fijan esas.
    v = await read(q);
    v.rounds.find((r) => r.id === "ida").published = true;
    assert.equal((await write(q, v, pin(q.beto))).status, 200);
    st = await stored(q);
    assert.ok(L.sameRules(st.liguillaLocks[0].rules, R(2, 1)));
    // Una publicación posterior (ya hay candado) no lo exige.
    v = sinReglas(await read(q));
    v.rounds.find((r) => r.id === "vta").published = true;
    const despues = await write(q, v, pin(q.beto));
    assert.equal(despues.status, 200, "publicación posterior: " + JSON.stringify(despues.body));
    assert.equal((await stored(q)).rounds.find((r) => r.id === "vta").published, true);
  });

  itest("publicar con reglas viejas a la vista: si otro admin las cambió en medio, no se publica ni se fija nada (409); con las vigentes, sí", async () => {
    const q = await grupo("pubviejas");
    assert.equal((await rules(q, pin(q.ana), { expected: null, rules: R(1, 0) })).status, 200);   // X: sólo resultado
    const pestañaAna = await read(q);                                                              // Ana ve X
    assert.equal((await rules(q, pin(q.beto), { expected: R(1, 0), rules: R(1, 2) })).status, 200); // Beto cambia a Y (marcador)
    pestañaAna.rounds.find((r) => r.id === "ida").published = true;
    pestañaAna.roundsRevision = (await read(q)).roundsRevision;                                    // el tablero no es lo que cambió
    const pub = await write(q, pestañaAna, pin(q.ana));
    assert.deepEqual(errOf(pub), [409, "liguilla_rules_changed"], JSON.stringify(pub.body));
    assert.ok(L.sameRules(pub.body.current, R(1, 2)), "trae las vigentes");
    let st = await stored(q);
    assert.equal(st.rounds.find((r) => r.id === "ida").published, false, "no se publicó");
    assert.equal(st.liguillaLocks, undefined, "no se fijó nada");
    // Con las vigentes a la vista, se publica y se fija Y.
    const fresca = await read(q);
    fresca.rounds.find((r) => r.id === "ida").published = true;
    assert.equal((await write(q, fresca, pin(q.ana))).status, 200);
    st = await stored(q);
    assert.ok(L.sameRules(st.liguillaLocks[0].rules, R(1, 2)));
  });

  itest("guardado general con otras reglas: no las aplica y lo avisa (liguillaRulesKept); la plataforma sí las configura por su ruta", async () => {
    const q = await grupo("avisa");
    assert.equal((await rules(q, pin(q.ana), { expected: null, rules: R(1, 0) })).status, 200);
    const v = await read(q);
    v.settings.liguilla = { capture: "score", resultPoints: 5, exactBonus: 5 };
    const w = await write(q, v);
    assert.deepEqual([w.status, w.body.liguillaRulesKept], [200, true], JSON.stringify(w.body));
    assert.ok(L.sameRules((await stored(q)).settings.liguilla, R(1, 0)));
    const igual = await write(q, await read(q));
    assert.equal(igual.body.liguillaRulesKept, false, "sin cambio, sin aviso");
    const plat = await rules(q, { "X-Qracks-Platform-Auth": PLATFORM_PASSWORD }, { expected: R(1, 0), rules: R(2, 0) });
    assert.deepEqual([plat.status, plat.body.mode], [200, "configure"], JSON.stringify(plat.body));
    assert.deepEqual((await stored(q)).liguillaRulesHistory.at(-1).by, { via: "platform" });
  });

  itest("rechazos: reglas inválidas, iguales, cambio de forma tras publicar y fuera de Liga MX → nada cambia", async () => {
    const q = await grupo("rechazos");
    const antes = JSON.stringify(await stored(q));
    for (const [body, expected] of [
      [{ expected: null, rules: R(0, 1) }, [400, "liguilla_rules_result_required"]],
      [{ expected: null, rules: R(-1, 0) }, [400, "liguilla_rules_invalid"]],
      [{ expected: null, rules: "3" }, [400, "liguilla_rules_invalid"]],
      [{ expected: R(1, 1), rules: R(2, 1) }, [409, "liguilla_rules_changed"]],
    ]) assert.deepEqual(errOf(await rules(q, pin(q.beto), body)), expected, JSON.stringify(body));
    assert.equal(JSON.stringify(await stored(q)), antes);
    assert.equal((await rules(q, pin(q.beto), { expected: null, rules: R(1, 1) })).status, 200);
    assert.deepEqual(errOf(await rules(q, pin(q.beto), { expected: R(1, 1), rules: R(1, 1) })), [400, "liguilla_rules_unchanged"]);
    await publicarIda(q);
    assert.deepEqual(errOf(await rules(q, pin(q.beto), { expected: R(1, 1), rules: R(2, 0) })), [409, "liguilla_capture_change_blocked"]);
    const premier = await quiniela("rechazos-premier", { league: "4328" });
    assert.deepEqual(errOf(await rules(premier, pin(premier.ana), { expected: null, rules: R(1, 1) })), [409, "liguilla_not_available"]);
  });

  itest("lo demás que es del propietario no cambia: un co-admin con PIN no cambia nombre, cuota ni puntos de la fase regular, ni nombra admins", async () => {
    const q = await grupo("dueno");
    const v = await read(q);
    v.groupName = "Cambio de co-admin";
    v.settings.entryFee = 999;
    v.settings.pointsPerCorrectPick = 7;
    const w = await write(q, v, pin(q.beto));
    assert.deepEqual([w.status, w.body.ruleFieldsKept], [200, true], JSON.stringify(w.body));
    const st = await stored(q);
    assert.notEqual(st.groupName, "Cambio de co-admin");
    assert.notEqual(st.settings.entryFee, 999);
    assert.notEqual(st.settings.pointsPerCorrectPick, 7);
    const v2 = await read(q);
    v2.participants.find((p) => p.id === q.carla.id).isAdmin = true;
    const w2 = await write(q, v2, pin(q.beto));
    assert.deepEqual(errOf(w2), [403, "owner_password_required"], "nombrar admins sigue siendo del propietario");
    assert.equal((await stored(q)).participants.find((p) => p.id === q.carla.id).isAdmin, false);
  });
});
