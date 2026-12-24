const { assert, horses, pedigree, table, plain, oldJudge, judge } = require('./verify-p2d-common.cjs');
const { board } = require('./verify-p2d-implied.cjs');
const resolver = pedigree.buildIdentityResolver({ nodeTable: table });
const sires = horses.filter(h => h.sex === '0'), dams = horses.filter(h => h.sex === '1');
let seed = 0x20260909;
const random = n => { seed = (Math.imul(seed,1664525)+1013904223) >>> 0; return seed % n; };
for (let i=0; i<1500; i++) {
  const selected = board(sires[random(sires.length)], dams[random(dams.length)]);
  // 以前の判定に例外ルールを渡さなかったときと一致する（#28 で馬名ごとの例外は廃止した）。
  const before = oldJudge(selected,[],table,resolver), after = judge(selected,table,resolver);
  for (const key of ['count','inbreedColorIndexes','dangerous','crosses','selfAncestorWarningIndexes','sameNameSpecialChecks']) {
    assert.deepEqual(plain(after[key]),plain(before[key]),'pair '+i+' '+key);
  }
  assert.deepEqual(plain(judge(selected,null,resolver)),plain(oldJudge(selected,[],null,resolver)));
}
console.log('OK: 1500 pairs, seed 0x20260909, zero differences; legacy unchanged');
