/**
 * このファイルの役割:
 * - 血統表の母系チェーンから「段階配合計画」の工程を取り出し、工程ごとに
 *   既存のクロス判定（judgeInbreed）と配合理論判定（detectMatchedTheories /
 *   selectDisplayedTheory）を回して、途中工程の「危険な配合」を見つける。
 * - 仕様書: 「配合補助・工程危険診断 処理仕様書」v0.2
 *
 * このファイルに置かない処理:
 * - Vue state への代入、ボタン状態、結果パネルの描画
 *   （vue/app/methods/plan-diagnosis-ui.js の仕事）。
 * - クロス判定・理論判定の本体（vue/logic/inbreed/ と vue/logic/theory/ の仕事）。
 * - 馬マスターの取得。descendants 15 件つきの馬の解決は呼び出し側が
 *   resolveHorse / resolveMare で渡す。
 *
 * 母系チェーンとセル番号:
 * - セル番号の意味は vue/logic/inbreed/inbreed-detector.js の SIRE_PATHS と同じで、
 *   セル k は「祖先位置 bits(k) の父」を指す（1=F, 3=MF, 7=MMF, 15=MMMF）。
 * - よって母系で深さ d（0=本馬, 1=母, 2=母母, 3=母母母）の牝馬の父は
 *   セル 2^(d+1)-1 に入る。繁殖牝馬側は +16 が selected の index。
 *
 * 種牡馬側の工程:
 * - 左上の種牡馬が自分で組んだ馬（★N薄めの仮の馬・自家製馬）のときは、その馬を
 *   作るまでの母系も工程として診断する。種牡馬側の母（深さ 1）に父（セル 1）を
 *   付けた配合が、その種牡馬が生まれる最後の工程になる。
 *
 * 血統表の中の ★N薄め を作る工程（#23）:
 * - 左上以外のマスにいる ★N薄め（父・父父や、繁殖牝馬側の父・母父など）も、
 *   その馬の母を作る工程を診断する。その馬の 16 マスを画面から切り出して
 *   （sliceSireBoard）、左上の種牡馬と同じやり方で母系を辿る。
 * - 画面は 5 代までなので、深いマスの ★N薄め は母系の浅いところしか見えない。
 *   見えている深さまでを工程にする。
 */
