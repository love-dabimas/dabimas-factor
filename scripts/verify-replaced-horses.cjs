// 手入力の馬が R2・全書の馬に置き換わった後も、以前の番号で保存した
// エディット種牡馬・お気に入り・メモが今の馬に付くことを確かめる。
const assert = require("node:assert/strict");
const stored = { dabimasHorseMemos: JSON.stringify({ "n:p-s900001": "メモ" }) };
const saved = new Set(["s900001"]);
global.window = {
  localStorage: { getItem: (k) => stored[k] || null, setItem: (k, v) => { stored[k] = v; } },
  Dabimas: {
    app: { methods: {} },
    logic: { factor: { factorMap: new Map() } },
    repositories: {
      favorites: {
        getAll: async () => [...saved].map((id) => ({ id })),
        add: async (id) => saved.add(id),
        remove: async (id) => saved.delete(id),
      },
      appMeta: { get: async () => false, set: async () => {} },
    },
  },
};
global.Vue = window.Vue = {
  observable: (v) => v,
  set: (o, k, v) => { o[k] = v; },
  delete: (o, k) => { delete o[k]; },
};
require("../vue/logic/musume-link.js");
require("../vue/logic/horses/horse-search.js");
require("../vue/logic/horses/horse-memo.js");
require("../vue/logic/favorites.js");
require("../vue/app/methods/horse-loading.js");
const { methods } = window.Dabimas.app;
const { favorites } = window.Dabimas;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {
  const horse = methods.normalizeHorseSummary({
    id: "sg777", nodeId: "p-77", name: "テスト", subName: "巌燕", sex: "0",
    replaces: { id: "s900001", nodeId: "p-s900001" },
  });
  const context = {
    ...methods, savedHorseSummaries: [], horsesBase: [horse], stallionsBase: [horse],
    editStallions: [{ id: "es_1", baseHorseId: "s900001", factorName: "自作", factors: [] }],
  };
  await favorites.load();
  assert.ok(favorites.has("s900001"));
  context.adoptReplacedHorses();
  await tick();
  assert.deepEqual([favorites.has("sg777"), favorites.has("s900001"), [...saved]], [true, false, ["sg777"]]);
  assert.deepEqual(JSON.parse(stored.dabimasHorseMemos), { "n:p-77": "メモ" });
  assert.equal(context.editStallions[0].baseHorseId, "sg777");
  assert.deepEqual(context.insertEditStallions([horse]).map((h) => h.id), ["sg777", "es_1"]);
  // 以前の ID で保存された配合の馬は、馬名と因名で今の馬に当たる。
  assert.equal(context.findSummaryHorse({ id: "s900001", nodeId: "p-s900001", name: "テスト", subName: "巌燕", sex: "0" }).id, "sg777");
  // 一覧が先に届き、お気に入りが後から読めた場合も付け替わる。
  saved.clear(); saved.add("s900001");
  await favorites.load(); await tick();
  assert.deepEqual([...saved], ["sg777"]);
  // 置き換わっていない手入力の馬も、お気に入りに入れられる。
  await favorites.toggle("s900002");
  assert.ok(favorites.has("s900002"));
  // 番号がまだ無い先出しの馬は、同じ名前の中で一番上に出る。
  const sorted = { refreshCandidateLists() {}, adoptReplacedHorses() {}, identityResolverVersion: 0 };
  methods.buildHorseLists.call(sorted, [
    { id: "a", name: "A", sex: "0", releaseOrder: 100 }, { id: "x", name: "A", sex: "0" },
    { id: "b", name: "A", sex: "0", releaseOrder: 200 }, { id: "new", name: "A", sex: "0", releaseDate: "2027-01-01" },
  ]);
  assert.deepEqual(sorted.horsesBase.map((h) => h.id), ["new", "b", "a", "x"]);
  // リリース日は公開までだけ出し、馬名には混ぜない。
  const { getReleaseLabel, getHorseNameText } = window.Dabimas.logic.horses;
  const upcoming = { name: "テスト", subName: "巌燕", releaseDate: "2027-01-01" };
  assert.equal(getReleaseLabel(upcoming, Date.parse("2026-12-31T23:59:59+09:00")), "(1/1)");
  assert.equal(getReleaseLabel(upcoming, Date.parse("2027-01-01T00:00:00+09:00")), "");
  assert.equal(getReleaseLabel({ name: "テスト" }), "");
  assert.equal(getHorseNameText(upcoming), "テスト巌燕");
  console.log("verify-replaced-horses: OK");
})().catch((error) => { console.error(error); process.exit(1); });
