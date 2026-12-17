/* =========================================================
   團隊儀表板 GitHub 版：登入（Firebase Email 登入連結）＋ 從 Firebase 即時讀資料 ＋ 送出決定。
   畫面本身仍是 design/dashboard.html 的 TeamDashboard.render(data)；資料轉換用和 GAS 版同一份 Transform.js。
   - 資料：dash/sheets/<分頁>（同步程式寫入的過濾後快照）→ TeamTransform.buildTeamData → render。
     「現在時間」在手機上算（台灣時間），小陳是否上線每分鐘重算一次。
   - 決定：寫 dash/decisions_in/<自動編號>（只能新增或刪除；規則逐欄驗證），小陳的電腦同步時匯入試算表後刪掉。
     T118（2026-12-03）：專案列的「決定」按鈕送 k:"project"（專案名稱＋選項＋留言），和任務決定共用撤回與結果通道。
     還沒匯入前，畫面把它當成「新決定」顯示；被拒絕時 dash/results 會寫原因，畫面跳出提示。
   - T139「倫居・藍灣」情境照：登入後才讀。先讀很小的目錄 dash/scene_index（成員→情境→雜湊），畫面要哪一張才讀
     dash/scenes/<成員>/<情境>（一張一個節點）；讀到的存進這台裝置的 IndexedDB（以雜湊當 key），同一張只下載一次。
     登出時清掉快取。會議模式時畫面不會要任何一張。
   - T231b 追加：寫實房子的情境照人物圖層（私密圖層）同一套做法：登入後讀目錄 dash/figure_index（成員→情境-日夜→
     位置與雜湊），房子要哪一張才讀 dash/figures/<成員>/<情境-日夜-ov|hi>，存進另一個 IndexedDB（以雜湊當 key）。
     讀不到（舊規則、離線、還沒同步）就是沒有 → 房子用網站裡的胸像版圖層。登出時清掉。
   - 安全：網址公開，但資料只有卓倫的登入身分讀得到（Firebase 規則）。這個檔案沒有任何資料或金鑰。
   ========================================================= */
import {
  initializeApp, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, onAuthStateChanged, sendSignInLinkToEmail,
  isSignInWithEmailLink, signInWithEmailLink, signOut, connectAuthEmulator, getDatabase, connectDatabaseEmulator, ref, onValue,
  serverTimestamp, push, update, goOnline, goOffline, get,
} from "../vendor/firebase-sdk.js";
import { FIREBASE_CONFIG, DASH_ROOT, EMULATOR, LOGIN } from "./config.js";

const T = window.TeamTransform;
const SHEET_KEYS = { members: "成員", tasks: "任務", log: "溝通紀錄", decisions: "卓倫決定", projects: "專案", status: "小陳狀態" };
const DISPLAY_KEYS = { tasks: 1, projects: 1 };
const LAST_OK_KEY = "team-dashboard-gh:last-ok";
const SEEN_KEY = "team-dashboard-gh:seen-results";
const EMAIL_LS = "team-dashboard-gh:signin-email";
const SENT_LS = "team-dashboard-gh:signin-sent";
const WRITE_TIMEOUT_MS = window.TEAM_DASHBOARD_WRITE_TIMEOUT_MS || 20000;
const FIRST_DATA_TIMEOUT_MS = window.TEAM_DASHBOARD_TIMEOUT_MS || 25000;
const OFFLINE_NOTICE_MS = 6000;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const pad = n => String(n).padStart(2, "0");
const fmt = d => {
  const now = new Date(), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getFullYear() === now.getFullYear() ? "" : d.getFullYear() + "/"}${d.getMonth()+1}/${d.getDate()} ${hm}`;
};
const ic = p => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`;
const IC_REFRESH = '<path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 4v7h-7"/>';
const IC_ALERT = '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/>';
const IC_CHECK = '<path d="M20 6L9 17l-5-5"/>';
const IC_WIFI = '<path d="M2 8.8a15 15 0 0120 0"/><path d="M5.5 12.5a10 10 0 0113 0"/><path d="M9 16.1a5 5 0 016 0"/><path d="M12 20h.01"/><path d="M3 3l18 18"/>';
const IC_LOCK = '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/>';

/* ---------- 台灣時間（不受手機時區影響） ---------- */
const TPE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
function tpeParts(d){ const o = {}; for (const p of TPE.formatToParts(d)) o[p.type] = p.value; return o; }
function formatTpe(d, pattern){
  const o = tpeParts(d);
  return pattern.replace("yyyy", o.year).replace("MM", o.month).replace("dd", o.day).replace("HH", o.hour).replace("mm", o.minute).replace("ss", o.second);
}
const nowTpe = () => formatTpe(new Date(), "yyyy-MM-dd HH:mm");

/* ---------- Firebase ---------- */
const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
const USE_EMULATOR = isLocal && new URLSearchParams(location.search).get("emu") === "1";
const app = initializeApp(USE_EMULATOR
  ? { ...FIREBASE_CONFIG, apiKey: "demo-api-key", projectId: EMULATOR.projectId, authDomain: EMULATOR.host,
      databaseURL: `http://${EMULATOR.host}:${EMULATOR.dbPort}/?ns=${EMULATOR.namespace}` }
  : FIREBASE_CONFIG);
const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });   // 登入一次就記住（關掉再開不用重登）
const db = getDatabase(app);
if (USE_EMULATOR) {
  connectAuthEmulator(auth, `http://${EMULATOR.host}:${EMULATOR.authPort}`, { disableWarnings: true });
  connectDatabaseEmulator(db, EMULATOR.host, EMULATOR.dbPort);
}
const R = path => ref(db, `${DASH_ROOT}/${path}`);

/* ---------- 狀態 ---------- */
let sheets = {};            // 代號 → {raw, disp}
let sheetsReady = false;
let pending = {};           // decisions_in：push key → 內容
let results = {};           // results：push key → 結果
let virtualIds = {};        // 畫面上的暫時決定編號 → push key（還沒匯入試算表的決定）
let hasData = false, unsubs = [], firstTimer = null, renderQueued = false, offlineTimer = null, connected = true;
let lastOk = readLastOk();
let toastTimer = null;
const pendingWrites = new Map();

function readLastOk(){ try { const v = +localStorage.getItem(LAST_OK_KEY); return v ? new Date(v) : null; } catch (e) { return null; } }
function saveLastOk(){ lastOk = new Date(); try { localStorage.setItem(LAST_OK_KEY, String(+lastOk)); } catch (e) { /* 無痕模式 */ } }

/* ---------- 頂部按鈕 ---------- */
const btn = $("#refresh");
btn.innerHTML = ic(IC_REFRESH);
btn.addEventListener("click", () => manualRefresh());

