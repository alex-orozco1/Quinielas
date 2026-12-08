// Sprint «Orientación y menú del admin»: «Cancelar» y explicación en la
// tarjeta de liguilla, y el recordatorio de liguilla desde la jornada 15 (sólo
// Liga MX guardada como competencia).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
function fn(signature) {
  const start = html.indexOf(signature);
  assert.ok(start >= 0, "no encontré " + signature);
  let depth = 0;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error("sin cierre: " + signature);
}
const LG = require("../liguillaScoring.js");

// Un localStorage de prueba (el del navegador). `broken`: el almacenamiento
// lanza error (modo privado, bloqueado).
function fakeStorage(broken) {
  const data = new Map();
  return {
    getItem: (k) => { if (broken) throw new Error("blocked"); return data.has(k) ? data.get(k) : null; },
    setItem: (k, v) => { if (broken) throw new Error("blocked"); data.set(k, String(v)); },
    data,
  };
}
// `cycle`: el ciclo del torneo que devuelve /plan (plan.tournament.cycle);
// null = el plan no se pudo leer. `planSlug`: de qué quiniela es el plan en memoria.
function reminder({ isAdmin = true, league, rounds, liguilla, lock, lgModule = LG, slug = "liga-amigos", cycle = 1, planSlug, storage = fakeStorage(), dismiss = false } = {}) {
  const meta = { settings: { ...(league !== undefined ? { sportsdbLeagueId: league } : {}), ...(liguilla ? { liguilla } : {}) }, rounds: rounds || [], ...(lock ? { liguillaLock: lock } : {}) };
  const planState = cycle == null ? null : { plan: "FREE", tournament: { cycle } };
  const src = [
    html.match(/  const LIGA_MX_LEAGUE_ID = "4350";/)[0],
    html.match(/  const LG_REMINDER_FROM_ROUND = 15;/)[0],
    fn("function lgConfigRules()"),
    fn("function liguillaReminderDue()"),
    fn("function lgReminderCycle()"),
    fn("function lgReminderDismissKey()"),
    fn("function lgReminderDismissed()"),
    fn("function dismissLgReminder()"),
    fn("function liguillaReminderHtml()"),
  ].join("\n");
  return new Function("LG", "meta", "currentUser", "isLg", "SLUG", "window", "planState", "planStateSlug", `${src}\nif (${dismiss}) dismissLgReminder();\nreturn { due: liguillaReminderDue(), html: liguillaReminderHtml(), key: lgReminderDismissKey() };`)(
    lgModule, meta, { isAdmin }, (r) => !!(r && r.stage === "liguilla"), slug, { localStorage: storage }, planState, planSlug === undefined ? slug : planSlug);
}
const R = (number, extra) => ({ id: "r" + number, number, published: true, ...extra });

