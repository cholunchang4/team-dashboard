// 由 build.py 從 web-config.json 產生，請不要手動修改。這些是 Firebase 的公開設定（不是密碼），安全性靠資料庫規則和登入。
export const FIREBASE_CONFIG = Object.freeze({
  "apiKey": "AIzaSyAjYSBp43_8dRpGrhuTscdvbEktzogqO9o",
  "authDomain": "gratitude-wall-ad184.firebaseapp.com",
  "projectId": "gratitude-wall-ad184",
  "databaseURL": "https://team-dashboard-ad184.asia-southeast1.firebasedatabase.app/",
  "appId": "1:790216418295:web:82ec771a3cb990ef39c4f2"
});
export const DASH_ROOT = "dash";
export const LOGIN = Object.freeze({ allowedDomains: ["roche.com"], resendCooldownSec: 60 });
// 本機測試：只有網址是 localhost／127.0.0.1 而且帶 ?emu=1 時才連模擬器；正式網址永遠連正式 Firebase。
export const EMULATOR = Object.freeze({"projectId": "demo-team-dashboard", "host": "127.0.0.1", "authPort": 9199, "dbPort": 9100, "namespace": "demo-team-dashboard-default-rtdb"});
