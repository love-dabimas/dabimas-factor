// ハートで付けた手動クロスが、空きマスのある間は出ず、埋め直すと戻ることと、
// 馬が入れ替わったマスには残らないことを確かめる（#29）。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
let saved = [];
const store = {
  readManualInbreedIndexes: () => (saved.length ? [...saved] : null),
  writeManualInbreedIndexes: (indexes) => { saved = [...indexes]; },
  removeIndexFromManualInbreedIndexes: (indexes, target) => indexes.filter((i) => i !== target),
  computeManualInbreedIndexesFromList: (list) =>
    list.map((v, i) => (v && v.selfInbreed ? i : null)).filter((i) => i !== null),
};
const window = {
  localStorage: {},
  Dabimas: {
    constants: { pedigreeIndexes: { ROWS_PER_SIDE: 16 } },
    logic: {
      factor: { factorMap: new Map() },
      pedigree: { getCellIdQue: (cell, list) => list.map((_, i) => cell + i) },
      storage: { localStorage: store },
    },
  },
};
const context = vm.createContext({ window, console });
const pedigree = window.Dabimas.logic.pedigree;
const consecutiveCells = pedigree.getCellIdQue;
vm.runInContext(fs.readFileSync("vue/logic/pedigree/pedigree-builder.js", "utf8"), context);
pedigree.getCellIdQue = consecutiveCells;
for (const name of ["selection", "combination", "pedigree-cells"]) {
  vm.runInContext(fs.readFileSync(`vue/app/methods/${name}.js`, "utf8"), context);
}
const methods = window.Dabimas.app.methods;
let counted = 0;
const app = {
  ...methods,
  $set: (target, key, value) => { target[key] = value; },
  dispInbreedFactorCounts() { counted += 1; },
  selected: Array.from({ length: 32 }, (_, i) => ({ name: "馬" + i })),
  horses: [], stallions: [], broodmares: [], category: [], reload: 0,
  factorCd: Array.from({ length: 32 }, () => ["00", "00", "00"]),
};
for (const name of ["setFactorName", "setFactorCd", "setFactorCss", "setParentLine", "judgeSetParentLine", "fillInFactorCells"]) {
  app[name] = () => "";
}
// dispInbreed が判定のたびに行う初期化。
const reset = (state) => {
  app.inbreedList = new Array(32).fill(null);
  app.dispColor = new Array(32).fill("");
  app.isInbreedButtonClicked = new Array(32).fill(state);
};
const marked = () => app.dispColor.map((c, i) => (c ? i : null)).filter((i) => i !== null);

saved = [3, 17];
reset(-1);
app.restoreManualInbreedState();
assert.deepEqual(marked(), [3, 17]);

// 空きマスがある間は出さない。集計もしない。記録は残る。
const cleared = app.selected[21];
app.selected[21] = null;
reset(0);
counted = 0;
app.restoreManualInbreedState();
app.handleInbreedButtonClick(3);
assert.deepEqual(marked(), []);
assert.ok(app.isInbreedButtonClicked.every((state) => state === 0));
assert.equal(counted, 0);
assert.deepEqual(saved, [3, 17]);

// 埋め直すと戻る。
app.selected[21] = cleared;
reset(-1);
app.restoreManualInbreedState();
assert.deepEqual(marked(), [3, 17]);

// 上の馬の選び直しで入れ替わったマス（17）の分だけ消える。
app.setPedigree(1, 0, [{ name: "新0" }, { name: "新1" }]);
assert.equal(app.selected[17].name, "新1");
assert.deepEqual(saved, [3]);
// 下の世代を選んで作り替わる「★1薄め」のマス（18 → 17）の分も消える。
saved = [3, 17, 19];
app.setPedigree(1, 2, [{ name: "新2", subName: "" }]);
assert.equal(app.selected[17].name, "★１薄め新2");
assert.deepEqual(saved, [3, 19]);
console.log("verify-manual-cross: OK");
