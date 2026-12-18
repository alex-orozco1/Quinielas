// campeonesCompartidos.test.js — #49: un empate en el primer lugar son
// campeones compartidos (diálogo, aviso e historial), sin desempate; y sin
// contraseña de administrador no se ofrece cerrar ni reiniciar el torneo.
// El servidor real está en torneoNuevo.integration.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const serverSrc = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
function fn(sig, src = html) {
  const s = src.indexOf(sig);
  assert.ok(s !== -1, "no está " + sig);
  let d = 0, i = src.indexOf("{", s);
  for (; i < src.length; i++) { if (src[i] === "{") d++; else if (src[i] === "}" && --d === 0) break; }
  return src.slice(s, i + 1);
}
const load = (...sigs) => new Function(`${sigs.map((x) => fn(x)).join("\n")}; return { ${sigs.map((x) => x.match(/function (\w+)/)[1]).join(", ")} };`)();

test("#49 · campeones: todos los que comparten los puntos más altos, en el orden de la tabla; nadie de abajo", () => {
  const { championsOfStandings } = load("function championsOfStandings(rows)");
  const rows = [{ name: "Beto", pts: 3 }, { name: "Carla", pts: 3 }, { name: "Ana", pts: 2 }];
  assert.deepEqual(championsOfStandings(rows).map((r) => r.name), ["Beto", "Carla"]);
  assert.deepEqual(championsOfStandings([{ name: "Ana", pts: 0 }, { name: "Beto", pts: 0 }]), [], "nadie sumó puntos: sin campeón");
  assert.deepEqual(championsOfStandings([{ name: "Ana", pts: 0 }, { name: "Beto", pts: -2 }]), [], "ni arriba con cero ni con descuentos");
  assert.deepEqual(championsOfStandings([{ name: "Ana", pts: 4 }, { name: "Beto", pts: 1 }]).map((r) => r.name), ["Ana"]);
  assert.deepEqual(championsOfStandings([]), []);
  assert.deepEqual(championsOfStandings(null), []);
});

test("#49 · el servidor usa la misma regla (championsOf) y `champion` sólo existe con un campeón único", () => {
  const championsOf = new Function(`${fn("function championsOf(rows)", serverSrc)}; return championsOf;`)();
  assert.deepEqual(championsOf([{ name: "Beto", pts: 3 }, { name: "Carla", pts: 3 }, { name: "Ana", pts: 1 }]),
    { champion: null, champions: [{ name: "Beto", pts: 3 }, { name: "Carla", pts: 3 }], noPoints: false });
  assert.deepEqual(championsOf([{ name: "Ana", pts: 4 }, { name: "Beto", pts: 1 }]),
    { champion: { name: "Ana", pts: 4 }, champions: [{ name: "Ana", pts: 4 }], noPoints: false });
  assert.deepEqual(championsOf([{ name: "Ana", pts: 0 }, { name: "Beto", pts: 0 }]), { champion: null, champions: [], noPoints: true });
  assert.deepEqual(championsOf([]), { champion: null, champions: [], noPoints: false });
});

test("#49 · historial: los torneos de antes (sólo `champion`) se muestran como quedaron; los nuevos, con todos", () => {
  const { archivedChampions, joinNames } = load("function archivedChampions(t)", "function joinNames(names)");
  assert.deepEqual(archivedChampions({ champion: { name: "Caro", pts: 9 } }), [{ name: "Caro", pts: 9 }], "un historial anterior no cambia");
  assert.deepEqual(archivedChampions({ champion: null, champions: [{ name: "A", pts: 1 }, { name: "B", pts: 1 }] }).map((c) => c.name), ["A", "B"]);
  assert.deepEqual(archivedChampions({ kind: "interrupted", champion: null }), []);
  assert.equal(joinNames(["Ana"]), "Ana");
  assert.equal(joinNames(["Ana", "Beto"]), "Ana y Beto");
  assert.equal(joinNames(["Ana", "Beto", "Caro"]), "Ana, Beto y Caro");
  const past = fn("function pastTournamentsHtml()");
  assert.ok(past.includes("const champs = archivedChampions(t);"));
  assert.ok(past.includes("🏆 Campeones compartidos: ${esc(joinNames(champs.map(c => c.name)))}"), "los nombres, escapados");
  assert.ok(past.includes("empate con ${esc(pointsLabel(champs[0].pts))}") && past.includes("· ${esc(pointsLabel(champs[0].pts))}"), "«1 punto», nunca «1 pts»");
  assert.ok(!/\} pts</.test(past), "sin «pts» abreviado junto al campeón");
  assert.ok(past.includes("<strong>Nadie sumó puntos</strong>") && past.includes("t.noPoints"), "cierre sin puntos: sin campeón");
  assert.ok(past.includes('class="qz-past-t"') && /\.qz-past-t, \.qz-past-t td\)\{ overflow-wrap:anywhere; \}/.test(html), "los nombres largos se parten");
  assert.ok(past.includes("computeDenseRanks(rows)"), "en la tabla final, los empatados comparten el lugar 1");
});

