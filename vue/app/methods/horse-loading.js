/**
 * このファイルの役割:
 * - JSON分割ロード（summary + detail chunk）に関わるメソッド一式。
 *   summary（軽量な一覧用データ）の正規化・候補リスト構築、選択時の
 *   detail chunk 取得・水和（hydrate）、自家製馬（IndexedDB）の読み込み、
 *   選択状態の localStorage への永続化（persistSelectedToStorage）まで。
 *
 * このファイルに置かない処理:
 * - 血統計算、インブリード判定。
 * - 配合保存ダイアログ・手動クロス永続化（vue/app/methods/combination.js の仕事）。
 *
 * 分けている理由:
 * - index.html の new Vue({...}) に全部書くと変更箇所が広がるため、
 *   馬データのロード・永続化まわりだけをまとめて見えるようにする
 *   （docs/index-split-completion-plan.md Phase 4-3）。
 */
(function (window, Vue) {
  window.Dabimas = window.Dabimas || {};
  window.Dabimas.app = window.Dabimas.app || {};
  window.Dabimas.app.methods = window.Dabimas.app.methods || {};

  // 新しさの目安。ゲーム内 ID は追加された順に増えるので、大きいほど新しい。
  // summary 由来は releaseOrder、full JSON の退避経路は gameId を読む。
  function releaseOrderOf(horse) {
    const value = horse.releaseOrder != null ? horse.releaseOrder : Number(horse.gameId);
    if (Number.isFinite(value) && value > 0) return value;
    // R2 に載る前に先に出した馬。ゲーム内 ID はまだ無いが、どの仲間よりも新しい。
    return horse.releaseDate ? Number.MAX_SAFE_INTEGER : null;
  }

  // 一覧はよみ順に並んでいる。その並びは崩さず、同じ名前の馬だけを
  // 新しい順に並べ替える（馬を選ぶ画面で新馬が名前の仲間の先頭に出る）。
  // 日次で足した馬が末尾に離れて置かれていても、最初に出てくる仲間の位置へ寄せる。
  // 新しさが分からない馬は、仲間の後ろへ元の順のまま置く。
  function orderSameNameByNewest(list) {
    const groupOf = new Map();
    const keyed = list.map((horse, index) => {
      const key = horse.sex + "|" + horse.name;
      if (!groupOf.has(key)) groupOf.set(key, index);
      return { horse, index, group: groupOf.get(key), order: releaseOrderOf(horse) };
    });
    keyed.sort((a, b) => {
      if (a.group !== b.group) return a.group - b.group;
      if (a.order !== null && b.order !== null && a.order !== b.order) return b.order - a.order;
      if (a.order === null && b.order !== null) return 1;
      if (a.order !== null && b.order === null) return -1;
      return a.index - b.index;
    });
    return keyed.map((item) => item.horse);
  }

  // 選択状態の復元用 extras は、同じマスター馬が候補へ二重に入らないようにする。
  // 現行データは id を優先し、id がない旧 snapshot は表示内容で照合する。
  function mergeHorseCandidateExtras(baseCandidates, extraCandidates) {
    const merged = Array.isArray(baseCandidates) ? [...baseCandidates] : [];
    const seenIds = new Set();
    const seenLegacyKeys = new Set();

    const getId = (horse) => {
      if (!horse || typeof horse !== "object") {
        return "";
      }
      return horse.id === undefined || horse.id === null
        ? ""
        : String(horse.id);
    };
    const getLegacyKey = (horse) => {
      if (!horse || typeof horse !== "object" || !horse.name) {
        return "";
      }
      const factors = Array.isArray(horse.factors)
        ? horse.factors.map((factor) => String(factor || ""))
        : [];
      return [
        String(horse.name || ""),
        String(horse.subName || ""),
        JSON.stringify(factors),
      ].join("|");
    };
    const remember = (horse) => {
      const id = getId(horse);
      const legacyKey = getLegacyKey(horse);
      if (id) {
        seenIds.add(id);
      }
      if (legacyKey) {
        seenLegacyKeys.add(legacyKey);
      }
    };

    merged.forEach(remember);
    (Array.isArray(extraCandidates) ? extraCandidates : []).forEach((horse) => {
      const id = getId(horse);
      const legacyKey = getLegacyKey(horse);
      const isDuplicate = id
        ? seenIds.has(id)
        : legacyKey && seenLegacyKeys.has(legacyKey);
      if (isDuplicate) {
        return;
      }
      merged.push(horse);
      remember(horse);
    });

    return merged;
  }

  Object.assign(window.Dabimas.app.methods, {
        // ===== JSON 分割ロード（summary + detail chunk）=====
        // summary 1 件を候補リスト用の馬オブジェクトへ整える（descendants は持たない）。
        normalizeHorseSummary(horse) {
          return {
            id: horse.id,
            nodeId: typeof horse.nodeId === "string" ? horse.nodeId : null,
            pedigreeId:
              typeof horse.pedigreeId === "string" ? horse.pedigreeId : null,
            // 並べ替えだけに使う。gameId という名前で持つとダビ娘との
            // ゲーム内 ID 照合（musume-host.js）が動き出すので、別の名前にする。
            releaseOrder: Number(horse.gameId) || null,
            detailChunk:
              typeof horse.detailChunk === "number" ? horse.detailChunk : 0,
            name: horse.name || "",
            ruby: horse.ruby || "",
            subName: horse.subName || "",
            nature: horse.nature || "",
            sex: horse.sex,
            rare: typeof horse.rare === "number" ? horse.rare : null,
            abilityType:
              typeof horse.abilityType === "string" ? horse.abilityType : null,
            categoryIcon:
              typeof horse.categoryIcon === "string" ? horse.categoryIcon : null,
            parentLine: horse.parentLine || "",
            parentLineId:
              typeof horse.parentLineId === "number" ? horse.parentLineId : null,
            son: horse.son || "",
            sonId: typeof horse.sonId === "number" ? horse.sonId : null,
            factors: Array.isArray(horse.factors) ? horse.factors : ["", "", ""],
            source: "base",
            // 手入力で先に出していた馬が、R2・全書の馬に置き換わったときの以前の番号。
            replaces: horse.replaces || null,
            releaseDate: horse.releaseDate || null,
          };
        },
        // 以前の番号で保存されたエディット種牡馬・お気に入り・メモを、置き換わった
        // 後の馬へ付け替える。馬の一覧とエディット種牡馬のどちらが先に届いてもよい。
        adoptReplacedHorses() {
          const replaced = (this.horsesBase || []).filter((horse) => horse.replaces);
          if (!replaced.length) return;
          const newIds = new Map(replaced.map((horse) => [horse.replaces.id, horse.id]));
          if ((this.editStallions || []).some((record) => newIds.has(record.baseHorseId))) {
            this.editStallions = this.editStallions.map((record) =>
              newIds.has(record.baseHorseId)
                ? { ...record, baseHorseId: newIds.get(record.baseHorseId) }
                : record
            );
          }
          if (window.Dabimas.favorites) window.Dabimas.favorites.adoptIds(newIds);
          const horseMemo = window.Dabimas.logic.horses && window.Dabimas.logic.horses.horseMemo;
          if (horseMemo) {
            horseMemo.adoptNodes(
              new Map(replaced.map((horse) => [horse.replaces.nodeId, horse.nodeId]))
            );
          }
        },
        // 馬リスト（horsesBase / horses / stallions / broodmares 等）を作る共通処理。
        buildHorseLists(horsesList) {
          horsesList = orderSameNameByNewest(horsesList);
          horsesList.forEach((horse) => Object.freeze(horse));
          this.horsesBase = Object.freeze(horsesList);
          const selectableHorses = this.horsesBase.filter(
            (horse) => horse.sex === "0" || horse.sex === "1"
          );
          this.stallionsBase = Object.freeze(
            selectableHorses.filter((horse) => horse.sex === "0")
          );
          this.broodmaresBase = Object.freeze(
            selectableHorses.filter((horse) => horse.sex === "1")
          );
          this.adoptReplacedHorses();
          this.refreshCandidateLists();
          // horsesBase はリアクティブでないので、identityResolver を作り直させる。
          this.identityResolverVersion += 1;
        },
        createSavedHorseSummary(record) {
          return {
            id: record.id,
            customHorseId: record.id,
            identityRef: record.identityRef ?? { kind: "custom", id: record.id },
            pedigreeSchemaVersion: record.pedigreeSchemaVersion ?? null,
            source: "custom",
            name: record.name,
            ruby: "",
            subName: "",
            nature: "",
            sex: record.sex,
            parentLine: record.parentLine || "",
            son: record.son || "",
            // 保存時に本人へ付与した因子を候補・配合表へ反映する
            // （エディット種牡馬の createEditStallionSummary と同じ扱い）。
            // hydrateHorseWithDetail は {...horse, descendants} で top-level を
            // 引き継ぐため、ここで factors を持たせればセル0にも表示される。
            factors: [0, 1, 2].map(
              (index) => String((record.factors || [])[index] || "")
            ),
            factorLocked: true,
            nodeId: null,
            pedigreeId: null,
            // 配合の保存の画面で付けたメモ。馬を選ぶ画面の一覧で名前の下に出す。
            memo: record.memo || "",
          };
        },
        createEditStallionSummary(record, baseHorse) {
          return Object.freeze({
            id: record.id,
            source: "edit",
            baseHorseId: record.baseHorseId,
            identityRef: { kind: "edit", id: record.id, baseHorseId: record.baseHorseId },
            detailChunk: baseHorse.detailChunk,
            name: baseHorse.name,
            ruby: baseHorse.ruby,
            subName: record.factorName,
            nature: baseHorse.nature,
            sex: "0",
            rare: baseHorse.rare,
            abilityType: baseHorse.abilityType,
            categoryIcon: baseHorse.categoryIcon,
            parentLine: baseHorse.parentLine,
            parentLineId: baseHorse.parentLineId,
            son: baseHorse.son,
            sonId: baseHorse.sonId,
            factors: [0, 1, 2].map(
              (index) => String((record.factors || [])[index] || "")
            ),
            nodeId: null,
            pedigreeId: null,
          });
        },
        insertEditStallions(baseList, records = this.editStallions) {
          const bases = Array.isArray(baseList) ? baseList : [];
          const baseById = new Map(bases.map((horse) => [horse.id, horse]));
          const editsByBaseId = new Map();

          (Array.isArray(records) ? records : [])
            .slice()
            .sort((a, b) => {
              const createdOrder = String(a.createdAt || "").localeCompare(
                String(b.createdAt || "")
              );
              return createdOrder || String(a.id || "").localeCompare(String(b.id || ""));
            })
            .forEach((record) => {
              const baseHorse = baseById.get(record.baseHorseId);
              if (!baseHorse) {
                console.warn(
                  "edit stallion base horse not found",
                  record.id,
                  record.baseHorseId
                );
                return;
              }
              const summaries = editsByBaseId.get(record.baseHorseId) || [];
              summaries.push(this.createEditStallionSummary(record, baseHorse));
              editsByBaseId.set(record.baseHorseId, summaries);
            });

          return bases.reduce((result, baseHorse) => {
            result.push(baseHorse);
            const edits = editsByBaseId.get(baseHorse.id);
            if (edits) {
              result.push(...edits);
            }
            return result;
          }, []);
        },
        refreshCandidateLists(horseExtras = [], broodmareExtras = []) {
          const savedAll = Array.isArray(this.savedHorseSummaries)
            ? this.savedHorseSummaries
            : [];
          const savedStallions = savedAll.filter((horse) => horse.sex === "0");
          const savedBroodmares = savedAll.filter((horse) => horse.sex === "1");
          const horsesWithEdits = this.insertEditStallions(this.horsesBase);
          const stallionsWithEdits = this.insertEditStallions(this.stallionsBase);
          this.horses = mergeHorseCandidateExtras(
            [...savedAll, ...horsesWithEdits],
            horseExtras
          );
          this.stallions = mergeHorseCandidateExtras(
            [...savedStallions, ...stallionsWithEdits],
            horseExtras
          );
          this.broodmares = mergeHorseCandidateExtras(
            [...savedBroodmares, ...this.broodmaresBase],
            broodmareExtras
          );
          this.horseDataLists = [this.horses, this.stallions, this.broodmares];
        },
        refreshCandidateListsFromSelection() {
          const selectedHorses = this.selected.filter((horse) => horse);
          const selectedBroodmare = this.selected[16] ? [this.selected[16]] : [];
          this.refreshCandidateLists(selectedHorses, selectedBroodmare);
        },
        // 選ぶ画面に出す自家製馬の一覧。保存の画面にカード（配合）がある馬だけにする。
        // 配合を復元すると、その配合に同梱した自家製馬の写しが customHorses へ書き戻される
        // （消した馬も戻る）。写しは血統表を正しく出すために detail としては持つが、
        // カードが無いと削除もメモもできないので、選ぶ画面には出さない。
        loadSavedHorseSummaries() {
          return Promise.all([
            this.loadCustomHorseDetails(),
            this.loadSavedConfigHorseIds(),
          ])
            .then(([records, configHorseIds]) => {
              const savedRecords = (records || [])
                .filter(
                  (record) =>
                    record &&
                    (record.kind === "stallion" || record.kind === "broodmare") &&
                    (!configHorseIds || configHorseIds.has(record.id))
                )
                .sort((a, b) =>
                  String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
                );
              savedRecords.forEach((record) => {
                this.$set(this.customHorseDetails, record.id, record);
              });
              this.savedHorseSummaries = savedRecords.map((record) =>
                this.createSavedHorseSummary(record)
              );
              return this.savedHorseSummaries;
            })
            .catch((error) => {
              console.warn("saved horse summary load failed", error);
              this.savedHorseSummaries = [];
              return [];
            });
        },
        loadEditStallions() {
          const repository = window.Dabimas.repositories.editStallions;
          return repository
            .loadAll()
            .then((records) => {
              this.editStallions = records || [];
              this.adoptReplacedHorses();
              return this.editStallions;
            })
            .catch((error) => {
              console.warn("edit stallion load failed", error);
              this.editStallions = [];
              return [];
            });
        },
        saveEditStallion(record) {
          const repository = window.Dabimas.repositories.editStallions;
          return repository.save(record).then((saved) => {
            this.editStallions = [
              ...this.editStallions.filter((item) => item.id !== saved.id),
              saved,
            ].sort((a, b) => {
              const createdOrder = String(a.createdAt || "").localeCompare(
                String(b.createdAt || "")
              );
              return createdOrder || String(a.id || "").localeCompare(String(b.id || ""));
            });
            this.refreshCandidateListsFromSelection();
            return saved;
          });
        },
        removeEditStallion(id) {
          const repository = window.Dabimas.repositories.editStallions;
          return repository.remove(id).then(() => {
            this.editStallions = this.editStallions.filter(
              (record) => record.id !== id
            );
            this.refreshCandidateListsFromSelection();
          });
        },
        handleSavedHorseCreated(record) {
          if (!record || !record.id || !record.kind) {
            return;
          }
          this.$set(this.customHorseDetails, record.id, record);
          const summary = this.createSavedHorseSummary(record);
          this.savedHorseSummaries = [
            summary,
            ...this.savedHorseSummaries.filter((horse) => horse.id !== record.id),
          ];
          this.refreshCandidateListsFromSelection();
        },
        // ===== 馬のメモ（vue/logic/horses/horse-memo.js）=====
        // 馬のメモ。自家製馬は配合の保存の画面のメモ、公式の馬はこの端末に持つメモ。
        getHorseMemo(horse) {
          return window.Dabimas.logic.horses.horseMemo.getMemo(
            horse,
            this.savedHorseSummaries
          );
        },
        // メモの対象になる馬か（★N薄めの仮の馬・ワタシノヒンバ・空のマスは対象外）。
        canWriteHorseMemo(horse) {
          return !!window.Dabimas.logic.horses.horseMemo.memoTargetOf(horse);
        },
        // メモを書くダイアログを開く。血統表のマスの吹き出しと、選ぶ画面の行から呼ばれる。
        openHorseMemoEditor(horse) {
          const target = window.Dabimas.logic.horses.horseMemo.memoTargetOf(horse);
          if (!target) {
            return;
          }
          let name = window.Dabimas.logic.horses.getHorseNameText(horse);
          if (target.kind === "custom") {
            const summary = this.savedHorseSummaries.find((item) => item.id === target.id);
            if (summary) {
              name = window.Dabimas.logic.horses.getHorseNameText(summary);
            }
          } else if (horse.placeholderMareRef) {
            // 牝馬を選んだマスは「父(牝馬名)」と出ているので、牝馬名だけにする。
            const match = /^\((.*)\)$/.exec(horse.subName || "");
            if (match) {
              name = match[1];
            }
          }
          this.horseMemoEditor = {
            show: true,
            target: target,
            cellIndex: null,
            name: name,
            text: this.getHorseMemo(horse),
            reference: "",
            saving: false,
          };
        },
        // 血統表のマスの吹き出しの「書く」。このマスだけのメモ（子系統・メモモードの欄と
        // 同じ inputed）を書く（#21）。馬のメモは参考として下に出す。
        openCellMemoEditor(index, name) {
          const horse = this.selected[index];
          if (!horse) {
            return;
          }
          const own = typeof this.inputed[index] === "string" ? this.inputed[index].trim() : "";
          const horseMemo = this.canWriteHorseMemo(horse) ? this.getHorseMemo(horse) : "";
          this.horseMemoEditor = {
            show: true,
            target: null,
            cellIndex: index,
            name: name || window.Dabimas.logic.horses.getHorseNameText(horse),
            text: own,
            reference: horseMemo,
            saving: false,
          };
        },
        // メモを保存する。自家製馬は配合の記録（configs）と自家製馬（customHorses）の両方、
        // 公式の馬はこの端末の localStorage に書く。空ならメモを消す。
        async saveHorseMemo(memo) {
          const editor = this.horseMemoEditor;
          const target = editor.target;
          if (editor.cellIndex !== null && editor.cellIndex !== undefined) {
            // マスのメモはメモモードの 1 行の欄にも出るので、改行は空白にする。
            this.memoChange(editor.cellIndex, (memo || "").replace(/\s*\n\s*/g, " ").trim());
            editor.show = false;
            return;
          }
          if (!target || editor.saving) {
            return;
          }
          editor.saving = true;
          try {
            if (target.kind === "master") {
              window.Dabimas.logic.horses.horseMemo.setMasterMemo(target.key, memo);
            } else {
              const storage = window.Dabimas.logic.storage.combinationStorage;
              const db = await this.ensureCustomHorseDb();
              const configs = await storage.loadConfigs(db);
              const config = (configs || []).find(
                (item) => item && item.customHorseId === target.id
              );
              if (config) {
                await storage.updateConfigMemo(db, config.id, memo);
              }
              await storage.updateCustomHorseMemo(db, target.id, memo);
              this.handleSavedHorseMemoUpdated({ customHorseId: target.id, memo: memo });
            }
            editor.show = false;
          } catch (error) {
            console.error("horse memo save failed", error);
            this.horseDetailError = { show: true, message: "メモを保存できませんでした。" };
          } finally {
            editor.saving = false;
          }
        },
        // 選ぶ画面の候補の 5 代血統表を開く（スマホは行の長押し、PC は行の血統表ボタン）。
        // 馬は選ばない。血統は detail（descendants 15 件）から本体と同じ展開で組む。
        async openHorsePedigreePreview(horse) {
          if (!horse) {
            return;
          }
          try {
            let detail = horse;
            if (!(Array.isArray(horse.descendants) && horse.descendants.length === 15)) {
              detail = await this.ensureHorseDetail(horse);
            }
            if (!detail || !Array.isArray(detail.descendants) || detail.descendants.length !== 15) {
              throw new Error("horse detail not available");
            }
            const board = window.Dabimas.logic.plan.expandHorseBoard(detail, this.brosData);
            const memo = this.getHorseMemo(horse);
            this.horsePedigreePreview = {
              show: true,
              title: window.Dabimas.logic.horses.getHorseNameText(horse),
              note: memo ? "メモ：" + memo : "",
              sections: [{ side: horse.sex === "1" ? "broodmare" : "stallion", board: board }],
            };
          } catch (error) {
            console.error("horse pedigree preview failed", error);
            this.horseDetailError = { show: true, message: "血統表を読み込めませんでした。" };
          }
        },
        // 配合の保存の画面でメモを書き換えたとき。一覧の要約と detail の両方に写す。
        handleSavedHorseMemoUpdated(payload) {
          const id = payload && payload.customHorseId;
          if (!id) {
            return;
          }
          const memo = payload.memo || "";
          this.savedHorseSummaries = this.savedHorseSummaries.map((horse) =>
            horse.id === id ? { ...horse, memo: memo } : horse
          );
          if (this.customHorseDetails[id]) {
            this.$set(this.customHorseDetails, id, { ...this.customHorseDetails[id], memo: memo });
          }
          this.refreshCandidateListsFromSelection();
        },
        handleSavedHorseRemoved(customHorseId) {
          this.savedHorseSummaries = this.savedHorseSummaries.filter(
            (horse) => horse.id !== customHorseId
          );
          this.$delete(this.customHorseDetails, customHorseId);
          this.refreshCandidateListsFromSelection();
        },
        // detail chunk を取得して Map<id, detail> を返す。Promise / 結果を cache する。
        fetchHorseDetailChunk(chunkIndex) {
          const idx = Number(chunkIndex);
          if (!Number.isInteger(idx) || idx < 0) {
            return Promise.reject(
              new Error("Invalid detail chunk index: " + chunkIndex)
            );
          }
          if (this.horseDetailChunks[idx]) {
            return Promise.resolve(this.horseDetailChunks[idx]);
          }
          if (this.horseDetailChunkPromises[idx]) {
            return this.horseDetailChunkPromises[idx];
          }
          const padded = ("000" + idx).slice(-3);
          const url = `./json/dabimasFactor-details/dabimasFactor.details.${padded}.json`;
          const promise = fetch(url)
            .then((response) => {
              if (!response.ok) {
                throw new Error("detail chunk fetch failed: " + response.status);
              }
              return response.json();
            })
            .then((json) => {
              const map = new Map();
              (json.horseDetails || []).forEach((detail) => {
                map.set(detail.id, detail);
              });
              this.$set(this.horseDetailChunks, idx, map);
              return map;
            })
            .catch((error) => {
              // 失敗した promise は握り続けない（再試行可能にする）
              this.$delete(this.horseDetailChunkPromises, idx);
              throw error;
            });
          this.$set(this.horseDetailChunkPromises, idx, promise);
          return promise;
        },
        // freeze 済み summary を mutate せず、descendants を載せた新オブジェクトを返す（指摘 G）。
        hydrateHorseWithDetail(horse, descendants, mares = null, detail = {}) {
          return {
            ...horse,
            descendants,
            mares: Array.isArray(mares) ? mares : null,
            fatherRef: detail.fatherRef ?? null,
            motherRef: detail.motherRef ?? null,
            mareRefs: Array.isArray(detail.mareRefs) ? detail.mareRefs : null,
          };
        },
        // 保存済み配合の descendants[0] にバッジ用フィールド（天性・非凡・因名祭）を補う。
        // vue/logic/horses/saved-horse-builder.js がこれらを保存するようになる前の
        // レコードは name / subName / parentLine / factors しか持っておらず、
        // 保存前は1行目に出ていたバッジが2行目へ降りた途端に消えてしまう。
        //
        // 対象を先頭の1件に限るのは、保存時に写せるのもここだけだから。
        // descendants[0] は「保存する前に1行目にいた馬」＝ユーザーが自分で選んだ馬で、
        // それより深い祖先は元々どの経路でもバッジを持たない（DB馬を直接選んだときの
        // 祖先セルと同じ）。全件を補完すると、同じ血統表でも「直接選んだとき」と
        // 「保存した配合から復元したとき」でバッジの数が変わってしまう。
        //
        // 名前＋馬名補足が summary 内で一意に決まるときだけ補完する
        // （同名馬が複数いるときに別の馬の天性を貼ってしまわないように）。
        restoreDescendantBadgeFields(descendants) {
          if (!Array.isArray(descendants) || !Array.isArray(this.horsesBase)) {
            return descendants;
          }
          const head = descendants[0];
          if (!head || head.nature !== undefined) {
            // 新しい形式（保存時に写してある）はそのまま使う。
            return descendants;
          }
          const name = head.name || "";
          const subName = head.subName || "";
          const matches = this.horsesBase.filter(
            (candidate) =>
              candidate.name === name && (candidate.subName || "") === subName
          );
          if (matches.length !== 1) {
            return descendants;
          }
          const base = matches[0];
          const restored = descendants.slice();
          restored[0] = {
            ...head,
            sex: base.sex,
            nature: base.nature || "",
            rare: base.rare,
            abilityType: base.abilityType,
            categoryIcon: base.categoryIcon,
          };
          return restored;
        },
        // 名前等から summary 側の馬を探す（旧データ・id 欠落時のフォールバック / 指摘 G）。
        findSummaryHorse(horse) {
          if (!horse || !Array.isArray(this.horsesBase)) {
            return null;
          }
          if (horse.id) {
            const byId = this.horsesBase.find((h) => h.id === horse.id);
            if (byId) {
              return byId;
            }
          }
          // 牝馬を置いたセルの父は subName が "(牝馬名)" に差し替わるので、
          // 名前＋馬名補足では引けない。nodeId は個体を一意に指すので先に見る。
          if (typeof horse.nodeId === "string" && horse.nodeId) {
            const byNodeId = this.horsesBase.find(
              (h) => h.nodeId === horse.nodeId
            );
            if (byNodeId) {
              return byNodeId;
            }
          }
          const name = horse.name || "";
          const subName = horse.subName || "";
          const sex = horse.sex;
          const matches = this.horsesBase.filter(
            (h) =>
              h.name === name && (h.subName || "") === subName && h.sex === sex
          );
          if (matches.length <= 1) {
            return matches[0] || null;
          }
          const factorsKey = JSON.stringify(horse.factors || []);
          const refined = matches.filter(
            (h) => JSON.stringify(h.factors || []) === factorsKey
          );
          return refined.length === 1 ? refined[0] : matches[0];
        },
        // 選択時に detail（descendants 15 件）を確定させる。state を壊さない純粋関数。
        ensureHorseDetail(horse) {
          if (!horse) {
            return Promise.resolve(horse);
          }
          // 1) 旧 snapshot 互換: 既に descendants を持つならそのまま使う（指摘 E）
          if (Array.isArray(horse.descendants) && horse.descendants.length === 15) {
            return Promise.resolve(horse);
          }
          // 1.5) エディット種牡馬: ベース馬の static detail を参照する。
          if (horse.source === "edit" && horse.baseHorseId) {
            const findBaseHorse = () => {
              const matched = this.findSummaryHorse({
                id: horse.baseHorseId,
                name: horse.name,
                subName: horse.subName,
                sex: "0",
              });
              if (matched) {
                return matched;
              }
              return (this.horsesBase || []).find(
                (candidate) => candidate.name === horse.name && candidate.sex === "0"
              );
            };
            let chunkIndex = horse.detailChunk;
            let lookupId = horse.baseHorseId;
            if (chunkIndex === undefined || chunkIndex === null || !lookupId) {
              const matched = findBaseHorse();
              if (!matched) {
                return Promise.reject(new Error("Edit stallion detail metadata missing"));
              }
              chunkIndex = matched.detailChunk;
              lookupId = matched.id;
            }
            const retryFromSummary = (originalError) => {
              const matched = findBaseHorse();
              if (
                matched &&
                (matched.id !== lookupId || matched.detailChunk !== chunkIndex)
              ) {
                return this.fetchHorseDetailChunk(matched.detailChunk).then(
                  (retryMap) => {
                    const retryDetail = retryMap.get(matched.id);
                    if (retryDetail && Array.isArray(retryDetail.descendants)) {
                      return this.hydrateHorseWithDetail(
                        horse,
                        retryDetail.descendants,
                        retryDetail.mares,
                        retryDetail
                      );
                    }
                    return Promise.reject(
                      new Error("Edit stallion detail not found: " + horse.baseHorseId)
                    );
                  }
                );
              }
              return Promise.reject(
                originalError ||
                  new Error("Edit stallion detail not found: " + horse.baseHorseId)
              );
            };
            return this.fetchHorseDetailChunk(chunkIndex).then(
              (detailMap) => {
                const detail = detailMap.get(lookupId);
                if (detail && Array.isArray(detail.descendants)) {
                  return this.hydrateHorseWithDetail(
                    horse,
                    detail.descendants,
                    detail.mares,
                    detail
                  );
                }
                return retryFromSummary();
              },
              (error) => retryFromSummary(error)
            );
          }
          // 2) 自家製馬: IndexedDB の customHorses から detail を解決（指摘 H）
          if (horse.source === "custom" || horse.customHorseId) {
            const customId = horse.customHorseId || horse.id;
            return this.getCustomHorseDetail(customId).then((detail) => {
              if (
                detail &&
                Array.isArray(detail.descendants) &&
                detail.descendants.length === 15
              ) {
                return this.hydrateHorseWithDetail(
                  horse,
                  this.restoreDescendantBadgeFields(detail.descendants),
                  detail.mares,
                  detail
                );
              }
              return Promise.reject(
                new Error("Custom horse detail not found: " + customId)
              );
            });
          }
          // 3) 通常馬: summary 由来の detailChunk + id で chunk から（指摘 B）。
          let chunkIndex = horse.detailChunk;
          let lookupId = horse.id;
          if (chunkIndex === undefined || chunkIndex === null || !lookupId) {
            const matched = this.findSummaryHorse(horse);
            if (
              !matched ||
              matched.detailChunk === undefined ||
              matched.detailChunk === null
            ) {
              return Promise.reject(new Error("Horse detail metadata missing"));
            }
            chunkIndex = matched.detailChunk;
            lookupId = matched.id;
          }
          return this.fetchHorseDetailChunk(chunkIndex).then((detailMap) => {
            const detail = detailMap.get(lookupId);
            if (detail && Array.isArray(detail.descendants)) {
              return this.hydrateHorseWithDetail(
                horse,
                detail.descendants,
                detail.mares,
                detail
              );
            }
            // id が chunk に無い → 名前等で 1 回だけ再解決を試す（指摘 G）
            const matched = this.findSummaryHorse(horse);
            if (
              matched &&
              matched.id !== lookupId &&
              matched.detailChunk !== undefined &&
              matched.detailChunk !== null
            ) {
              return this.fetchHorseDetailChunk(matched.detailChunk).then(
                (retryMap) => {
                  const retryDetail = retryMap.get(matched.id);
                  if (retryDetail && Array.isArray(retryDetail.descendants)) {
                    return this.hydrateHorseWithDetail(
                      horse,
                      retryDetail.descendants,
                      retryDetail.mares,
                      retryDetail
                    );
                  }
                  return Promise.reject(
                    new Error(
                      "Horse detail not found: " + (horse.id || horse.name)
                    )
                  );
                }
              );
            }
            return Promise.reject(
              new Error("Horse detail not found: " + (horse.id || horse.name))
            );
          });
        },
        // idle 中に detail chunk を順次先読みする（全 chunk を一気に読まない / 案 B）。
        prefetchHorseDetails() {
          if (this.horseDetailPreloadStarted || !this.horseSummaryLoaded) {
            return;
          }
          const total = this.horseDetailTotalChunks;
          if (!total) {
            return;
          }
          this.horseDetailPreloadStarted = true;
          let next = 0;
          const pump = () => {
            while (next < total && this.horseDetailChunks[next]) {
              next++;
            }
            if (next >= total) {
              return;
            }
            const chunkIndex = next;
            next++;
            this.fetchHorseDetailChunk(chunkIndex)
              .catch(() => {})
              .then(() => {
                schedule();
              });
          };
          const schedule = () => {
            if (next >= total) {
              return;
            }
            if (typeof window.requestIdleCallback === "function") {
              window.requestIdleCallback(() => pump(), { timeout: 2000 });
            } else {
              setTimeout(pump, 300);
            }
          };
          if (typeof window.requestIdleCallback === "function") {
            window.requestIdleCallback(() => pump(), { timeout: 2000 });
          } else {
            setTimeout(pump, 1000);
          }
        },
        // ===== 自家製馬 detail（IndexedDB customHorses）=====
        // DB open処理は vue/logic/storage/combination-storage.js に集約済み。
        // 接続はこのプロパティで使い回す。
        ensureCustomHorseDb() {
          if (this.customHorseDb) {
            return Promise.resolve(this.customHorseDb);
          }
          return window.Dabimas.logic.storage.combinationStorage
            .openDB()
            .then((db) => {
              this.customHorseDb = db;
              return db;
            });
        },
        // customHorses store から 1 件取得（再選択時の detail 解決）。
        getCustomHorseDetail(customHorseId) {
          if (!customHorseId) {
            return Promise.resolve(null);
          }
          if (this.customHorseDetails[customHorseId]) {
            return Promise.resolve(this.customHorseDetails[customHorseId]);
          }
          return this.ensureCustomHorseDb().then(
            (db) =>
              new Promise((resolve, reject) => {
                const tx = db.transaction(["customHorses"], "readonly");
                const store = tx.objectStore("customHorses");
                const request = store.get(customHorseId);
                request.onsuccess = () => {
                  if (request.result) {
                    window.Dabimas.logic.horses.fillMissingSon(request.result);
                    this.$set(
                      this.customHorseDetails,
                      customHorseId,
                      request.result
                    );
                  }
                  resolve(request.result || null);
                };
                request.onerror = () => reject(request.error);
              })
          );
        },
        // mares を持たない旧形式の自家製馬を、保存元 config の盤面から補完する。
        backfillCustomHorse(record, configs, db) {
          if (!record || record.mares != null) {
            return Promise.resolve(record);
          }
          const config = (configs || []).find(
            (item) => item && item.customHorseId === record.id
          );
          if (!config || !config.configData?.dabimasFactor) {
            record.mares = null;
            return Promise.resolve(record);
          }

          let cells;
          try {
            cells = JSON.parse(config.configData.dabimasFactor);
          } catch (error) {
            record.mares = null;
            console.warn("custom horse mare backfill failed", error);
            return Promise.resolve(record);
          }
          const sire = cells?.[0];
          const broodmare = cells?.[16];
          if (
            !sire ||
            !broodmare ||
            sire.source === "custom" ||
            sire.customHorseId
          ) {
            record.mares = null;
            return Promise.resolve(record);
          }

          return Promise.all([
            this.ensureHorseDetail(sire),
            this.ensureHorseDetail(broodmare),
          ])
            .then(([sireDetail, broodmareDetail]) => {
              if (
                !Array.isArray(sireDetail?.mares) ||
                !Array.isArray(broodmareDetail?.mares)
              ) {
                throw new Error("custom horse source mares are unavailable");
              }
              const horseLogic = window.Dabimas.logic.horses;
              const sireSummary = this.findSummaryHorse(sire);
              const broodmareSummary = this.findSummaryHorse(broodmare);
              if (!sireSummary || !broodmareSummary) {
                throw new Error("custom horse source summaries are unavailable");
              }
              const hydratedSire = {
                ...sireDetail,
                nodeId: sireSummary.nodeId ?? null,
                pedigreeId: sireSummary.pedigreeId ?? null,
              };
              const hydratedBroodmare = {
                ...broodmareDetail,
                nodeId: broodmareSummary.nodeId ?? null,
                pedigreeId: broodmareSummary.pedigreeId ?? null,
              };
              const pedigreeLogic = window.Dabimas.logic.pedigree;
              const rebuiltCells = [
                ...pedigreeLogic.setDataForPedigree(
                  "0",
                  0,
                  hydratedSire,
                  []
                ),
                ...pedigreeLogic.setDataForPedigree(
                  "1",
                  0,
                  hydratedBroodmare,
                  []
                ),
              ];
              record.mares = horseLogic.MARE_SOURCE_IDS.map(
                ([side, mareIndex]) => {
                  if (mareIndex === null) {
                    return hydratedBroodmare.nodeId;
                  }
                  const source = side === "sire" ? sireDetail : broodmareDetail;
                  return source.mares[mareIndex] ?? null;
                }
              );
              horseLogic.DESCENDANT_CELL_IDS.forEach((cellId, index) => {
                if (!record.descendants?.[index]) {
                  return;
                }
                record.descendants[index].nodeId =
                  rebuiltCells[cellId]?.nodeId ?? null;
                record.descendants[index].pedigreeId =
                  rebuiltCells[cellId]?.pedigreeId ?? null;
              });
              return window.Dabimas.logic.storage.combinationStorage
                .saveCustomHorse(db, record)
                .then(() => record);
            })
            .catch((error) => {
              record.mares = null;
              console.warn("custom horse mare backfill failed", error);
              return record;
            });
        },
        // customHorses store を全件読み込んで customHorseDetails に載せる（候補再利用用）。
        // 保存済み配合が持つ自家製馬の id の集合。読めなかったときは null（絞り込まない）。
        loadSavedConfigHorseIds() {
          return this.ensureCustomHorseDb()
            .then((db) =>
              window.Dabimas.logic.storage.combinationStorage.loadConfigs(db)
            )
            .then((configs) =>
              new Set(
                (configs || [])
                  .map((config) => config && config.customHorseId)
                  .filter(Boolean)
              )
            )
            .catch((error) => {
              console.warn("saved config ids load failed", error);
              return null;
            });
        },
        loadCustomHorseDetails() {
          return this.ensureCustomHorseDb()
            .then((db) => {
              const storage =
                window.Dabimas.logic.storage.combinationStorage;
              return storage.loadCustomHorses(db).then((records) => {
                const customRecords = records || [];
                customRecords.forEach((record) => {
                  window.Dabimas.logic.horses.fillMissingSon(record);
                  this.$set(this.customHorseDetails, record.id, record);
                });

                // 旧レコード補完は候補一覧の復元を待たせず、読み込み後に並行で行う。
                storage
                  .loadConfigs(db)
                  .then((configs) => {
                    const targets = customRecords.filter(
                      (record) => record && record.mares == null
                    );
                    return Promise.all(
                      targets.map((record) =>
                        this.backfillCustomHorse(record, configs, db)
                      )
                    ).then(() => {
                      const failedCount = targets.filter(
                        (record) => record.mares == null
                      ).length;
                      if (failedCount > 0) {
                        console.warn(
                          "custom horse mare backfill failures: " + failedCount
                        );
                      }
                    });
                  })
                  .catch((error) => {
                    console.warn("custom horse mare backfill failed", error);
                  });
                return customRecords;
              });
            })
            .catch((error) => {
              console.warn("custom horse detail load failed", error);
              return [];
            });
        },
        // ===== localStorage 軽量化 =====
        // descendants / searchText / displayName を落とした保存用 snapshot を作る。
        stripHorseForStorage(horse) {
          if (!horse) {
            return horse;
          }
          const { descendants, searchText, displayName, mares, ...rest } = horse;
          return rest;
        },
        serializeSelectedForStorage(selected) {
          if (!Array.isArray(selected)) {
            return selected;
          }
          return selected.map((horse) =>
            horse ? this.stripHorseForStorage(horse) : null
          );
        },
        // dabimasFactor / Category をまとめて軽量保存する。
        persistSelectedToStorage() {
          if (typeof window === "undefined" || !window.localStorage) {
            return;
          }
          window.Dabimas.logic.storage.working.setItem(
            "dabimasFactor",
            JSON.stringify(this.serializeSelectedForStorage(this.selected))
          );
          window.Dabimas.logic.storage.working.setItem(
            "dabimasFactorCategory",
            JSON.stringify(this.category)
          );
          window.Dabimas.workspaceSync?.notifyLocalChange();
        },
        // detail 取得失敗時の再試行可能メッセージ（既存セルは保持済み・指摘 F）。
        notifyHorseDetailError(message) {
          this.horseDetailError = {
            show: true,
            message:
              message ||
              "血統データの取得に失敗しました。通信状況を確認して、もう一度選択してください。",
          };
        },
        // readyPromise: インブリード例外ルール読み込み（loadInbreedExceptions）の Promise。
        // summary fetch と並行に読み込みを開始しつつ、復元処理（c4 内の dispInbreed が
        // 例外ルールを使う）だけはこの Promise の解決を待ってから行う。
        dbinitializer(readyPromise) {
          const nodeTablePromise = fetch("./json/pedigreeNodes.json")
            .then((response) => {
              if (!response.ok) {
                throw new Error(
                  "pedigree nodes fetch failed: " + response.status
                );
              }
              return response.json();
            })
            .then((json) => {
              window.Dabimas.pedigreeNodes =
                window.Dabimas.logic.pedigree.buildNodeTable(json);
            })
            .catch((error) => {
              console.warn("pedigree nodes load failed", error);
              window.Dabimas.pedigreeNodes = null;
            })
            .finally(() => {
              // identityResolver を作り直させる（app-state.js の identityResolverVersion）。
              this.identityResolverVersion += 1;
            });
          const waitReady = () =>
            Promise.all([Promise.resolve(readyPromise), nodeTablePromise]);
          const savedHorsePromise = this.loadSavedHorseSummaries();
          const editStallionPromise = this.loadEditStallions();
          // グローバル設定は復元チェーンを待たせず、マスターと並行で読み込む。
          this.loadSireLineColorSettings();
          const composeSavedHorsesAfterRestore = () =>
            Promise.all([savedHorsePromise, editStallionPromise]).then(() => {
              this.refreshCandidateListsFromSelection();
            });

          // 旧 full JSON を読み込む退避経路（summary 取得失敗時のフォールバック）。
          const loadFullJsonFallback = () =>
            fetch("./json/dabimasFactor.json")
              .then((response) => {
                if (!response.ok) {
                  throw new Error("full json fetch failed: " + response.status);
                }
                return response.json();
              })
              .then((json) => {
                this.horseSummaryLoaded = false;
                this.buildHorseLists(json.horseLists);
                return waitReady()
                  .then(() => this.c4())
                  .then(composeSavedHorsesAfterRestore);
              });

          // 通常経路: 軽量 summary を読み込む。descendants はここでは持たない。
          // dbinitializer 呼び出し元（bootstrap.js の c1）へ、復元処理まで終わった
          // ことを伝えるため Promise を返す（起動ローダーを隠すタイミングに使う）。
          const restorePromise = fetch("./json/dabimasFactor.summary.json")
            .then((response) => {
              if (!response.ok) {
                throw new Error("summary fetch failed: " + response.status);
              }
              return response.json();
            })
            .then((json) => {
              this.horseSummaryChunkSize = json.chunkSize || 128;
              const horsesList = (json.horseLists || []).map((horse) =>
                this.normalizeHorseSummary(horse)
              );
              this.horseDetailTotalChunks = horsesList.reduce(
                (max, horse) =>
                  Math.max(max, (Number(horse.detailChunk) || 0) + 1),
                0
              );
              this.horseSummaryLoaded = true;
              this.buildHorseLists(horsesList);
              // 保存されていた場合はリストア処理を行う
              const restoreDone = waitReady()
                .then(() => this.c4())
                .then(composeSavedHorsesAfterRestore);
              // 初期表示を邪魔しない idle のタイミングで detail を先読みする
              this.prefetchHorseDetails();
              return restoreDone;
            })
            .catch((error) => {
              // summary が無い・壊れている場合は従来の full JSON へ退避する（指摘 G）
              console.warn(
                "summary load failed, falling back to full json",
                error
              );
              return loadFullJsonFallback();
            })
            .catch((error) => {
              console.error("dbinitializer failed", error);
            });

            // 全兄弟データを読み込む（血統表の初期表示を待たせない・並行実行のまま）
            fetch("./json/brosData.json")
            .then((response) => {
              return response.json();
            })
            .then((json) => {
              // jsonから取得 - フリーズして変更不可にする
              const brosDataList = json.brosData;
              brosDataList.forEach(bros => Object.freeze(bros));
              this.brosData = Object.freeze(brosDataList);
            });

          return restorePromise;
        },
  });
})(window, window.Vue);