(function (window) {
  window.Dabimas = window.Dabimas || {};
  window.Dabimas.logic = window.Dabimas.logic || {};
  window.Dabimas.logic.plan = window.Dabimas.logic.plan || {};

  var ROWS_PER_SIDE = 16;
  var MAX_BASE_DEPTH = 3;

  // 深さ d の牝馬の「父」が入るセル番号（片側 0〜15）。
  function maternalSireCell(depth) {
    return Math.pow(2, depth + 1) - 1;
  }

  // セル k を (世代オフセット g, 世代内位置 m) に分解する。k = 2^g + m。
  function splitCell(cell) {
    var g = 31 - Math.clz32(cell);
    return { g: g, m: cell - (1 << g) };
  }

  // 血統表の全馬枠が埋まっているか（既存の dispTheory / dispInbreed と同じ条件）。
  function isPedigreeTableComplete(selected) {
    if (!Array.isArray(selected) || selected.length !== 32) {
      return false;
    }
    return selected.every(function (entry) {
      return !!entry && !!entry.name;
    });
  }

  // 繁殖牝馬を選んだセルは、その牝馬の父が subName "(牝馬名)" 付きで入る
  // （vue/logic/pedigree/pedigree-builder.js の牝馬ルート）。
  function readMareNameFromCell(entry) {
    var subName = entry && typeof entry.subName === "string" ? entry.subName : "";
    if (
      subName.length > 2 &&
      subName.charAt(0) === "(" &&
      subName.charAt(subName.length - 1) === ")"
    ) {
      return subName.slice(1, -1);
    }
    return null;
  }

  // 母系チェーンのうち、ユーザー自身が選んだ一番深いセルを基礎繁殖牝馬の位置とみなす。
  // 例: 繁殖牝馬側セル 15（MMMF）を自分で選んでいれば 4 工程（=4代計画）。
  // sideOffset は繁殖牝馬側なら 16、種牡馬側なら 0。
  function detectBaseDepth(selected, sideOffset, minDepth) {
    for (var depth = MAX_BASE_DEPTH; depth >= 1; depth -= 1) {
      var entry = selected[sideOffset + maternalSireCell(depth)];
      if (entry && entry.selfSelected === true) {
        return Math.max(depth, minDepth);
      }
    }
    var root = selected[sideOffset];
    if (minDepth === 0 && root && root.selfSelected === true) {
      return 0;
    }
    return MAX_BASE_DEPTH;
  }

  function mareRefAtDepth(selected, depth, sideOffset) {
    if (depth === 0) {
      return selected[sideOffset]?.identityRef || null;
    }
    return selected[sideOffset + maternalSireCell(depth)]?.placeholderMareRef || null;
  }

  // 片側の母系から工程一覧を作る。工程の種牡馬は「一つ浅い牝馬の父」セル。
  // 繁殖牝馬側（minDepth 0）の最後の工程は種牡馬側のセル 0（画面左側の種牡馬）、
  // 種牡馬側（minDepth 1）の最後の工程はセル 1（左側の種牡馬の父）になる。
  // 牝馬を選ぶと、その牝馬の祖先のマスにはすべて "(牝馬名)" が付く。一つ浅いマスと
  // 同じ牝馬名なら、それは浅い側の牝馬から引き継いだ飾りで、その深さの牝馬の名前では
  // ない。自分で選んだマスの印が無い種牡馬側では、これを見ないと一つ深く数えてしまい、
  // 牝馬をその父に付ける工程（例: センドバック × ダマスカス）が出来てしまう。
  function settleInheritedMareDepth(selected, sideOffset, depth, minDepth) {
    while (depth > Math.max(minDepth, 1)) {
      var name = readMareNameFromCell(selected[sideOffset + maternalSireCell(depth)]);
      var shallower = readMareNameFromCell(
        selected[sideOffset + maternalSireCell(depth - 1)]
      );
      if (!name || name !== shallower) {
        break;
      }
      depth -= 1;
    }
    return depth;
  }

  function hasSelfSelectedMare(selected, sideOffset) {
    for (var depth = 1; depth <= MAX_BASE_DEPTH; depth += 1) {
      var entry = selected[sideOffset + maternalSireCell(depth)];
      if (entry && entry.selfSelected === true) {
        return true;
      }
    }
    return false;
  }

  // 組んだ種牡馬（自家製馬）の母系を、保存した父母の参照で辿る。自家製・仮の牝馬の
  // 間は工程の途中なので深く進み、公式の牝馬に着いたらそこが基礎繁殖牝馬になる。
  // 例: ☆バステッドの牡馬 → 母 ☆（アドミラルドレイク × センドバック）→ 母 センドバック
  //     なら深さ 2・センドバックが基礎で、2 工程になる。辿れなければ null。
  function walkBuiltMareChain(selected, resolver, sideOffset) {
    var ref = selected[sideOffset] && selected[sideOffset].identityRef;
    if (!ref || !resolver || !resolver.parentsOf) {
      return null;
    }
    for (var depth = 1; depth <= MAX_BASE_DEPTH; depth += 1) {
      var parents = resolver.parentsOf(ref);
      var mother = parents ? parents.mother : null;
      if (!mother || mother.kind === "unknown") {
        return null;
      }
      if (mother.kind !== "custom" && mother.kind !== "implied") {
        return { depth: depth, ref: mother };
      }
      ref = mother;
    }
    return null;
  }

  // maxDepth を渡すと、基礎繁殖牝馬をそれより深くしない（切り出した浅い血統用）。
  function detectChainPlan(selected, resolver, sideOffset, minDepth, maxDepth) {
    var baseDepth = settleInheritedMareDepth(
      selected,
      sideOffset,
      detectBaseDepth(selected, sideOffset, minDepth),
      minDepth
    );
    var walkedBase =
      minDepth > 0 && !hasSelfSelectedMare(selected, sideOffset)
        ? walkBuiltMareChain(selected, resolver, sideOffset)
        : null;
    if (walkedBase) {
      baseDepth = Math.max(walkedBase.depth, minDepth);
    }
    var baseMareRef = walkedBase
      ? walkedBase.ref
      : mareRefAtDepth(selected, baseDepth, sideOffset);
    if (maxDepth !== undefined && baseDepth > maxDepth) {
      baseDepth = maxDepth;
      baseMareRef = mareRefAtDepth(selected, baseDepth, sideOffset);
    }
    while (
      baseDepth < (maxDepth !== undefined ? maxDepth : MAX_BASE_DEPTH) &&
      resolver &&
      resolver.parentsOf &&
      baseMareRef &&
      baseMareRef.kind === "custom"
    ) {
      baseDepth += 1;
      var parents = resolver.parentsOf(baseMareRef);
      baseMareRef = parents ? parents.mother : null;
    }
    var baseCellIndex =
      baseDepth > 0
        ? sideOffset + maternalSireCell(baseDepth)
        : sideOffset;
    var steps = [];

    for (var depth = baseDepth; depth >= minDepth; depth -= 1) {
      steps.push({
        stepNo: steps.length + 1,
        mareDepth: depth,
        isFinalStep: depth === minDepth,
        sireIndex:
          depth === 0 ? 0 : sideOffset + maternalSireCell(depth - 1),
      });
    }

    return {
      sideOffset: sideOffset,
      baseDepth: baseDepth,
      baseCellIndex: baseCellIndex,
      baseMareName: readMareNameFromCell(selected[baseCellIndex]),
      baseMareRef: baseDepth > 0 ? baseMareRef : null,
      planDepth: steps.length,
      steps: steps,
    };
  }

  // 繁殖牝馬側の計画（従来どおりの工程診断）。
  function detectPlan(selected, resolver) {
    return detectChainPlan(selected, resolver, ROWS_PER_SIDE, 0);
  }

  // 左上の種牡馬が自分で組んだ馬か。★N薄めの仮の馬（深いマスを選んだときに
  // 自動で作られる）と、保存した自家製馬が当てはまる。
  function isBuiltStallion(entry) {
    if (!entry || !entry.name) {
      return false;
    }
    if (entry.source === "custom" || entry.customHorseId) {
      return true;
    }
    return entry.disabled === true && /^★[0-9０-９]+薄め/.test(entry.name);
  }

  // 種牡馬側の計画。左上が自分で組んだ種牡馬のときだけ作る。
  function detectSireSidePlan(selected, resolver) {
    if (!isBuiltStallion(selected && selected[0])) {
      return null;
    }
    return detectChainPlan(selected, resolver, 0, 1);
  }

  // 切り出した 16 マスのセル番号を、画面の selected の index に戻す。
  // index は切り出したマスの selected の index（sliceSireBoard と同じ計算）。
  function subCellToSelectedIndex(index, sub) {
    var sideOffset = index < ROWS_PER_SIDE ? 0 : ROWS_PER_SIDE;
    var cell = index - sideOffset;
    if (sub === 0) {
      return index;
    }
    var self = splitCell(cell);
    var parts = splitCell(sub);
    var mainCell =
      (1 << (self.g + 1 + parts.g)) + 2 * self.m * (1 << parts.g) + parts.m;
    return mainCell < ROWS_PER_SIDE ? sideOffset + mainCell : -1;
  }

  // 血統表の中の ★N薄め（左上の馬と繁殖牝馬そのものは除く）ごとに、その馬を作る
  // 母系の工程を取り出す（#23）。工程のセル番号は切り出した 16 マス（selected）の
  // 中のもので、画面の index へは toSelectedIndex で戻す。
  function detectThinChainPlans(selected, resolver) {
    var plans = [];
    if (!Array.isArray(selected)) {
      return plans;
    }
    for (var index = 1; index < ROWS_PER_SIDE * 2; index += 1) {
      if (index === ROWS_PER_SIDE || !isBuiltStallion(selected[index])) {
        continue;
      }
      var board = sliceSireBoard(selected, index);
      var visibleDepth = 0;
      for (var depth = MAX_BASE_DEPTH; depth >= 1; depth -= 1) {
        if (board[maternalSireCell(depth)]) {
          visibleDepth = depth;
          break;
        }
      }
      if (visibleDepth < 1) {
        continue;
      }
      var sub = board.concat(new Array(ROWS_PER_SIDE).fill(null));
      var plan = detectChainPlan(sub, resolver, 0, 1, visibleDepth);
      plans.push({
        cellIndex: index,
        stallionName: selected[index].name,
        selected: sub,
        plan: plan,
        toSelectedIndex: subCellToSelectedIndex.bind(null, index),
      });
    }
    return plans;
  }

  // 血統を組み立てるときの牡牝。血統表のマスから取り出した馬は、マスを組み立てた
  // ときに位置から決めた印（sexKind）を持つ。祖先のマスの馬は性別欄（sex）が空なので、
  // 印があればそれを使う。印の無い馬（公式の馬・保存した自家製馬そのもの）は性別欄で
  // 決める。どちらも無ければ null（組み立てられない）。
  function boardSexOf(record) {
    if (!record) {
      return null;
    }
    if (record.sexKind === "female") {
      return "1";
    }
    if (record.sexKind === "male") {
      return "0";
    }
    if (record.sex === "0" || record.sex === "1") {
      return record.sex;
    }
    return null;
  }

  // 1頭ぶんの血統（16セル）を、既存の血統表展開処理そのままで作る。
  function expandHorseBoard(record, brosData) {
    var pedigree = window.Dabimas.logic.pedigree;
    var sex = boardSexOf(record);
    if (sex === null) {
      // 牡牝が分からないまま組み立てると、繁殖牝馬の経路に入って戻ってこない（#13）。
      throw new Error("牡牝の分からない馬は血統を組み立てられません: " + (record && record.name));
    }
    var side = sex === "1" ? 1 : 0;
    // 牝馬を置いたセルの父は subName が "(牝馬名)" に差し替わっている。その形のまま
    // セル0として展開すると getCellIdQue が「繁殖牝馬を選んだ」経路に入り、
    // セル0を積み続けて戻ってこない。血統を展開するだけならこの飾りは要らない。
    var source = Object.assign({}, record, { sex: sex });
    if (readMareNameFromCell(record)) {
      source.subName = "";
    }
    var list = pedigree.setDataForPedigree(side, 0, source, brosData);
    var que = pedigree.getCellIdQue(0, list);
    var board = new Array(ROWS_PER_SIDE).fill(null);

    for (var i = 0; i < que.length; i += 1) {
      var value = list[i];
      if (value && value !== "broodmares") {
        board[que[i]] = value;
      }
    }
    return board;
  }

  // 仮想繁殖牝馬（前工程の産駒）の血統。父側が前工程の種牡馬、母側が前工程の繁殖牝馬。
  function composeVirtualMareBoard(sireBoard, mareBoard, identityRef, mareLabel) {
    var board = new Array(ROWS_PER_SIDE).fill(null);
    var createRef = window.Dabimas.logic.pedigree.createIdentityRef;
    board[0] = {
      name: mareLabel || "仮想繁殖牝馬",
      sexKind: "female",
      sex: "1",
      identityRef: identityRef || {
        kind: "implied",
        fatherRef: createRef(sireBoard[0]),
        motherRef: createRef(mareBoard[0]),
      },
    };
    board[1] = sireBoard[0] || null;

    for (var cell = 2; cell < ROWS_PER_SIDE; cell += 1) {
      var parts = splitCell(cell);
      var half = 1 << (parts.g - 1);
      var fromSire = parts.m < half;
      var source = fromSire ? sireBoard : mareBoard;
      var offset = fromSire ? parts.m : parts.m - half;
      board[cell] = source[half + offset] || null;
    }
    return board;
  }

  // 基礎繁殖牝馬が無名（種牡馬しか置かれていない）ときは、画面の血統表から切り出す。
  // sideOffset を省くと繁殖牝馬側（16）。種牡馬側の母系なら 0 を渡す。
  function sliceMareBoard(selected, depth, sideOffset) {
    var offset = sideOffset === undefined ? ROWS_PER_SIDE : sideOffset;
    var board = new Array(ROWS_PER_SIDE).fill(null);

    for (var cell = 1; cell < ROWS_PER_SIDE; cell += 1) {
      var parts = splitCell(cell);
      var mainCell =
        (1 << (depth + parts.g)) +
        ((1 << depth) - 1) * (1 << parts.g) +
        parts.m;
      if (mainCell < ROWS_PER_SIDE) {
        board[cell] = selected[offset + mainCell] || null;
      }
    }
    return board;
  }

  // 本馬（繁殖牝馬側セル 0）が基礎繁殖牝馬のとき用。画面の繁殖牝馬側をそのまま使う。
  function copySelectedBroodmareSide(selected) {
    var board = new Array(ROWS_PER_SIDE).fill(null);
    for (var cell = 0; cell < ROWS_PER_SIDE; cell += 1) {
      board[cell] = selected[ROWS_PER_SIDE + cell] || null;
    }
    return board;
  }

  // 種牡馬がマスターに無い（自動で埋まった祖先セル）ときに、画面の血統表から
  // その馬の血統だけを切り出す。画面には5代ぶんしか無いので浅い血統になる。
  function sliceSireBoard(selected, index) {
    var sideOffset = index < ROWS_PER_SIDE ? 0 : ROWS_PER_SIDE;
    var cell = index - sideOffset;
    var board = new Array(ROWS_PER_SIDE).fill(null);

    if (cell === 0) {
      for (var i = 0; i < ROWS_PER_SIDE; i += 1) {
        board[i] = selected[sideOffset + i] || null;
      }
      return board;
    }

    board[0] = selected[index] || null;
    var self = splitCell(cell);
    for (var sub = 1; sub < ROWS_PER_SIDE; sub += 1) {
      var parts = splitCell(sub);
      var mainCell =
        (1 << (self.g + 1 + parts.g)) +
        2 * self.m * (1 << parts.g) +
        parts.m;
      if (mainCell < ROWS_PER_SIDE) {
        board[sub] = selected[sideOffset + mainCell] || null;
      }
    }
    return board;
  }

  // 画面から切り出した基礎繁殖牝馬の血統は、5 代の外にはみ出した祖先が空になる。
  // 父（セル 1）がマスターで分かれば、父の側の空いたマスをその血統で埋める
  //（例: 父がセクレタリアトなら、ボールドルーラー・ナスルーラ・ネアルコまで入る）。
  function deepenMareBoardFromSire(board, input) {
    if (!board || !board[1] || !input.resolveHorse) {
      return board;
    }
    var record = input.resolveHorse(board[1]);
    if (!record) {
      return board;
    }
    var sireBoard;
    try {
      sireBoard = expandHorseBoard(record, input.brosData);
    } catch (error) {
      return board;
    }
    var result = board.slice();
    for (var cell = 2; cell < ROWS_PER_SIDE; cell += 1) {
      var parts = splitCell(cell);
      var half = 1 << (parts.g - 1);
      if (parts.m < half && !result[cell]) {
        result[cell] = sireBoard[half + parts.m] || null;
      }
    }
    return result;
  }

  // 工程1枚ぶんの selected（32セル）を作る。
  function buildStepSelected(sireBoard, mareBoard) {
    var stepSelected = new Array(32).fill(null);

    for (var cell = 0; cell < ROWS_PER_SIDE; cell += 1) {
      if (sireBoard[cell]) {
        stepSelected[cell] = Object.assign({}, sireBoard[cell], { index: cell });
      }
      if (mareBoard[cell]) {
        stepSelected[cell + ROWS_PER_SIDE] = Object.assign({}, mareBoard[cell], {
          index: cell + ROWS_PER_SIDE,
        });
      }
    }
    return stepSelected;
  }

  // 既存 dispTheory と同じ形（[[面白系統4], [見事系統4]]）で親系統を取り出す。
  function buildTheoryOperands(stepSelected) {
    var parentLineAt = function (index) {
      var entry = stepSelected[index];
      return entry && typeof entry.parentLine === "string" ? entry.parentLine : "";
    };
    var damLines = [
      parentLineAt(17),
      parentLineAt(19),
      parentLineAt(21),
      parentLineAt(23),
    ];

    return {
      sire: [
        [parentLineAt(1), parentLineAt(3), parentLineAt(5), parentLineAt(7)],
        [parentLineAt(9), parentLineAt(11), parentLineAt(13), parentLineAt(15)],
      ],
      dam: [damLines, damLines.slice()],
    };
  }

  function createStepResult(base, extra) {
    return Object.assign(
      {
        stepNo: base.stepNo,
        status: "unknown",
        mareLabel: base.mareLabel,
        sireIndex: base.sireIndex,
        sireNodeId: base.sireNodeId,
        sireName: base.sireName,
        sireSubName: base.sireSubName || "",
        matchedTheories: [],
        displayedTheory: null,
        isDangerous: false,
        reasonCode: null,
      },
      extra || {}
    );
  }

  function buildDiagnosisSummary(steps) {
    var finalStep = steps.length > 0 ? steps[steps.length - 1] : null;
    var intermediateSteps = steps.slice(0, -1);
    var dangerSteps = steps.filter(function (step) {
      return step.status === "danger";
    });
    var unknownSteps = steps.filter(function (step) {
      return step.status === "unknown" || step.status === "blocked";
    });

    return {
      totalDangerCount: dangerSteps.length,
      intermediateDangerCount: intermediateSteps.filter(function (step) {
        return step.status === "danger";
      }).length,
      finalStepDanger: !!finalStep && finalStep.status === "danger",
      dangerStepNumbers: dangerSteps.map(function (step) {
        return step.stepNo;
      }),
      dangerCellIndexes: dangerSteps.map(function (step) {
        return step.sireIndex;
      }),
      unknownCount: unknownSteps.length,
      unknownStepNumbers: unknownSteps.map(function (step) {
        return step.stepNo;
      }),
      finalDisplayedTheory: finalStep ? finalStep.displayedTheory : null,
    };
  }

  // 選択内容が診断時から変わっていないかを見るためのハッシュ（同一性の判定だけに使う）。
  function createSnapshotHash(selected) {
    return (selected || [])
      .map(function (entry) {
        if (!entry) {
          return "-";
        }
        return [entry.nodeId || entry.name || "?", entry.subName || ""].join("|");
      })
      .join(",");
  }

  // 工程の種牡馬のサブ名（瑚闘・1973 など）。同じ馬の別の版を見分けるのに要る。
  // 牝馬を選んだセルの "(牝馬名)" は種牡馬の名前ではないので出さない。
  function sireSubNameOf(entry) {
    if (!entry || typeof entry.subName !== "string" || readMareNameFromCell(entry)) {
      return "";
    }
    return entry.subName;
  }

  // 前工程が組めなかった場合、それ以降は判定できないので blocked にする。
  function appendBlockedLaterSteps(steps, plan, selected, fromIndex) {
    for (var i = fromIndex; i < plan.steps.length; i += 1) {
      var step = plan.steps[i];
      var sireEntry = selected[step.sireIndex];
      steps.push(
        createStepResult(
          {
            stepNo: step.stepNo,
            mareLabel: "工程" + (step.stepNo - 1) + "産駒（仮想繁殖牝馬）",
            sireIndex: step.sireIndex,
            sireNodeId: sireEntry ? sireEntry.nodeId || null : null,
            sireName: sireEntry ? sireEntry.name : "",
            sireSubName: sireSubNameOf(sireEntry),
          },
          { status: "blocked", reasonCode: "PREVIOUS_STEP_BLOCKED" }
        )
      );
    }
  }

  /**
   * 計画全体を診断する。
   *
   * input:
   *   selected            画面の 32 セル
   *   brosData            全兄妹データ（既存 this.brosData）
   *   nodeTable           window.Dabimas.pedigreeNodes
   *   inbreedExceptions   既存 this.inbreedExceptions
   *   resolveHorse(entry) セルの馬を descendants 15 件つきのマスター馬へ解決する関数
   *   resolveMare(name)   基礎繁殖牝馬を名前から解決する関数
   */
  function diagnoseBreedingPlan(input) {
    var selected = input.selected;

    if (!isPedigreeTableComplete(selected)) {
      return { status: "incomplete", planDepth: 0, steps: [], summary: null };
    }

    // 診断内だけの個体台帳。保存ストアと入力 resolver は変更しない。
    var registry = new Map();
    var baseResolver = input.resolver || null;
    var diagnosisResolver = baseResolver && Object.freeze(Object.assign({}, baseResolver, {
      parentsOf: function (ref) {
        return ref && ref.kind === "custom" && registry.has(ref.id)
          ? registry.get(ref.id) : baseResolver.parentsOf(ref);
      },
    }));
    var context = {
      input: input,
      registry: registry,
      diagnosisResolver: diagnosisResolver,
    };

    var plan = detectPlan(selected, input.resolver);
    var steps = runChain(plan, context, "plan:step:");

    var sireSide = null;
    var sirePlan = detectSireSidePlan(selected, input.resolver);
    if (sirePlan) {
      var sireSteps = runChain(sirePlan, context, "plan:sire-step:");
      sireSide = {
        planDepth: sirePlan.planDepth,
        baseCellIndex: sirePlan.baseCellIndex,
        baseMareName: sirePlan.baseMareName,
        steps: sireSteps,
        summary: buildDiagnosisSummary(sireSteps),
      };
    }

    // 血統表の中の ★N薄め を作る工程（#23）。危険の見つかった馬だけ結果に載せる。
    var thinChains = [];
    detectThinChainPlans(selected, input.resolver).forEach(function (thin) {
      var thinContext = Object.assign({}, context, {
        input: Object.assign({}, input, { selected: thin.selected }),
      });
      var thinSteps = runChain(
        thin.plan,
        thinContext,
        "plan:thin-" + thin.cellIndex + "-step:"
      ).map(function (step) {
        return Object.assign({}, step, { sireIndex: thin.toSelectedIndex(step.sireIndex) });
      });
      var summary = buildDiagnosisSummary(thinSteps);
      if (summary.totalDangerCount === 0) {
        return;
      }
      summary.dangerCellIndexes = summary.dangerCellIndexes.filter(function (index) {
        return index >= 0;
      });
      thinChains.push({
        cellIndex: thin.cellIndex,
        stallionName: thin.stallionName,
        planDepth: thin.plan.planDepth,
        baseMareName: thin.plan.baseMareName,
        steps: thinSteps,
        summary: summary,
      });
    });

    return {
      status: "completed",
      snapshotHash: createSnapshotHash(selected),
      planDepth: plan.planDepth,
      baseCellIndex: plan.baseCellIndex,
      baseMareName: plan.baseMareName,
      diagnosedAt: new Date().toISOString(),
      steps: steps,
      summary: buildDiagnosisSummary(steps),
      // 種牡馬側の工程。左上が自分で組んだ種牡馬でなければ null。
      sireSide: sireSide,
      // 血統表の中の ★N薄め を作る工程のうち、危険のあったもの。
      thinChains: thinChains,
    };
  }

  // 片側の母系の工程を、基礎繁殖牝馬から順に判定する。plan は detectChainPlan の戻り値。
  // stepIdPrefix は仮想繁殖牝馬の個体 id の頭。繁殖牝馬側と種牡馬側で重ならないようにする。
  function runChain(plan, context, stepIdPrefix) {
    var input = context.input;
    var selected = input.selected;
    var judgeInbreed = window.Dabimas.logic.inbreed.judgeInbreed;
    var theory = window.Dabimas.logic.theory;
    var priority = window.Dabimas.constants.breedingTheories.PRIORITY;
    var registry = context.registry;
    var diagnosisResolver = context.diagnosisResolver;
    var steps = [];
    var mareBoard = null;
    var mareLabel = plan.baseMareName || "基礎繁殖牝馬";

    function composeStepMare(sireBoard, previousMareBoard, stepNo) {
      var ref = { kind: "custom", id: stepIdPrefix + stepNo };
      var createRef = window.Dabimas.logic.pedigree.createIdentityRef;
      registry.set(ref.id, {
        father: createRef(sireBoard[0]),
        mother: createRef(previousMareBoard[0]),
      });
      return composeVirtualMareBoard(sireBoard, previousMareBoard, ref,
        "工程" + stepNo + "産駒（仮想繁殖牝馬）");
    }

    var baseMareRecord = plan.baseMareRef && input.resolveMareByRef
      ? input.resolveMareByRef(plan.baseMareRef)
      : null;
    if (!baseMareRecord && plan.baseMareName && input.resolveMare) {
      baseMareRecord = input.resolveMare(plan.baseMareName);
    }
    if (baseMareRecord) {
      mareLabel = baseMareRecord.name || mareLabel;
      plan.baseMareName = baseMareRecord.name || plan.baseMareName;
      try {
        mareBoard = expandHorseBoard(baseMareRecord, input.brosData);
      } catch (error) {
        mareBoard = null;
      }
    }
    if (!mareBoard) {
      // 名前の分からない基礎繁殖牝馬は画面の血統表から切り出す。
      mareBoard =
        plan.baseDepth > 0
          ? deepenMareBoardFromSire(
              sliceMareBoard(selected, plan.baseDepth, plan.sideOffset),
              input
            )
          : copySelectedBroodmareSide(selected);
    }

    for (var i = 0; i < plan.steps.length; i += 1) {
      var step = plan.steps[i];
      var sireEntry = selected[step.sireIndex];
      var stepBase = {
        stepNo: step.stepNo,
        mareLabel: mareLabel,
        sireIndex: step.sireIndex,
        sireNodeId: sireEntry ? sireEntry.nodeId || null : null,
        sireName: sireEntry ? sireEntry.name : "",
        sireSubName: sireSubNameOf(sireEntry),
      };

      var sireRecord = input.resolveHorse ? input.resolveHorse(sireEntry) : null;
      var sireBoard = null;
      if (sireRecord) {
        try {
          sireBoard = expandHorseBoard(sireRecord, input.brosData);
        } catch (error) {
          sireBoard = null;
        }
      }

      if (!sireBoard && step.sireIndex === 0) {
        // 種牡馬側の16マスは、画面の種牡馬（★N薄めのようにマスターに無い馬を含む）の
        // 5代血統そのもの。全枠が埋まっていることは冒頭で確かめてあるので、
        // マスターから組んだ血統と同じように通常判定に使える。
        sireBoard = sliceSireBoard(selected, 0);
      }

      if (!sireBoard) {
        // 血統マスターに無い種牡馬。完全な血統は組めないが、画面のセル情報（浅い血統）
        // だけでも危険な配合は見逃したくないので、fallbackBoard で危険判定だけ試みる。
        // 危険と分からなかった場合は「判定不能」のまま（安全とは断定しない）。
        var fallbackBoard = sliceSireBoard(selected, step.sireIndex);
        var fallbackDangerous = false;
        if (fallbackBoard[0] && mareBoard && mareBoard[1]) {
          try {
            var fallbackStepSelected = buildStepSelected(fallbackBoard, mareBoard);
            var fallbackCrossResult = judgeInbreed(
              fallbackStepSelected,
              input.inbreedExceptions || [],
              input.nodeTable || null,
              diagnosisResolver
            );
            fallbackDangerous = fallbackCrossResult.dangerous === true;
          } catch (error) {
            fallbackDangerous = false;
          }
        }
        steps.push(
          createStepResult(stepBase, {
            status: fallbackDangerous ? "danger" : "unknown",
            isDangerous: fallbackDangerous,
            reasonCode: "MISSING_SIRE_DATA",
          })
        );
        if (!fallbackBoard[0] || step.isFinalStep) {
          appendBlockedLaterSteps(steps, plan, selected, i + 1);
          break;
        }
        mareBoard = composeStepMare(fallbackBoard, mareBoard, step.stepNo);
        mareLabel = "工程" + step.stepNo + "産駒（仮想繁殖牝馬）";
        continue;
      }
      if (!mareBoard || !mareBoard[1]) {
        steps.push(createStepResult(stepBase, { reasonCode: "MISSING_MARE_DATA" }));
        appendBlockedLaterSteps(steps, plan, selected, i + 1);
        break;
      }

      try {
        var stepSelected = buildStepSelected(sireBoard, mareBoard);
        var crossResult = judgeInbreed(
          stepSelected,
          input.inbreedExceptions || [],
          input.nodeTable || null,
          diagnosisResolver
        );
        var operands = buildTheoryOperands(stepSelected);
        var matched = theory.detectMatchedTheories(operands.sire, operands.dam, {
          sameNameSpecialChecks: crossResult.sameNameSpecialChecks,
          selected: stepSelected,
          dangerous: crossResult.dangerous === true,
        });
        // 表示優先順位が将来変わっても危険情報を失わないよう、成立理論一覧で判定する。
        var isDangerous = matched.indexOf("DANGEROUS") !== -1;

        steps.push(
          createStepResult(stepBase, {
            status: isDangerous ? "danger" : "safe",
            matchedTheories: matched,
            displayedTheory: theory.selectDisplayedTheory(matched, priority),
            isDangerous: isDangerous,
          })
        );
      } catch (error) {
        if (window.Dabimas.debug) {
          console.warn("plan diagnosis failed", step.stepNo, error);
        }
        steps.push(createStepResult(stepBase, { reasonCode: "EVALUATION_ERROR" }));
        appendBlockedLaterSteps(steps, plan, selected, i + 1);
        break;
      }

      if (!step.isFinalStep) {
        mareBoard = composeStepMare(sireBoard, mareBoard, step.stepNo);
        mareLabel = "工程" + step.stepNo + "産駒（仮想繁殖牝馬）";
      }
    }
    return steps;
  }

  window.Dabimas.logic.plan.maternalSireCell = maternalSireCell;
  window.Dabimas.logic.plan.isPedigreeTableComplete = isPedigreeTableComplete;
  window.Dabimas.logic.plan.detectPlan = detectPlan;
  window.Dabimas.logic.plan.detectSireSidePlan = detectSireSidePlan;
  window.Dabimas.logic.plan.detectThinChainPlans = detectThinChainPlans;
  window.Dabimas.logic.plan.isBuiltStallion = isBuiltStallion;
  window.Dabimas.logic.plan.expandHorseBoard = expandHorseBoard;
  window.Dabimas.logic.plan.composeVirtualMareBoard = composeVirtualMareBoard;
  window.Dabimas.logic.plan.sliceMareBoard = sliceMareBoard;
  window.Dabimas.logic.plan.buildStepSelected = buildStepSelected;
  window.Dabimas.logic.plan.buildDiagnosisSummary = buildDiagnosisSummary;
  window.Dabimas.logic.plan.createSnapshotHash = createSnapshotHash;
  window.Dabimas.logic.plan.diagnoseBreedingPlan = diagnoseBreedingPlan;
})(window);