/* ---------- 載入中骨架（和 GAS 版相同） ---------- */
function showSkeleton(){
  document.body.classList.add("gas-loading");
  document.body.classList.remove("gas-blocked");
  $("#gas-state").hidden = true;
  const line = (w) => `<div class="sk sk-line" style="width:${w}%"></div>`;
  const tl = () => `<div class="sk-tl"><div class="sk sk-dot"></div><div class="sk-stack">${line(55)}${line(92)}${line(70)}</div></div>`;
  $("#greet").innerHTML = `<div class="sk-stack" aria-hidden="true"><div class="sk sk-h2"></div>${line(80)}</div><span class="sr" role="status">正在讀取資料…</span>`;
  $("#decision").innerHTML = `<div class="sk sk-hero" aria-hidden="true"></div>`;
  $("#stats").innerHTML = `<div class="sk sk-stats" aria-hidden="true"></div>`;
  $("#projects-meta").textContent = "";
  $("#projects").innerHTML = `<div class="sk sk-proj" aria-hidden="true"></div>`.repeat(3);
  $("#members-meta").textContent = "";
  $("#members").innerHTML = `<div class="sk sk-member"></div>`.repeat(4);
  // T117：任務分頁併進專案，沒有 #filters／#tasks 了（舊版畫面有的話照樣放骨架）
  if ($("#filters")) $("#filters").innerHTML = `<div class="sk-chips" aria-hidden="true">${'<div class="sk sk-chip"></div>'.repeat(4)}</div>`;
  if ($("#tasks-meta")) $("#tasks-meta").textContent = "";
  if ($("#tasks")) $("#tasks").innerHTML = `<div class="sk-wrap" aria-hidden="true">${'<div class="sk sk-task"></div>'.repeat(3)}</div>`;
  $("#activity-meta").textContent = "";
  $("#activity").innerHTML = tl() + tl() + tl();
  $("#recent").innerHTML = tl() + tl();
}
function setBusy(busy){
  btn.classList.toggle("spin", busy);
  btn.disabled = busy;
  btn.setAttribute("aria-label", busy ? "正在讀取資料" : "重新整理資料");
  document.body.setAttribute("aria-busy", busy ? "true" : "false");
}

