// クロスは血統番号だけで判定する（#28）。以前は馬名ごとの例外ルールで扱っていた
// 組み合わせが、ルール無しで正しく出ることを確かめる。
const { assert, plain, horses, board, judge, table, pedigree } = require("./verify-p2d-common.cjs");
const resolver = pedigree.buildIdentityResolver({ nodeTable: table });
const GENERATIONS = [1, 2, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5];
const sires = horses.filter((h) => h.sex === "0");
const mares = horses.filter((h) => h.sex === "1");
const halves = new Map();
function half(horse) {
  if (!halves.has(horse.id)) {
    halves.set(horse.id, horse.sex === "0"
      ? board(horse, mares[0]).slice(0, 16) : board(sires[0], horse).slice(16));
  }
  return halves.get(horse.id);
}
const has = (horse, name, generation) =>
  half(horse).some((cell, i) => cell && cell.name === name && GENERATIONS[i] < generation);
const pick = (list, n) => list.length <= n ? list
  : Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
const run = (sire, mare) => {
  const cells = board(sire, mare);
  return { cells, result: judge(cells, table, resolver) };
};

// 報告のあった配合: 父方のノーザンダンサー（4 と 30）がクロスになる。
const find = (list, name) => list.find((h) => h.name === name && !h.subName);
const { result: reported } = run(find(sires, "アイアムアカペラオー"), find(mares, "アーモンドアイ"));
assert.deepEqual(plain(reported.sameNameGroups.map((g) => g.map((n) => n.index))), [[4, 30]]);
assert.deepEqual(plain(reported.inbreedColorIndexes).sort((a, b) => a - b), [4, 30]);

// 母が全兄妹: 表に出ない母と、反対側の馬がクロスになる。
let siblings = 0;
for (const [child, childGeneration, sibling] of [
  ["ステイゴールド", 5, "サッカーボーイ"],
  ["ボイズィーボーイ", 5, "ライジングフレーム"],
  ["リアルスティール", 4, "キングマンボ"],
]) {
  for (const [s, sg, m, mg] of [[child, childGeneration, sibling, 6], [sibling, 6, child, childGeneration]]) {
    for (const sire of pick(sires.filter((h) => has(h, s, sg)), 15)) {
      for (const mare of pick(mares.filter((h) => has(h, m, mg)), 15)) {
        const { cells, result } = run(sire, mare);
        const crossed = result.crosses.some((cross) =>
          cross.occurrences.some((o) => o.index !== null && cells[o.index].name === sibling));
        assert.ok(crossed, `${sire.name} × ${mare.name}: ${sibling}`);
        siblings += 1;
      }
    }
  }
}
assert.ok(siblings > 0);
console.log(`verify-cross-by-node: OK (1 + ${siblings} boards)`);
