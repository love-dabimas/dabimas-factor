/**
 * このコンポーネントの役割:
 * - 血統表の1セルぶんの「モバイル向け馬選択ダイアログ」部品。
 * - horse-cell（親）にある検索トリガーのボタンから開かれ、検索・候補一覧・
 *   選択・クリアをこのダイアログの中だけで完結させる。
 * - 選択・クリアが確定したら "horse-change" イベントで
 *   { index, sex, localIndex, horse }（horse は null のときクリア）を
 *   親へ知らせる（localIndex = index - sex * 16）。実際の onChange 呼び出しは
 *   horse-cell 側が担当する（desktop-horse-autocomplete と同じ経路）。
 * - 検索トリガーの見た目（ボタン本体・選択済みラベル）は horse-cell 側に残す。
 *   理由は下の「このコンポーネントに置かない処理」を参照。
 *
 * このコンポーネントに置かない処理:
 * - トリガーボタン本体（`.exp-mobile-horse-trigger`）。
 *   css/mobile.css の `.exp-mobile-autocomplete-root.inbreed > .exp-mobile-horse-trigger`
 *   等が「horse-cell の描画するルート要素の直下（direct child）」を前提にした
 *   セレクタになっているため、ここでボタンをラップすると
 *   （Vue コンポーネントは単一ルート要素が必須なため、ボタンと v-dialog を
 *   両方ルートに置くには何らかの要素で包む必要がある）直下関係が崩れて
 *   クロス発生時の赤字装飾が効かなくなる。そのため v-dialog 自体を
 *   このコンポーネントの単一ルートにし、トリガーボタンは horse-cell に
 *   残して `$refs` 経由で `openMobileEditor()` を呼んでもらう形にした
 *   （docs/index-split-completion-plan.md Phase 3-4 実施時に判明した、
 *   計画書 §7.4 からの意図的な変更点）。
 * - PC 向け v-autocomplete（desktop-horse-autocomplete の仕事）。
 *
 * IME まわりの不変条件（変更禁止。docs/index-split-completion-plan.md §7.0）:
 * - v-for の :key は getHorseListKey（WeakMap による instance 単位採番）を使う。
 * - クエリ同期は DOM 実値ベースの debounce ＋変換中 700ms フォールバック。
 * - isComposing === false の input で合成フラグを自己修復する。
 * - Enter 判定は event.isComposing 優先、@keydown.enter.prevent は使わない。
 * - 検索 input は手動 :value バインド（v-model にしない）。
 * - runAfterMobileDialogClose（選択後にダイアログを閉じてから親処理を走らせる）。
 */