/* ---------- 讀取失敗／沒有權限 ---------- */
function blockPage(html){
  unboot();
  document.body.classList.remove("gas-loading");
  document.body.classList.add("gas-blocked");
  const el = $("#gas-state");
  el.innerHTML = html;
  el.hidden = false;
  setBusy(false);
}
const lastOkText = () => lastOk ? `上次成功讀取：<b class="num">${esc(fmt(lastOk))}</b>` : "這台裝置還沒有成功讀取過資料。";
function showFailPage(reason){
  blockPage(`<div class="fail" role="alert">
    <div class="ill">${ic(IC_WIFI)}</div>
    <h2>暫時讀不到資料</h2>
    <p>請確認網路連線後按「重新整理」。如果一直失敗，請告訴小陳。</p>
    ${reason ? `<div class="why">原因：${esc(reason)}</div>` : ""}
    <div class="last">${lastOkText()}</div>
    <button class="btn" data-gh-retry>${ic(IC_REFRESH)}重新整理</button>
  </div>`);
}
function showDenied(email){
  blockPage(`<div class="fail" role="alert">
    <div class="ill">${ic(IC_LOCK)}</div>
    <h2>這個帳號沒有權限</h2>
    <p><b>${esc(email || "目前的帳號")}</b> 不能看這個儀表板。請登出，改用卓倫的公司 Email 登入。</p>
    <button class="btn" data-gh-signout>登出，換一個帳號</button>
  </div>`);
}
function toast(kind, html, withRetry){
  let el = $("#gas-toast");
  if (!el){
    el = document.createElement("div");
    el.id = "gas-toast";
    el.className = "toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  el.className = `toast ${kind} show`;
  el.innerHTML = `${ic(kind === "err" ? IC_ALERT : IC_CHECK)}<span class="msg">${html}</span>${withRetry ? `<button data-gh-retry>重試</button>` : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), kind === "err" ? 8000 : 2200);
}
document.addEventListener("click", e => {
  if (e.target.closest("[data-gh-retry]")) { const t = $("#gas-toast"); t && t.classList.remove("show"); manualRefresh(); }
  if (e.target.closest("[data-gh-signout]")) doSignOut();
});

/* =========================================================
   登入畫面（Email 登入連結，不用密碼）
   ========================================================= */
let loginEl = null;
function loginShell(){
  if (loginEl) return loginEl;
  loginEl = document.createElement("div");
  loginEl.className = "ghl";
  loginEl.id = "gh-login";
  loginEl.setAttribute("role", "dialog");
  loginEl.setAttribute("aria-modal", "true");
  loginEl.setAttribute("aria-labelledby", "ghl-title");
  document.body.appendChild(loginEl);
  return loginEl;
}
/* T231 首屏：開機畫面（資料還沒到就先畫的房子）要改顯示登入或錯誤時收掉，回到原本的畫面 */
const unboot = () => { try { if (window.TeamDashboard && TeamDashboard.unboot) TeamDashboard.unboot(); } catch (e) { console.warn(e); } };
function showLogin(html, focusSel){
  unboot();
  const el = loginShell();
  el.innerHTML = `<div class="ghl-box"><div class="ghl-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.4 6.7 19.4l1.2-6L3.4 9.3l6-.7z"/></svg></div>${html}</div>`;
  el.hidden = false;
  document.body.classList.add("ghl-open");
  for (const n of document.body.children) if (n !== el && n.tagName !== "SCRIPT") n.inert = true;
  setTimeout(() => { const f = el.querySelector(focusSel || "h2"); f && f.focus({ preventScroll: true }); }, 30);
}
function hideLogin(){
  if (!loginEl) return;
  loginEl.hidden = true;
  document.body.classList.remove("ghl-open");
  for (const n of document.body.children) if (n !== loginEl) n.inert = false;
}
function checkEmail(raw){
  const email = String(raw || "").trim().toLowerCase();
  if (!email) return { error: "請輸入公司 Email。" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { error: "Email 格式好像不太對，請再檢查一次。" };
  if (!LOGIN.allowedDomains.includes(email.split("@")[1])) return { error: `請用公司 Email（${LOGIN.allowedDomains.map(d => "@" + d).join("、")}）。` };
  return { email };
}
function authError(e){
  const c = (e && e.code) || "";
  if (c === "auth/quota-exceeded") return "今天寄登入信的次數到上限了，請明天再試。";
  if (c === "auth/unauthorized-continue-uri" || c === "auth/unauthorized-domain") return "這個網址還沒加入 Firebase 的允許清單，請告訴小陳。";
  if (c === "auth/invalid-email") return "Email 格式好像不太對，請再檢查一次。";
  if (c === "auth/too-many-requests") return "嘗試太多次了，請過幾分鐘再試。";
  if (c === "auth/network-request-failed") return "網路好像斷了，請檢查網路後再試一次。";
  if (c === "auth/invalid-action-code" || c === "auth/expired-action-code") return "這個登入連結已經用過或過期了，請重新寄一封。";
  return "登入沒有成功，請重新整理再試一次。";
}
const continueUrl = () => location.origin + location.pathname + (USE_EMULATOR ? "?emu=1" : "");
function cleanUrl(){
  const u = new URL(location.href);
  for (const k of ["apiKey", "oobCode", "mode", "continueUrl", "lang", "tenantId"]) u.searchParams.delete(k);
  history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
}
function lsGet(k){ try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }
function lsSet(k, v){ try { localStorage.setItem(k, v); } catch (e) { /* 無痕模式 */ } }

function showSendForm(msg = "", kind = ""){
  showLogin(`<h2 id="ghl-title" tabindex="-1">登入團隊儀表板</h2>
    <p class="ghl-text">輸入你的公司 Email，會寄一封登入信給你。點信裡的連結就登入了，不用密碼；之後這台裝置會一直記住。</p>
    <form class="ghl-form" novalidate>
      <label for="ghl-email">公司 Email</label>
      <input id="ghl-email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" maxlength="254" placeholder="你的公司 Email" aria-describedby="ghl-msg" required>
      <button type="submit" class="ghl-btn">寄登入連結給我</button>
    </form>
    <p class="ghl-msg ${kind}" id="ghl-msg" role="status" aria-live="polite">${esc(msg)}</p>
    <p class="ghl-note">只有卓倫本人的帳號看得到內容。登入信的寄件人是 <span class="ghl-addr">noreply@${esc(FIREBASE_CONFIG.authDomain)}</span>（和感謝牆同一個），可能會被放進垃圾郵件匣。</p>`, "#ghl-email");
  const form = loginEl.querySelector("form"), input = loginEl.querySelector("#ghl-email"), mbox = loginEl.querySelector("#ghl-msg"), b = loginEl.querySelector("button");
  input.value = lsGet(EMAIL_LS);
  form.onsubmit = async ev => {
    ev.preventDefault();
    const r = checkEmail(input.value);
    if (r.error) { mbox.textContent = r.error; mbox.className = "ghl-msg err"; input.focus(); return; }
    const wait = LOGIN.resendCooldownSec * 1000 - (Date.now() - Number(lsGet(SENT_LS) || 0));
    if (lsGet(EMAIL_LS) === r.email && wait > 0) return showSent(r.email);
    b.disabled = true; mbox.textContent = "寄送中…"; mbox.className = "ghl-msg";
    try {
      await sendSignInLinkToEmail(auth, r.email, { url: continueUrl(), handleCodeInApp: true });
      lsSet(EMAIL_LS, r.email); lsSet(SENT_LS, String(Date.now()));
      showSent(r.email);
    } catch (e) { b.disabled = false; mbox.textContent = authError(e); mbox.className = "ghl-msg err"; }
  };
}
let resendTimer = null;
function showSent(email){
  showLogin(`<h2 id="ghl-title" tabindex="-1">登入信寄出了</h2>
    <p class="ghl-text">已寄到 <b>${esc(email)}</b>。打開信、點裡面的連結就能登入。</p>
    <ul class="ghl-tips">
      <li>收件匣沒看到，請找「垃圾郵件」匣（主旨「Sign in to …」，前面可能有 [Sender Not Verified]）。</li>
      <li>在 iPhone 上請用 Safari 打開連結；如果它要你再輸入一次 Email，輸入同一個就好。</li>
      <li>連結只能用一次。</li>
    </ul>
    <div class="ghl-row"><button type="button" class="ghl-link" data-act="resend"></button><button type="button" class="ghl-link" data-act="change">換一個 Email</button></div>`);
  const resend = loginEl.querySelector('[data-act="resend"]');
  const tick = () => {
    const left = Math.ceil((LOGIN.resendCooldownSec * 1000 - (Date.now() - Number(lsGet(SENT_LS) || 0))) / 1000);
    resend.disabled = left > 0;
    resend.textContent = left > 0 ? `沒收到？${left} 秒後可以重寄` : "沒收到？重寄一封";
    if (left <= 0) clearInterval(resendTimer);
  };
  clearInterval(resendTimer); resendTimer = setInterval(tick, 1000); tick();
  resend.onclick = () => { lsSet(SENT_LS, "0"); showSendForm(); loginEl.querySelector("#ghl-email").value = email; loginEl.querySelector("form").requestSubmit(); };
  loginEl.querySelector('[data-act="change"]').onclick = () => { lsSet(SENT_LS, "0"); showSendForm(); };
}
function askEmailForLink(note = ""){
  return new Promise(resolve => {
    showLogin(`<h2 id="ghl-title" tabindex="-1">再確認一次 Email</h2>
      <p class="ghl-text">你是在另一個瀏覽器（或郵件 App）打開登入連結的。請輸入收到這封信的 Email，就能完成登入。</p>
      <form class="ghl-form" novalidate>
        <label for="ghl-email">公司 Email</label>
        <input id="ghl-email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" maxlength="254" required>
        <button type="submit" class="ghl-btn">完成登入</button>
      </form>
      <p class="ghl-msg ${note ? "err" : ""}" id="ghl-msg" role="status" aria-live="polite">${esc(note)}</p>
      <div class="ghl-row"><button type="button" class="ghl-link" data-act="again">重新寄一封登入信</button></div>`, "#ghl-email");
    loginEl.querySelector('[data-act="again"]').onclick = () => { cleanUrl(); resolve(null); };
    loginEl.querySelector("form").onsubmit = ev => {
      ev.preventDefault();
      const r = checkEmail(loginEl.querySelector("#ghl-email").value);
      if (r.error) { const m = loginEl.querySelector("#ghl-msg"); m.textContent = r.error; m.className = "ghl-msg err"; return; }
      resolve(r.email);
    };
  });
}
async function completeLinkSignIn(){
  if (!isSignInWithEmailLink(auth, location.href)) return;
  let email = lsGet(EMAIL_LS), note = "";
  for (let i = 0; i < 3; i++) {
    if (!email) email = await askEmailForLink(note);
    if (!email) return;
    try {
      showLogin(`<h2 id="ghl-title" tabindex="-1">登入中…</h2><p class="ghl-text">請稍等。</p>`);
      await signInWithEmailLink(auth, email, location.href);
      lsSet(EMAIL_LS, email);
      cleanUrl();
      return;
    } catch (e) {
      if (e && e.code === "auth/invalid-email") { note = "這個 Email 和登入連結對不起來，請輸入收到信的那個 Email。"; email = ""; continue; }
      cleanUrl();
      showSendForm(authError(e), "err");
      return "shown";
    }
  }
}
async function doSignOut(){
  stopListening();
  try { await signOut(auth); } catch (e) { /* 離線時也照樣回登入頁 */ }
  await sceneCacheClear();   // T139：情境照快取只給登入中的卓倫
  await figCacheClear();     // T231b 追加：私密圖層快取也是
  sheets = {}; pending = {}; results = {}; hasData = false; sheetsReady = false;
  location.reload();
}

/* =========================================================
   讀資料（即時監聽）
   ========================================================= */
function stopListening(){ unsubs.forEach(u => { try { u(); } catch (e) { /* 忽略 */ } }); unsubs = []; clearTimeout(firstTimer); }
/* T117d：照片改成網站裡的檔案（build.py 產生 photos/），不再從 Firebase 讀。 */
function onDenied(err){
  console.error("讀取被拒絕：", err);
  stopListening();
  showDenied(auth.currentUser && auth.currentUser.email);
}
function startListening(){
  stopListening();
  setBusy(true);
  if (!hasData) showSkeleton();
  firstTimer = setTimeout(() => { if (!hasData) showFailPage("連線等了太久沒有回應。"); }, FIRST_DATA_TIMEOUT_MS);
  const deniedOr = fn => err => (err && /permission|denied/i.test(String(err.code || err.message))) ? onDenied(err) : fn(err);
  unsubs.push(onValue(R("sheets"), snap => {
    const v = snap.val() || {};
    const next = {};
    for (const [k, text] of Object.entries(v)) {
      if (!SHEET_KEYS[k] || typeof text !== "string") continue;
      try { const o = JSON.parse(text); if (o && Array.isArray(o.raw)) next[k] = o; } catch (e) { console.warn("分頁資料格式不正確：", k); }
    }
    sheets = next; sheetsReady = true;
    scheduleRender();
  }, deniedOr(err => { if (!hasData) showFailPage(String((err && err.message) || err)); })));
  // T139：情境照目錄（很小）。讀不到（舊規則、離線）只是退回頭像，不影響儀表板
  unsubs.push(onValue(R("scene_index"), snap => { setSceneIndex(snap.val()); scheduleRender(); },
    err => { console.warn("情境照目錄讀不到，先用頭像：", err && err.code); setSceneIndex(null); }));
  // T231b 追加：寫實房子私密圖層目錄（很小）。讀不到只是退回胸像版
  unsubs.push(onValue(R("figure_index"), snap => { setFigIndex(snap.val()); figNotify(); },
    err => { console.warn("私密圖層目錄讀不到，房子先用胸像版：", err && err.code); setFigIndex(null); figNotify(); }));
  unsubs.push(onValue(R("decisions_in"), snap => { pending = snap.val() || {}; scheduleRender(); }, deniedOr(() => {})));
  unsubs.push(onValue(R("results"), snap => { results = snap.val() || {}; announceResults(); scheduleRender(); }, deniedOr(() => {})));
  rpListen();   // T237 回報卡＋成品卡（沒資料就不顯示）
  unsubs.push(onValue(ref(db, ".info/connected"), snap => {
    connected = !!snap.val();
    clearTimeout(offlineTimer);
    if (!connected && hasData) offlineTimer = setTimeout(() => toast("err", `目前沒有連線，畫面是 ${lastOk ? esc(fmt(lastOk)) : "先前"} 收到的資料；連上後會自動更新。`), OFFLINE_NOTICE_MS);
  }));
}

/* ---------- 組資料：快照 ＋ 還沒匯入的決定 ---------- */
const DECISION_KIND_COLUMNS = ["類型", "專案"];   // T118：專案決定的列（舊試算表沒有這兩欄時，畫面這邊先補上）
const PROJECT_KIND = "專案", OTHER_CHOICE = "其他";
// T118：專案列可以按的固定選項（依專案目前狀態）。和 scripts/dashboard.py PROJECT_FIXED_CHOICES 一致。
const PROJECT_FIXED = { "進行中": ["結案", "暫停", "繼續進行", OTHER_CHOICE], "等卓倫": ["結案", "暫停", "繼續進行", OTHER_CHOICE],
  "暫停": ["恢復進行", "結案", OTHER_CHOICE], "已結案": ["重新開啟", OTHER_CHOICE] };
const PJ_ALIAS = { "等待卓倫": "等卓倫", "等你決定": "等卓倫", "待你決定": "等卓倫", "結案": "已結案" };
const pjStatus = s => { const t = String(s ?? "").trim(); return PROJECT_FIXED[t] ? t : (PJ_ALIAS[t] || "進行中"); };
const splitOpts = v => String(v ?? "").split(/[｜|]/).map(x => x.trim()).filter(Boolean);
function decisionsWithPending(){
  const base = sheets.decisions ? sheets.decisions.raw.map(r => r.slice()) : [T.DECISION_COLUMNS.slice()];
  if (!base.length) base.push(T.DECISION_COLUMNS.slice());
  for (const c of DECISION_KIND_COLUMNS) if (!base[0].map(h => String(h).trim()).includes(c)) base[0] = [...base[0], c];
  const header = (base[0] || []).map(h => String(h).trim());
  const col = name => header.indexOf(name);
  const table = T.toTable(base, T.DECISION_SHEET);
  virtualIds = {};
  const entries = Object.entries(pending).filter(([, e]) => e && typeof e === "object")
    .sort((a, b) => (a[1].at || 0) - (b[1].at || 0) || (a[0] < b[0] ? -1 : 1));
  for (const [key, e] of entries) {
    if (e.k === "decide") {
      const id = T.nextId(table, "決定ID", "D");
      const row = []; header.forEach(() => row.push(""));
      const set = (h, v) => { const i = col(h); if (i >= 0) row[i] = v; };
      set("決定ID", id); set("任務ID", e.task || ""); set("選擇", e.choice || ""); set("留言", e.comment || "");
      set("送出時間", e.at ? formatTpe(new Date(e.at), "yyyy-MM-dd HH:mm") : nowTpe()); set("狀態", T.DECISION_STATUS.NEW);
      set("處理備註", "已送出，小陳的電腦同步時會收到");
      base.push(row);
      table.rows.push({ row: base.length, rec: { "決定ID": id } });
      virtualIds[id] = key;
    } else if (e.k === "project") {   // T118
      const id = T.nextId(table, "決定ID", "D");
      const row = []; header.forEach(() => row.push(""));
      const set = (h, v) => { const i = col(h); if (i >= 0) row[i] = v; };
      set("決定ID", id); set("選擇", e.choice || ""); set("留言", e.comment || ""); set("類型", PROJECT_KIND); set("專案", e.project || "");
      set("送出時間", e.at ? formatTpe(new Date(e.at), "yyyy-MM-dd HH:mm") : nowTpe()); set("狀態", T.DECISION_STATUS.NEW);
      set("處理備註", "已送出，小陳的電腦同步時會收到");
      base.push(row);
      table.rows.push({ row: base.length, rec: { "決定ID": id } });
      virtualIds[id] = key;
    } else if (e.k === "withdraw") {
      const want = String(e.id || "").toUpperCase(), si = col("狀態"), ii = col("決定ID");
      for (let r = 1; r < base.length; r++) if (String(base[r][ii] || "").toUpperCase() === want && si >= 0) base[r][si] = T.DECISION_STATUS.WITHDRAWN;
    }
  }
  return base;
}
function sheetInputs(){
  const out = {};
  for (const [key, name] of Object.entries(SHEET_KEYS)) {
    const s = sheets[key];
    if (key === "decisions") { out[name] = { values: decisionsWithPending() }; continue; }
    if (!s) { out[name] = null; continue; }
    out[name] = { values: s.raw };
    if (DISPLAY_KEYS[key] && Array.isArray(s.disp)) out[name].displayValues = s.disp;
  }
  return out;
}
function buildData(){
  const inputs = sheetInputs();
  const data = T.buildTeamData(inputs, { formatDate: (d, p) => formatTpe(d, p), now: nowTpe() });
  data.version = "firebase";
  data.sceneIndex = sceneIndex;   // T139：哪些成員有哪幾張情境照（null＝還不知道）
  // T118：專案的待決定事項、專案決定（Transform 不認這些欄位，這裡另外整理給畫面）
  data.projectAsk = projectAsks();
  data.projectDecisions = projectDecisions(inputs[SHEET_KEYS.decisions].values);
  return data;
}
function rowsOf(values, sheetName){
  try { return T.sheetToRows(values, { sheetName, formatDate: (d, p) => formatTpe(d, p) }).rows; } catch (e) { return []; }
}
/* 專案名稱 → {question, options, rec, detail, status}（沒有待決定事項的專案只有 status） */
function projectAsks(){
  const out = {};
  if (!sheets.projects) return out;
  for (const r of rowsOf(sheets.projects.raw, SHEET_KEYS.projects)) {
    const name = String(r["專案名稱"] ?? "").trim();
    if (!name || out[name]) continue;
    const q = String(r["決定問題"] ?? "").trim();
    out[name] = { status: pjStatus(r["狀態"]), question: q, options: q ? splitOpts(r["決定選項"]) : [],
                  rec: q ? String(r["決定建議"] ?? "").trim() : "", detail: q ? String(r["決定說明"] ?? "").trim() : "" };
  }
  return out;
}
function projectDecisions(values){
  return rowsOf(values, T.DECISION_SHEET).filter(r => String(r["類型"] ?? "").trim() === PROJECT_KIND).map(r => ({
    id: String(r["決定ID"] ?? "").trim(), project: String(r["專案"] ?? "").trim(), choice: unesc(r["選擇"]), comment: unesc(r["留言"]),
    at: String(r["送出時間"] ?? ""), status: String(r["狀態"] ?? "").trim(), handledAt: String(r["處理時間"] ?? ""), note: unesc(r["處理備註"]),
  }));
}
const unesc = v => { const s = String(v ?? ""); return /^'[=+\-@\t\r\n]/.test(s) ? s.slice(1) : s; };
/* 這個專案現在可以選的選項：待決定事項的選項＋依狀態的固定選項（和 scripts/dashboard_fbsync.py project_choices 一致） */
function projectChoices(info){
  const out = [...(info.question ? info.options : [])];
  for (const c of PROJECT_FIXED[info.status] || PROJECT_FIXED["進行中"]) if (!out.includes(c)) out.push(c);
  return out;
}

/* ---------- 畫面更新：卓倫正在輸入或送出時先不重畫 ---------- */
function isEditing(){
  const a = document.activeElement;
  if (a && a.matches && a.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']") && !a.closest("#gh-login")) return true;
  try { return !!(window.TeamDashboard && typeof TeamDashboard.isBusy === "function" && TeamDashboard.isBusy()); } catch (e) { return false; }
}
function scheduleRender(){
  if (!sheetsReady || renderQueued) return;
  renderQueued = true;
  setTimeout(() => { renderQueued = false; renderNow(); }, 0);
}
let deferred = false;
function renderNow(force){
  if (!sheetsReady) return;
  if (hasData && !force && (isEditing() || pendingWrites.size)) { deferred = true; return; }
  deferred = false;
  let data;
  try { data = buildData(); } catch (e) { console.error(e); if (!hasData) showFailPage("資料內容有問題，畫面無法顯示。"); return; }
  if (Array.isArray(data["警告"]) && data["警告"].length) console.warn("團隊儀表板資料警告：", data["警告"].join("；"));
  document.body.classList.remove("gas-loading", "gas-blocked");
  $("#gas-state").hidden = true;
  try { TeamDashboard.render(data); } catch (e) { console.error(e); if (!hasData) showFailPage("資料內容有問題，畫面無法顯示。"); return; }
  if (!hasData) clearTimeout(firstTimer);
  hasData = true;
  setBusy(false);
  saveLastOk();
  addSignOut();
}
// 輸入框離開焦點、送出結束後，補上剛才跳過的更新；每分鐘重算小陳是否上線（不用等新資料）
document.addEventListener("focusout", () => setTimeout(() => { if (deferred) renderNow(); }, 50));
setInterval(() => {
  if (deferred) return renderNow();
  if (!hasData || !sheets.status || isEditing()) return;
  try {
    const rows = T.sheetToRows(sheets.status.raw, { sheetName: T.STATUS_SHEET, formatDate: null }).rows;
    if (typeof TeamDashboard.updatePresence === "function") TeamDashboard.updatePresence(T.xiaochenStatus(rows, nowTpe()));
  } catch (e) { console.warn(e); }
}, 60000);

function addSignOut(){
  const foot = $("#foot");
  if (!foot || foot.querySelector("[data-gh-signout]")) return;
  const who = auth.currentUser && auth.currentUser.email ? esc(auth.currentUser.email) : "";
  foot.insertAdjacentHTML("beforeend", `<br><span class="gh-who">${who ? `已登入 ${who}・` : ""}<button type="button" class="gh-signout" data-gh-signout>登出</button></span>`);
}

/* ---------- 手動重新整理：重新連線（Firebase 會補齊最新資料） ---------- */
function manualRefresh(){
  if (!auth.currentUser) return;
  setBusy(true);
  goOffline(db); goOnline(db);
  if (!hasData) { startListening(); return; }
  setTimeout(() => { setBusy(false); renderNow(true); toast("ok", "已更新到最新資料"); }, 600);
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && hasData) renderNow(); });

/* ---------- 被拒絕的決定：跳出提示（每筆只提示一次） ---------- */
function announceResults(){
  let seen = {};
  try { seen = JSON.parse(lsGet(SEEN_KEY) || "{}") || {}; } catch (e) { seen = {}; }
  const day = Date.now() - 86400000;
  const fresh = Object.entries(results).filter(([k, r]) => r && !r.ok && (r.at || 0) > day && !seen[k]);
  if (!fresh.length) return;
  const [k, r] = fresh[fresh.length - 1];
  const what = r.k === "withdraw" ? "撤回" : r.k === "project" ? "專案決定" : "決定", who = r.task || r.project || "";
  toast("err", `${what}${who ? `（${esc(who)}）` : ""}沒有送進去：${esc(String(r.msg || "").slice(0, 120))}`);
  for (const [kk] of fresh) seen[kk] = Date.now();
  for (const kk of Object.keys(seen)) if (seen[kk] < day - 6 * 86400000) delete seen[kk];
  lsSet(SEEN_KEY, JSON.stringify(seen));
  void k;
}

/* =========================================================
   寫入：決定與撤回（和 GAS 版相同的 TeamDashboardLoader 介面）
   ========================================================= */
function writeError(code, message){ const e = new Error(message); e.code = code; return e; }
function withTimeout(p){
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(writeError("TIMEOUT", "網路不穩，還沒確定送到。連上網路後會自動送出，不用重送；請稍後看畫面是否顯示已決定。")), WRITE_TIMEOUT_MS);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}
function writeFailure(e){
  const c = String((e && (e.code || e.message)) || "");
  if (/permission|denied/i.test(c)) return writeError("SERVER", "Firebase 拒絕了這次送出（可能是登入過期或格式不符），請重新整理後再試；一直失敗請告訴小陳。");
  if (e && e.code) return e;
  return writeError("SERVER", "送出失敗，請稍後再試。");
}
function tables(){
  return { tasks: T.toTable(sheets.tasks ? sheets.tasks.raw : [T.COLUMNS["任務"]], "任務"),
           decisions: T.toTable(decisionsWithPending(), T.DECISION_SHEET) };
}
function once(key, fn){
  if (pendingWrites.has(key)) return pendingWrites.get(key);
  const p = Promise.resolve().then(fn).finally(() => { pendingWrites.delete(key); setTimeout(() => renderNow(), 0); });
  pendingWrites.set(key, p);
  return p;
}
function submitDecision(taskId, choice, comment = ""){
  return once(`decision:${taskId}`, async () => {
    if (!auth.currentUser) throw writeError("NO_AUTH", "登入已經過期，請重新整理後再登入。");
    const tb = tables();
    const chk = T.checkDecision({ taskId, choice, comment }, tb.tasks, tb.decisions);
    if (!chk.ok) throw writeError(chk.code, chk.message);
    if (chk.existing) return { ok: true, duplicate: true, id: chk.existing.id, decisionId: chk.existing.id, decision: chk.existing };
    const body = { k: "decide", task: String(chk.task["任務ID"]).trim(), choice: chk.choice, at: serverTimestamp() };
    if (chk.comment) body.comment = chk.comment;
    const node = push(R("decisions_in"));
    try { await withTimeout(update(node, body)); } catch (e) { throw writeFailure(e); }
    pending = { ...pending, [node.key]: { ...body, at: Date.now() } };
    renderNow(true);
    const vid = Object.keys(virtualIds).find(id => virtualIds[id] === node.key) || "";
    const decision = { id: vid, taskId: body.task, choice: body.choice, comment: chk.comment, at: nowTpe(), status: T.DECISION_STATUS.NEW };
    return { ok: true, duplicate: false, id: vid, decisionId: vid, decision, at: new Date() };
  });
}
/* T118：專案決定（結案、暫停、繼續進行…）。回傳 {ok, id, decision:{id, project, choice, comment, at, status}} */
function submitProjectDecision(project, choice, comment = ""){
  return once(`project:${project}`, async () => {
    if (!auth.currentUser) throw writeError("NO_AUTH", "登入已經過期，請重新整理後再登入。");
    const name = String(project ?? "").trim(), pick = String(choice ?? "").trim();
    const note = String(comment ?? "").replace(/\r\n?/g, "\n").trim();
    const info = projectAsks()[name];
    if (!info) throw writeError("PROJECT_NOT_FOUND", `找不到專案「${name.slice(0, 30)}」，可能剛改名，請重新整理。`);
    if (!projectChoices(info).includes(pick)) throw writeError("INVALID_CHOICE", "這個選項目前不能選（專案狀態可能剛更新），請重新整理後再選。");
    if (pick === OTHER_CHOICE && !note) throw writeError("COMMENT_REQUIRED", "選「其他」要寫一句話給小陳。");
    if (note.length > 500) throw writeError("COMMENT_TOO_LONG", "留言最多 500 字。");
    const mine = projectDecisions(decisionsWithPending()).filter(d => d.project === name && d.status === T.DECISION_STATUS.NEW);
    if (mine.length) {
      const last = mine[mine.length - 1];
      if (last.choice === pick && last.comment === note) return { ok: true, duplicate: true, id: last.id, decision: last };
      throw writeError("ALREADY_DECIDED", "這個專案已經有一個小陳還沒處理的決定，要改請先撤回再送。");
    }
    const body = { k: "project", project: name, choice: pick, at: serverTimestamp() };
    if (note) body.comment = note;
    const node = push(R("decisions_in"));
    try { await withTimeout(update(node, body)); } catch (e) { throw writeFailure(e); }
    pending = { ...pending, [node.key]: { ...body, at: Date.now() } };
    renderNow(true);
    const vid = Object.keys(virtualIds).find(id => virtualIds[id] === node.key) || "";
    return { ok: true, duplicate: false, id: vid, at: new Date(),
             decision: { id: vid, project: name, choice: pick, comment: note, at: nowTpe(), status: T.DECISION_STATUS.NEW } };
  });
}
function withdrawDecision(decisionId){
  return once(`withdraw:${decisionId}`, async () => {
    if (!auth.currentUser) throw writeError("NO_AUTH", "登入已經過期，請重新整理後再登入。");
    const id = String(decisionId || "").trim().toUpperCase();
    tables();   // 重算 virtualIds
    const key = virtualIds[id];
    if (key && pending[key]) {   // 還沒匯入試算表：直接收回
      try { await withTimeout(update(R("decisions_in"), { [key]: null })); } catch (e) { throw writeFailure(e); }
      const { [key]: _, ...rest } = pending; pending = rest;
      renderNow(true);
      return { ok: true, already: false, decision: { id, status: T.DECISION_STATUS.WITHDRAWN } };
    }
    const chk = T.checkWithdraw(id, tables().decisions);
    if (!chk.ok) throw writeError(chk.code, chk.message);
    if (chk.already) return { ok: true, already: true, decision: T.decisionView(chk.target.rec) };
    const node = push(R("decisions_in"));
    const body = { k: "withdraw", id, at: serverTimestamp() };
    try { await withTimeout(update(node, body)); } catch (e) { throw writeFailure(e); }
    pending = { ...pending, [node.key]: { ...body, at: Date.now() } };
    // 先用新資料重畫一次再回報成功：畫面在撤回成功時會用「目前的資料」重算狀態，資料裡還有舊決定的話會又顯示成已決定
    renderNow(true);
    return { ok: true, already: false, decision: { id, status: T.DECISION_STATUS.WITHDRAWN } };
  });
}

/* =========================================================
   T139 情境照：目錄 → 需要時才下載單張 → IndexedDB 快取（key＝雜湊）
   ========================================================= */
const SCENE_DB = "team-dashboard-gh-scenes", SCENE_STORE = "img";
const HASH_OK = /^[0-9a-f]{16}$/;
let sceneIndex = null;
const sceneMem = new Map(), sceneInflight = new Map();
const sceneStats = { fetches: 0, cacheHits: 0, failures: 0 };
let sceneDbP = null;
function openImgDb(name){   // 情境照、私密圖層各用一個資料庫（同一套程式）
  return new Promise(resolve => {
    try {
      const rq = indexedDB.open(name, 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore(SCENE_STORE);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => resolve(null);
      rq.onblocked = () => resolve(null);
    } catch (e) { resolve(null); }   // 無痕模式等：只用記憶體
  });
}
function sceneDb(){
  if (!sceneDbP) sceneDbP = openImgDb(SCENE_DB);
  return sceneDbP;
}
function idbDo(mode, fn, dbP){
  return (dbP || sceneDb()).then(db => db ? new Promise(resolve => {
    try {
      const tx = db.transaction(SCENE_STORE, mode), st = tx.objectStore(SCENE_STORE);
      const rq = fn(st);
      tx.oncomplete = () => resolve(rq ? rq.result : true);
      tx.onerror = tx.onabort = () => resolve(null);
    } catch (e) { resolve(null); }
  }) : null);
}
function setSceneIndex(v){
  const clean = {};
  if (v && typeof v === "object") for (const [m, sc] of Object.entries(v)) {
    if (!sc || typeof sc !== "object") continue;
    for (const [s, h] of Object.entries(sc)) if (typeof h === "string" && HASH_OK.test(h)) (clean[m] = clean[m] || {})[s] = h;
  }
  sceneIndex = clean;   // {}＝已經知道沒有任何情境照；null 只在還沒讀到目錄之前
  scenePrune();
}
let pruneTimer = null;
function scenePrune(){   // 換過的舊照片從快取刪掉（不急，等一下再做）
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(() => {
    if (!sceneIndex) return;
    const keep = new Set(Object.values(sceneIndex).flatMap(x => Object.values(x)));
    for (const h of [...sceneMem.keys()]) if (!keep.has(h)) sceneMem.delete(h);
    idbDo("readonly", st => st.getAllKeys()).then(keys => {
      const old = (keys || []).filter(k => !keep.has(k));
      if (old.length) idbDo("readwrite", st => { old.forEach(k => st.delete(k)); return null; });
    });
  }, 3000);
}
function sceneCacheClear(){
  sceneMem.clear(); sceneIndex = null;
  return idbDo("readwrite", st => st.clear()).then(() => {}, () => {});
}
/* 畫面呼叫：回傳 data URL；沒有這張、沒登入、讀失敗 → null（畫面繼續用頭像） */
function sceneGet(id, scene){
  const h = sceneIndex && sceneIndex[id] && sceneIndex[id][scene];
  if (!h || !auth.currentUser) return Promise.resolve(null);
  if (sceneMem.has(h)) return Promise.resolve(sceneMem.get(h));
  if (sceneInflight.has(h)) return sceneInflight.get(h);
  const p = (async () => {
    let d = await idbDo("readonly", st => st.get(h));
    if (typeof d === "string" && d.startsWith("data:image/webp;base64,")) sceneStats.cacheHits++;
    else {
      sceneStats.fetches++;
      const v = (await get(R(`scenes/${id}/${scene}`))).val();
      if (!v || typeof v.d !== "string" || !v.d.startsWith("data:image/webp;base64,")) { sceneStats.failures++; return null; }
      d = v.d;
      if (v.h === h) idbDo("readwrite", st => st.put(d, h));   // 目錄和照片對得上才快取（正在換照片的那一刻不快取）
    }
    sceneMem.set(h, d);
    return d;
  })().catch(e => { sceneStats.failures++; console.warn("情境照讀不到，先用頭像：", id, scene, e && (e.code || e.message)); return null; })
     .finally(() => sceneInflight.delete(h));
  sceneInflight.set(h, p);
  return p;
}
window.TeamScenes = Object.freeze({
  get: sceneGet,
  peek: h => sceneMem.get(h) || null,        // 已經在記憶體的直接畫（重畫時不閃）
});

/* =========================================================
   T231b 追加：寫實房子的情境照人物圖層（私密圖層）：目錄 → 需要時才下載 → IndexedDB 快取（key＝雜湊）
   ========================================================= */
const FIG_DB = "team-dashboard-gh-figures";
const FIG_SID = /^[a-z]{2,10}-(day|night)$/, FIG_MID = /^[a-z][a-z0-9-]{1,39}$/;
let figIndex = null, figDbP = null, figVer = 0;
const figMem = new Map(), figInflight = new Map(), figSubs = new Set();
const figStats = { fetches: 0, cacheHits: 0, failures: 0 };
const figDb = () => (figDbP = figDbP || openImgDb(FIG_DB));
const figIdb = (mode, fn) => idbDo(mode, fn, figDb());
const num = x => typeof x === "number" && isFinite(x);
function figPart(v){   // {h, r:[x,y,w,h], s:[寬,高], f?:[x,y,w,h]} 格式不對 → null（那一種就當沒有）；f 格式不對只是不用
  if (!v || typeof v.h !== "string" || !HASH_OK.test(v.h)) return null;
  if (!Array.isArray(v.r) || v.r.length !== 4 || !v.r.every(num) || !Array.isArray(v.s) || v.s.length !== 2 || !v.s.every(num)) return null;
  const out = { h: v.h, r: v.r.slice(), s: v.s.slice() };
  if (Array.isArray(v.f) && v.f.length === 4 && v.f.every(num) && v.f[2] > 0 && v.f[3] > 0) out.f = v.f.slice();   // T231 上線：人物方框（美術第 5 輪 focus）
  return out;
}
function setFigIndex(v){
  const clean = {};
  if (v && typeof v === "object") for (const [m, items] of Object.entries(v)) {
    if (!FIG_MID.test(m) || !items || typeof items !== "object") continue;
    for (const [sid, it] of Object.entries(items)) {
      if (!FIG_SID.test(sid) || !it || (it.p !== "room" && it.p !== "pool")) continue;
      const ov = figPart(it.ov); if (!ov) continue;
      const hi = figPart(it.hi);
      (clean[m] = clean[m] || {})[sid] = hi ? { p: it.p, ov, hi } : { p: it.p, ov };
    }
  }
  figIndex = clean; figVer++;   // {}＝已經知道沒有任何私密圖層
  clearTimeout(setFigIndex.t);
  setFigIndex.t = setTimeout(() => {   // 換過的舊圖從快取刪掉（不急）
    if (!figIndex) return;
    const keep = new Set(Object.values(figIndex).flatMap(x => Object.values(x)).flatMap(it => [it.ov.h, it.hi && it.hi.h].filter(Boolean)));
    for (const h of [...figMem.keys()]) if (!keep.has(h)) figMem.delete(h);
    figIdb("readonly", st => st.getAllKeys()).then(keys => {
      const old = (keys || []).filter(k => !keep.has(k));
      if (old.length) figIdb("readwrite", st => { old.forEach(k => st.delete(k)); return null; });
    });
  }, 3000);
}
function figNotify(){ for (const f of figSubs) { try { f(); } catch (e) { console.warn(e); } } }
function figCacheClear(){
  figMem.clear(); figIndex = null; figVer++;
  return figIdb("readwrite", st => st.clear()).then(() => {}, () => {});
}
/* 房子呼叫：回傳 data URL；沒有這張、沒登入、讀失敗 → null（房子繼續用胸像版） */
function figGet(m, sid, kind){
  const it = figIndex && figIndex[m] && figIndex[m][sid], part = it && it[kind];
  if (!part || !auth.currentUser) return Promise.resolve(null);
  const h = part.h;
  if (figMem.has(h)) return Promise.resolve(figMem.get(h));
  if (figInflight.has(h)) return figInflight.get(h);
  const p = (async () => {
    let d = await figIdb("readonly", st => st.get(h));
    if (typeof d === "string" && d.startsWith("data:image/webp;base64,")) figStats.cacheHits++;
    else {
      figStats.fetches++;
      const v = (await get(R(`figures/${m}/${sid}-${kind}`))).val();
      if (!v || typeof v.d !== "string" || !v.d.startsWith("data:image/webp;base64,")) { figStats.failures++; return null; }
      d = v.d;
      if (v.h === h) figIdb("readwrite", st => st.put(d, h));   // 目錄和圖對得上才快取
    }
    figMem.set(h, d);
    return d;
  })().catch(e => { figStats.failures++; console.warn("私密圖層讀不到，先用胸像版：", m, sid, kind, e && (e.code || e.message)); return null; })
     .finally(() => figInflight.delete(h));
  figInflight.set(h, p);
  return p;
}
window.TeamFigures = Object.freeze({
  index: () => (auth.currentUser ? figIndex : null),   // null＝還沒讀到（或沒登入）
  version: () => figVer,
  get: figGet,
  peek: (m, sid, kind) => { const it = figIndex && figIndex[m] && figIndex[m][sid]; return (it && it[kind] && figMem.get(it[kind].h)) || null; },
  subscribe: f => { figSubs.add(f); return () => figSubs.delete(f); },
});

/* =========================================================
   T237 回報卡＋成品卡（卓倫 12-16 選 A）
   讀：dash/reports（摘要：遮罩後的標題、件數、對應編號）、dash/report_body（全文；只在「完整」模式才訂閱，
       會議模式／分享螢幕一切到精簡就取消訂閱並清掉記憶體）、dash/cards 裡 kind=delivery 的成品卡、dash/report_acts（自己送出的成品決定）。
   寫：只新增 dash/report_acts/<push id> {k:"card", card, choice:"approve"|"return", comment?, at}（規則只限卓倫、只能新增）。
   這些節點沒資料（後端開關關著）→ 畫面不顯示信封。
   ========================================================= */
const RP_ID = /^r[0-9]{14}[0-9a-f]{4}$/, RP_CARD = /^R[0-9]{1,6}$/;
const RP_SEC = ["title", "concl", "body", "decide", "know", "self"];
let rpSum = {}, rpBody = {}, rpCards = {}, rpActs = {}, rpReady = false, rpCompact = true, rpBodyUnsub = null;
const rpSubs = new Set(), rpShotMem = new Map();
let rpQueued = false;
function rpNotify(){
  if (rpQueued) return;
  rpQueued = true;
  setTimeout(() => { rpQueued = false; for (const f of rpSubs) { try { f(); } catch (e) { console.warn(e); } } }, 0);
}
function rpCleanSum(v){
  const out = {};
  for (const [k, r] of Object.entries(v && typeof v === "object" ? v : {})) {
    if (!RP_ID.test(k) || !r || typeof r !== "object" || typeof r.title !== "string" || typeof r.at !== "number") continue;
    out[k] = { id: k, at: r.at, title: r.title.slice(0, 120), nd: Math.max(0, Math.min(99, r.nd | 0)), ns: Math.max(0, Math.min(99, r.ns | 0)),
               refs: (Array.isArray(r.refs) ? r.refs : Object.values(r.refs || {})).filter(x => typeof x === "string" && /^[TD][0-9]{3,5}$/.test(x)).slice(0, 12),
               conf: r.conf === true };
  }
  return out;
}
function rpCleanBody(v){
  const out = {};
  for (const [k, b] of Object.entries(v && typeof v === "object" ? v : {})) {
    if (!RP_ID.test(k) || !b || typeof b !== "object") continue;
    const o = {};
    for (const f of RP_SEC) if (typeof b[f] === "string") o[f] = b[f].slice(0, 12000);
    out[k] = o;
  }
  return out;
}
function rpCleanCards(v){
  const out = {};
  for (const [k, c] of Object.entries(v && typeof v === "object" ? v : {})) {
    if (!RP_CARD.test(k) || !c || c.kind !== "delivery") continue;
    const str = (x, n) => (typeof x === "string" ? x.slice(0, n) : "");
    out[k] = { id: k, status: str(c.status, 10), title: str(c.title, 200), lines: (Array.isArray(c.lines) ? c.lines : []).map(x => str(x, 200)).filter(Boolean).slice(0, 3),
               opinion: str(c.opinion, 1000), agent: str(c.agent, 40), bg: str(c.bg, 40), conf: c.conf === true, tier: str(c.tier, 10),
               action: c.action && typeof c.action === "object" ? { summary: str(c.action.summary, 300) } : null,
               shots: (Array.isArray(c.shots) ? c.shots : []).filter(s => s && Number.isInteger(s.n) && s.n >= 0 && s.n < 4).map(s => ({ n: s.n, w: +s.w || 480, h: +s.h || 320 })),
               created: +c.created || 0, updated: +c.updated || 0,
               decided: c.decided && typeof c.decided === "object" ? { label: str(c.decided.label, 60), comment: str(c.decided.comment, 500), at: +c.decided.at || 0 } : null };
  }
  return out;
}
function rpListen(){
  unsubs.push(onValue(R("reports"), snap => { rpSum = rpCleanSum(snap.val()); rpReady = true; rpNotify(); },
    err => { console.warn("回報卡讀不到：", err && err.code); rpSum = {}; rpReady = true; rpNotify(); }));
  unsubs.push(onValue(R("cards"), snap => { rpCards = rpCleanCards(snap.val()); rpNotify(); },
    err => { console.warn("成品卡讀不到：", err && err.code); rpCards = {}; rpNotify(); }));
  unsubs.push(onValue(R("report_acts"), snap => { const v = snap.val(); rpActs = v && typeof v === "object" ? v : {}; rpNotify(); },
    () => { rpActs = {}; rpNotify(); }));
  unsubs.push(() => { rpSum = {}; rpCards = {}; rpActs = {}; rpReady = false; rpSetCompact(true); });   // 停止監聽（登出、權限不符）時清掉記憶體、收掉全文
  rpSetCompact(rpCompact, true);
}
function rpSetCompact(on, force){
  on = !!on;
  if (on === rpCompact && !force) return;
  rpCompact = on;
  if (on) {
    if (rpBodyUnsub) { try { rpBodyUnsub(); } catch (e) { /* 忽略 */ } rpBodyUnsub = null; }
    rpBody = {}; rpShotMem.clear();
  } else if (!rpBodyUnsub && auth.currentUser) {
    rpBodyUnsub = onValue(R("report_body"), snap => { if (!rpCompact) { rpBody = rpCleanBody(snap.val()); rpNotify(); } },
      err => { console.warn("回報全文讀不到：", err && err.code); rpBody = {}; rpNotify(); });
  }
  rpNotify();
}
function rpActOf(cid){   // 這張卡最新的一筆送出（小陳還沒處理前都留在 report_acts）
  let best = null;
  for (const [k, a] of Object.entries(rpActs)) if (a && a.card === cid && (!best || (a.at || 0) >= (best.at || 0))) best = { key: k, ...a };
  return best;
}
function rpAct(cid, choice, comment = ""){
  return once(`card:${cid}`, async () => {
    if (!auth.currentUser) throw writeError("NO_AUTH", "登入已經過期，請重新整理後再登入。");
    const c = rpCards[cid];
    if (!c) throw writeError("CARD_NOT_FOUND", "找不到這張成品卡，可能已經清掉了，請重新整理。");
    if (c.status !== "待決定") throw writeError("NOT_OPEN", `這張成品卡目前是「${c.status || "未設定"}」，不用再決定。`);
    if (rpActOf(cid)) throw writeError("ALREADY_SENT", "這張卡已經送過決定，等小陳處理。");
    if (choice !== "approve" && choice !== "return") throw writeError("INVALID_CHOICE", "看不懂的選擇。");
    const note = String(comment ?? "").replace(/\r\n?/g, "\n").trim();
    if (choice === "return" && note.length < 2) throw writeError("COMMENT_REQUIRED", "退回要寫原因（至少 2 個字），小陳會轉告負責的夥伴。");
    if (note.length > 500) throw writeError("COMMENT_TOO_LONG", "原因最多 500 字。");
    const body = { k: "card", card: cid, choice, at: serverTimestamp() };
    if (note) body.comment = note;
    const node = push(R("report_acts"));
    try { await withTimeout(update(node, body)); } catch (e) { throw writeFailure(e); }
    rpActs = { ...rpActs, [node.key]: { ...body, at: Date.now() } };
    rpNotify();
    return { ok: true, key: node.key };
  });
}
function rpShot(cid, n){
  const k = `${cid}/${n}`;
  if (rpCompact || !RP_CARD.test(cid) || !Number.isInteger(n) || n < 0 || n > 3 || !auth.currentUser) return Promise.resolve(null);
  if (rpShotMem.has(k)) return rpShotMem.get(k);
  const p = get(R(`shots/${cid}/${n}`)).then(s => { const v = s.val(); return v && typeof v.d === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v.d) && !rpCompact ? v.d : null; })
    .catch(e => { console.warn("成品截圖讀不到：", cid, n, e && e.code); rpShotMem.delete(k); return null; });
  rpShotMem.set(k, p);
  return p;
}
window.TeamReportsFeed = Object.freeze({
  ready: () => rpReady && !!auth.currentUser,
  compact: () => rpCompact,
  setCompact: on => rpSetCompact(on),
  reports: () => Object.values(rpSum).sort((a, b) => (b.at - a.at) || (a.id < b.id ? 1 : -1)),
  body: id => (rpCompact ? null : rpBody[id] || null),
  cards: () => Object.values(rpCards).sort((a, b) => (b.created - a.created) || (a.id < b.id ? 1 : -1)),
  actOf: rpActOf,
  act: rpAct,
  shot: rpShot,
  subscribe: f => { rpSubs.add(f); return () => rpSubs.delete(f); },
});

if (USE_EMULATOR) window.__ghDebug = () => ({ rp: { sum: rpSum, body: rpBody, cards: rpCards, acts: rpActs, compact: rpCompact }, pending, results, decisions: decisionsWithPending(), virtualIds, sceneStats: { ...sceneStats }, sceneIndex, figStats: { ...figStats }, figIndex });   // 只有本機模擬器測試時才有

window.TeamDashboardLoader = {
  reload: () => manualRefresh(),
  refresh: () => renderNow(),
  submitDecision,
  submitProjectDecision,
  withdrawDecision,
  pollDelay: () => 0,          // 即時監聽，不用輪詢
};

/* =========================================================
   啟動
   ========================================================= */
(async () => {
  showSkeleton();
  setBusy(true);
  let shown = null;
  try { shown = await completeLinkSignIn(); } catch (e) { console.error(e); }
  onAuthStateChanged(auth, user => {
    if (!user) {
      stopListening();
      setBusy(false);
      if (shown !== "shown") showSendForm();
      shown = null;
      return;
    }
    hideLogin();
    startListening();
  });
})();
