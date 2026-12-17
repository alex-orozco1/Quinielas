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
  assert.deepEqual(championsOfStandings([{ name: "Ana", pts: 0 }, { name: "Beto", pts: 0 }]).map((r) => r.name), ["Ana", "Beto"], "en cero también");
  assert.deepEqual(championsOfStandings([{ name: "Ana", pts: 4 }, { name: "Beto", pts: 1 }]).map((r) => r.name), ["Ana"]);
  assert.deepEqual(championsOfStandings([]), []);
  assert.deepEqual(championsOfStandings(null), []);
});

test("#49 · el servidor usa la misma regla (championsOf) y `champion` sólo existe con un campeón único", () => {
  const championsOf = new Function(`${fn("function championsOf(rows)", serverSrc)}; return championsOf;`)();
  assert.deepEqual(championsOf([{ name: "Beto", pts: 3 }, { name: "Carla", pts: 3 }, { name: "Ana", pts: 1 }]),
    { champion: null, champions: [{ name: "Beto", pts: 3 }, { name: "Carla", pts: 3 }] });
  assert.deepEqual(championsOf([{ name: "Ana", pts: 4 }, { name: "Beto", pts: 1 }]),
    { champion: { name: "Ana", pts: 4 }, champions: [{ name: "Ana", pts: 4 }] });
  assert.deepEqual(championsOf([]), { champion: null, champions: [] });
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
  assert.ok(past.includes("computeDenseRanks(rows)"), "en la tabla final, los empatados comparten el lugar 1");
});

test("#49 · el diálogo de cierre y el aviso nombran a todos los empatados, sin desempate", () => {
  const run = fn("async function runCloseTournament(kind)");
  assert.ok(run.includes("const champions = championsOfStandings(finalStandings);"));
  assert.ok(run.includes("son campeones compartidos. No hay desempate: así queda en el historial."));
  assert.ok(!/finalStandings\[0\]/.test(run), "nadie es campeón por ser el primero de la lista");
  const close = fn("async function finishClose(r)");
  assert.ok(close.includes("🏆 Campeones compartidos (empate con ${pointsLabel(champs[0].pts)}): ${joinNames(champs.map(c => c.name))}."));
  const { pointsLabel } = load("function pointsLabel(n)");
  assert.deepEqual([pointsLabel(1), pointsLabel(0), pointsLabel(3)], ["1 punto", "0 puntos", "3 puntos"]);
  assert.ok(close.includes("const champs = interrupted ? [] :"), "un interrumpido nunca anuncia campeón");
});

test("#49 · sin contraseña de administrador, Ajustes no ofrece cerrar ni reiniciar y dice cómo resolverlo", () => {
  const owner = fn("async function renderAdminOwner(body)");
  const card = owner.slice(owner.indexOf('${meta.ownerPasswordSet === false ? `'), owner.indexOf('<div class="eyebrow">Cerrar torneo</div>'));
  assert.ok(card.includes('id="qz-close-needs-password"'));
  assert.ok(card.includes("Acceso → Contraseña de administrador"), "dice dónde crearla");
  assert.ok(!card.includes("qz-close-tournament") && !card.includes("qz-interrupt-tournament"), "sin botones de cierre");
  assert.ok(owner.includes('document.getElementById("qz-go-owner-pw")'), "el botón lleva al campo");
  // Al guardar la contraseña nueva, vuelven los botones.
  assert.ok(owner.includes("meta.ownerPasswordSet = true;"));
  // Y el error del servidor tiene su explicación.
  assert.ok(/tournament_owner_password_missing: "Esta quiniela todavía no tiene contraseña de administrador[^"]*Admin → Ajustes → Acceso/.test(html));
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
