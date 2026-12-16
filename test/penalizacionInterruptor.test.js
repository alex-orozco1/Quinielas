// Tus reglas: el interruptor «Restar puntos por no pagar» sólo actualiza la
// tarjeta de penalización. No redibuja toda la pantalla (lo escrito sin
// guardar en las demás tarjetas se queda) y no guarda nada.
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

test("interruptor de penalización: sólo repinta su tarjeta, conserva lo escrito y no guarda nada", () => {
  const reglas = fn("async function renderAdminReglas(body, opts)");
  const start = reglas.indexOf('const penSw = document.getElementById("qz-r-pen-sw");');
  assert.ok(start >= 0, "existe el interruptor");
  const sw = reglas.slice(start, reglas.indexOf('document.getElementById("qz-r-pen-save").addEventListener("click"', start));
  assert.match(sw, /if\(pp\) st\.pen\.points = pp\.value;\s*if\(ps\) st\.pen\.start = ps\.value;/, "guarda en memoria lo escrito antes de apagar");
  assert.match(sw, /box\.innerHTML = reglasPenaltyFieldsHtml\(st\.pen\);/, "sólo vuelve a pintar los campos de penalización");
  assert.match(sw, /penSw\.setAttribute\("aria-checked", st\.pen\.enabled \? "true" : "false"\);/, "el interruptor cambia en su lugar (conserva el foco)");
  const sinRespaldo = sw.replace("if(!box){ repaint(); return; }", "");
  assert.doesNotMatch(sinRespaldo, /\brepaint\(\)/, "no redibuja toda «Tus reglas»");
  assert.doesNotMatch(sw, /setMeta|saveProtected\(|reconcilePenaltyLedger|meta\.paymentPenalty\s*=/, "mover el interruptor no guarda nada");
  assert.match(reglas, /<div id="qz-r-pen-fields" style="display:contents">\$\{reglasPenaltyFieldsHtml\(st\.pen\)\}<\/div>/, "la pantalla pinta los mismos campos");
});

test("reglasPenaltyFieldsHtml: encendida muestra lo escrito; apagada, el aviso", () => {
  const make = new Function("nextRoundNumber", fn("function esc(s)") + "\n" + fn("function reglasPenaltyFieldsHtml(pen)") + "\nreturn reglasPenaltyFieldsHtml;");
  const render = make(() => 12);
  const on = render({ enabled: true, points: "4", start: "9<" });
  assert.match(on, /id="qz-r-pen-points" value="4"/);
  assert.match(on, /id="qz-r-pen-start" value="9&lt;" placeholder="Ej\. 12"/);
  const off = render({ enabled: false, points: "4", start: "9" });
  assert.match(off, /Apagada: no se resta nada por no pagar\./);
  assert.doesNotMatch(off, /qz-r-pen-points|qz-r-pen-start/);
});

// «Guardar penalización»: al guardar o al cancelar el apagado sólo se vuelve a
// pintar la tarjeta de penalización (no toda «Tus reglas»).
test("«Guardar penalización»: guardar y cancelar el apagado sólo repintan su tarjeta; el error tampoco redibuja", () => {
  const reglas = fn("async function renderAdminReglas(body, opts)");
  const start = reglas.indexOf('document.getElementById("qz-r-pen-save").addEventListener("click"');
  const save = reglas.slice(start, reglas.indexOf("// Questions.", start));
  // Cancelar el apagado: no guarda nada y sólo repinta la tarjeta.
  const cancel = save.slice(save.indexOf("if(!ok){"), save.indexOf("next = { ...penalty, enabled: false };"));
  assert.match(cancel, /^if\(!ok\)\{ st\.pen\.enabled = true; if\(!paintPenaltyCard\(\)\) repaint\(\); return; \}/);
  // Error: el aviso, sin redibujar.
  const fail = save.slice(save.indexOf("if(!result.ok){"), save.indexOf("return;", save.indexOf("if(!result.ok){")));
  assert.match(fail, /setupFieldError\("qz-r-pen-err", humanizeError\(result\.error, result\)\);/);
  assert.doesNotMatch(fail, /repaint\(|render\(/);
  // Éxito: la tarjeta con lo que confirmó el servidor, sin redibujar toda la pantalla.
  const ok = save.slice(save.indexOf("// La tarjeta muestra lo que confirmó el servidor."));
  assert.match(ok, /st\.pen = penFormFromPenalty\(meta\.paymentPenalty \|\|/);
  assert.match(ok, /if\(!paintPenaltyCard\(\)\)\{ st\.pen = null; repaint\(\); return; \}/, "redibuja todo sólo si la tarjeta ya no está");
  assert.doesNotMatch(ok.replace("if(!paintPenaltyCard()){ st.pen = null; repaint(); return; }", ""), /\brepaint\(\)/);
  assert.match(ok, /const typingElsewhere = penFocusOutsideCard\(\);/, "no le quita el foco a quien escribe en otra tarjeta");
  assert.match(ok, /toast\(next\.enabled \? "✅ Listo, la penalización quedó guardada\." : "✅ Listo, la penalización quedó apagada\."\);/);
  // Apagar usa lo guardado AHORA (no lo de cuando se pintó la pantalla).
  assert.match(save, /const penalty = meta\.paymentPenalty \|\| \{ enabled: false, startsAtRound: null, pointsPerRound: 1 \};[\s\S]*next = \{ \.\.\.penalty, enabled: false \};/);
});

test("paintPenaltyCard: interruptor, campos, error y botón según lo guardado; sin la tarjeta devuelve false", () => {
  const reglas = fn("async function renderAdminReglas(body, opts)");
  const a = reglas.indexOf("const paintPenaltyCard = () => {");
  const src = reglas.slice(a, reglas.indexOf("};", a) + 2);
  const els = {
    "qz-r-pen-fields": { innerHTML: "" },
    "qz-r-pen-sw": { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } },
    "qz-r-pen-save": { hidden: false },
  };
  const errs = [];
  const make = new Function("document", "st", "meta", "reglasPenaltyFieldsHtml", "setupFieldError", src + "\nreturn paintPenaltyCard;");
  const doc = { getElementById: (id) => els[id] || null };
  const st = { pen: { enabled: false, points: "4", start: "9" } };
  const paint = make(doc, st, { paymentPenalty: { enabled: false } }, (pen) => (pen.enabled ? "ON " : "OFF ") + pen.points + "/" + pen.start, (id, m) => errs.push([id, m]));
  assert.equal(paint(), true);
  assert.equal(els["qz-r-pen-sw"].attrs["aria-checked"], "false");
  assert.equal(els["qz-r-pen-fields"].innerHTML, "OFF 4/9");
  assert.deepEqual(errs, [["qz-r-pen-err", ""]]);
  assert.equal(els["qz-r-pen-save"].hidden, true, "apagada y guardada apagada: sin botón");
  st.pen.enabled = true;
  paint();
  assert.equal(els["qz-r-pen-save"].hidden, false);
  assert.equal(els["qz-r-pen-fields"].innerHTML, "ON 4/9", "conserva puntos y jornada escritos");
  const none = make({ getElementById: () => null }, st, {}, () => "", () => {});
  assert.equal(none(), false);
});
