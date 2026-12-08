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