test("recordatorio: Liga MX guardada, jornada publicada 15 y sin reglas → aparece; 14 → no", () => {
  const at15 = reminder({ league: "4350", rounds: [R(14), R(15)] });
  assert.equal(at15.due, true);
  assert.match(at15.html, /La liguilla se acerca: configura cómo se ganarán sus puntos antes de publicar su primera jornada\./);
  assert.match(at15.html, /data-lg-remind>Configurar liguilla</);
  assert.match(at15.html, /data-lg-remind-later>Ahora no</);
  assert.ok(!/class="card/.test(at15.html) && !/btn-gold/.test(at15.html), "una línea discreta, no una tarjeta con botón dorado");
  assert.equal(reminder({ league: "4350", rounds: [R(13), R(14)] }).due, false, "J14");
  assert.equal(reminder({ league: 4350, rounds: [R(17)] }).due, true, "id guardado como número");
});

test("recordatorio: no para otra liga, liga desconocida ni el respaldo del editor manual", () => {
  assert.equal(reminder({ league: "4328", rounds: [R(20)] }).due, false, "otra liga");
  assert.equal(reminder({ rounds: [R(20)] }).due, false, "sin liga guardada (el editor usa 4350 de respaldo)");
  assert.equal(reminder({ league: null, rounds: [R(20)] }).due, false);
  assert.equal(reminder({ league: "", rounds: [R(20)] }).due, false);
});

test("recordatorio: no por borradores futuros importados ni por jornadas de liguilla", () => {
  assert.equal(reminder({ league: "4350", rounds: [R(14), R(15, { published: false }), R(16, { published: false })] }).due, false);
  assert.equal(reminder({ league: "4350", rounds: [R(14), R(15, { stage: "liguilla" })] }).due, false);
});

test("recordatorio: sólo para el admin; desaparece con reglas guardadas válidas o fijas", () => {
  assert.equal(reminder({ isAdmin: false, league: "4350", rounds: [R(15)] }).due, false, "participante");
  assert.equal(reminder({ league: "4350", rounds: [R(15)], liguilla: { resultPoints: 2, exactBonus: 0 } }).due, false, "guardadas");
  assert.equal(reminder({ league: "4350", rounds: [R(15)], liguilla: { resultPoints: 0 } }).due, true, "una regla inválida no cuenta como guardada");
  assert.equal(reminder({ league: "4350", rounds: [R(15)], lock: { rules: { resultPoints: 1, exactBonus: 0 } } }).due, false, "fijas");
  assert.equal(reminder({ league: "4350", rounds: [R(15)], lgModule: null }).due, false, "sin el módulo de liguilla");
});

test("recordatorio: una sola tarjeta por pantalla (Jornada y Admin → Jornadas) y el botón lleva a la tarjeta", () => {
  assert.equal((html.match(/\$\{liguillaReminderHtml\(\)\}/g) || []).length, 2);
  const jornada = html.slice(html.indexOf('${screenHeaderHtml("jornada", "Jornada", inviteBtnHtml, !!nextStep)}'), html.indexOf('<div id="qz-pending-banner">'));
  assert.equal((jornada.match(/liguillaReminderHtml/g) || []).length, 1);
  const wire = fn("function wireLiguillaReminder(container)");
  assert.ok(wire.includes('adminSubTab = "reglas";') && wire.includes("renderAdminReglas._scrollToLg = true;"));
  assert.ok(html.includes("if(renderAdminReglas._scrollToLg){ renderAdminReglas._scrollToLg = false; lgScrollToCard(); }"));
});

test("tarjeta de liguilla: explica que lo sugerido no es regla activa y que hay que guardar antes de publicar", () => {
  const card = fn("function reglasLiguillaCardHtml(st, unlocked, noPasswordYet)");
  const src = [fn("function lgConfigRules()"), card].join("\n");
  const render = (settings, unlocked = true, lock = null) => new Function(
    "LG", "meta", "esc", "pointsWord", "lgRulesSummary", "lgLockedRoundLabel", "fmtWhenTz", "lgExampleHtml", "lgRulesFromForm", "lgRulesStripHtml", "passwordFieldHtml", "renderAdminReglas", "lgLastChangeHtml",
    `${src}\nreturn reglasLiguillaCardHtml;`)(
    LG, { settings: { pointsPerCorrectPick: 3, ...settings }, ...(lock ? { liguillaLock: lock } : {}) }, (s) => String(s), (n) => (n === 1 ? "punto" : "puntos"),
    (r) => `${r.resultPoints} pts`, () => "J1", () => "fecha", () => "", () => ({ rules: { resultPoints: 1, exactBonus: 0 } }), () => "", () => "", {}, () => "")({ resultPts: "1", bonusOn: false, bonusPts: "1" }, unlocked, false);
  const fresh = render({});
  assert.match(fresh, /Sin configurar/);
  assert.match(fresh, /Los valores sugeridos todavía no son reglas activas\./);
  assert.match(fresh, /Hay que guardar las reglas antes de publicar la primera jornada de liguilla\./);
  assert.match(fresh, /La fase regular sigue con <strong>3 puntos por acierto<\/strong>/);
  assert.match(fresh, /id="qz-r-lg-save">Guardar reglas de liguilla<\/button>\s*<button class="btn btn-ghost" id="qz-r-lg-cancel">Cancelar<\/button>/);
  const saved = render({ liguilla: { resultPoints: 2, exactBonus: 0 } });
  assert.match(saved, /Configurada/);
  assert.match(saved, /Los cambios que hagas aquí no cuentan hasta que los guardes\./);
  const locked = render({}, true, { rules: { resultPoints: 2, exactBonus: 0 }, lockedAt: "x" });
  assert.match(locked, /Puntuación fijada · La puede corregir un administrador/);
  assert.match(locked, /cualquier administrador puede corregir los puntos con su propio acceso/);
  assert.match(locked, /id="qz-r-lg-fix">Modificar puntuación<\/button>/,
    "la corrección de #47 sigue, ahora para cualquier administrador");
  assert.doesNotMatch(locked, /qz-r-lg-cancel|qz-r-lg-save/, "con candado no hay nada que guardar ni cancelar");
  const readOnly = render({}, false);
  assert.match(readOnly, /Las reglas de liguilla las configura un administrador de la quiniela\./, "quien no es admin sólo la ve");
  assert.doesNotMatch(readOnly, /qz-r-lg-save|qz-r-lg-pw|Contraseña/, "sin formulario ni contraseña");
});

test("«Cancelar» de liguilla: vuelve a lo guardado vigente, sin guardar, publicar ni tocar el candado", () => {
  const wire = fn("function wireReglasLiguilla(body, st, repaint, saveProtected)");
  const cancel = wire.slice(wire.indexOf('const cancel = document.getElementById("qz-r-lg-cancel");'), wire.indexOf('const save = document.getElementById("qz-r-lg-save");'));
  assert.ok(cancel.includes("const fresh = await getMeta({ owner: adminOrOwnerCred() });"), "lee lo vigente en el servidor");
  assert.ok(cancel.includes("Object.assign(st, lgFormFromSettings());"), "descarta el formulario de liguilla");
  assert.ok(cancel.includes("sec.outerHTML = reglasLiguillaCardHtml(st, !!(currentUser && currentUser.isAdmin), false);"), "sólo repinta su tarjeta (lo escrito en las demás se queda)");
  assert.doesNotMatch(cancel.slice(0, cancel.indexOf("}else{")), /await repaint\(\)/, "no repinta toda la pantalla");
  assert.doesNotMatch(cancel, /saveProtected\(|setMeta|liguillaLock\s*=|publish|_lgReturn\s*=/, "no escribe nada ni publica (sólo vuelve a conectar la tarjeta)");
  assert.match(cancel, /La liguilla sigue sin configurar\./);
});

test("bono por marcador exacto: activarlo o desactivarlo sólo repinta la tarjeta de liguilla (no se pierde lo escrito en las demás)", () => {
  const wire = fn("function wireReglasLiguilla(body, st, repaint, saveProtected)");
  const start = wire.indexOf('const bonOn = document.getElementById("qz-r-lg-bon-on");');
  assert.ok(start >= 0, "existe la casilla del bono");
  const bon = wire.slice(start, wire.indexOf("const live = ", start));
  assert.match(bon, /st\.bonusOn = bonOn\.checked;/, "guarda la elección en el estado de la tarjeta");
  assert.match(bon, /repaintCard\("qz-r-lg-bon-on"\)/, "sólo repinta su tarjeta y deja el foco en la casilla");
  assert.doesNotMatch(bon, /\brepaint\(\)/, "no repinta toda la pantalla «Tus reglas»");
  assert.doesNotMatch(bon, /saveProtected\(|setMeta|getMeta/, "cambiar la casilla no guarda ni lee nada");
});

test("guardar las reglas de liguilla (éxito o 409) sólo repinta su tarjeta: lo escrito sin guardar en las demás se queda", () => {
  const wire = fn("function wireReglasLiguilla(body, st, repaint, saveProtected)");
  const start = wire.indexOf('const save = document.getElementById("qz-r-lg-save");');
  assert.ok(start >= 0, "existe «Guardar reglas de liguilla»");
  const save = wire.slice(start);
  const ok = save.slice(save.indexOf("if(r.ok){"), save.indexOf('if(r.error === "liguilla_rules_changed"'));
  const conflict = save.slice(save.indexOf('if(r.error === "liguilla_rules_changed"'), save.indexOf('if(r.error === "liguilla_admin_required")'));
  for (const [name, part] of [["éxito", ok], ["409", conflict]]) {
    assert.ok(part.length > 0, name);
    assert.match(part, /await refreshMetaForLiguilla\(\);[\s\S]*lgResetCardState\(st\);[\s\S]*repaintCard\(/, name + ": lee lo confirmado por el servidor y sólo repinta la tarjeta");
    assert.doesNotMatch(part, /\brepaint\(\)|_state\.lg = null/, name + ": no repinta toda «Tus reglas»");
    assert.doesNotMatch(part, /saveProtected\(|setMeta/, name + ": no guarda las demás tarjetas");
  }
  assert.match(ok, /toast\("✅ Listo, las reglas de liguilla quedaron guardadas\.", 5000\);/, "se conserva el aviso de éxito");
  assert.match(ok, /if\(ret\) toast\(`Ahora puedes publicar \$\{ret\.title\} desde Jornadas\.`/, "y el de volver a Jornadas");
  assert.match(conflict, /setupFieldError\("qz-r-lg-err", msg\);\s*toast\(msg, 7000\);/, "se conserva el aviso del 409");
  assert.match(ok, /lgFocusOutsideCard\(\)/, "no le quita el foco a quien sigue escribiendo en otra tarjeta");
});

test("lgResetCardState: la tarjeta vuelve a lo guardado vigente en el mismo objeto de estado de la pantalla", () => {
  const renderAdminReglas = { _state: { form: "f", pen: "p", lg: { resultPts: "9" } } };
  const settings = { resultPoints: 4, exactBonus: 2 };
  const make = new Function("renderAdminReglas", "lgConfigRules",
    fn("function lgFormFromSettings()") + "\n" + fn("function lgResetCardState(st)") + "\nreturn lgResetCardState;");
  const reset = make(renderAdminReglas, () => settings);
  const st = { resultPts: "7", bonusOn: false, bonusPts: "1", fix: { resultPts: "3" } };
  reset(st);
  assert.deepEqual(st, { resultPts: "4", bonusOn: true, bonusPts: "2", fix: null });
  assert.equal(renderAdminReglas._state.lg, st, "la pantalla usa el mismo estado");
  assert.equal(renderAdminReglas._state.form, "f", "no toca el estado de las demás tarjetas");
  assert.equal(renderAdminReglas._state.pen, "p");
});

test("recordatorio: «Ahora no» lo oculta en ESTA quiniela y ESTE torneo (ciclo del servidor), en este navegador; vuelve en el torneo siguiente o en otra quiniela", () => {
  const storage = fakeStorage();
  const base = { league: "4350", rounds: [R(15)], storage };
  const off = reminder({ ...base, cycle: 2, dismiss: true });
  assert.equal(off.due, true, "las condiciones siguen cumpliéndose");
  assert.equal(off.html, "", "descartado: no se pinta");
  assert.equal(off.key, "qracks_lg_reminder_dismissed_liga-amigos_c2");
  assert.equal(reminder({ ...base, cycle: 2 }).html, "", "sigue oculto al volver (mismo torneo)");
  // El ciclo cambia al cerrar Y al «Empezar un torneo nuevo» sin cerrar
  // (tournamentEpoch sólo cambia al cerrar: no sirve para esto).
  assert.notEqual(reminder({ ...base, cycle: 3 }).html, "", "torneo nuevo: vuelve");
  assert.notEqual(reminder({ ...base, cycle: 2, slug: "otra-quiniela" }).html, "", "otra quiniela: vuelve");
  assert.notEqual(reminder({ ...base, cycle: 2, planSlug: "otra-quiniela" }).html, "", "un plan en memoria de otra quiniela no cuenta");
});

test("recordatorio: sin el ciclo del torneo (plan sin leer) se muestra y «Ahora no» no guarda nada", () => {
  const storage = fakeStorage();
  const r = reminder({ league: "4350", rounds: [R(15)], storage, cycle: null, dismiss: true });
  assert.equal(r.key, null);
  assert.notEqual(r.html, "");
  assert.equal(storage.data.size, 0);
});

test("recordatorio: antes de pintar se lee el plan, sólo si el recordatorio aplica", () => {
  const prep = fn("async function prepareLiguillaReminder()");
  assert.ok(prep.includes("if(!liguillaReminderDue()) return;") && prep.includes("await loadPlan();"));
  assert.equal((html.match(/await prepareLiguillaReminder\(\);/g) || []).length, 2, "Jornada y Admin → Jornadas");
});

test("recordatorio: sin almacenamiento disponible no se rompe y se sigue mostrando", () => {
  const r = reminder({ league: "4350", rounds: [R(15)], storage: fakeStorage(true), dismiss: true });
  assert.notEqual(r.html, "");
});

test("recordatorio: «Ahora no» no toca reglas ni el servidor; el acceso desde Tus reglas sigue igual", () => {
  const wire = fn("function wireLiguillaReminder(container)");
  const later = wire.slice(wire.indexOf("[data-lg-remind-later]"));
  assert.ok(later.includes("dismissLgReminder();"));
  assert.ok(!/save|api|fetch|liguilla\s*=/.test(later.replace(/Admin → Tus reglas/, "")), "sólo recuerda el descarte en el navegador");
  assert.ok(html.includes("function reglasLiguillaCardHtml(st, unlocked, noPasswordYet)"), "la tarjeta de Tus reglas sigue");
});

test("recordatorio: tras «Ahora no» el foco pasa al siguiente elemento de la pantalla, sin mover la vista", () => {
  const wire = fn("function wireLiguillaReminder(container)");
  const later = wire.slice(wire.indexOf("[data-lg-remind-later]"));
  assert.ok(later.indexOf("const next =") < later.indexOf("line.remove()"), "se busca antes de quitar la línea");
  assert.ok(later.includes("target.focus({ preventScroll: true })"));
});
