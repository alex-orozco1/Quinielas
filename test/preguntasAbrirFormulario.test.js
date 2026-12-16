// Tus reglas: «+ Añadir otra pregunta» abre el formulario sólo en la sección de
// preguntas extra. No redibuja toda la pantalla (lo escrito sin guardar en las
// demás tarjetas se queda), no guarda nada y el foco va al primer control.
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

test("«+ Añadir otra pregunta»: sólo cambia el botón por el formulario, lo conecta y enfoca el primer control; no guarda nada", () => {
  const reglas = fn("async function renderAdminReglas(body, opts)");
  const start = reglas.indexOf('if(newBtn) newBtn.addEventListener("click", () => {');
  assert.ok(start >= 0, "existe el botón");
  const open = reglas.slice(start, reglas.indexOf("\n    });", start));
  assert.match(open, /st\.form = \{ id: null, template: "", text: "", scope: "", points: "", closes: "" \};/, "el mismo formulario vacío de hoy");
  assert.match(open, /newBtn\.outerHTML = reglasBetFormHtml\(st\.form\);\s*wireBetForm\(\);/, "sólo la sección de preguntas, con sus controles conectados");
  assert.match(open, /\.focus\(\)/, "el foco va al primer control editable");
  assert.doesNotMatch(open.replace("if(!newBtn.isConnected){ repaint(); return; }", ""), /\brepaint\(\)/, "no redibuja toda «Tus reglas»");
  assert.doesNotMatch(open, /setMeta|saveProtected\(|fetch\(/, "abrir el formulario no guarda nada");
});

test("los controles del formulario se conectan igual al pintar la pantalla y al abrirlo", () => {
  const reglas = fn("async function renderAdminReglas(body, opts)");
  const a = reglas.indexOf("const wireBetForm = () => {");
  const b = reglas.indexOf("\n    };\n    wireBetForm();", a);
  assert.ok(a >= 0 && b > a, "wireBetForm se define y se llama al pintar");
  const wire = reglas.slice(a, b);
  for (const id of ["qz-rb-tpl", "qz-rb-closes", "qz-rb-form-retry", "qz-rb-cancel", "qz-rb-save"]) {
    assert.ok(wire.includes(`document.getElementById("${id}")`), id + " se conecta dentro de wireBetForm");
  }
  assert.ok(wire.includes("body.querySelectorAll('input[name=\"qz-rb-scope\"]')"), "y el tipo de respuesta");
  assert.equal((reglas.match(/document\.getElementById\("qz-rb-save"\)/g) || []).length, 1, "«Guardar» de la pregunta se conecta en un solo lugar");
});