(function (window, Vue) {
  window.Dabimas = window.Dabimas || {};
  window.Dabimas.components = window.Dabimas.components || {};

  // v-forの:key用に、馬オブジェクトごとの一意で安定したキーを採番する。
  // データにはid空＋同名(キタサンブラック等)で内容が完全一致する馬が複数あり、
  // 内容ベースのkeyだとVueのkeyed diffが重複keyで破綻してリストが正しく
  // 更新されない/ダイアログが閉じない等の不具合を起こすため、instance単位で一意化する。
  var horseListKeyCache = new WeakMap();
  var horseListKeySeq = 0;

  // 候補の行をこの時間押し続けたら長押しとみなし、その馬の血統表を開く（馬は選ばない）。
  var OPTION_LONG_PRESS_MS = 500;
  // 候補一覧は一度に全部描くと重いので、この件数ずつ描き足す。
  // 一覧の下まで来たら次の分を足すので、スクロールすれば全件たどれる。
  var MOBILE_LIST_PAGE = 60;

  // index.html のモジュールスコープにあった定数を同名で再宣言する。
  var INDEX_TO_ROW_NUMBER = window.Dabimas.constants.pedigreeIndexes.INDEX_TO_ROW_NUMBER;

  var MobileHorsePicker = {
    props: {
      /** index はこのセルが血統表の何行目かを表す（0〜31）。 */
      index: {
        type: Number,
        required: true,
      },
      /** sex は 0=父側 / 1=母側（horse-cell の computed sex をそのまま渡す）。 */
      sex: {
        type: Number,
        required: true,
      },
      /** selected は32行ぶんの選択済み馬の配列（root app の this.selected）。 */
      selected: {
        type: Array,
        required: true,
      },
      /** lists はこのセルの候補一覧（horse-cell の computed lists をそのまま渡す）。 */
      lists: {
        type: Array,
        required: true,
      },
      /** placeholderText は検索欄のプレースホルダー文言（horse-cell の computed をそのまま渡す）。 */
      placeholderText: {
        type: String,
        default: "",
      },
    },
    data() {
      return {
        mobileDialogVisible: false,
        mobileQueryInput: "",
        mobileQuery: "",
        mobileSearchCompositionActive: false,
        mobileQuerySyncTimer: null,
        // 候補の行の長押し（血統表を開く）の状態。
        optionPressTimer: null,
        optionPressStart: null,
        optionLongPressFired: false,
        // 候補一覧に描いている件数。スクロールで MOBILE_LIST_PAGE ずつ増える。
        mobileListLimit: MOBILE_LIST_PAGE,
      };
    },
    beforeDestroy() {
      this.clearMobileQuerySyncTimer();
      this.clearOptionPressTimer();
    },
    template: `
      <v-dialog
        v-model="mobileDialogVisible"
        content-class="exp-mobile-picker-dialog"
        max-width="560"
      >
        <v-card>
          <div class="exp-mobile-picker-header">
            <div>
              <div class="exp-mobile-picker-title">{{ mobileDialogTitle }}</div>
              <div class="exp-mobile-picker-subtitle">{{ mobileDialogContextLabel }}</div>
            </div>
            <div class="exp-mobile-picker-actions">
              <button type="button" class="exp-mobile-picker-action exp-mobile-picker-action--musume" @click="openMusumeSearch">条件で探す</button>
              <button
                v-if="selected[index]"
                type="button"
                class="exp-mobile-picker-action exp-mobile-picker-action--clear"
                @click="clearMobileHorse"
              >クリア</button>
              <button
                type="button"
                class="exp-mobile-picker-action exp-mobile-picker-action--close"
                @click="closeMobileEditor"
              >閉じる</button>
            </div>
          </div>
          <div class="exp-mobile-picker-body">
            <div class="exp-mobile-fav-only-row">
              <button type="button" class="exp-mobile-fav-only-chip"
                :class="{ 'is-on': favoritesOnly }" :aria-pressed="favoritesOnly ? 'true' : 'false'"
                @click="toggleFavoritesOnly"
              ><i :class="['mdi', favoritesOnly ? 'mdi-heart' : 'mdi-heart-outline']"></i> お気に入りのみ（{{ favoriteCount }}）</button>
            </div>
            <label
              class="exp-mobile-search-label"
              :for="mobileInputId"
            >候補を検索</label>
            <div class="exp-mobile-search-shell">
              <i class="mdi mdi-magnify"></i>
              <input
                :id="mobileInputId"
                ref="mobileSearchInput"
                :value="mobileQueryInput"
                class="exp-mobile-search-input"
                type="text"
                :placeholder="placeholderText"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                inputmode="search"
                lang="ja"
                :aria-busy="mobileSearchCompositionActive ? 'true' : 'false'"
                enterkeyhint="search"
                @input="onMobileSearchInput"
                @compositionstart="onMobileCompositionStart"
                @compositionend="onMobileCompositionEnd"
                @keydown.enter="onMobileSearchEnter"
              />
              <button
                v-if="mobileQueryInput"
                type="button"
                class="exp-mobile-search-clear"
                @click="clearMobileQuery"
              >クリア</button>
            </div>
            <div ref="mobileOptionList" class="exp-mobile-option-list" @scroll="onMobileListScroll">
              <button
                v-for="horse in filteredMobileLists"
                :key="getHorseListKey(horse)"
                type="button"
                :class="[
                  'exp-mobile-option-btn',
                  { 'exp-mobile-option-btn--selected': isSelectedHorse(horse) }
                ]"
                @pointerdown="onOptionPressStart($event, horse)"
                @pointermove="onOptionPressMove"
                @pointerup="onOptionPressEnd"
                @pointerleave="onOptionPressEnd"
                @pointercancel="onOptionPressEnd"
                @contextmenu.prevent
                @click="onOptionClick(horse)"
              >
                <div class="exp-option-item">
                  <span
                    v-if="getHorseBadges(horse).length"
                    class="exp-horse-badges"
                  >
                    <span
                      v-for="badge in getHorseBadges(horse)"
                      :key="badge.key"
                      :class="['exp-horse-badge', badge.className]"
                      :title="badge.title"
                    >{{ badge.text }}</span>
                  </span>
                  <span class="exp-option-label exp-mobile-option-name">
                    {{ getHorseListText(horse) }}<span v-if="releaseLabel(horse)" class="exp-option-release">{{ releaseLabel(horse) }}</span>
                  </span>
                  <span
                    v-for="(factor, factorIndex) in getHorseFactorBadges(horse)"
                    :key="getHorseListKey(horse) + '-factor-' + factorIndex"
                    :class="['exp-option-factor-badge', factor.className]"
                  >{{ factor.text }}</span>
                  <!-- メモを書く鉛筆。押しても馬は選ばない（行のボタンの中なので span にする）。 -->
                  <span
                    v-if="canWriteMemo(horse)"
                    role="button"
                    aria-label="メモを書く"
                    class="exp-option-memo-btn"
                    :class="{ 'exp-option-memo-btn--filled': !!horseMemo(horse) }"
                    @click.stop="openMemo(horse)"
                  ><v-icon class="exp-option-memo-btn-icon">{{ horseMemo(horse) ? 'mdi-note-text' : 'mdi-pencil-outline' }}</v-icon></span>
                </div>
                <!-- 馬のメモ（自家製馬は配合の保存の画面のメモ）の 1 行目 -->
                <div v-if="horseMemo(horse)" class="exp-option-memo">{{ horseMemo(horse) }}</div>
              </button>
              <button
                v-if="mobileListHasMore"
                type="button"
                class="exp-mobile-option-more"
                @click="showMoreMobileList"
              >さらに表示</button>
              <div
                v-if="filteredMobileLists.length === 0"
                class="exp-mobile-option-empty"
              >
                該当するデータはありません
              </div>
            </div>
          </div>
        </v-card>
      </v-dialog>
    `,
    computed: {
      favoritesOnly() { return window.Dabimas.favorites.state.only; },
      favoriteCount() { return window.Dabimas.favorites.state.count; },
      mobileDialogTitle() {
        if (this.sex === 1 && this.index % 16 === 0) {
          return "繁殖牝馬を選択";
        }
        if ([3, 5, 7, 9, 11, 13, 15].includes(this.index % 16)) {
          return "種牡馬 / 繁殖牝馬を選択";
        }
        return "種牡馬を選択";
      },
      mobileDialogContextLabel() {
        const sideLabel = this.sex === 0 ? "種牡馬検索" : "繁殖牝馬検索";
        const rowNumber = INDEX_TO_ROW_NUMBER[Number(this.index) || 0] || "";
        return rowNumber ? `${sideLabel} ${rowNumber}` : sideLabel;
      },
      // 選択済みの馬名。検索欄の初期値として使う（未選択なら空文字）。
      mobileCurrentSelectionText() {
        const horse = this.selected[this.index];
        if (!horse) {
          return "";
        }
        return this.getHorseSelectedText(horse) || "";
      },
      mobileInputId() {
        return `exp-mobile-search-${this.index}`;
      },
      filteredMobileLists() {
        return this.mobileListPage.items;
      },
      mobileListHasMore() {
        return this.mobileListPage.hasMore;
      },
      mobileListPage() {
        const favorites = window.Dabimas.favorites;
        const only = favorites.state.only;
        // お気に入りの集合は Set でリアクティブでないため、version を読んで再計算の依存を張る。
        void favorites.state.version;
        const source = Array.isArray(this.lists) ? this.lists : [];
        const normalizedQuery = this.normalizeSearchText(this.mobileQuery);
        const limit = only ? Infinity : (this.mobileListLimit || MOBILE_LIST_PAGE);
        const filtered = [];
        let hasMore = false;

        for (let i = 0; i < source.length; i++) {
          const horse = source[i];
          if (!horse || horse.disabled) {
            continue;
          }
          if (only && !favorites.passesFavoritesOnly(horse)) {
            continue;
          }
          if (
            normalizedQuery &&
            !this.getHorseSearchIndexText(horse).includes(normalizedQuery)
          ) {
            continue;
          }
          if (filtered.length >= limit) {
            hasMore = true;
            break;
          }
          filtered.push(horse);
        }

        return { items: filtered, hasMore: hasMore };
      },
    },
    watch: {
      // 絞り込みが変わったら、一覧は先頭から描き直す。
      mobileQuery() {
        this.resetMobileListPaging();
      },
    },
    methods: {
      resetMobileListPaging() {
        this.mobileListLimit = MOBILE_LIST_PAGE;
        const list = this.$refs.mobileOptionList;
        if (list) {
          list.scrollTop = 0;
        }
      },
      showMoreMobileList() {
        this.mobileListLimit += MOBILE_LIST_PAGE;
      },
      // 一覧の下端の手前まで来たら、次の分を描き足す。
      onMobileListScroll(event) {
        if (!this.mobileListHasMore) {
          return;
        }
        const list = event.target;
        if (list.scrollTop + list.clientHeight >= list.scrollHeight - 400) {
          this.showMoreMobileList();
        }
      },
      // ===== 候補の行の長押しで、その馬の血統表を開く =====
      clearOptionPressTimer() {
        if (this.optionPressTimer) {
          clearTimeout(this.optionPressTimer);
          this.optionPressTimer = null;
        }
      },
      onOptionPressStart(event, horse) {
        this.optionLongPressFired = false;
        this.clearOptionPressTimer();
        if (!horse || (event.button !== undefined && event.button !== 0)) {
          return;
        }
        this.optionPressStart = { x: event.clientX, y: event.clientY };
        this.optionPressTimer = setTimeout(() => {
          this.optionPressTimer = null;
          this.optionLongPressFired = true;
          this.$root.openHorsePedigreePreview(horse);
        }, OPTION_LONG_PRESS_MS);
      },
      // 一覧をスクロールしようとして指が動いたら、長押しにしない。
      onOptionPressMove(event) {
        if (!this.optionPressTimer || !this.optionPressStart) {
          return;
        }
        var dx = event.clientX - this.optionPressStart.x;
        var dy = event.clientY - this.optionPressStart.y;
        if (dx * dx + dy * dy > 100) {
          this.clearOptionPressTimer();
        }
      },
      onOptionPressEnd() {
        this.clearOptionPressTimer();
      },
      onOptionClick(horse) {
        // 長押しで血統表を開いたときは、指を離したときのクリックで馬を選ばない。
        if (this.optionLongPressFired) {
          this.optionLongPressFired = false;
          return;
        }
        this.selectMobileHorse(horse);
      },
      // 馬のメモ（vue/logic/horses/horse-memo.js）。
      horseMemo(horse) {
        void window.Dabimas.logic.horses.horseMemo.state.memos;
        return this.$root.getHorseMemo(horse);
      },
      canWriteMemo(horse) {
        return this.$root.canWriteHorseMemo(horse);
      },
      openMemo(horse) {
        this.$root.openHorseMemoEditor(horse);
      },
      openMusumeSearch() {
        this.$root.$emit("musume:open-search", { index: this.index, label: this.mobileDialogContextLabel, select: this.selectMobileHorse });
      },
      toggleFavoritesOnly() {
        const favorites = window.Dabimas.favorites;
        return favorites.setOnly(!favorites.state.only);
      },
      normalizeSearchText(text) {
        return window.Dabimas.logic.horses.normalizeSearchText(text);
      },
      getHorseKey(horse) {
        return window.Dabimas.logic.horses.getHorseKey(horse);
      },
      // v-forの:key専用。馬オブジェクトのinstance単位で一意かつ安定なキーを返す。
      // （内容一致の重複馬でもkeyが衝突しないようにし、keyed diffの破綻を防ぐ）
      getHorseListKey(horse) {
        if (!horse || typeof horse !== "object") {
          return "empty";
        }
        let key = horseListKeyCache.get(horse);
        if (key === undefined) {
          key = "h" + ++horseListKeySeq;
          horseListKeyCache.set(horse, key);
        }
        return key;
      },
      getHorseBadges(horse) {
        return window.Dabimas.logic.horses.getHorseBadges(horse);
      },
      releaseLabel(horse) {
        return window.Dabimas.logic.horses.getReleaseLabel(horse);
      },
      getHorseNameText(horse) {
        return window.Dabimas.logic.horses.getHorseNameText(horse);
      },
      getHorseListText(horse) {
        return this.getHorseNameText(horse);
      },
      getHorseSelectedText(horse) {
        return this.getHorseNameText(horse);
      },
      getHorseSearchIndexText(horse) {
        return window.Dabimas.logic.horses.getHorseSearchIndexText(horse);
      },
      getHorseFactorBadges(horse) {
        return window.Dabimas.logic.horses.getHorseFactorBadges(horse);
      },
      clearMobileQuerySyncTimer() {
        if (this.mobileQuerySyncTimer) {
          clearTimeout(this.mobileQuerySyncTimer);
          this.mobileQuerySyncTimer = null;
        }
      },
      resetMobileQuery() {
        this.clearMobileQuerySyncTimer();
        this.mobileQueryInput = "";
        this.mobileQuery = "";
        this.mobileSearchCompositionActive = false;
      },
      getMobileInputValue(event) {
        return event &&
          event.target &&
          typeof event.target.value === "string"
          ? event.target.value
          : "";
      },
      // DOMの実値を基準に検索クエリを同期する。compositionイベントの発火に
      // 依存しないため、iOS標準IMEでもサードパーティIME(flick等)でも確実に反映される。
      syncMobileQueryFromDom() {
        const input = this.$refs.mobileSearchInput;
        const value =
          input && typeof input.value === "string"
            ? input.value
            : this.mobileQueryInput;
        this.mobileQueryInput = value;
        this.mobileQuery = value;
      },
      scheduleMobileQuerySync(delay = 120) {
        this.clearMobileQuerySyncTimer();
        if (delay <= 0) {
          this.syncMobileQueryFromDom();
          return;
        }
        this.mobileQuerySyncTimer = setTimeout(() => {
          this.mobileQuerySyncTimer = null;
          this.syncMobileQueryFromDom();
        }, delay);
      },
      runAfterMobileDialogClose(callback) {
        const invoke = () => {
          if (typeof callback === "function") {
            callback();
          }
        };
        this.$nextTick(() => {
          if (
            typeof window !== "undefined" &&
            typeof window.requestAnimationFrame === "function"
          ) {
            window.requestAnimationFrame(invoke);
            return;
          }
          setTimeout(invoke, 0);
        });
      },
      // 選択済みの馬名を検索欄の初期値に入れる（PCのv-autocompleteと同じ見せ方）。
      // 候補一覧は全件見せたいのでmobileQuery（絞り込み条件）は空のままにし、
      // 開いた直後は全選択して「そのまま打てば置き換わる」状態にする。
      primeMobileQueryFromSelection() {
        this.resetMobileQuery();
        this.mobileQueryInput = this.mobileCurrentSelectionText;
      },
      // horse-cell側のトリガーボタンから $refs 経由で呼ばれる（このコンポーネントの
      // 公開エントリポイント）。
      openMobileEditor() {
        this.mobileDialogVisible = true;
        this.resetMobileListPaging();
        this.primeMobileQueryFromSelection();
        this.$nextTick(() => {
          const input = this.$refs.mobileSearchInput;
          if (!input) {
            return;
          }
          if (typeof input.focus === "function") {
            input.focus();
          }
          if (this.mobileQueryInput && typeof input.select === "function") {
            input.select();
          }
        });
      },
      closeMobileEditor() {
        this.mobileDialogVisible = false;
        this.resetMobileQuery();
      },
      // 選択確定・クリアはdesktop-horse-autocompleteと同じhorse-changeペイロード
      // （{index, sex, localIndex, horse}）をemitする。実際の
      // this.onChange(sex, localIndex, horse)呼び出しは親（horse-cell）が行う
      // （元実装はここでthis.onChangeを直接呼んでいた。構造上必要な最小限の置換）。
      emitHorseChange(horse) {
        const localIndex = this.index - this.sex * 16;
        this.$emit("horse-change", {
          index: this.index,
          sex: this.sex,
          localIndex,
          horse,
        });
      },
      clearMobileHorse() {
        this.resetMobileQuery();
        this.mobileDialogVisible = false;
        this.runAfterMobileDialogClose(() => {
          this.emitHorseChange(null);
        });
      },
      selectMobileHorse(horse) {
        if (!horse || horse.disabled) {
          return;
        }
        this.resetMobileQuery();
        this.mobileDialogVisible = false;
        this.runAfterMobileDialogClose(() => {
          this.emitHorseChange(horse);
        });
      },
      onMobileSearchInput(event) {
        // iOSサードパーティIME(flick等)対策:
        // compositionendが発火しない/isComposing=false のinputが来た場合は、
        // 合成は終了したものとみなしてフラグを補正する（合成状態のまま固まるのを防ぐ）。
        if (
          event &&
          event.isComposing === false &&
          this.mobileSearchCompositionActive
        ) {
          this.mobileSearchCompositionActive = false;
          if (event.target) {
            event.target.composing = false;
          }
          // 非合成状態に補正した直後の再描画でvalueが古い値に書き戻されるのを防ぐため、
          // モデルをDOM実値に合わせておく。
          this.mobileQueryInput = this.getMobileInputValue(event);
        }
        // クエリ同期はcompositionイベントに依存せずdebounceで行う。
        // 変換中は確定待ちで長めの保険のみ（標準IMEはcompositionendで即時反映される）。
        // compositionendが来ない端末でも、この保険で最終的に必ず反映される。
        this.scheduleMobileQuerySync(
          this.mobileSearchCompositionActive ? 700 : 120
        );
      },
      onMobileSearchEnter(event) {
        // IME変換確定中はEnterのデフォルト動作（変換確定）を妨げない。
        // event.isComposing を優先し、無い場合のみ自前フラグで判定する。
        const composing = event
          ? event.isComposing === true
          : this.mobileSearchCompositionActive;
        if (composing) {
          return;
        }
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
        this.selectFirstMobileHorse();
      },
      onMobileCompositionStart(event) {
        this.mobileSearchCompositionActive = true;
        // IME変換中はVueによるvalue書き戻しを抑止する（v-modelと同等のガード）
        if (event && event.target) {
          event.target.composing = true;
        }
      },
      onMobileCompositionEnd(event) {
        this.mobileSearchCompositionActive = false;
        // 変換確定後はvalue書き戻しを再開する
        if (event && event.target) {
          event.target.composing = false;
        }
        // DOM実値から即時同期する
        this.scheduleMobileQuerySync(0);
      },
      clearMobileQuery() {
        this.resetMobileQuery();
        this.$nextTick(() => {
          const input = this.$refs.mobileSearchInput;
          if (input && typeof input.focus === "function") {
            input.focus();
          }
        });
      },
      selectFirstMobileHorse() {
        // 変換中の判定は呼び出し元(onMobileSearchEnter)で済んでいるため、ここでは
        // 合成フラグに依存しない（flick等でフラグが残っても選択できるようにする）。
        // 検索欄には選択済みの馬名が初期表示されるため、絞り込みが未入力のまま
        // Enterが来たとき（＝一覧の先頭が意図した馬とは限らないとき）は何もしない。
        if (!this.mobileQuery) {
          return;
        }
        if (this.filteredMobileLists.length > 0) {
          this.selectMobileHorse(this.filteredMobileLists[0]);
        }
      },
      isSelectedHorse(horse) {
        const current = this.selected[this.index];
        return this.getHorseKey(current) !== "" &&
          this.getHorseKey(current) === this.getHorseKey(horse);
      },
    },
  };

  window.Dabimas.components.MobileHorsePicker = MobileHorsePicker;
  Vue.component("mobile-horse-picker", MobileHorsePicker);
})(window, window.Vue);