test("#49 · el diálogo de cierre y el aviso nombran a todos los empatados, sin desempate", () => {
  const run = fn("async function runCloseTournament(kind)");
  assert.ok(run.includes("const champions = championsOfStandings(finalStandings);"));
  assert.ok(run.includes("son campeones compartidos. No hay desempate: así queda en el historial."));
  assert.ok(run.includes("Nadie sumó puntos: el torneo se cierra sin campeón. La tabla final queda en el historial"));
  assert.ok(!/finalStandings\[0\]/.test(run), "nadie es campeón por ser el primero de la lista");
  const close = fn("async function finishClose(r)");
  assert.ok(close.includes("🏆 Campeones compartidos (empate con ${pointsLabel(champs[0].pts)}): ${joinNames(champs.map(c => c.name))}."));
  const { pointsLabel } = load("function pointsLabel(n)");
  assert.deepEqual([pointsLabel(1), pointsLabel(0), pointsLabel(3)], ["1 punto", "0 puntos", "3 puntos"]);
  assert.ok(close.includes("const champs = interrupted ? [] :"), "un interrumpido nunca anuncia campeón");
  assert.ok(close.includes('(!interrupted && r.noPoints ? " Nadie sumó puntos: no hay campeón." : "")'));
});

test("#49 · opción B: sin dueño verificado, Ajustes, Tus reglas y Participantes no ofrecen lo del dueño y dicen cómo resolverlo", () => {
  const { ownerUnverified } = new Function("meta", `${fn("function ownerUnverified()")}; return { ownerUnverified };`)({ ownerPasswordSet: false });
  assert.equal(ownerUnverified(), true);
  const check = (m) => new Function("meta", `${fn("function ownerUnverified()")}; return ownerUnverified();`)(m);
  assert.equal(check({ creatorId: "p1", ownerPasswordSet: false }), false, "una quiniela nueva sigue su flujo (la crea su creador)");
  assert.equal(check({ ownerPasswordSet: true }), false, "con contraseña, como siempre");
  const notice = fn("function ownerVerificationHtml(id, what)");
  assert.ok(notice.includes("Cómo resolverlo:") && notice.includes("le pide a QRACKS que verifique que es el organizador"));
  assert.ok(!/@|https?:|\+?\d[\d ]{7,}/.test(notice), "no inventa correos, ligas ni teléfonos de soporte");
  const owner = fn("async function renderAdminOwner(body)");
  const actions = owner.slice(owner.indexOf('<div class="card" id="qz-tournament-actions">'));
  assert.ok(actions.indexOf('id="qz-close-needs-password"') < actions.indexOf("Respaldo de esta quiniela"), "el aviso, arriba de todo en Acciones del torneo");
  const noButtons = actions.slice(actions.indexOf("${unverified ? `\n        <p class=\"muted\" style=\"margin:0;\">Cerrar el torneo"), actions.indexOf("` : `\n        <div class=\"eyebrow\">Cerrar torneo</div>"));
  assert.ok(noButtons.length > 0 && !noButtons.includes("qz-close-tournament") && !noButtons.includes("qz-interrupt-tournament"), "sin botones de cierre");
  assert.ok(owner.includes('ownerVerificationHtml("qz-owner-verify", "crear la contraseña de administrador'), "Acceso: el aviso en lugar de los campos");
  assert.ok(owner.includes('readonly aria-readonly="true"'), "el nombre se ve pero no se edita");
  assert.ok(owner.includes("if(!ownerUnverified()) meta.groupName ="), "y no se manda");
  assert.ok(owner.includes('ownerVerificationHtml("qz-owner-verify-locked"'), "también en la pantalla bloqueada");
  assert.ok(!html.includes("qz-go-owner-pw"), "ya no se invita a crear la contraseña con un PIN");
  const go = fn("function goToTournamentActions()");
  assert.ok(go.indexOf('document.getElementById("qz-owner-verify-locked")') !== -1 && go.indexOf('document.getElementById("qz-owner-verify-locked")') < go.indexOf('document.getElementById("qz-owner-pw")'), "«Empezar el siguiente torneo» lleva al aviso, no a una contraseña que no existe");
  assert.ok(owner.includes('if(ownerPwSet) wirePasswordToggles(ownerPwSet.closest(".card"));'), "sin campos de contraseña, el resto de Ajustes sigue conectado");
  const reglas = fn("async function renderAdminReglas(body, opts)");
  assert.ok(reglas.includes("const unlocked = (ownerUnlocked || !!ownerPasswordCache) && !unverifiedRules;"));
  const people = fn("function renderAdminParticipantes(body)");
  assert.ok(people.includes('${ownerUnverified() ? `disabled title="Hace falta el dueño verificado"` : ``}'));
  assert.ok(people.includes('data-role="resetpin" ${p.isAdmin && ownerUnverified() ? `disabled title="Hace falta el dueño verificado"` : ``}'), "tampoco se resetea el PIN de un admin");
  assert.ok(people.includes('data-role="remove" ${p.isAdmin && ownerUnverified() ? `disabled title="Hace falta el dueño verificado"` : ``}'), "ni se borra a un admin");
  assert.ok(/owner_verification_required: "Esta quiniela todavía no tiene un dueño verificado/.test(html));
});

test("#49 · servidor: sin contraseña guardada no se cierra con PIN ni sesión; sólo un admin recibe la explicación", () => {
  const finish = fn("async function finishTournament(req, res, kind)", serverSrc);
  const missing = finish.indexOf('error: "tournament_owner_password_missing"');
  const intent = finish.indexOf("isUsableIntentId(intentId)");
  assert.ok(missing !== -1 && missing < intent, "antes de cualquier otra cosa");
  assert.ok(finish.indexOf('error: "forbidden"') < missing, "a quien no es admin, lo de siempre");
  // Ya no hay camino en que un admin con PIN cierre sin la contraseña.
  const after = finish.slice(missing);
  assert.ok(after.indexOf("if (!headerIsOwnerPassword(req, slug, metaBefore))") < after.indexOf("isUsableIntentId(intentId)"));
});
