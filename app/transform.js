// 來源：projects/團隊儀表板/gas/Transform.js（和 GAS 版同一份，由 build.py 複製）
/**
 * 團隊儀表板：試算表資料轉換（純函式，不呼叫任何 Apps Script 服務）。
 *
 * 在 Apps Script 裡是全域物件 TeamTransform；在 Node 裡用 require() 取得，方便寫測試。
 * 日期格式化由呼叫端注入（Apps Script 用 Utilities.formatDate），所以這裡不依賴時區設定。
 */
var TeamTransform = (function () {
  'use strict';

  /** 三個主要分頁與前端會用到的欄位。缺的欄位會補成空字串，讓前端拿到一致的結構。 */
  var SCHEMA = {
    '成員': ['代號', '名字', '職稱', '一句話介紹', '專長', '目前狀態', '目前任務', '狀態更新時間'],
    '任務': ['任務ID', '專案', '任務', '負責人', '狀態', '進度', '開始日', '預計完成', '最新進度', '更新時間',
      '選項', '小陳建議', '決定內容'],
    '溝通紀錄': ['時間', '從', '到', '類型', '內容摘要', '相關任務']
  };

  /** 卓倫在儀表板上做的決定（submitDecision 寫入、小陳用 dashboard.py 標成已處理）。不直接輸出給前端，而是併進各任務的 decision。 */
  var DECISION_SHEET = '卓倫決定';
  var DECISION_COLUMNS = ['決定ID', '任務ID', '選擇', '留言', '送出時間', '狀態', '處理時間', '處理備註'];
  var DECISION_STATUS = { NEW: '新決定', WITHDRAWN: '已撤回', HANDLED: '小陳已處理' };
  /** 任務沒有設定「選項」時，只接受這兩個選擇。 */
  var DEFAULT_OPTIONS = ['同意', '不同意'];
  /** 只有這個狀態的任務可以送出決定。 */
  var WAITING_STATUS = '等待卓倫';
  var COMMENT_MAX = 500;
  /** 成員「目前狀態」填這個值＝已併入其他成員，儀表板不顯示。 */
  var MERGED_STATUS = '已合併';

  /*
   * 2026-11-16（T110）：儀表板的「跟小陳說」對話與專案動作已取消。「給小陳」分頁的舊資料保留在試算表裡，
   * 但儀表板不再讀寫它（不在 SHEETS 裡）。
   */

  /** 專案進度表（小陳用 scripts/dashboard.py project 更新）。 */
  var PROJECT_SHEET = '專案';
  var PROJECT_COLUMNS = ['專案名稱', '狀態', '目標', '負責', '優先', '期限', '建立時間', '備註'];
  /** 後來加的選用欄位：試算表沒有這些欄位時補空字串、不算警告（dashboard.py init-sheets 會補上標題）。 */
  var PROJECT_OPTIONAL_COLUMNS = ['進度', '最新進度', '更新時間', '燈號'];
  var PROJECT_STATUS = { ACTIVE: '進行中', WAITING: '等卓倫', PAUSED: '暫停', CLOSED: '已結案' };
  /** 燈號：red 卡住、yellow 等卓倫或要注意、green 順利；paused、done 是暫停與已結案（灰色，不算紅黃綠）。 */
  var LIGHTS = { RED: 'red', YELLOW: 'yellow', GREEN: 'green', PAUSED: 'paused', DONE: 'done' };
  /** 「燈號」欄可以填的字（不分大小寫）。空白＝自動判斷。 */
  var LIGHT_WORDS = { '紅': 'red', '紅燈': 'red', '卡住': 'red', 'red': 'red', '黃': 'yellow', '黃燈': 'yellow', '注意': 'yellow',
    'yellow': 'yellow', '綠': 'green', '綠燈': 'green', '順利': 'green', 'green': 'green' };

  var STATUS_SHEET = '小陳狀態';
  var STATUS_COLUMNS = ['最後上線'];
  /** 最後上線在幾分鐘內算「上線中」。 */
  var ONLINE_MINUTES = 10;

  /** 每分鐘最多寫入幾次（防誤觸連點）。 */
  var RATE_LIMIT = 20;
  var RATE_WINDOW_MS = 60000;

  /** 所有分頁（讀取順序）與欄位。 */
  var COLUMNS = {};
  Object.keys(SCHEMA).forEach(function (n) { COLUMNS[n] = SCHEMA[n]; });
  COLUMNS[DECISION_SHEET] = DECISION_COLUMNS;
  COLUMNS[PROJECT_SHEET] = PROJECT_COLUMNS.concat(PROJECT_OPTIONAL_COLUMNS);
  COLUMNS[STATUS_SHEET] = STATUS_COLUMNS;
  var SHEETS = Object.keys(COLUMNS);
  /** 缺少時不列入警告的欄位。 */
  var OPTIONAL_COLUMNS = {};
  OPTIONAL_COLUMNS[PROJECT_SHEET] = PROJECT_OPTIONAL_COLUMNS;
  /** 要另外讀顯示文字（FORMATTED_VALUE）的分頁：「進度」是百分比格式時，顯示文字才會是「70%」。 */
  var DISPLAY_SHEETS = ['任務', PROJECT_SHEET];
  /** 卓倫可以寫入的文字欄位：讀回時去掉防公式注入加的 '。 */
  var USER_TEXT_COLUMNS = { '選擇': 1, '留言': 1 };

  /** 日期欄位：字串會整理成 yyyy-MM-dd 或 yyyy-MM-dd HH:mm；Date 物件會轉成字串。 */
  var DATE_COLUMNS = {
    '開始日': 1, '預計完成': 1, '更新時間': 1, '時間': 1, '送出時間': 1, '處理時間': 1,
    '回覆時間': 1, '期限': 1, '建立時間': 1, '最後上線': 1, '狀態更新時間': 1
  };

  /** 成員顯示狀態（由手動狀態與任務推算）。 */
  var MEMBER_DISPLAY = { WORKING: '工作中', BUSY: '有任務進行中', WAITING: '等你決定', IDLE: '待命' };
  /** 手動標「工作中」超過幾小時沒更新，就不再視為工作中（避免忘記關掉一直亮著）。 */
  var WORKING_STALE_HOURS = 6;
  var OPEN_TASK_STATUSES = ['進行中', '審核中', '退回修改'];

  /** 數字欄位：輸出數字（空白輸出空字串）。 */
  var PERCENT_COLUMNS = { '進度': 1 };

  var DATE_RE = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function isDate(v) {
    return Object.prototype.toString.call(v) === '[object Date]';
  }

  function isBlank(v) {
    return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
  }

  /**
   * 把日期字串整理成補零的標準格式；看不懂的字串原樣回傳（前端會顯示原文或當作沒有日期）。
   * 例：2026/10/7 → 2026-10-07；2026-10-17 9:05 → 2026-10-17 09:05
   */
  function normalizeDateString(s) {
    var t = String(s).trim();
    var m = t.match(DATE_RE);
    if (!m) return t;
    var mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return t;
    var out = m[1] + '-' + pad2(mo) + '-' + pad2(d);
    if (m[4] !== undefined) {
      var h = +m[4], mi = +m[5];
      if (h > 23 || mi > 59) return t;
      out += ' ' + pad2(h) + ':' + pad2(mi);
    }
    return out;
  }

  /**
   * Date → 字串。formatDate(date, pattern) 由呼叫端提供（已套用時區）。
   * 午夜的日期只輸出日期；試算表的「純時間」儲存格（1899 年）只輸出時間。
   */
  function formatDateValue(d, formatDate) {
    if (isNaN(d.getTime())) return '';
    var full = formatDate(d, 'yyyy-MM-dd HH:mm');
    if (+full.slice(0, 4) < 1900) return full.slice(11);
    return full.slice(11) === '00:00' ? full.slice(0, 10) : full;
  }

  /** 進度：接受 70、"70"、"70%"、百分比格式儲存格的 0.7（numberFormat）。輸出 0–100 的數字；空白或看不懂輸出空字串。 */
  function toPercent(v, numberFormat) {
    if (isBlank(v)) return '';
    var n;
    if (typeof v === 'number') {
      n = v;
      if (numberFormat && numberFormat.indexOf('%') !== -1) n = v * 100;
    } else {
      var s = String(v).trim().replace(/[％%]$/, '').trim();
      if (!/^-?\d+(\.\d+)?$/.test(s)) return '';
      n = parseFloat(s);
    }
    if (!isFinite(n)) return '';
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  /**
   * 試算表日期序號（Sheets API dateTimeRenderOption=SERIAL_NUMBER）→ 字串。
   * 序號是「1899-12-30 起算的天數」，代表試算表時區的當地時間，所以直接用 UTC 計算、不用再換時區。
   * 午夜只輸出日期；小於 1（純時間儲存格）只輸出時間。四捨五入到秒再取到分，避免 15:19:59.999 這種誤差。
   */
  function serialToString(n) {
    if (!isFinite(n)) return '';
    var secs = Math.round(n * 86400);
    var d = new Date(Date.UTC(1899, 11, 30) + secs * 1000);
    if (isNaN(d.getTime())) return '';
    var date = d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
    var time = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    if (n < 1 && n >= 0) return time;
    return time === '00:00' ? date : date + ' ' + time;
  }

  function toCell(header, v, numberFormat, formatDate, displayValue) {
    if (PERCENT_COLUMNS[header]) {
      // 有顯示文字（FORMATTED_VALUE）時以顯示文字為準：百分比格式的 0.7 會是「70%」。
      return toPercent(isBlank(displayValue) ? v : displayValue, numberFormat);
    }
    if (v === null || v === undefined) return '';
    if (isDate(v)) return formatDateValue(v, formatDate);
    if (DATE_COLUMNS[header] && typeof v === 'number') return serialToString(v);
    var s = (typeof v === 'string') ? v.trim() : String(v);
    if (DATE_COLUMNS[header] && s) return normalizeDateString(s);
    if (USER_TEXT_COLUMNS[header]) return unescapeFormula(s);
    return s;
  }

  /**
   * 把一個分頁的二維陣列（第一列是標題）轉成 [{標題: 值}]。
   * - 跳過整列空白的列。
   * - 標題前後空白會去掉；空白標題的欄位忽略；重複的標題以第一個為準。
   * - SCHEMA 裡有、但試算表沒有的欄位補空字串，並記在 missing。
   *
   * @param {Array<Array<*>>} values  getValues() 的結果
   * @param {Object} opts  {sheetName, formatDate, numberFormats?, displayValues?}
   *   displayValues：同一個分頁的 FORMATTED_VALUE（和 values 同樣的列與欄），目前只用在「進度」。
   * @return {{rows: Object[], missing: string[]}}
   */
  function sheetToRows(values, opts) {
    var expected = COLUMNS[opts.sheetName] || [];
    if (!values || !values.length) return { rows: [], missing: expected.slice() };
    var formats = opts.numberFormats || [];
    var display = opts.displayValues || [];
    var headers = values[0].map(function (h) { return isBlank(h) ? '' : String(h).trim(); });
    var colOf = {};
    headers.forEach(function (h, i) { if (h && !(h in colOf)) colOf[h] = i; });
    var keys = Object.keys(colOf);
    var missing = expected.filter(function (h) { return !(h in colOf); });

    var rows = [];
    for (var r = 1; r < values.length; r++) {
      var line = values[r] || [];
      var blank = true;
      for (var c = 0; c < line.length; c++) { if (!isBlank(line[c])) { blank = false; break; } }
      if (blank) continue;
      var obj = {};
      keys.forEach(function (h) {
        var i = colOf[h];
        obj[h] = toCell(h, line[i], (formats[r] || [])[i], opts.formatDate, (display[r] || [])[i]);
      });
      missing.forEach(function (h) { obj[h] = ''; });
      rows.push(obj);
    }
    return { rows: rows, missing: missing };
  }

  /** 'yyyy-MM-dd[ HH:mm]' → 可比較的字串；看不懂回傳 null。 */
  function sortKey(s) {
    if (!s) return null;
    var n = normalizeDateString(s);
    if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(n)) return null;
    return n.length === 10 ? n + ' 00:00' : n;
  }

  /** 取任務（或專案）「更新時間」與溝通紀錄「時間」中最新的一個。 */
  function latestUpdate(tasks, logs) {
    var best = null;
    tasks.forEach(function (t) { var k = sortKey(t['更新時間']); if (k && (!best || k > best)) best = k; });
    logs.forEach(function (l) { var k = sortKey(l['時間']); if (k && (!best || k > best)) best = k; });
    return best || '';
  }

  /**
   * 組成前端使用的 TEAM_DATA 結構。
   * @param {Object} sheets  {分頁名: {values, numberFormats?, displayValues?} 或 null（分頁不存在）}
   * @param {Object} opts    {formatDate, now: 'yyyy-MM-dd HH:mm'}
   */
  function buildTeamData(sheets, opts) {
    var out = {}, warnings = [], extra = {};
    var MISSING_HINT = {};
    MISSING_HINT[DECISION_SHEET] = '（儀表板上還不能做決定）';
    MISSING_HINT[PROJECT_SHEET] = '（專案進度表是空的）';
    MISSING_HINT[STATUS_SHEET] = '（看不到小陳是否上線）';
    SHEETS.forEach(function (name) {
      var s = sheets[name];
      var main = name in SCHEMA;
      if (!s) {
        if (main) out[name] = []; else extra[name] = [];
        warnings.push('找不到「' + name + '」分頁' + (MISSING_HINT[name] || ''));
        return;
      }
      var res = sheetToRows(s.values, {
        sheetName: name, formatDate: opts.formatDate,
        numberFormats: s.numberFormats, displayValues: s.displayValues
      });
      if (main) out[name] = res.rows; else extra[name] = res.rows;
      var optional = OPTIONAL_COLUMNS[name] || [];
      var missing = res.missing.filter(function (h) { return optional.indexOf(h) === -1; });
      if (missing.length && s.values && s.values.length) {
        warnings.push('「' + name + '」分頁缺少欄位：' + missing.join('、'));
      }
    });
    // 已合併的成員（例如 2026-11-26 文字美學官、網頁設計師併入創意總監、美術總監）：列留在試算表保留歷史，但不顯示成員卡。
    out['成員'] = out['成員'].filter(function (m) { return String(m['目前狀態'] || '').trim() !== MERGED_STATUS; });
    attachDecisions(out['任務'], extra[DECISION_SHEET]);
    deriveMemberStatus(out['成員'], out['任務'], opts.now);
    out.projects = projectViews(extra[PROJECT_SHEET], out['任務'], opts.now);
    out.xiaochen = xiaochenStatus(extra[STATUS_SHEET], opts.now);
    // 「更新時間」取任務、專案的更新時間與溝通紀錄中最新的一個。
    out['更新時間'] = latestUpdate(out['任務'].concat(extra[PROJECT_SHEET] || []), out['溝通紀錄']);
    out['讀取時間'] = opts.now || '';
    out['警告'] = warnings;
    return out;
  }

  /**
   * 把 Sheets API Values.batchGet 的回應整理成 buildTeamData 要的 sheets 結構。
   * @param {string[]} names  依序對應 raw.valueRanges 的分頁名稱（只含存在的分頁）
   * @param {Object} raw      UNFORMATTED_VALUE 的 batchGet 回應（names 為空時可以是 null）
   * @param {Object} display  FORMATTED_VALUE 的 batchGet 回應（依序對應 displaySheets），或 null
   * @param {string|string[]} displaySheets  display 依序對應的分頁名稱（一個分頁可以直接傳字串）
   * 空白分頁的 valueRange 沒有 values 欄位，視為 []；不在 names 裡的分頁是 null（找不到分頁）。
   */
  function fromBatchGet(names, raw, display, displaySheets) {
    var ranges = (raw && raw.valueRanges) || [];
    var out = {};
    SHEETS.forEach(function (n) { out[n] = null; });
    names.forEach(function (n, i) {
      out[n] = { values: (ranges[i] && ranges[i].values) || [] };
    });
    var list = !displaySheets ? [] : (typeof displaySheets === 'string' ? [displaySheets] : displaySheets);
    var dr = (display && display.valueRanges) || [];
    list.forEach(function (n, i) {
      if (out[n] && dr[i]) out[n].displayValues = dr[i].values || [];
    });
    return out;
  }

  /** 要讀顯示文字的分頁中，實際存在的那些（依 DISPLAY_SHEETS 順序）。 */
  function displaySheetsOf(names) {
    return DISPLAY_SHEETS.filter(function (n) { return names.indexOf(n) !== -1; });
  }

  /* ---------------- 成員顯示狀態 ---------------- */

  /** 任務排序：逾期優先，再依預計完成日（沒有日期排後面），最後依任務ID。 */
  function taskPriority(today) {
    return function (a, b) {
      var da = sortKey(a['預計完成']), db = sortKey(b['預計完成']);
      var oa = !!(da && da.slice(0, 10) < today), ob = !!(db && db.slice(0, 10) < today);
      if (oa !== ob) return oa ? -1 : 1;
      if (da !== db) { if (!da) return 1; if (!db) return -1; return da < db ? -1 : 1; }
      return String(a['任務ID']).localeCompare(String(b['任務ID']));
    };
  }

  function taskBrief(t, today) {
    if (!t) return null;
    var due = sortKey(t['預計完成']);
    return { id: t['任務ID'], title: t['任務'], project: t['專案'], status: t['狀態'], due: t['預計完成'],
      overdue: !!(due && today && due.slice(0, 10) < today) };
  }

  /**
   * 每位成員加上 displayStatus、activeTask、openCount、waitingCount（就地修改）。
   * - 工作中：手動標「工作中」而且「狀態更新時間」在 6 小時內（沒有更新時間的視為過期）。
   * - 有任務進行中：名下有進行中／審核中／退回修改的任務。
   * - 等你決定：名下只剩等待卓倫的任務。
   * - 待命：以上都沒有。
   * activeTask：最優先的進行中任務，沒有就取最優先的等待卓倫任務。「目前任務」空白時用 activeTask 的任務名稱補上。
   * 任務的「負責人」可以是代號或名字（不分大小寫）。
   */
  function deriveMemberStatus(members, tasks, now) {
    var nowMin = toMinutes(now);
    var today = sortKey(now) ? sortKey(now).slice(0, 10) : '';
    var codeOf = {};
    members.forEach(function (m) {
      if (m['代號']) codeOf[String(m['代號']).toLowerCase()] = m['代號'];
      if (m['名字']) codeOf[String(m['名字']).toLowerCase()] = m['代號'];
    });
    var byOwner = {};
    tasks.forEach(function (t) {
      var code = codeOf[String(t['負責人'] || '').trim().toLowerCase()];
      if (code) (byOwner[code] = byOwner[code] || []).push(t);
    });
    var cmp = taskPriority(today);
    members.forEach(function (m) {
      var mine = byOwner[m['代號']] || [];
      var open = mine.filter(function (t) { return OPEN_TASK_STATUSES.indexOf(t['狀態']) !== -1; }).sort(cmp);
      var waiting = mine.filter(function (t) { return t['狀態'] === WAITING_STATUS; }).sort(cmp);
      var updated = toMinutes(m['狀態更新時間']);
      var working = m['目前狀態'] === MEMBER_DISPLAY.WORKING && updated !== null && nowMin !== null &&
        nowMin - updated <= WORKING_STALE_HOURS * 60 && nowMin - updated >= -5;
      m.displayStatus = working ? MEMBER_DISPLAY.WORKING
        : open.length ? MEMBER_DISPLAY.BUSY
        : waiting.length ? MEMBER_DISPLAY.WAITING
        : MEMBER_DISPLAY.IDLE;
      m.activeTask = taskBrief(open[0] || waiting[0], today);
      m.openCount = open.length;
      m.waitingCount = waiting.length;
      if (!m['目前任務'] && m.activeTask) m['目前任務'] = m.activeTask.title;
    });
  }

  /* ---------------- 卓倫決定 ---------------- */

  function normId(v) { return isBlank(v) ? '' : String(v).trim().toUpperCase(); }

  /** 「A 方案｜B 方案」→ ['A 方案', 'B 方案']。也接受半形 |；去空白、去重複。空白回傳 []。 */
  function parseOptions(v) {
    if (isBlank(v)) return [];
    var seen = {}, out = [];
    String(v).split(/[｜|]/).forEach(function (o) {
      var t = o.trim();
      if (t && !seen[t]) { seen[t] = 1; out.push(t); }
    });
    return out;
  }

  /** 任務實際可以選的選項：有設定「選項」用設定的，沒有就是「同意」「不同意」。 */
  function effectiveOptions(v) {
    var o = parseOptions(v);
    return o.length ? o : DEFAULT_OPTIONS.slice();
  }

  /** 小陳建議以哪個選項開頭（例如「A 方案：因為…」→「A 方案」），取最長的符合；都不符合回傳 ''。 */
  function recommendedOption(recommendation, options) {
    var r = isBlank(recommendation) ? '' : String(recommendation).trim();
    var best = '';
    options.forEach(function (o) { if (r.indexOf(o) === 0 && o.length > best.length) best = o; });
    return best;
  }

  /** 寫入試算表前：以 = + - @（或 Tab、換行）開頭的文字前面加 '，避免匯出或複製到其他試算表時被當成公式。 */
  function escapeFormula(s) {
    s = String(s);
    return /^[=+\-@\t\r\n]/.test(s) ? "'" + s : s;
  }

  /** 讀回時去掉 escapeFormula 加的 '。 */
  function unescapeFormula(s) {
    s = String(s);
    return /^'[=+\-@\t\r\n]/.test(s) ? s.slice(1) : s;
  }

  /**
   * 留言整理：統一換行、Tab 換成空格、去掉控制字元與看不見的方向控制字元，再去頭尾空白。
   * 保留一般換行與 U+200D（emoji 組合用）。
   */
  function cleanComment(v) {
    if (v === null || v === undefined) return '';
    return String(v)
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, '')
      .trim();
  }

  function charLength(s) { return Array.from(s).length; }

  /** 決定列 → 前端用的物件。 */
  function decisionView(d) {
    return {
      id: d['決定ID'] || '',
      taskId: normId(d['任務ID']),
      choice: d['選擇'] || '',
      comment: d['留言'] || '',
      at: d['送出時間'] || '',
      status: d['狀態'] || '',
      handledAt: d['處理時間'] || '',
      handledNote: d['處理備註'] || ''
    };
  }

  /** 每個任務最新一筆有效決定（狀態不是「已撤回」；同一任務以試算表上較後面的列為準）。 */
  function latestDecisions(decisions) {
    var byTask = {};
    decisions.forEach(function (d) {
      var id = normId(d['任務ID']);
      if (!id || !d['決定ID'] || d['狀態'] === DECISION_STATUS.WITHDRAWN) return;
      byTask[id] = d;
    });
    return byTask;
  }

  /** 在每個任務加上 options、recommendation、recommendedOption、decisionDetail、decision。 */
  function attachDecisions(tasks, decisions) {
    var latest = latestDecisions(decisions || []);
    tasks.forEach(function (t) {
      var options = effectiveOptions(t['選項']);
      var d = latest[normId(t['任務ID'])];
      t.options = options;
      t.recommendation = t['小陳建議'] || '';
      t.recommendedOption = recommendedOption(t['小陳建議'], options);
      t.decisionDetail = t['決定內容'] || '';
      t.decision = d ? decisionView(d) : null;
    });
  }

  /**
   * Sheets API 讀到的二維陣列 → {col: {標題: 欄號}, rows: [{row: 試算表列號, rec: {標題: 值}}]}。
   * 給寫入功能用：保留實際列號，才能改到正確的儲存格。整列空白的列略過。
   */
  function toTable(values, sheetName) {
    var header = (values && values[0]) || [];
    var col = {};
    header.forEach(function (h, i) { var k = isBlank(h) ? '' : String(h).trim(); if (k && !(k in col)) col[k] = i; });
    var expected = COLUMNS[sheetName] || [];
    var missing = expected.filter(function (h) { return !(h in col); });
    var rows = [];
    for (var r = 1; r < (values ? values.length : 0); r++) {
      var line = values[r] || [];
      if (!line.some(function (v) { return !isBlank(v); })) continue;
      var rec = {};
      Object.keys(col).forEach(function (h) { rec[h] = toCell(h, line[col[h]], undefined, null, undefined); });
      rows.push({ row: r + 1, rec: rec });
    }
    return { col: col, rows: rows, missing: missing, width: header.length };
  }

  function fail(code, message) { return { ok: false, code: code, message: message }; }

  /**
   * 檢查卓倫送出的決定（伺服器端，不信任前端）。
   * @param {Object} input  {taskId, choice, comment}
   * @param {Object} tasks  toTable(任務)
   * @param {Object} decisions  toTable(卓倫決定)
   * @return {{ok:false, code, message} | {ok:true, task, choice, comment, existing}}
   *   existing：同一任務已有內容相同的「新決定」（重複點擊或網路重送），呼叫端直接回傳它，不再寫入。
   */
  function checkDecision(input, tasks, decisions) {
    input = input || {};
    if (typeof input.taskId !== 'string' && typeof input.taskId !== 'number') return fail('INVALID_INPUT', '沒有指定任務，請重新整理後再試。');
    var taskId = normId(input.taskId);
    if (!taskId || taskId.length > 40) return fail('INVALID_INPUT', '任務編號不正確，請重新整理後再試。');
    if (typeof input.choice !== 'string' || !input.choice.trim()) return fail('INVALID_CHOICE', '請先選擇一個選項。');
    if (input.comment !== undefined && input.comment !== null && typeof input.comment !== 'string') return fail('INVALID_INPUT', '留言格式不正確。');
    var comment = cleanComment(input.comment);
    if (charLength(comment) > COMMENT_MAX) return fail('COMMENT_TOO_LONG', '留言最多 ' + COMMENT_MAX + ' 字，目前 ' + charLength(comment) + ' 字，請精簡後再送出。');
    if (tasks.missing.indexOf('任務ID') !== -1 || tasks.missing.indexOf('狀態') !== -1) return fail('SHEET_PROBLEM', '資料試算表的「任務」分頁欄位不完整，請告訴小陳。');
    if (decisions.missing.length) return fail('SHEET_PROBLEM', '資料試算表的「卓倫決定」分頁缺少欄位：' + decisions.missing.join('、') + '，請告訴小陳。');

    var hits = tasks.rows.filter(function (x) { return normId(x.rec['任務ID']) === taskId; });
    if (!hits.length) return fail('TASK_NOT_FOUND', '找不到任務 ' + taskId + '，可能已被移除。請重新整理。');
    if (hits.length > 1) return fail('TASK_DUPLICATE', '任務 ' + taskId + ' 在資料表裡重複出現，請告訴小陳。');
    var task = hits[0].rec;
    if (task['狀態'] !== WAITING_STATUS) {
      return fail('NOT_WAITING', '這個任務目前是「' + (task['狀態'] || '未設定') + '」，不需要你決定了。請重新整理看最新狀態。');
    }
    var options = effectiveOptions(task['選項']);
    var choice = input.choice.trim();
    if (options.indexOf(choice) === -1) return fail('INVALID_CHOICE', '「' + choice.slice(0, 50) + '」不是這個任務的選項，請重新整理後再選。');

    var pending = decisions.rows.filter(function (x) {
      return normId(x.rec['任務ID']) === taskId && x.rec['狀態'] === DECISION_STATUS.NEW;
    });
    if (pending.length) {
      var last = pending[pending.length - 1].rec;
      if (last['選擇'] === choice && last['留言'] === comment) {
        return { ok: true, task: task, choice: choice, comment: comment, existing: decisionView(last) };
      }
      return fail('ALREADY_DECIDED', '這個任務已經送出決定「' + last['選擇'] + '」，小陳還沒處理。要改的話請先撤回再重新送出。');
    }
    return { ok: true, task: task, choice: choice, comment: comment, existing: null };
  }

  /**
   * 檢查撤回。回傳 {ok:false,...} 或 {ok:true, target: {row, rec}, already: bool}。
   * already：已經是「已撤回」（重複點擊），呼叫端不用再寫入。
   */
  function checkWithdraw(decisionId, decisions) {
    if (typeof decisionId !== 'string' || !/^D\d{1,9}$/i.test(decisionId.trim())) return fail('INVALID_INPUT', '決定編號不正確，請重新整理後再試。');
    if (decisions.missing.length) return fail('SHEET_PROBLEM', '資料試算表的「卓倫決定」分頁缺少欄位：' + decisions.missing.join('、') + '，請告訴小陳。');
    var id = decisionId.trim().toUpperCase();
    var hits = decisions.rows.filter(function (x) { return normId(x.rec['決定ID']) === id; });
    if (!hits.length) return fail('DECISION_NOT_FOUND', '找不到決定 ' + id + '，請重新整理。');
    if (hits.length > 1) return fail('DECISION_DUPLICATE', '決定 ' + id + ' 在資料表裡重複出現，請告訴小陳。');
    var st = hits[0].rec['狀態'];
    if (st === DECISION_STATUS.WITHDRAWN) return { ok: true, target: hits[0], already: true };
    if (st !== DECISION_STATUS.NEW) {
      return fail('NOT_WITHDRAWABLE', st === DECISION_STATUS.HANDLED
        ? '小陳已經處理這個決定了，不能撤回。要改的話請直接告訴小陳。'
        : '這個決定目前是「' + (st || '未設定') + '」，不能撤回。');
    }
    return { ok: true, target: hits[0], already: false };
  }

  /* ---------------- 專案進度表、小陳上線狀態 ---------------- */

  /** 'yyyy-MM-dd HH:mm' → 分鐘數（只用來比較兩個同時區的時間差）；看不懂回傳 null。 */
  function toMinutes(s) {
    var k = sortKey(s);
    if (!k) return null;
    return Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10), +k.slice(11, 13), +k.slice(14, 16)) / 60000;
  }

  /** 專案名稱比對用：去頭尾空白、連續空白變一個、不分大小寫。 */
  function projectKey(name) { return isBlank(name) ? '' : String(name).trim().replace(/\s+/g, ' ').toLowerCase(); }

  function splitOwners(v) {
    if (isBlank(v)) return [];
    return String(v).split(/[,，、]/).map(function (x) { return x.trim(); }).filter(Boolean);
  }

  /** 「燈號」欄的字 → red／yellow／green；空白或看不懂回傳 ''（自動判斷）。 */
  function parseLight(v) {
    if (isBlank(v)) return '';
    return LIGHT_WORDS[String(v).trim().toLowerCase()] || '';
  }

  /** 專案狀態：認得的四種原樣回傳；空白或看不懂當作「進行中」。也接受「等待卓倫」「等你決定」。 */
  function normalizeProjectStatus(v) {
    var s = isBlank(v) ? '' : String(v).trim();
    if (s === '等待卓倫' || s === '等你決定' || s === '待你決定') return PROJECT_STATUS.WAITING;
    if (s === '結案') return PROJECT_STATUS.CLOSED;
    for (var k in PROJECT_STATUS) { if (PROJECT_STATUS[k] === s) return s; }
    return PROJECT_STATUS.ACTIVE;
  }

  /**
   * 燈號規則（儀表板與 dashboard.py show projects 一致）：
   * - 已結案 → done；暫停 → paused（「燈號」欄有填時以填的為準）。
   * - 「燈號」欄有填 → 用填的（小陳判斷卡住或順利）。
   * - 等卓倫（專案狀態是「等卓倫」，或底下有「等待卓倫」的任務）→ yellow。
   * - 期限已過還沒結案 → red（逾期）。
   * - 其他 → green。
   */
  function projectLight(status, manual, waiting, overdue) {
    if (status === PROJECT_STATUS.CLOSED) return LIGHTS.DONE;
    if (manual) return manual;
    if (status === PROJECT_STATUS.PAUSED) return LIGHTS.PAUSED;
    if (waiting) return LIGHTS.YELLOW;
    if (overdue) return LIGHTS.RED;
    return LIGHTS.GREEN;
  }

  /** 排序群組：0 等卓倫、1 紅燈、2 其他進行中、3 暫停、4 已結案。 */
  function projectGroup(p) {
    if (p.status === PROJECT_STATUS.CLOSED) return 4;
    if (p.waiting) return 0;
    if (p.light === LIGHTS.RED) return 1;
    if (p.status === PROJECT_STATUS.PAUSED) return 3;
    return 2;
  }

  /** 進度表排序：等卓倫 → 紅燈 → 進行中 → 暫停 → 已結案；同一群組進度低的在前，再依期限、名稱。 */
  function compareProjects(a, b) {
    var ga = projectGroup(a), gb = projectGroup(b);
    if (ga !== gb) return ga - gb;
    var pa = a.progress === '' ? -1 : a.progress, pb = b.progress === '' ? -1 : b.progress;
    if (ga !== 4 && pa !== pb) return pa - pb;
    var da = sortKey(a.due), db = sortKey(b.due);
    if (da !== db) { if (!da) return 1; if (!db) return -1; return da < db ? -1 : 1; }
    return String(a.name).localeCompare(String(b.name));
  }

  /**
   * 專案進度表（已排序）。每個專案：
   *   name、status（進行中／等卓倫／暫停／已結案）、goal、owners、priority、due、createdAt、note、
   *   progress（0–100 或 ''）、progressSource（'manual' 試算表填的／'tasks' 依任務推算／'' 沒有資料）、
   *   latest（最新進度一句話）、updatedAt、light（red／yellow／green／paused／done）、manualLight（燈號欄有沒有填）、
   *   waiting（等卓倫）、waitingCount（底下等待卓倫的任務數）、overdue、taskCount、doneCount。
   * 「進度」空白時：已結案算 100；有任務就用任務進度的平均（已完成算 100）推算，並標 progressSource='tasks'。
   */
  function projectViews(projects, tasks, now) {
    var today = sortKey(now) ? sortKey(now).slice(0, 10) : '';
    var list = (projects || []).filter(function (p) { return !isBlank(p['專案名稱']); }).map(function (p) {
      var key = projectKey(p['專案名稱']);
      var mine = (tasks || []).filter(function (t) { return projectKey(t['專案']) === key; });
      var status = normalizeProjectStatus(p['狀態']);
      var closed = status === PROJECT_STATUS.CLOSED;
      var waitingCount = closed ? 0 : mine.filter(function (t) { return t['狀態'] === WAITING_STATUS; }).length;
      var waiting = !closed && (status === PROJECT_STATUS.WAITING || waitingCount > 0);
      var due = sortKey(p['期限']);
      var overdue = !closed && !!(due && today && due.slice(0, 10) < today);
      var progress = toPercent(p['進度']), source = progress === '' ? '' : 'manual';
      if (progress === '' && closed) { progress = 100; source = 'manual'; }
      if (progress === '' && mine.length) {
        var sum = mine.reduce(function (s, t) { return s + (t['狀態'] === '已完成' ? 100 : (typeof t['進度'] === 'number' ? t['進度'] : 0)); }, 0);
        progress = Math.round(sum / mine.length); source = 'tasks';
      }
      var manual = parseLight(p['燈號']);
      return {
        name: String(p['專案名稱']).trim(),
        status: status,
        goal: p['目標'] || '',
        owners: splitOwners(p['負責']),
        priority: p['優先'] || '',
        due: p['期限'] || '',
        createdAt: p['建立時間'] || '',
        note: p['備註'] || '',
        progress: progress,
        progressSource: source,
        latest: p['最新進度'] || '',
        updatedAt: p['更新時間'] || '',
        light: projectLight(status, manual, waiting, overdue),
        manualLight: !!manual,
        waiting: waiting,
        waitingCount: waitingCount,
        overdue: overdue,
        taskCount: mine.length,
        doneCount: mine.filter(function (t) { return t['狀態'] === '已完成'; }).length
      };
    });
    return list.sort(compareProjects);
  }

  /** 小陳狀態：最後上線在 ONLINE_MINUTES 分鐘內算上線中（容許 5 分鐘的時鐘誤差）。 */
  function xiaochenStatus(rows, now) {
    var lastSeen = '';
    (rows || []).forEach(function (r) { if (r['最後上線']) lastSeen = r['最後上線']; });
    var a = toMinutes(lastSeen), b = toMinutes(now);
    var ago = (a === null || b === null) ? null : b - a;
    return { online: ago !== null && ago <= ONLINE_MINUTES && ago >= -5, lastSeen: lastSeen, minutesAgo: ago };
  }

  /** 下一個編號：prefix + 三位數（D001、D002…），舊的編號（含已撤回）不重複使用。 */
  function nextId(table, column, prefix) {
    var max = 0, re = new RegExp('^' + prefix + '(\\d+)$', 'i');
    table.rows.forEach(function (x) {
      var m = re.exec(String(x.rec[column] || '').trim());
      if (m) max = Math.max(max, +m[1]);
    });
    var n = String(max + 1);
    while (n.length < 3) n = '0' + n;
    return prefix + n;
  }

  /**
   * 資料版本：所有分頁原始值的雜湊（不含「小陳狀態」，因為小陳每分鐘更新上線時間，不算資料變動）。
   * 前端自動刷新時帶上次的版本，沒有變動就不用回傳整份資料。用兩種 32 位元雜湊（FNV-1a、djb2）組合，碰撞機率可忽略。
   * @param {string[]} names  依序對應 raw.valueRanges 的分頁名稱
   */
  function dataVersion(names, raw) {
    var ranges = (raw && raw.valueRanges) || [];
    var parts = [];
    names.forEach(function (n, i) {
      if (n === STATUS_SHEET) return;
      parts.push(n, JSON.stringify((ranges[i] && ranges[i].values) || []));
    });
    var str = parts.join('\u0001');
    var h1 = 0x811c9dc5, h2 = 5381;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 33) + c) >>> 0;
    }
    return ('0000000' + h1.toString(16)).slice(-8) + ('0000000' + h2.toString(16)).slice(-8) + '-' + str.length.toString(36);
  }

  /** 每分鐘寫入次數限制。stamps 是之前寫入的毫秒時間；回傳 {ok, stamps: 視窗內的時間（ok 時含這次）}。 */
  function rateCheck(stamps, nowMs, limit, windowMs) {
    limit = limit || RATE_LIMIT; windowMs = windowMs || RATE_WINDOW_MS;
    var recent = (Array.isArray(stamps) ? stamps : []).filter(function (t) { return typeof t === 'number' && t > nowMs - windowMs && t <= nowMs; });
    if (recent.length >= limit) return { ok: false, stamps: recent };
    recent.push(nowMs);
    return { ok: true, stamps: recent };
  }

  return {
    SCHEMA: SCHEMA,
    SHEETS: SHEETS,
    COLUMNS: COLUMNS,
    DECISION_SHEET: DECISION_SHEET,
    DECISION_COLUMNS: DECISION_COLUMNS,
    DECISION_STATUS: DECISION_STATUS,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    WAITING_STATUS: WAITING_STATUS,
    COMMENT_MAX: COMMENT_MAX,
    parseOptions: parseOptions,
    effectiveOptions: effectiveOptions,
    recommendedOption: recommendedOption,
    escapeFormula: escapeFormula,
    unescapeFormula: unescapeFormula,
    cleanComment: cleanComment,
    attachDecisions: attachDecisions,
    decisionView: decisionView,
    toTable: toTable,
    checkDecision: checkDecision,
    MEMBER_DISPLAY: MEMBER_DISPLAY,
    WORKING_STALE_HOURS: WORKING_STALE_HOURS,
    OPEN_TASK_STATUSES: OPEN_TASK_STATUSES,
    deriveMemberStatus: deriveMemberStatus,
    PROJECT_SHEET: PROJECT_SHEET,
    PROJECT_COLUMNS: PROJECT_COLUMNS,
    PROJECT_OPTIONAL_COLUMNS: PROJECT_OPTIONAL_COLUMNS,
    PROJECT_STATUS: PROJECT_STATUS,
    LIGHTS: LIGHTS,
    DISPLAY_SHEETS: DISPLAY_SHEETS,
    STATUS_SHEET: STATUS_SHEET,
    ONLINE_MINUTES: ONLINE_MINUTES,
    RATE_LIMIT: RATE_LIMIT,
    parseLight: parseLight,
    normalizeProjectStatus: normalizeProjectStatus,
    projectLight: projectLight,
    compareProjects: compareProjects,
    projectViews: projectViews,
    xiaochenStatus: xiaochenStatus,
    nextId: nextId,
    rateCheck: rateCheck,
    dataVersion: dataVersion,
    checkWithdraw: checkWithdraw,
    serialToString: serialToString,
    fromBatchGet: fromBatchGet,
    displaySheetsOf: displaySheetsOf,
    normalizeDateString: normalizeDateString,
    formatDateValue: formatDateValue,
    toPercent: toPercent,
    sheetToRows: sheetToRows,
    latestUpdate: latestUpdate,
    buildTeamData: buildTeamData
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = TeamTransform;
