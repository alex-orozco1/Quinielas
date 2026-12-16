// Liguilla con marcador exacto · botón «Guardar pronósticos».
//
// Ejecuta las funciones REALES del autoguardado de public/index.html (cola,
// envío, estado y el botón) con fetch y DOM simulados. El guardado sigue siendo
// automático; el botón manda ya lo pendiente sin volver a escribirlo, nunca
// muestra «Todo guardado» antes de que el servidor confirme, no salta un cierre
// y no reemplaza un cambio en conflicto. El recorrido en el navegador real
// (servidor y PostgreSQL) es aparte.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const LGS = require("../liguillaScoring");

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
const blockStart = html.indexOf("  // ---------- LIGUILLA (sprint de liguilla, D1–D7) ----------");
const blockEnd = html.indexOf("  // ---- participante: votar", blockStart);
assert.ok(blockStart > 0 && blockEnd > blockStart, "bloque de liguilla");
const BLOCK = html.slice(blockStart, blockEnd);
const SET_AUTH = sliceFn(html, "function setAuthHeaders(headers, cred, bindTo)");
const SET_PICKS = (() => {
  const start = html.indexOf("  // ---- AUD-01 · guardar pronósticos sin pisar nada");
  const fnStart = html.indexOf("  function setPicksWithError(pid, data)", start);
  assert.ok(start > 0 && fnStart > start);
  return html.slice(start, fnStart) + sliceFn(html.slice(fnStart), "function setPicksWithError(pid, data)");
})();

const ROUND = { id: "r_lg", stage: "liguilla", published: true, deadline: "2099-01-01T00:00:00Z",
  scoring: { capture: "score", resultPoints: 1, exactBonus: 1 }, matches: [{ id: "m1" }, { id: "m2" }] };

