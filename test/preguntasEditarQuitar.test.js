// #56 (segunda parte) · Tus reglas: «Editar» y «Quitar» una pregunta extra sólo
// vuelven a pintar la sección de preguntas extra y lo que depende de su lista
// (calificar las del torneo, «Ir a Resultados»). Lo escrito sin guardar en las
// demás tarjetas se queda y nada de ellas se guarda. Permisos, validaciones y
// la confirmación de «Quitar» siguen igual.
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
const save = between('if(saveForm) saveForm.addEventListener("click", async () => {', "\n    wireBetForm();");
const conflict = save.slice(save.indexOf("if(result.reconciled && (result.error"), save.indexOf("setupFieldError(\"qz-rb-err\", result.error === \"bet_close_required\""));

test("repaintBetLists: la sección, calificar y «Ir a Resultados»; nunca toda la pantalla ni un guardado", () => {
  const r = between("const repaintBetLists = (focus) => {", "\n    };");
  assert.match(r, /repaintExtras\(focus\);\s*repaintGradeSection\(\);\s*repaintWhenJornada\(\);/);
  for (const name of ["const repaintBetLists", "const repaintGradeSection", "const repaintWhenJornada"]) {
    const body = between(name, "\n    };");
    assert.doesNotMatch(body, /\brepaint\(\)|setMeta|saveProtected\(/, name);
  }
  assert.match(reglas, /const betEditFocus = \(id\) => \(\) => \[\.\.\.document\.querySelectorAll\("\[data-rb-edit\]"\)\]\.find\(x => x\.dataset\.rbEdit === id\) \|\| document\.getElementById\("qz-rb-new"\);/);
});

test("«Editar» abre el formulario sólo en su sección y lo lleva a la vista", () => {
  const edit = between("const wireBetEdit = () => {", "\n    wireBetEdit();");
  assert.match(edit, /st\.form = \{ id: bet\.id,[^\n]*\};\s*\/\/[^\n]*\n\s*repaintExtras\(\);\s*showReglasForm\(\);/);
  assert.doesNotMatch(edit, /\brepaint\(\)|setMeta/, "abrir no redibuja todo ni guarda");
});

test("guardar una edición: éxito, validaciones y cierres sólo repintan la sección; un fallo deja el borrador con su error", () => {
  assert.match(save, /if\(f\.id && !editingBet\)\{ st\.form = null; repaintBetLists\("qz-rb-new"\); toast\(BET_GONE_MSG, 6000\); return; \}/, "la quitaron en otra pestaña");
  assert.match(save, /f\.scopeTouched = false;\s*repaintExtras\("qz-rb-save"\);\s*toast\(BET_TYPE_LOCKED_MSG \+ " No se guardó nada\.", 6000\);/, "tipo bloqueado: no se guarda nada");
  assert.match(save, /f\.closes = String\(editingBet\.closesAtRound\);\s*repaintExtras\("qz-rb-save"\);\s*toast\("Esta pregunta acaba de cerrar/, "cierre que acaba de pasar");
  assert.match(save, /if\(editingBet\) repaintBetLists\(betEditFocus\(editingBet\.id\)\);/, "éxito: el foco vuelve a su «Editar»");
  // Las validaciones y la confirmación de puntos siguen antes de escribir.
  const problem = save.indexOf("if(problem){ setupFieldError(\"qz-rb-err\", problem); return; }");
  const confirm = save.indexOf("await qzConfirm(`Ya marcaste");
  const write = save.indexOf("await setMetaWithError(meta, { betsEdited: true })");
  assert.ok(problem > 0 && problem < confirm && confirm < write);
  // Fuera del conflicto (que ya repinta toda la app: HOTFIX-001), el fallo
  // sólo muestra el error en el formulario, sin tocar el borrador.
  const fail = save.slice(save.indexOf("if(!result.ok){"), save.indexOf("st.form = null;\n      toast(editingBet"));
  assert.match(fail, /setupFieldError\("qz-rb-err"/);
  assert.doesNotMatch(fail.replace(conflict, ""), /repaint|st\.form = null/);
  // Fuera del conflicto, ningún camino del guardado redibuja toda la pantalla.
  assert.doesNotMatch(save.replace(conflict, ""), /\brepaint\(\)/);
});

test("«Quitar»: misma confirmación y comprobaciones; al confirmar el servidor sólo se repinta la lista", () => {
  const cards = between("const wireBetCards = () => {", "\n    wireBetCards();");
  const del = cards.slice(cards.indexOf('body.querySelectorAll("[data-rb-del]")'));
  assert.equal((del.match(/if\(betAnswersUnknown\(bet\)\)\{ toast\(BET_ANSWERS_UNKNOWN_MSG, 6000\); return; \}/g) || []).length, 2, "antes de preguntar y antes de escribir");
  assert.match(del, /await qzConfirm\(answers \|\| hits[\s\S]*title: "¿Quitar esta pregunta\?"[\s\S]*if\(!ok\) return;/, "la confirmación sigue");
  assert.match(del, /if\(!result\.reconciled\)\{ meta\.customBets = betsBefore; meta\.participants = participantsSnapshot; meta\.rounds = roundsSnapshot; \}\s*toast\(humanizeError\(result\.error, result\)\);\s*return;/, "si falla, nada cambia en pantalla");
  assert.match(del, /toast\("✅ Listo, la pregunta se quitó\."\);\s*keepOpenForm\(\);[\s\S]*?repaintBetLists\(\(\) => document\.getElementById\("qz-rb-new"\) \|\| document\.querySelector\("\[data-rb-edit\]"\) \|\| document\.getElementById\("qz-rb-text"\)\);/, "éxito: sólo la lista, con el foco en un lugar que existe");
  assert.match(del, /const keepOpenForm = \(\) => \{\s*keepExtrasDraft\(\);\s*if\(st\.form && st\.form\.id && !meta\.customBets\.some\(x => x\.id === st\.form\.id\)\) st\.form = null;/, "un formulario abierto conserva lo escrito; el de la que se quitó se cierra");
  assert.doesNotMatch(del, /\brepaint\(\)/);
});
