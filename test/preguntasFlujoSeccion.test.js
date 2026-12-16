// #56 · Tus reglas: crear una pregunta extra (plantilla, tipo, «Cancelar» y
// guardar) sólo vuelve a pintar la sección de preguntas extra. Lo escrito sin
// guardar en las demás tarjetas se queda. «Editar» y «Quitar» siguen como antes.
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
const reglas = fn("async function renderAdminReglas(body, opts)");
const between = (a, b) => { const i = reglas.indexOf(a); assert.ok(i >= 0, "no encontré " + a); const j = reglas.indexOf(b, i + a.length); assert.ok(j > i, "no encontré " + b); return reglas.slice(i, j); };

test("repaintExtras: sólo cambia la sección de preguntas extra, la vuelve a conectar y respeta el foco de otra tarjeta", () => {
  const r = between("const repaintExtras = (focus) => {", "\n    };");
  assert.match(r, /const sec = extrasSection\(\);/);
  assert.match(reglas, /const extrasSection = \(\) => \{ const t = document\.getElementById\("qz-r-extras-t"\); return t \? t\.closest\("section"\) : null; \};/);
  assert.match(r, /sec\.outerHTML = extrasSectionHtml\(\);/, "sólo esa sección");
  assert.match(r, /wireNewBtn\(\); wireBetEdit\(\); wireBetForm\(\); wireBetCards\(\); wireExtrasHelp\(\);/, "con sus controles y su ayuda");
  // No relee el formulario: pisaría los sugeridos que la plantilla acaba de
  // calcular (puntos o cierre vaciados). Lo escrito lo lleva al estado quien llama.
  assert.doesNotMatch(r, /\.value\b|keepTyped\(|keepExtrasDraft\(/, "pinta st.form tal cual");
  assert.match(r, /const typingElsewhere = .*!sec\.contains\(a\)/, "no le quita el foco a quien escribe en otra tarjeta");
  assert.match(r, /if\(typingElsewhere \|\| !focus\) return;/);
  assert.doesNotMatch(r.replace("if(!sec){ repaint(); return; }", ""), /\brepaint\(\)|setMeta|saveProtected\(/, "no redibuja todo ni guarda nada");
  // La pantalla pinta la sección con la misma función, DESPUÉS de conectar la
  // ayuda del resto: su «Cómo funciona» sólo lo conecta wireExtrasHelp.
  assert.match(reglas, /<div id="qz-r-extras-slot"><\/div>\s*\$\{gradeSectionHtml\(\)\}/);
  const help = reglas.indexOf("wireHelp(body, repaint);");
  const slot = reglas.indexOf("extrasSlot.outerHTML = extrasSectionHtml();");
  assert.ok(help >= 0 && slot > help, "la sección entra después de wireHelp(body, …): sin manejadores repetidos");
  assert.equal((reglas.match(/wireHelp\(/g) || []).length, 2, "la pantalla y la sección de preguntas, cada una una vez");
});

test("«Cómo funciona» de «Preguntas extra»: abrir o cerrar sólo repinta su sección", () => {
  const w = between("const wireExtrasHelp = () => {", "\n    };");
  assert.match(w, /wireHelp\(sec, \(\) => \{ keepExtrasDraft\(\); repaintExtras\(/, "lleva el borrador al estado y sólo repinta la sección");
  const k = between("const keepExtrasDraft = () => {", "\n    };");
  assert.match(k, /if\(!st\.form\) return;[\s\S]*st\.form\.text = ft\.value;[\s\S]*st\.form\.points = fp\.value;[\s\S]*st\.form\.closes = fc\.value;/, "texto, puntos y cierre escritos");
  assert.doesNotMatch(w, /wireHelp\(body|\brepaint\(\)/, "nunca toda la pantalla");
  assert.match(reglas, /const wireExtrasHelp = [\s\S]*?\n    wireExtrasHelp\(\);/, "al pintar la pantalla");
});

test("plantilla, tipo y «Cancelar»: sólo su sección, sin guardar", () => {
  const tpl = between('if(tplSel) tplSel.addEventListener("change", () => {', "\n    });");
  assert.match(tpl, /keepTyped\(\);[\s\S]*if\(!st\.form\.points\) st\.form\.points = [\s\S]*if\(!st\.form\.closes\)\{[\s\S]*repaintExtras\("qz-rb-tpl"\);/, "conserva lo escrito, rellena los sugeridos y sólo repinta la sección");
  assert.doesNotMatch(tpl, /\brepaint\(\)|setMeta/);
  const scope = between("body.querySelectorAll('input[name=\"qz-rb-scope\"]')", "\n    }));");
  assert.match(scope, /keepTyped\(\);/);
  assert.match(scope, /\n      repaintExtras\(scopeFocus\);$/, "nueva o editada: sólo la sección");
  assert.doesNotMatch(scope, /\brepaint\(\)/, "tampoco con el tipo bloqueado");
  assert.doesNotMatch(scope, /setMeta/);
  const cancel = between('if(cancelForm) cancelForm.addEventListener("click", () => {', "\n    });");
  assert.match(cancel, /const editId = st\.form && st\.form\.id;\s*st\.form = null;\s*repaintExtras\(editId \? betEditFocus\(editId\) : "qz-rb-new"\);/, "descarta sólo el borrador; el foco vuelve a «Editar» o al botón");
  assert.doesNotMatch(cancel, /\brepaint\(\)/);
  assert.doesNotMatch(cancel, /setMeta|saveProtected\(/, "cancelar no guarda nada");
});

test("guardar una pregunta nueva: al confirmar el servidor sólo se actualiza la lista; si falla, el borrador se queda con el error", () => {
  const save = between('if(saveForm) saveForm.addEventListener("click", async () => {', "\n    wireBetForm();");
  assert.match(save, /const result = await setMetaWithError\(meta, \{ betsEdited: true \}\);/, "persiste como hoy");
  assert.match(save, /if\(editingBet\) repaintBetLists\(betEditFocus\(editingBet\.id\)\); else repaintAfterNewBet\(scope\);/, "nueva o editada: sólo su sección y lo que depende de la lista");
  const fail = save.slice(save.indexOf("if(!result.ok){"), save.indexOf("st.form = null;\n      toast(editingBet"));
  assert.match(fail, /setupFieldError\("qz-rb-err"/, "el error dentro del formulario");
  assert.doesNotMatch(fail.replace(/if\(result\.reconciled && [\s\S]*?\n        \}\n/, ""), /repaint|st\.form = null/, "sin conflicto, el borrador no se toca");
  const after = between("const repaintAfterNewBet = (scope) => {", "\n    };");
  assert.match(after, /repaintExtras\("qz-rb-new"\);/);
  assert.match(after, /if\(scope === "temporada"\) repaintGradeSection\(\);/, "una del torneo aparece para calificar");
  assert.match(after, /if\(scope === "jornada"\) repaintWhenJornada\(\);/, "una de jornada muestra «Ir a Resultados»");
  const grade = between("const repaintGradeSection = () => {", "\n    };");
  assert.match(grade, /gradeSectionHtml\(\)[\s\S]*wireGrade\(\);/);
  assert.match(between("const repaintWhenJornada = () => {", "\n    };"), /when\.innerHTML = whenJornadaHtml\(\); wireGoResults\(\);/);
  assert.doesNotMatch(after, /\brepaint\(\)|setMeta/);
});

test("Editar y Quitar se conectan con la lista vigente (también tras añadir una pregunta)", () => {
  const edit = between("const wireBetEdit = () => {", "\n    wireBetEdit();");
  assert.match(edit, /const bets = meta\.customBets \|\| \[\];/);
  const cards = between("const wireBetCards = () => {", "\n    wireBetCards();");
  assert.match(cards, /const bets = meta\.customBets \|\| \[\];/);
  // Su comportamiento (#56, segunda parte): test/preguntasEditarQuitar.test.js.
});