function harness() {
  const requests = [], pending = [];
  const bar = { className: "", innerHTML: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const btn = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const env = {
    window: { QracksLiguilla: LGS },
    fetch: (url, o) => new Promise((resolve) => { const req = { url, body: JSON.parse(o.body), resolve }; requests.push(req); pending.push(req); }),
    document: { els: { ["qz-lg-savestate-" + ROUND.id]: bar, ["qz-lg-save-" + ROUND.id]: btn }, activeElement: null, getElementById: (id) => env.document.els[id] || null, querySelectorAll: () => [], querySelector: () => null },
    toasts: [], locked: false, rendered: 0,
  };
  const factory = new Function("env", `
    const window = env.window, fetch = env.fetch, document = env.document, qzConfirm = async () => true;
    const kvSetWithError = async () => ({ ok: true }), getPicks = async () => ({}), kvGet = async () => ({ found: false });
    let currentUser = null, currentUserPinCache = null, ownerPasswordCache = null, myPicks = {}, meta = { rounds: [], settings: {} };
    let SLUG = "lg-demo", activeTab = "jornada", jornadaFilter = "porjugar";
    const toast = (m) => env.toasts.push(m), renderJornada = () => { env.rendered++; }, serverNow = () => Date.now(), isRoundLocked = () => env.locked;
    const esc = (s) => String(s), humanizeError = (c) => String(c), joinEs = (a) => a.join(", ");
    ${SET_AUTH}
    const currentPicksKey = (pid) => "quiniela:" + SLUG + ":picks:" + pid;
    ${SET_PICKS}
    ${BLOCK}
    return {
      as(user, picks){ currentUser = user; currentUserPinCache = "1234"; myPicks = picks || {}; adoptPicksBase(user.id, myPicks); },
      input(round, matchId, side, v, immediate){ lgOnScoreInput(round, { id: matchId }, side, { value: String(v), setAttribute(){} }, !!immediate); },
      lgSaveAll, lgSaveSummary, lgPaintSaveBar, lgSt, lgDraft, lgRetryAll, accepted: (round, mid) => lgAccepted(round, mid),
      timers(){ return Object.keys(lgTimers); },
    };
  `);
  return { app: factory(env), requests, pending, bar, btn, env };
}
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const ok = (value) => ({ status: 200, json: async () => ({ ok: true, value, acceptedAt: "2026-12-09T10:00:00Z" }) });
const offline = () => { throw new Error("sin red"); };
const P = { id: "p_beto" };

test("el botón sólo existe con marcador exacto, después de los partidos", () => {
  const vote = sliceFn(html, "function renderRoundVoting(box, round, isHeroRound)");
  const i = vote.indexOf('<div id="qz-matches-${esc(round.id)}"></div>');
  const j = vote.indexOf('id="qz-lg-save-${esc(round.id)}"');
  const k = vote.indexOf('id="qz-savestatus-${esc(round.id)}"');
  assert.ok(i > 0 && i < j && j < k, "debajo de los marcadores");
  assert.match(vote, /\$\{lg && lgRules && lgRules\.capture === "score" \? `\s*<div class="lg-savebar">/, "sólo con marcador exacto");
  assert.match(vote, /id="qz-lg-savestate-\$\{esc\(round\.id\)\}" role="status" aria-live="polite"/);
  assert.match(vote, />Guardar pronósticos<\/button>/);
  assert.match(sliceFn(html, "function lgWireVoting(container, round)"), /saveAll\.addEventListener\("click", \(\) => lgSaveAll\(round\)\)/);
});

test("«Guardando…» hasta que el servidor confirma; sólo entonces «Todo guardado»", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P);
  app.input(ROUND, "m1", "a", 2); app.input(ROUND, "m1", "b", 1);
  assert.equal(bar.innerHTML, "Guardando…", "esperando el envío automático");
  assert.equal(requests.length, 0);
  app.lgSaveAll(ROUND);                                   // no espera los 700 ms
  await tick();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.value, { a: 2, b: 1 });
  assert.equal(app.timers().length, 0, "la espera se canceló");
  assert.equal(bar.innerHTML, "Guardando…");
  assert.doesNotMatch(bar.innerHTML, /Todo guardado/);
  app.lgSaveAll(ROUND); await tick();
  assert.equal(requests.length, 1, "ese valor ya va en camino: no se repite");
  pending.shift().resolve(ok({ a: 2, b: 1 })); await tick();
  assert.match(bar.innerHTML, /^✓ Todo guardado · 1 de 2 partidos con pronóstico\.$/);
  assert.match(bar.className, /lg-ok/);
});

test("sin red: lo capturado se queda y el botón lo reintenta sin volver a escribir", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P);
  app.input(ROUND, "m1", "a", 3); app.input(ROUND, "m1", "b", 0);
  app.lgSaveAll(ROUND); await tick();
  pending.shift().resolve({ status: 0, json: async () => offline() });
  pending.length = 0;
  await tick();
  // lgPost atrapa el error de red como status 0: ya no hay petición pendiente.
  assert.equal(app.lgSt(ROUND.id, "m1").st, "error");
  assert.deepEqual(app.lgDraft(ROUND.id, "m1"), { a: "3", b: "0" }, "lo capturado sigue");
  assert.match(bar.innerHTML, /^No se pudo guardar 1 pronóstico/);
  assert.match(bar.className, /lg-bad/);
  app.lgSaveAll(ROUND); await tick();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body.value, { a: 3, b: 0 }, "el mismo marcador");
  assert.equal(bar.innerHTML, "Guardando…");
  pending.shift().resolve(ok({ a: 3, b: 0 })); await tick();
  assert.match(bar.innerHTML, /Todo guardado/);
});

test("conflicto con otra sesión: el botón no lo reemplaza", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P, { r_lg: { m1: "D", __score: { m1: { a: 0, b: 0 } } } });
  app.input(ROUND, "m1", "a", 5); app.input(ROUND, "m1", "b", 5);
  app.lgSaveAll(ROUND); await tick();
  assert.deepEqual(requests[0].body.expected, { a: 0, b: 0 }, "lleva lo último que vio guardado");
  pending.shift().resolve({ status: 409, json: async () => ({ error: "pick_conflict", current: { a: 1, b: 1 } }) }); await tick();
  assert.equal(app.lgSt(ROUND.id, "m1").st, "conflict");
  assert.match(bar.innerHTML, /cambió desde otra sesión: elige en ese partido cuál conservar/);
  app.lgSaveAll(ROUND); await tick();
  assert.equal(requests.length, 1, "no se manda nada");
});

test("con la jornada cerrada no se envía nada", async () => {
  const { app, requests, env } = harness();
  app.as(P);
  app.input(ROUND, "m1", "a", 1); app.input(ROUND, "m1", "b", 0);
  env.locked = true;
  app.lgSaveAll(ROUND); await tick();
  assert.equal(requests.length, 0);
  assert.deepEqual(env.toasts, ["Se cerró la quiniela justo ahora ⏱️"]);
  assert.equal(env.rendered, 1, "la jornada se muestra cerrada");
});

test("un marcador incompleto no se envía y se dice", async () => {
  const { app, requests, bar } = harness();
  app.as(P);
  app.input(ROUND, "m2", "a", 4);
  app.lgSaveAll(ROUND); await tick();
  assert.equal(requests.length, 0);
  assert.match(bar.innerHTML, /^Falta un número en 1 partido/);
});

test("el guardado automático no reenvía el mismo marcador que ya va en camino", async () => {
  const { app, requests } = harness();
  app.as(P);
  app.input(ROUND, "m1", "a", 2); app.input(ROUND, "m1", "b", 2);
  await new Promise((r) => setTimeout(r, 750));          // sale solo a los 700 ms
  await tick();
  assert.equal(requests.length, 1);
  app.input(ROUND, "m1", "b", 2, true);                  // salir del campo («change»)
  await tick();
  assert.equal(requests.length, 1, "no se repite");
});

// ---- P2 de la revisión de 33cf5c8 -------------------------------------------
// Respuestas demoradas a mano: cada petición queda pendiente hasta resolverla.
const fail = () => ({ status: 0, json: async () => offline() });
const sent = (requests) => requests.map((r) => `${r.body.matchId} ${r.body.value.a}-${r.body.value.b}`);
const typeScore = (app, mid, a, b) => { app.input(ROUND, mid, "a", a); app.input(ROUND, mid, "b", b); };

for (const [name, retry] of [["Guardar", (app) => app.lgSaveAll(ROUND)], ["Reintentar todo", (app) => app.lgRetryAll(ROUND)]]) {
  test(`A falla → B completo → «${name}» envía B, no A`, async () => {
    const { app, requests, pending } = harness();
    app.as(P);
    typeScore(app, "m1", 3, 0);
    app.lgSaveAll(ROUND); await tick();                     // A va en camino
    typeScore(app, "m1", 4, 1);                             // B, mientras A sigue en camino
    pending.shift().resolve(fail()); await tick();          // A falla
    assert.equal(app.lgSt(ROUND.id, "m1").st, "error");
    retry(app); await tick();
    assert.deepEqual(sent(requests).slice(1), ["m1 4-1"], "lo último escrito");
    assert.equal(app.timers().length, name === "Guardar" ? 0 : app.timers().length);
  });
  test(`A falla → B incompleto → «${name}» no envía nada`, async () => {
    const { app, requests, pending, bar } = harness();
    app.as(P);
    typeScore(app, "m1", 3, 0);
    app.lgSaveAll(ROUND); await tick();
    app.input(ROUND, "m1", "a", "");                        // borra un gol mientras A va en camino
    pending.shift().resolve(fail()); await tick();
    retry(app); await tick();
    assert.deepEqual(sent(requests), ["m1 3-0"], "sólo A, que ya falló");
    assert.match(bar.innerHTML, /^Falta un número en 1 partido/, "la barra dice lo que falta, no un reintento imposible");
  });
}

test("el «Reintentar» de un partido usa el mismo criterio", () => {
  const wire = sliceFn(html, "function lgWireStateButtons(el, round, m)");
  assert.match(wire, /retry\.addEventListener\("click", \(\) => lgRetryMatch\(round, m\.id\)\)/);
  assert.match(sliceFn(html, "function lgRetryAll(round)"), /lgRetryMatch\(round, mid\)/);
});

test("autoguardado pendiente → borrar un gol: la barra no se queda en «Guardando…»", async () => {
  const { app, requests, bar } = harness();
  app.as(P, { r_lg: { m1: "A", __score: { m1: { a: 2, b: 1 } } } });
  app.input(ROUND, "m1", "a", 3);
  assert.equal(bar.innerHTML, "Guardando…", "espera los 700 ms");
  app.input(ROUND, "m1", "a", "");
  assert.equal(app.timers().length, 0);
  assert.notEqual(bar.innerHTML, "Guardando…");
  assert.match(bar.innerHTML, /^Falta un número en 1 partido/);
  await new Promise((r) => setTimeout(r, 750)); await tick();
  assert.equal(requests.length, 0);
});

test("autoguardado pendiente → volver al valor aceptado: «Todo guardado» y nada se envía", async () => {
  const { app, requests, bar } = harness();
  app.as(P, { r_lg: { m1: "A", __score: { m1: { a: 2, b: 1 } } } });
  app.input(ROUND, "m1", "a", 3);
  assert.equal(bar.innerHTML, "Guardando…");
  app.input(ROUND, "m1", "a", 2);
  assert.equal(app.timers().length, 0);
  assert.match(bar.innerHTML, /^✓ Todo guardado · 1 de 2/);
  await new Promise((r) => setTimeout(r, 750)); await tick();
  assert.equal(requests.length, 0);
});

test("volver al valor aceptado mientras otro marcador va en camino: no se da por guardado y se restaura", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P, { r_lg: { m1: "A", __score: { m1: { a: 2, b: 1 } } } });
  typeScore(app, "m1", 3, 0);
  app.lgSaveAll(ROUND); await tick();                     // 3-0 va en camino
  typeScore(app, "m1", 2, 1);                             // vuelve a lo aceptado
  assert.equal(bar.innerHTML, "Guardando…", "3-0 todavía puede quedar en el servidor");
  assert.ok(app.lgDraft(ROUND.id, "m1"), "lo visible se conserva como pendiente");
  await new Promise((r) => setTimeout(r, 750)); await tick();
  pending.shift().resolve(ok({ a: 3, b: 0 })); await tick();
  assert.deepEqual(app.accepted(ROUND, "m1"), { a: 3, b: 0 }, "el servidor quedó con 3-0");
  assert.equal(bar.innerHTML, "Guardando…", "no es «Todo guardado»: se ve 2-1");
  assert.notEqual(app.lgSt(ROUND.id, "m1").st, "saved");
  assert.deepEqual(sent(requests), ["m1 3-0", "m1 2-1"], "lo visible se manda para restaurarlo");
  assert.deepEqual(requests[1].body.expected, { a: 3, b: 0 }, "sobre lo que el servidor tiene");
  pending.shift().resolve(ok({ a: 2, b: 1 })); await tick();
  assert.deepEqual(app.accepted(ROUND, "m1"), { a: 2, b: 1 });
  assert.match(bar.innerHTML, /^✓ Todo guardado/);
});

// ---- Revisión de ba362a4: un marcador en la cola que ya no es lo escrito ----
// Lo que espera en la cola (todavía sin salir) y ya no coincide con lo que se
// ve no se envía. Lo que ya salió no se cancela.
const drain = async (pending) => { while (pending.length) { const r = pending.shift(); r.resolve(ok(r.body.value)); await tick(); } };

test("mismo partido: 2–1 en vuelo → 3–1 en cola → vuelve a 2–1 → confirma antes de 700 ms: queda 2–1", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P);
  typeScore(app, "m1", 2, 1);
  app.lgSaveAll(ROUND); await tick();                     // 2–1 en vuelo
  typeScore(app, "m1", 3, 1);
  await new Promise((r) => setTimeout(r, 750)); await tick(); // 3–1 entra a la cola
  assert.deepEqual(sent(requests), ["m1 2-1"], "3–1 espera en la cola");
  typeScore(app, "m1", 2, 1);                             // vuelve a 2–1
  pending.shift().resolve(ok({ a: 2, b: 1 })); await tick(); // primera confirmación, antes de 700 ms
  // Mientras algo pueda dejar 3–1 en el servidor, nunca «Todo guardado».
  for (let i = 0; i < 4; i++) {
    if (pending.some((r) => r.body.value.a === 3)) assert.doesNotMatch(bar.innerHTML, /Todo guardado/);
    await drain(pending);
    await new Promise((r) => setTimeout(r, 250)); await tick();
  }
  assert.deepEqual(sent(requests), ["m1 2-1"], "3–1 nunca sale");
  assert.deepEqual(app.accepted(ROUND, "m1"), { a: 2, b: 1 });
  assert.match(bar.innerHTML, /^✓ Todo guardado · 1 de 2/);
});

test("dos partidos: el segundo tenía 2–0 en la cola y se borra el cero: no sale ninguna petición suya", async () => {
  const { app, requests, pending, bar } = harness();
  app.as(P);
  typeScore(app, "m1", 4, 4);
  app.lgSaveAll(ROUND); await tick();                     // m1 en vuelo
  typeScore(app, "m2", 2, 0);
  app.lgSaveAll(ROUND); await tick();                     // m2 2–0 en la cola, sin salir
  assert.deepEqual(sent(requests), ["m1 4-4"]);
  app.input(ROUND, "m2", "b", "");                        // borra el cero
  app.lgSaveAll(ROUND); await tick();
  await drain(pending);                                   // se libera m1
  await new Promise((r) => setTimeout(r, 750)); await tick();
  assert.deepEqual(sent(requests), ["m1 4-4"], "nada del segundo partido");
  assert.deepEqual(app.lgDraft(ROUND.id, "m2"), { a: "2", b: "" }, "el borrador incompleto se conserva");
  assert.equal(app.accepted(ROUND, "m2"), null);
  assert.match(bar.innerHTML, /^Falta un número en 1 partido/);
});
