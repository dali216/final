/* Iftar Saem 15 — offline-first field app
 * Local data lives in IndexedDB. Every write is saved locally first and then
 * sent to Supabase through an idempotent sync queue (see offline-checkpoints.sql).
 */
"use strict";

const SUPABASE_URL = "https://srfwrnqeywlpvraysedr.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_k93k2yPmVMBUxRuyWRTDig_9VVPsdMM";
const DB_NAME = "iftar-saem-offline-v1";
const HOUR_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 12 * HOUR_MS;
const RPC_REGISTER = "register_iftar_person_offline";
const RPC_DELIVERY = "record_iftar_delivery_offline";
const RPC_DONATION = "record_iftar_donation_offline";
const RPC_STAFF_REQUEST = "request_iftar_staff_access";
const RPC_STAFF_LIST = "list_iftar_staff";
const RPC_STAFF_ACTIVE = "set_iftar_staff_active";
const RPC_STAFF_ROLE = "set_iftar_staff_role";

/* Donations — types shown on the form and printed on the receipt. */
const DONATION_TYPES = {
  cash: "تبرع نقدي",
  food: "مواد غذائية",
  clothes: "ملابس",
  supplies: "مستلزمات وأدوية",
  other: "تبرع آخر"
};
/* Association details printed on every receipt. The user can edit them in the
 * app (التبرعات ← معلومات الجمعية); they are stored in the local meta store.
 * Empty fields are simply hidden on the receipt, nothing is invented. */
const DEFAULT_ORG = {
  name: "جمعية رواد الخير",
  tagline: "إفطار صائم 15",
  address: "",
  phone: "",
  email: "",
  reg: "",
  note: "شكرًا لمساهمتكم الكريمة، جزاكم الله خيرًا."
};
const RECEIPT_PHOTO_MAX_SIDE = 900;   // px — receipts keep a small compressed copy
const RECEIPT_PHOTO_QUALITY = 0.68;
const RECEIPT_PHOTO_MAX_CHARS = 650000; // must match donations.sql limit

const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const svg = (name, cls = "") => `<svg${cls ? ` class="${cls}"` : ""} aria-hidden="true"><use href="#i-${name}"/></svg>`;
const uuid = () => {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  const b = new Uint8Array(16);
  (window.crypto || window.msCrypto).getRandomValues(b);
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nfmt = (n) => Number(n || 0).toLocaleString("ar-TN");
const parseTime = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : 0; };

let dbClient = null;

function withTimeout(promise, ms, message = "انتهت مهلة الاتصال") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(message), { isTimeout: true })), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

function errorText(err) {
  const raw = err?.message || err?.error_description || String(err || "");
  if (/failed to fetch|networkerror|network request failed|load failed|fetch failed|err_internet|timed? ?out|timeout/i.test(raw)) return "تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم أعد المحاولة.";
  if (/jwt expired|invalid jwt|not authenticated|refresh token/i.test(raw)) return "انتهت صلاحية الجلسة. سجّل الخروج ثم ادخل من جديد مع توفر الإنترنت.";
  if (/function .* does not exist|could not find the function|schema cache/i.test(raw) || err?.code === "PGRST202") return "قاعدة البيانات تحتاج تحديثًا: شغّل الملف offline-checkpoints.sql في Supabase.";
  return raw || "حدث خطأ غير متوقع.";
}

function isNetworkError(err) {
  const raw = `${err?.message || ""} ${err?.error_description || ""}`;
  return !!err?.isTimeout || err?.name === "AbortError" || /failed to fetch|networkerror|network request failed|load failed|fetch failed|err_internet|timeout|timed out/i.test(raw);
}

function isMissingFunction(err) {
  return err?.code === "PGRST202" || /could not find the function|function .* does not exist|schema cache/i.test(err?.message || "");
}

function showToast(text, type = "ok") {
  const el = $("toast");
  if (!el) return;
  clearTimeout(showToast.timer);
  el.className = `toast is-visible${type === "error" ? " is-error" : ""}`;
  el.innerHTML = `${svg(type === "error" ? "alert" : "check")}<span>${esc(text)}</span>`;
  showToast.timer = setTimeout(() => el.classList.remove("is-visible"), 3600);
}

/* ------------------------------------------------------------------ */
/* Storage: IndexedDB with a localStorage fallback                     */
/* ------------------------------------------------------------------ */
const STORES = ["people", "outbox", "checkpoints", "donations", "meta"];
const idb = { db: null, fallback: false, memory: null };

function loadFallback() {
  if (idb.memory) return idb.memory;
  try { idb.memory = JSON.parse(localStorage.getItem(DB_NAME) || "null"); } catch { idb.memory = null; }
  if (!idb.memory || typeof idb.memory !== "object") idb.memory = { people: {}, outbox: {}, checkpoints: {}, donations: {}, meta: {} };
  STORES.forEach((s) => { if (!idb.memory[s]) idb.memory[s] = {}; });
  return idb.memory;
}
function saveFallback() {
  try { localStorage.setItem(DB_NAME, JSON.stringify(idb.memory)); } catch (e) { console.warn("Local fallback storage is full", e); }
}
function fallbackKey(store, value) { return store === "meta" ? value.key : value.id; }
const DB_VERSION = 2; // v2 adds the "donations" store on devices that already have v1

async function openStorage() {
  if (!("indexedDB" in window)) { idb.fallback = true; loadFallback(); return; }
  try {
    idb.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        STORES.forEach((name) => { if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: name === "meta" ? "key" : "id" }); });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("IndexedDB blocked"));
    });
    idb.fallback = false;
  } catch (e) {
    console.warn("IndexedDB unavailable, using localStorage fallback", e);
    idb.fallback = true; loadFallback();
  }
}
function requestPromise(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}
function txDone(tx) {
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error("Transaction aborted")); });
}
async function storeGetAll(store) {
  if (idb.fallback) return Object.values(loadFallback()[store]);
  const tx = idb.db.transaction(store, "readonly");
  return requestPromise(tx.objectStore(store).getAll());
}
async function storeGet(store, key) {
  if (idb.fallback) return loadFallback()[store][key];
  const tx = idb.db.transaction(store, "readonly");
  return requestPromise(tx.objectStore(store).get(key));
}
async function storePut(store, value) {
  if (idb.fallback) { loadFallback()[store][fallbackKey(store, value)] = value; saveFallback(); return value; }
  const tx = idb.db.transaction(store, "readwrite");
  tx.objectStore(store).put(value);
  await txDone(tx);
  return value;
}
async function storePutMany(store, values) {
  if (!values.length) return;
  if (idb.fallback) { const mem = loadFallback(); values.forEach((v) => { mem[store][fallbackKey(store, v)] = v; }); saveFallback(); return; }
  const tx = idb.db.transaction(store, "readwrite");
  const os = tx.objectStore(store);
  values.forEach((v) => os.put(v));
  await txDone(tx);
}
async function storeDelete(store, key) {
  if (idb.fallback) { delete loadFallback()[store][key]; saveFallback(); return; }
  const tx = idb.db.transaction(store, "readwrite");
  tx.objectStore(store).delete(key);
  await txDone(tx);
}

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */
const state = {
  booted: false, staff: null, session: null, demo: false,
  online: navigator.onLine !== false, serverReachable: null,
  syncing: false, syncMessage: "",
  people: [], outbox: [], checkpoints: [], donations: [], meta: {},
  tab: "home", workspace: "home",
  peopleFilter: "all", cpFilter: "all",
  showQrPersonId: null, currentPersonId: null, cpDraft: null,
  scanner: null, scanning: false, scanBusy: false, deliveryInProgress: false, lastScan: { value: "", at: 0 },
  geoCtx: null, geoSeq: 0,
  timers: { auto: null, retry: null, scan: null }, authBusy: false,
  remoteCheckpointsAvailable: false, remoteDonationsAvailable: false,
  dnPhoto: null, receiptId: null, donationFormOpen: false,
  authMode: "login", teamRows: null, teamBusy: false
};
const isDemoHost = () => /(^|\.)freecode\.build$/i.test(location.hostname) || location.hostname === "localhost" || location.hostname === "127.0.0.1";

async function saveMeta(key, value) {
  if (value === undefined || value === null) {
    delete state.meta[key];
    await storeDelete("meta", key);
  } else {
    state.meta[key] = value;
    await storePut("meta", { key, value });
  }
}

async function loadLocal() {
  const [people, outbox, checkpoints, donations, metaRows] = await Promise.all([storeGetAll("people"), storeGetAll("outbox"), storeGetAll("checkpoints"), storeGetAll("donations"), storeGetAll("meta")]);
  const all = { people, outbox, checkpoints, donations };
  state.meta = {};
  metaRows.forEach((m) => { state.meta[m.key] = m.value; });
  for (const key of Object.keys(all)) {
    const list = all[key].filter((r) => !!r._demo === !!state.demo);
    list.forEach((r) => { if (typeof r._seq !== "number") r._seq = parseTime(r.created_at || r.recorded_at); });
    state[key] = list;
  }
  state.people.sort((a, b) => parseTime(b.created_at) - parseTime(a.created_at));
  state.outbox.sort((a, b) => (a._seq || parseTime(a.created_at)) - (b._seq || parseTime(b.created_at)));
  state.checkpoints.sort((a, b) => parseTime(b.recorded_at) - parseTime(a.recorded_at));
  state.donations.sort((a, b) => parseTime(b.created_at) - parseTime(a.created_at));
}

function nextSeq() {
  const max = state.outbox.reduce((m, o) => Math.max(m, Number(o._seq) || 0), 0);
  return Math.max(Date.now(), max + 1);
}

/* ------------------------------------------------------------------ */
/* Demo mode — clearly labelled, local only                            */
/* ------------------------------------------------------------------ */
const DEMO_NAMES = [
  ["أحمد بن صالح", "20 111 223", "حي النصر — نقطة المسجد", 4, 4],
  ["فاطمة بن عيسى", "21 555 840", "حي النصر — نقطة المسجد", 2, 1],
  ["محمد الأمين الجلاصي", "55 302 119", "حي الأمل — مدرسة الأمل", 6, 0],
  ["سلمى العبيدي", "98 774 210", "دوار الوردة", 3, 3],
  ["يوسف التومي", "22 640 385", "حي الأمل — مدرسة الأمل", 5, 0],
  ["مريم الحاجي", "50 918 447", "مركز المدينة — السوق", 2, 0],
  ["عبد الرحمن الماجري", "97 233 605", "دوار الوردة", 4, 0],
  ["نور الهدى القيرواني", "24 781 092", "مركز المدينة — السوق", 3, 2]
];
const DEMO_QRS = ["RK-001-D5F2DE", "RK-002-98E29E", "RK-003-58B877", "RK-004-FBBB4C", "RK-005-37A05A", "RK-006-42FC1C", "RK-007-3EFC38", "RK-008-B241FF"];

/* Illustrative picture for the demo in-kind donation, drawn on the device so
 * the demo shows how a real photo appears inside a receipt. Demo data only. */
function demoDonationPhoto() {
  try {
    const c = document.createElement("canvas");
    c.width = 640; c.height = 420;
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, 640, 420);
    g.addColorStop(0, "#f3e6c8"); g.addColorStop(1, "#dcebe2");
    x.fillStyle = g; x.fillRect(0, 0, 640, 420);
    x.fillStyle = "#b9873a"; x.beginPath(); x.ellipse(320, 300, 172, 34, 0, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#d9a650"; x.beginPath(); x.moveTo(170, 228); x.lineTo(470, 228); x.lineTo(432, 312); x.lineTo(208, 312); x.closePath(); x.fill();
    [["#c0392b", 235, 212, 34], ["#e0a020", 286, 198, 38], ["#4c7a3f", 340, 210, 36], ["#8a5a2b", 396, 216, 34]].forEach(([col, cx, cy, r]) => {
      x.fillStyle = col; x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fill();
    });
    x.textAlign = "center";
    x.fillStyle = "#0d3b36"; x.font = "800 26px Cairo, Tahoma, sans-serif";
    x.fillText("تبرع تجريبي — مواد غذائية", 320, 72);
    x.font = "600 18px Cairo, Tahoma, sans-serif"; x.fillStyle = "#3f554e";
    x.fillText("صورة توضيحية تُولَّد داخل النسخة التجريبية", 320, 106);
    return c.toDataURL("image/jpeg", 0.8);
  } catch (e) { return null; }
}

async function seedDemoData() {
  const existing = (await storeGetAll("people")).filter((p) => p._demo);
  if (existing.length) return;
  const now = Date.now();
  const people = [], checkpoints = [];
  DEMO_NAMES.forEach(([name, phone, zone, allocated, delivered], i) => {
    const id = uuid();
    const created = new Date(now - (8 - i) * 26 * HOUR_MS - 3 * HOUR_MS).toISOString();
    const last = delivered ? new Date(now - (26 + i * 2) * HOUR_MS).toISOString() : null;
    people.push({ id, qr_payload: DEMO_QRS[i], full_name: name, phone, zone, meals_allocated: allocated, meals_delivered: delivered, last_delivery_at: last, created_at: created, created_by: null, _demo: true, _pending: false, _local_only: false });
    if (delivered) {
      checkpoints.push({ id: uuid(), person_id: id, person_name: name, quantity: delivered, lat: 36.8065 + (i - 4) * 0.0062, lng: 10.1815 + (i - 3) * 0.0085, accuracy: 8 + i, recorded_at: last, label: zone, status: "synced", kind: "meal_handover", source: "demo", _demo: true, _seq: 0 });
    }
  });
  await storePutMany("people", people);
  await storePutMany("checkpoints", checkpoints);
  const donations = [
    { id: uuid(), receipt_no: makeReceiptNo(new Date(now - 30 * HOUR_MS)), donor_name: "الحاج صالح بن عمر", donor_phone: "98 412 330", donation_type: "cash", amount: 300, description: "مساهمة في مشروع إفطار صائم 15", photo: null, created_at: new Date(now - 30 * HOUR_MS).toISOString(), _demo: true, _sync: "synced", _seq: 0 },
    { id: uuid(), receipt_no: makeReceiptNo(new Date(now - 5 * HOUR_MS)), donor_name: "مؤسسة النور للتجارة", donor_phone: "71 205 118", donation_type: "food", amount: 450, description: "20 كغ أرز · 15 لتر زيت · 10 كغ سكر", photo: demoDonationPhoto(), created_at: new Date(now - 5 * HOUR_MS).toISOString(), _demo: true, _sync: "synced", _seq: 0 }
  ];
  await storePutMany("donations", donations);
  await saveMeta("demoSeeded", true);
}

async function enterDemo(auto = false) {
  if (!auto && state.staff) await stopCamera();
  state.demo = true;
  state.staff = { user_id: "demo", full_name: "فريق التجربة", role: "admin", active: true };
  state.session = null;
  state.serverReachable = true;
  await saveMeta("demo", true);
  await seedDemoData();
  await loadLocal();
  $("loginScreen").hidden = true;
  $("appShell").hidden = false;
  $("demoBanner").hidden = false;
  state.tab = "home"; state.workspace = "home";
  switchTab("home", true);
  renderAll();
  showToast("مرحبًا بك في النسخة التجريبية المحلية");
  applyLaunchAction();
}

/* PWA manifest shortcuts: ./?action=register and ./?action=distribute.
 * Applied once after the app opens, then removed from the address bar so a
 * later reload stays on the dashboard. */
function applyLaunchAction() {
  const params = new URLSearchParams(location.search);
  const action = params.get("action");
  if (action !== "register" && action !== "distribute" && action !== "donations") return;
  params.delete("action");
  const qs = params.toString();
  try { history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : "") + location.hash); } catch (e) { /* ignore */ }
  if (action === "donations") {
    if (state.workspace !== "home") closeWorkspace();
    switchTab("donations");
    if (!state.donationFormOpen) openDonationForm();
    return;
  }
  if (state.workspace !== "home") closeWorkspace();
  openWorkspace(action === "register" ? "register" : "distribute");
}

async function exitDemo() {
  if (!confirm("الخروج من النسخة التجريبية والعودة لشاشة الدخول؟")) return;
  await stopCamera();
  closeReceipt(); closeOrgModal(); closeTeamModal(); closeDonationForm();
  state.teamRows = null;
  state.demo = false; state.staff = null; state.session = null;
  await saveMeta("demo", false);
  await loadLocal();
  $("appShell").hidden = true; $("demoBanner").hidden = true;
  renderAll();
  await initAuth();
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */
function setupSupabase() {
  if (!window.supabase?.createClient) {
    console.error("Supabase SDK is not available");
    return;
  }
  try {
    dbClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  } catch (e) { console.warn("Supabase init failed", e); }
}

function setLoginMsg(text, type = "") {
  const el = $("loginMsg");
  if (!el) return;
  el.textContent = text || "";
  el.className = `message ${type}`;
}

function setAuthMode(mode) {
  const signup = mode === "signup";
  state.authMode = signup ? "signup" : "login";
  $("loginForm").hidden = signup;
  $("signupForm").hidden = !signup;
  $("authHeading").textContent = signup ? "إنشاء حساب متطوّع" : "تسجيل الدخول";
  $("authLead").textContent = signup ? "أنشئ حسابك ببريدك الإلكتروني، وبعدها يفعّله مسؤول الجمعية." : "ادخل بحسابك المصرّح به في جمعية رواد الخير.";
  $("authSwitchText").textContent = signup ? "عندك حساب من قبل؟" : "ما عندكش حساب في فريق التوزيع؟";
  $("authSwitchBtn").textContent = signup ? "تسجيل الدخول" : "إنشاء حساب متطوّع";
  setLoginMsg("");
}

function showLogin() {
  $("appShell").hidden = true;
  $("loginScreen").hidden = false;
  $("demoBanner").hidden = true;
  setAuthMode("login");
  const offline = !state.online;
  $("cachedLoginNote").hidden = !offline;
  const canDemo = isDemoHost() || new URLSearchParams(location.search).get("demo") === "1";
  $("demoBox").hidden = !canDemo;
  setLoginMsg(offline ? "لا يوجد اتصال بالإنترنت. الدخول متاح فقط إذا كانت الجلسة محفوظة على هذا الجهاز." : "", offline ? "warning" : "");
}

function staffCacheIsValid(cache, userId) {
  return !!cache && cache.userId === userId && cache.staff && cache.staff.active === true && ["admin", "volunteer"].includes(cache.staff.role);
}

async function verifyStaff(session, quiet = false) {
  if (!session?.user) return null;
  const uid = session.user.id;
  if (!dbClient) return null;
  if (!state.online) {
    const cached = state.meta.staffCache;
    return staffCacheIsValid(cached, uid) ? cached.staff : null;
  }
  try {
    const result = await withTimeout(
      dbClient.from("iftar_staff").select("role,active,full_name").eq("user_id", uid).maybeSingle(),
      9000, "انتهت مهلة التحقق من الحساب"
    );
    if (result.error) throw result.error;
    const row = result.data;
    state.serverReachable = true;
    if (!row) {
      // First sign-in of a new account: send a join request automatically. The
      // RPC creates a pending (inactive) staff row that an admin activates.
      let pending = false;
      try {
        const metaName = session.user.user_metadata?.full_name || null;
        const r = await withTimeout(dbClient.rpc(RPC_STAFF_REQUEST, { p_full_name: metaName }), 9000, "timeout");
        pending = !r.error && r.data?.status === "pending";
        if (!pending && !r.error && r.data?.status === "active") { /* created as active by admin: re-check below */ }
      } catch (e) { console.warn("Join request failed", e); }
      if (pending) {
        await saveMeta("staffCache", null);
        if (!quiet) setLoginMsg("تم إرسال طلب انضمامك إلى فريق التوزيع. لازم مسؤول الجمعية يفعّل حسابك من شاشة «الفريق»، وبعدها سجّل الدخول مرة أخرى.", "warning");
        return null;
      }
      // The RPC may not be installed yet (staff-signup.sql). Try reading the row once more.
      try {
        const again = await withTimeout(dbClient.from("iftar_staff").select("role,active,full_name").eq("user_id", uid).maybeSingle(), 9000, "timeout");
        if (!again.error && again.data) { return await verifyStaff(session, quiet); }
      } catch (e) { /* ignore */ }
      await saveMeta("staffCache", null);
      if (!quiet) setLoginMsg("تم تسجيل الدخول، لكن هذا الحساب غير مفعّل ضمن فريق التوزيع.", "err");
      return null;
    }
    if (row.active !== true || !["admin", "volunteer"].includes(row.role)) {
      await saveMeta("staffCache", null);
      if (!quiet) setLoginMsg(row.active !== true
        ? "حسابك في انتظار تفعيل المسؤول. جرّب الدخول مرة أخرى بعد ما يفعّله من شاشة «الفريق»."
        : "تم تسجيل الدخول، لكن هذا الحساب غير مفعّل ضمن فريق التوزيع.", row.active !== true ? "warning" : "err");
      return null;
    }
    const staff = { user_id: uid, full_name: row.full_name || session.user.email || "عضو الفريق", role: row.role, active: true };
    await saveMeta("staffCache", { userId: uid, staff, savedAt: new Date().toISOString() });
    return staff;
  } catch (err) {
    if (isNetworkError(err)) {
      state.serverReachable = false;
      const cached = state.meta.staffCache;
      if (staffCacheIsValid(cached, uid)) return cached.staff;
      if (!quiet) setLoginMsg("تعذّر الاتصال بالخادم. يلزم الاتصال بالإنترنت لتسجيل الدخول أول مرة على هذا الجهاز.", "err");
      return null;
    }
    console.error("Staff verification failed", err);
    if (!quiet) setLoginMsg("تعذّر التحقق من صلاحيات الحساب: " + errorText(err), "err");
    return null;
  }
}

async function initAuth() {
  state.demo = false;
  $("demoBanner").hidden = true;
  if (!dbClient) {
    $("appShell").hidden = true; $("loginScreen").hidden = false;
    $("cachedLoginNote").hidden = true;
    $("demoBox").hidden = !(isDemoHost() || new URLSearchParams(location.search).get("demo") === "1");
    setLoginMsg("تعذّر تحميل مكتبة الدخول. تأكد من وجود ملفات vendor ثم أعد فتح التطبيق.", "err");
    return;
  }
  let session = null;
  try {
    const res = await withTimeout(dbClient.auth.getSession(), 5000);
    session = res.data?.session || null;
  } catch (e) { console.warn("Session read failed", e); }
  if (!session) { showLogin(); return; }
  state.session = session;
  const staff = await verifyStaff(session, true);
  if (staff) { await enterApp(staff); return; }
  showLogin();
  if (state.online) setLoginMsg("جلسة محفوظة لكن تعذّر التحقق من الحساب. أعد تسجيل الدخول.", "warning");
}

async function handleLogin(event) {
  event.preventDefault();
  if (state.authBusy) return;
  const email = $("email").value.trim(), password = $("password").value;
  if (!email || !password) { setLoginMsg("أدخل البريد الإلكتروني وكلمة المرور.", "err"); return; }
  if (!state.online) { showLogin(); return; }
  if (!dbClient) { setLoginMsg("خدمة الدخول غير متاحة.", "err"); return; }
  state.authBusy = true; $("loginBtn").disabled = true;
  const span = $("loginBtn").querySelector("span");
  if (span) span.textContent = "جاري تسجيل الدخول…";
  setLoginMsg("");
  try {
    const { data, error } = await withTimeout(dbClient.auth.signInWithPassword({ email, password }), 15000, "انتهت مهلة تسجيل الدخول");
    if (error) { setLoginMsg(/invalid login credentials/i.test(error.message) ? "البريد الإلكتروني أو كلمة المرور غير صحيحة." : "تعذّر الدخول: " + errorText(error), "err"); return; }
    state.session = data.session;
    const staff = await verifyStaff(data.session, false);
    if (!staff) return;
    $("password").value = "";
    await enterApp(staff);
  } catch (err) {
    console.error("Login failed", err);
    setLoginMsg(isNetworkError(err) ? "تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم أعد المحاولة." : "تعذّر الدخول: " + errorText(err), "err");
  } finally {
    state.authBusy = false; $("loginBtn").disabled = false;
    if (span) span.textContent = "دخول إلى النظام";
  }
}

async function handleSignup(event) {
  event.preventDefault();
  if (state.authBusy) return;
  const full_name = $("suName").value.trim();
  const email = $("suEmail").value.trim();
  const p1 = $("suPassword").value, p2 = $("suPassword2").value;
  if (full_name.length < 2) { setLoginMsg("اكتب اسمك واللقب كما سيظهر للمسؤولين.", "err"); $("suName").focus(); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setLoginMsg("أدخل بريدًا إلكترونيًا صحيحًا.", "err"); $("suEmail").focus(); return; }
  if (p1.length < 8) { setLoginMsg("كلمة المرور يجب أن تكون 8 أحرف على الأقل.", "err"); $("suPassword").focus(); return; }
  if (p1 !== p2) { setLoginMsg("كلمتا المرور غير متطابقتين.", "err"); $("suPassword2").focus(); return; }
  if (!state.online) { setLoginMsg("إنشاء الحساب يحتاج اتصالًا بالإنترنت. تحقّق من الاتصال ثم أعد المحاولة.", "err"); return; }
  if (!dbClient) { setLoginMsg("خدمة الدخول غير متاحة.", "err"); return; }
  state.authBusy = true; $("signupBtn").disabled = true;
  const span = $("signupBtn").querySelector("span");
  if (span) span.textContent = "جاري إنشاء الحساب…";
  setLoginMsg("");
  try {
    const { data, error } = await withTimeout(
      dbClient.auth.signUp({ email, password: p1, options: { data: { full_name } } }), 15000, "انتهت مهلة إنشاء الحساب"
    );
    if (error) {
      const m = error.message || "";
      setLoginMsg(/already registered|already been registered|already exists|user exists/i.test(m)
        ? "هذا البريد مسجّل مسبقًا. سجّل الدخول بدل إنشاء حساب جديد."
        : "تعذّر إنشاء الحساب: " + errorText(error), "err");
      return;
    }
    if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      setLoginMsg("هذا البريد مسجّل مسبقًا. سجّل الدخول بدل إنشاء حساب جديد.", "err");
      return;
    }
    let doneMsg;
    if (data?.session) {
      // E-mail confirmation is switched off on this project: the account is live,
      // so the join request can be sent right away.
      try {
        const r = await withTimeout(dbClient.rpc(RPC_STAFF_REQUEST, { p_full_name: full_name }), 10000, "timeout");
        if (r.error) console.warn("Join request failed", r.error.message);
      } catch (e) { console.warn("Join request failed", e); }
      try { await Promise.race([dbClient.auth.signOut({ scope: "local" }), sleep(2500)]); } catch (e) { /* ignore */ }
      doneMsg = "تم إنشاء حسابك وإرسال طلب الانضمام. لازم مسؤول الجمعية يفعّلك من شاشة «الفريق»، وبعدها سجّل الدخول.";
    } else {
      doneMsg = "تم إنشاء الحساب. افتح رسالة التأكيد في بريدك واضغط الرابط، ثم سجّل الدخول وسيُرسل طلب الانضمام تلقائيًا.";
    }
    $("signupForm").reset();
    $("email").value = email;
    setAuthMode("login");
    setLoginMsg(doneMsg, "ok");
    $("password").focus();
  } catch (err) {
    console.error("Signup failed", err);
    setLoginMsg(isNetworkError(err) ? "تعذّر الاتصال بالخادم. تحقّق من الإنترنت ثم أعد المحاولة." : "تعذّر إنشاء الحساب: " + errorText(err), "err");
  } finally {
    state.authBusy = false; $("signupBtn").disabled = false;
    if (span) span.textContent = "إرسال طلب إنشاء حساب";
  }
}

async function enterApp(staff) {
  state.staff = staff;
  state.demo = false;
  await loadLocal();
  $("loginScreen").hidden = true;
  $("appShell").hidden = false;
  $("demoBanner").hidden = true;
  state.tab = "home"; state.workspace = "home";
  switchTab("home", true);
  renderAll();
  applyLaunchAction();
  await syncAndRefresh();
  scheduleSyncRetry();
}

async function handleLogout() {
  if (state.demo) { await exitDemo(); return; }
  if (!confirm("تسجيل الخروج من التطبيق؟ ستبقى العمليات غير المزامنة محفوظة على هذا الجهاز.")) return;
  await stopCamera();
  closeReceipt(); closeOrgModal(); closeTeamModal(); closeDonationForm();
  state.teamRows = null;
  try { if (dbClient) await Promise.race([dbClient.auth.signOut({ scope: "local" }), sleep(2500)]); } catch (e) { console.warn("Sign out failed", e); }
  state.staff = null; state.session = null;
  await loadLocal();
  showLogin();
}

/* ------------------------------------------------------------------ */
/* Remote data + sync                                                  */
/* ------------------------------------------------------------------ */
function pendingOpsFor(personId) {
  return state.outbox.filter((o) => o.payload?.person_id === personId || o.payload?.id === personId);
}
function hasPendingWrite(personId) {
  return state.outbox.some((o) => o.status === "pending" && (o.payload?.person_id === personId || o.payload?.id === personId));
}

function mergeRemotePeople(remote) {
  const localById = new Map(state.people.map((p) => [p.id, p]));
  const remoteIds = new Set(remote.map((p) => p.id));
  const merged = [];
  remote.forEach((r) => {
    const local = localById.get(r.id);
    if (local && (hasPendingWrite(r.id) || local._local_only)) { merged.push(local); return; }
    merged.push({ ...r, _demo: false, _pending: false, _local_only: false });
  });
  localById.forEach((p, id) => {
    if (remoteIds.has(id)) return;
    if (hasPendingWrite(id) || p._local_only) merged.push(p);
  });
  state.people = merged.sort((a, b) => parseTime(b.created_at) - parseTime(a.created_at));
}

function mergeRemoteCheckpoints(remote) {
  const localById = new Map(state.checkpoints.map((c) => [c.id, c]));
  const merged = new Map();
  state.checkpoints.forEach((c) => {
    if (c.status === "pending" || c.status === "failed") merged.set(c.id, c);
  });
  remote.forEach((r) => {
    if (merged.has(r.id)) return;
    merged.set(r.id, {
      id: r.id, person_id: r.person_id, person_name: r.person_name || "", quantity: Number(r.quantity) || 0,
      lat: r.lat ?? null, lng: r.lng ?? null, accuracy: r.accuracy ?? null, recorded_at: r.recorded_at,
      label: r.label || "نقطة استلام الوجبة", status: "synced", kind: r.kind || "meal_handover",
      source: r.source || "server", _demo: false, _seq: 0
    });
  });
  state.checkpoints = Array.from(merged.values()).sort((a, b) => parseTime(b.recorded_at) - parseTime(a.recorded_at));
}

function mergeRemoteDonations(remote) {
  const localById = new Map(state.donations.map((d) => [d.id, d]));
  const merged = new Map();
  // Local receipts that were never confirmed by the server stay as they are.
  state.donations.forEach((d) => {
    if ((d._sync === "pending" || d._sync === "failed" || d._sync === "local") && !d._demo) merged.set(d.id, d);
  });
  remote.forEach((r) => {
    if (merged.has(r.id)) return;
    const local = localById.get(r.id);
    merged.set(r.id, {
      id: r.id, receipt_no: r.receipt_no || local?.receipt_no || "", donor_name: r.donor_name || local?.donor_name || "",
      donor_phone: r.donor_phone || local?.donor_phone || "", donation_type: r.donation_type || "other",
      amount: r.amount === null || r.amount === undefined ? null : Number(r.amount),
      description: r.description || local?.description || "", photo: r.photo_data || local?.photo || null,
      created_at: r.donated_at || r.created_at || local?.created_at, _demo: false, _sync: "synced", _seq: 0
    });
  });
  state.donations = Array.from(merged.values()).sort((a, b) => parseTime(b.created_at) - parseTime(a.created_at));
}

async function loadRemoteData() {
  if (state.demo || !dbClient || !state.staff || !state.online) return false;
  try {
    const remotePeople = [];
    for (let from = 0; from < 20000; from += 1000) {
      const { data, error } = await withTimeout(
        dbClient.from("iftar_people").select("*").order("created_at", { ascending: false }).range(from, from + 999),
        14000, "انتهت مهلة تحديث البيانات"
      );
      if (error) throw error;
      remotePeople.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    let remoteCps = [];
    let cpAvailable = false;
    try {
      const { data, error } = await withTimeout(
        dbClient.from("iftar_checkpoints").select("id,person_id,person_name,quantity,lat,lng,accuracy,recorded_at,label,kind,source").order("recorded_at", { ascending: false }).limit(500),
        14000, "انتهت مهلة تحميل نقاط الاستلام"
      );
      if (!error) { remoteCps = data || []; cpAvailable = true; }
      else if (!/does not exist|schema cache/i.test(error.message || "")) console.warn("Checkpoints read failed", error.message);
    } catch (e) { console.warn("Checkpoints read skipped", e); }
    state.remoteCheckpointsAvailable = cpAvailable;

    let remoteDonations = [];
    let dnAvailable = false;
    try {
      const { data, error } = await withTimeout(
        dbClient.from("iftar_donations").select("id,receipt_no,donor_name,donor_phone,donation_type,amount,description,photo_data,donated_at,created_at").order("donated_at", { ascending: false }).limit(300),
        16000, "انتهت مهلة تحميل التبرعات"
      );
      if (!error) { remoteDonations = data || []; dnAvailable = true; }
      else if (!/does not exist|schema cache/i.test(error.message || "")) console.warn("Donations read failed", error.message);
    } catch (e) { console.warn("Donations read skipped", e); }
    state.remoteDonationsAvailable = dnAvailable;

    const beforePeople = state.people;
    mergeRemotePeople(remotePeople);
    if (cpAvailable) mergeRemoteCheckpoints(remoteCps);
    if (dnAvailable) mergeRemoteDonations(remoteDonations);
    state.serverReachable = true;
    state.syncMessage = "";
    await saveMeta("lastSyncAt", new Date().toISOString());
    if (cpAvailable) await storePutMany("checkpoints", state.checkpoints.filter((c) => c.status === "synced" && !c._demo));
    if (dnAvailable) await storePutMany("donations", state.donations.filter((d) => d._sync === "synced" && !d._demo));
    await syncLocalDirtyToStore();
    renderAll();
    return true;
  } catch (err) {
    if (isNetworkError(err)) { state.serverReachable = false; }
    state.syncMessage = errorText(err);
    console.warn("Remote refresh failed", err?.message || err);
    renderTopbar();
    return false;
  }
}

async function syncLocalDirtyToStore() {
  const pendingIds = new Set(state.outbox.filter((o) => o.status === "pending").map((o) => o.payload?.person_id || o.payload?.id));
  const localOnly = state.people.filter((p) => p._local_only || pendingIds.has(p.id));
  if (localOnly.length) await storePutMany("people", localOnly.map((p) => ({ ...p, _demo: !!state.demo })));
}

function mergeServerPerson(serverPerson) {
  if (!serverPerson?.id) return;
  const current = state.people.find((p) => p.id === serverPerson.id);
  const merged = { ...(current || {}), ...serverPerson, _demo: !!state.demo, _local_only: false };
  merged._pending = hasPendingWrite(serverPerson.id);
  const idx = state.people.findIndex((p) => p.id === merged.id);
  if (idx >= 0) state.people[idx] = merged; else state.people.unshift(merged);
  state.people.sort((a, b) => parseTime(b.created_at) - parseTime(a.created_at));
}

function markOpFailed(op, message) {
  op.status = "failed";
  op.last_error = message;
  op.failed_at = new Date().toISOString();
  const cp = state.checkpoints.find((c) => c.id === op.id);
  if (cp) { cp.status = "failed"; cp.error = message; }
  const dn = state.donations.find((d) => d.id === op.id);
  if (dn) { dn._sync = "failed"; dn._sync_error = message; }
}

async function rollbackFailedDelivery(op) {
  const pid = op.payload.person_id;
  try {
    const { data, error } = await withTimeout(dbClient.from("iftar_people").select("*").eq("id", pid).maybeSingle(), 9000, "timeout");
    if (!error && data) {
      const merged = { ...data, _demo: false, _pending: false, _local_only: false };
      const idx = state.people.findIndex((p) => p.id === pid);
      if (idx >= 0) state.people[idx] = merged; else state.people.push(merged);
      return;
    }
  } catch (e) { /* keep optimistic value until a later refresh */ }
  const p = state.people.find((x) => x.id === pid);
  if (p && !hasPendingWrite(pid)) {
    p.meals_delivered = Math.max(0, Number(p.meals_delivered || 0) - Number(op.payload.quantity || 0));
    p._pending = false;
  }
}

async function sendOperation(op) {
  if (op.type === "register") {
    const p = op.payload;
    const args = {
      p_id: p.id, p_qr_payload: p.qr_payload || null, p_full_name: p.full_name, p_phone: p.phone || null,
      p_meals_allocated: p.meals_allocated, p_zone: p.zone || null, p_created_at: p.created_at
    };
    const { data, error } = await withTimeout(dbClient.rpc(RPC_REGISTER, args), 15000, "timeout");
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.id) throw new Error("لم يرجع الخادم بيانات المستفيد.");
    return row;
  }
  if (op.type === "delivery") {
    const d = op.payload;
    const args = {
      p_client_id: d.id, p_person_id: d.person_id, p_quantity: d.quantity, p_delivered_at: d.delivered_at,
      p_lat: d.lat ?? null, p_lng: d.lng ?? null, p_accuracy: d.accuracy ?? null, p_label: d.label || null
    };
    const { data, error } = await withTimeout(dbClient.rpc(RPC_DELIVERY, args), 15000, "timeout");
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.id) throw new Error("لم يرجع الخادم بيانات التسليم.");
    return row;
  }
  if (op.type === "donation") {
    const d = op.payload;
    const args = {
      p_id: d.id, p_receipt_no: d.receipt_no, p_donor_name: d.donor_name, p_donor_phone: d.donor_phone || null,
      p_donation_type: d.donation_type, p_amount: d.amount ?? null, p_description: d.description || null,
      p_photo: d.photo || null, p_created_at: d.created_at
    };
    // Photos make the body bigger, so allow a bit more time than other calls.
    const { data, error } = await withTimeout(dbClient.rpc(RPC_DONATION, args), 25000, "timeout");
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.id) throw new Error("لم يرجع الخادم بيانات التبرع.");
    return row;
  }
  throw new Error("نوع عملية غير معروف");
}

async function flushOutbox() {
  if (state.syncing) return false;
  if (state.demo) return simulateDemoSync();

  const pending = state.outbox.filter((o) => o.status === "pending").sort((a, b) => (a._seq || 0) - (b._seq || 0));
  if (!pending.length) { renderTopbar(); renderSyncPanel(); return true; }
  if (!state.online) { renderTopbar(); renderSyncPanel(); return false; }
  if (!dbClient || !state.staff) return false;

  state.syncing = true; state.syncMessage = ""; renderTopbar(); renderSyncPanel();
  let anySuccess = false, stopForNetwork = false, migrationMissing = false;
  try {
    for (const op of state.outbox.filter((o) => o.status === "pending").sort((a, b) => (a._seq || 0) - (b._seq || 0))) {
      if (!state.online) { stopForNetwork = true; break; }
      op.attempts = (op.attempts || 0) + 1;
      try {
        const row = await sendOperation(op);
        if (op.type === "register") {
          mergeServerPerson({ ...row, created_at: row.created_at || op.payload.created_at });
          const p = state.people.find((x) => x.id === op.payload.id);
          if (p) {
            p._local_only = false;
            p._pending = hasPendingWrite(p.id) && state.outbox.some((o) => o.id !== op.id && o.status === "pending" && (o.payload.person_id === p.id || o.payload.id === p.id));
          }
          await storePut("people", { ...p, _demo: false });
        } else if (op.type === "donation") {
          const d = state.donations.find((x) => x.id === op.id);
          if (d) {
            d._sync = "synced"; d._sync_error = null; d._demo = false;
            if (row.receipt_no) d.receipt_no = row.receipt_no;
            await storePut("donations", d);
          }
        } else {
          mergeServerPerson(row);
          const p = state.people.find((x) => x.id === op.payload.person_id);
          if (p) { p._pending = state.outbox.some((o) => o.id !== op.id && o.status === "pending" && (o.payload.person_id === p.id || o.payload.id === p.id)); await storePut("people", { ...p, _demo: false }); }
          const cp = state.checkpoints.find((c) => c.id === op.id);
          if (cp) { cp.status = "synced"; cp.error = null; cp.source = op.payload.source || "offline"; await storePut("checkpoints", { ...cp, _demo: false }); }
        }
        state.outbox = state.outbox.filter((o) => o.id !== op.id);
        await storeDelete("outbox", op.id);
        anySuccess = true;
        state.serverReachable = true;
        state.syncMessage = "";
        renderTopbar(); renderSyncPanel();
      } catch (err) {
        if (isNetworkError(err)) {
          stopForNetwork = true; state.serverReachable = false; state.syncMessage = "لا يوجد اتصال بالخادم. ستُرسل العمليات تلقائيًا عند عودة الإنترنت.";
          await storePut("outbox", { ...op, _demo: false }); break;
        }
        if (isMissingFunction(err)) {
          migrationMissing = true;
          markOpFailed(op, op.type === "donation"
            ? "الخادم لا يعرف دالة حفظ التبرعات بعد: شغّل الملف donations.sql في Supabase ثم أعد المحاولة من لوحة المزامنة."
            : "يلزم تشغيل الملف offline-checkpoints.sql في Supabase لتفعيل المزامنة.");
          await persistOp(op);
          renderAll();
          break;
        }
        const message = errorText(err);
        markOpFailed(op, message);
        if (op.type === "delivery") await rollbackFailedDelivery(op);
        if (op.type === "register") {
          const localP = state.people.find((x) => x.id === op.payload.id);
          if (localP) { localP._sync_error = message; await storePut("people", { ...localP, _demo: false }); }
        }
        await persistOp(op);
        renderAll();
      }
    }
  } finally {
    state.syncing = false;
    state.migrationNeeded = migrationMissing || state.migrationNeeded;
    await saveMeta("lastSyncAt", new Date().toISOString());
    if (anySuccess) renderAll(); else { renderTopbar(); renderSyncPanel(); }
    scheduleSyncRetry();
  }
  if (stopForNetwork) showToast("لم يكتمل الاتصال. العمليات محفوظة وستُرسل تلقائيًا.", "error");
  else if (anySuccess) showToast("تمت مزامنة العمليات مع الخادم");
  else if (migrationMissing) showToast("قاعدة البيانات تحتاج تحديثًا لتفعيل المزامنة.", "error");
  return anySuccess && !stopForNetwork;
}

async function persistOp(op) {
  await storePut("outbox", { ...op, _demo: !!state.demo });
  const cp = state.checkpoints.find((c) => c.id === op.id);
  if (cp) await storePut("checkpoints", { ...cp, _demo: !!state.demo });
  const dn = state.donations.find((d) => d.id === op.id);
  if (dn) await storePut("donations", { ...dn, _demo: !!state.demo });
}

async function simulateDemoSync() {
  if (state.syncing) return false;
  const pending = state.outbox.filter((o) => o.status === "pending");
  if (!pending.length) return true;
  state.syncing = true; state.syncMessage = ""; renderTopbar(); renderSyncPanel();
  await sleep(650);
  for (const op of pending) {
    if (op.type === "register") {
      const p = state.people.find((x) => x.id === op.payload.id);
      if (p) {
        p._local_only = false; p._pending = false; p._demoSynced = true;
        if (!p.qr_payload) p.qr_payload = makeLocalQrPayload();
        await storePut("people", p);
      }
    } else if (op.type === "donation") {
      const d = state.donations.find((x) => x.id === op.id);
      if (d) { d._sync = "synced"; d._sync_error = null; d._demoSynced = true; await storePut("donations", d); }
    } else {
      const p = state.people.find((x) => x.id === op.payload.person_id);
      if (p) { p._pending = false; p._demoSynced = true; await storePut("people", p); }
      const cp = state.checkpoints.find((c) => c.id === op.id);
      if (cp) { cp.status = "synced"; cp.source = "demo"; cp.error = null; await storePut("checkpoints", cp); }
    }
    state.outbox = state.outbox.filter((o) => o.id !== op.id);
    await storeDelete("outbox", op.id);
  }
  state.syncing = false;
  await saveMeta("lastSyncAt", new Date().toISOString());
  await loadLocal();
  renderAll();
  showToast("تمت المزامنة التجريبية (محليًا فقط)");
  return true;
}

async function syncAndRefresh() {
  if (state.demo) { await flushOutbox(); return; }
  if (!state.online) { renderAll(); return; }
  await flushOutbox();
  await loadRemoteData();
  await flushOutbox();
}

function scheduleSyncRetry() {
  clearTimeout(state.timers.retry);
  state.timers.retry = setTimeout(async () => {
    if (!state.staff) return;
    if (state.outbox.some((o) => o.status === "pending") && state.online && !state.syncing) {
      if (state.demo) await flushOutbox(); else await syncAndRefresh();
    }
    scheduleSyncRetry();
  }, 30000);
}

async function retryFailed(opId) {
  const op = state.outbox.find((o) => o.id === opId);
  if (!op) return;
  op.status = "pending"; op.last_error = null; op.failed_at = null; op.attempts = 0;
  const cp = state.checkpoints.find((c) => c.id === op.id);
  if (cp) { cp.status = "pending"; cp.error = null; await storePut("checkpoints", cp); }
  const dn = state.donations.find((d) => d.id === op.id);
  if (dn) { dn._sync = "pending"; dn._sync_error = null; await storePut("donations", dn); }
  await persistOp(op);
  if (op.type === "delivery") {
    // Re-apply the optimistic delivery locally before retrying.
    const p = state.people.find((x) => x.id === op.payload.person_id);
    if (p && !hasPendingWrite(p.id)) {
      const last = parseTime(p.last_delivery_at);
      if (Date.now() - last >= COOLDOWN_MS) {
        p.meals_delivered = Math.min(Number(p.meals_allocated), Number(p.meals_delivered || 0) + Number(op.payload.quantity || 0));
        p.last_delivery_at = op.payload.delivered_at; p._pending = true;
        await storePut("people", { ...p, _demo: false });
      }
    }
  }
  renderAll();
  if (state.demo) await flushOutbox(); else if (state.online) await flushOutbox();
}

async function discardFailed(opId) {
  const op = state.outbox.find((o) => o.id === opId);
  if (!op) return;
  if (!confirm("حذف هذه العملية غير المُزامنة؟ لن تُرسل إلى الخادم.")) return;
  state.outbox = state.outbox.filter((o) => o.id !== opId);
  await storeDelete("outbox", opId);
  const cp = state.checkpoints.find((c) => c.id === opId);
  if (cp) { state.checkpoints = state.checkpoints.filter((c) => c.id !== opId); await storeDelete("checkpoints", opId); }
  if (op.type === "register") {
    const p = state.people.find((x) => x.id === op.payload.id);
    if (p?._local_only) { state.people = state.people.filter((x) => x.id !== op.payload.id); await storeDelete("people", op.payload.id); if (state.showQrPersonId === op.payload.id) state.showQrPersonId = null; }
  }
  if (op.type === "donation") {
    // A receipt already handed to the donor must never disappear: keep it on
    // the device and mark it as local-only instead of deleting it.
    const d = state.donations.find((x) => x.id === opId);
    if (d) { d._sync = "local"; d._sync_error = null; await storePut("donations", d); }
  }
  renderAll();
  if (state.online && !state.demo) await loadRemoteData();
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */
function makeLocalQrPayload() {
  const bytes = new Uint8Array(5);
  (window.crypto || window.msCrypto).getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `RKO-${hex.slice(0, 5)}-${hex.slice(5, 10)}`;
}

function resetRegisterPanel() {
  $("registerForm").reset();
  $("personMeals").value = 1;
  $("registerMsg").textContent = ""; $("registerMsg").className = "message";
  $("savePersonBtn").disabled = false;
}

async function handleRegister(event) {
  event.preventDefault();
  const btn = $("savePersonBtn");
  if (btn.disabled) return;
  const full_name = $("personName").value.trim();
  const phone = $("personPhone").value.trim();
  const zone = $("personZone").value.trim();
  const meals = Number($("personMeals").value);
  if (!full_name) { setMsg("registerMsg", "اكتب اسم المستفيد ولقبه.", "err"); $("personName").focus(); return; }
  if (!Number.isInteger(meals) || meals < 1 || meals > 5000) { setMsg("registerMsg", "عدد الوجبات يجب أن يكون عددًا صحيحًا بين 1 و5000.", "err"); $("personMeals").focus(); return; }
  btn.disabled = true;
  setMsg("registerMsg", "جاري حفظ المستفيد على هذا الجهاز…");
  const id = uuid(), now = new Date().toISOString();
  const offline = !state.online;
  const person = {
    id, qr_payload: offline ? makeLocalQrPayload() : null, full_name, phone: phone || null, zone: zone || null,
    meals_allocated: meals, meals_delivered: 0, last_delivery_at: null, created_at: now, created_by: state.staff?.user_id || null,
    _demo: state.demo, _pending: true, _local_only: true, _created_offline: offline, _sync_error: null
  };
  const op = {
    id: uuid(), type: "register", status: "pending", attempts: 0, created_at: now, _seq: nextSeq(), _demo: state.demo,
    payload: { id, person_id: id, qr_payload: person.qr_payload, full_name, phone: person.phone, meals_allocated: meals, zone: person.zone, created_at: now }
  };
  state.people.unshift(person);
  state.outbox.push(op);
  await storePut("people", person); await storePut("outbox", op);
  state.showQrPersonId = id;
  renderAll();
  setMsg("registerMsg", offline ? "تم الحفظ على الجهاز. يمكنك طباعة البطاقة الآن." : "تم الحفظ محليًا، جاري تأكيد التسجيل لدى الخادم…", offline ? "warning" : "ok");

  if (offline) {
    $("registerForm").classList.add("hidden");
    $("qrEmptyState").hidden = true; $("generatedQrCard").hidden = false;
    renderQrCard();
    return;
  }

  // Online: let the server assign a card from the printed QR pool. If the request
  // cannot reach the server, fall back to a local QR so the card is still usable offline.
  await flushOutbox();
  let saved = state.people.find((p) => p.id === id);
  if (saved && !saved.qr_payload) {
    saved.qr_payload = makeLocalQrPayload();
    saved._created_offline = true;
    const pendingOp = state.outbox.find((o) => o.id === op.id);
    if (pendingOp) { pendingOp.payload.qr_payload = saved.qr_payload; await storePut("outbox", pendingOp); }
    await storePut("people", saved);
  }
  $("registerForm").classList.add("hidden");
  $("qrEmptyState").hidden = true; $("generatedQrCard").hidden = false;
  renderAll();
  renderQrCard();
  setMsg("registerMsg", saved && !saved._pending ? "تم تسجيل المستفيد لدى الخادم والجهاز." : "تم حفظ المستفيد على الجهاز، والمزامنة بانتظار الاتصال.", saved && !saved._pending ? "ok" : "warning");
  if (!saved || !saved.qr_payload) setMsg("registerMsg", "تم حفظ المستفيد. سيظهر QR بعد اكتمال المزامنة، ويمكنك إغلاق الصفحة والعودة لاحقًا.", "warning");
}

function renderQrCard() {
  const card = $("generatedQrCard");
  if (!state.showQrPersonId) { card.hidden = true; $("qrEmptyState").hidden = false; return; }
  const p = state.people.find((x) => x.id === state.showQrPersonId);
  if (!p) { state.showQrPersonId = null; card.hidden = true; $("qrEmptyState").hidden = false; return; }
  card.hidden = false; $("qrEmptyState").hidden = true;
  $("generatedQrName").textContent = p.full_name;
  $("generatedQrMeta").textContent = `${p.meals_allocated} وجبة · ${p.zone || "بدون منطقة"}`;
  $("generatedQrCode").textContent = p.qr_payload || "بانتظار المزامنة";
  $("generatedQrCardNo").textContent = p.qr_payload ? (p.qr_payload.split("-").slice(0, 2).join("-") || p.qr_payload) : "—";
  const qrBox = $("generatedQr");
  const syncEl = $("qrSyncState");
  const printBtn = $("printQrBtn");
  const opPending = state.outbox.some((o) => o.type === "register" && o.payload.id === p.id && o.status === "pending");
  const opFailed = state.outbox.find((o) => o.type === "register" && o.payload.id === p.id && o.status === "failed");
  let syncText = "", syncClass = "", canPrint = !!p.qr_payload;
  if (opFailed) { syncText = `تحتاج مراجعة: ${opFailed.last_error || "تعذّرت المزامنة"}`; syncClass = " is-error"; }
  else if (opPending) { syncText = p._local_only ? "محفوظ على الجهاز · بانتظار المزامنة مع الخادم" : "جاري المزامنة…"; syncClass = " is-pending"; }
  else if (state.demo) { syncText = "محفوظ ومُزامن في النسخة التجريبية (محليًا فقط)"; }
  else { syncText = "مُسجّل ومُزامن مع الخادم"; }
  if (!p.qr_payload) { syncText = "بانتظار أن يعيّن الخادم رمز QR بعد المزامنة"; canPrint = false; }
  syncEl.textContent = syncText; syncEl.className = `qr-sync${syncClass}`;
  printBtn.disabled = !canPrint;
  if (qrBox.dataset.qrFor !== (p.qr_payload || "") || qrBox.dataset.qrMode !== String(!!state.demo)) {
    qrBox.innerHTML = "";
    qrBox.dataset.qrFor = p.qr_payload || ""; qrBox.dataset.qrMode = String(!!state.demo);
    if (p.qr_payload) {
      if (!window.QRCode) { qrBox.innerHTML = `<p class="muted">مكتبة QR لم تتحمّل. الكود: <code dir="ltr">${esc(p.qr_payload)}</code></p>`; }
      else {
        try {
          new window.QRCode(qrBox, { text: p.qr_payload, width: 352, height: 352, colorDark: "#0a2a26", colorLight: "#ffffff", correctLevel: window.QRCode.CorrectLevel.M });
        } catch (e) { console.warn("QR render failed", e); qrBox.innerHTML = `<p class="muted">تعذّر رسم QR. الكود: <code dir="ltr">${esc(p.qr_payload)}</code></p>`; }
      }
    } else {
      qrBox.innerHTML = `<div class="empty-icon" style="margin:0">${svg("sync")}</div>`;
    }
  }
}

async function printQrCard() {
  const p = state.people.find((x) => x.id === state.showQrPersonId);
  if (!p?.qr_payload) { showToast("لا يوجد QR جاهز للطباعة بعد.", "error"); return; }
  let src = "";
  const canvas = $("generatedQr").querySelector("canvas");
  const img = $("generatedQr").querySelector("img");
  if (canvas) src = canvas.toDataURL("image/png"); else if (img?.src) src = img.src;
  if (!src) { showToast("تعذّر تجهيز صورة QR للطباعة.", "error"); return; }
  const w = window.open("", "_blank", "width=620,height=780");
  if (!w) { showToast("اسمح بالنوافذ المنبثقة لطباعة البطاقة.", "error"); return; }
  const doc = w.document;
  doc.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>بطاقة مستفيد — ${esc(p.full_name)}</title><style>
  @page{size:A6;margin:8mm}*{box-sizing:border-box}body{font-family:Tahoma,Arial,sans-serif;text-align:center;color:#142720;margin:0;padding:18px}
  .card{border:2px solid #0d3b36;border-radius:18px;padding:20px 18px;max-width:460px;margin:auto;position:relative}
  .brand{display:flex;align-items:center;justify-content:center;gap:10px;border-bottom:2px dashed #c7d6ce;padding-bottom:12px;margin-bottom:14px}
  .mark{width:40px;height:40px;border-radius:12px;background:#0d3b36;color:#ffe0a6;display:grid;place-items:center;font-weight:bold;font-size:12px}
  .brand b{display:block;font-size:15px}.brand small{display:block;font-size:10px;color:#6c7d75}
  h1{font-size:22px;margin:6px 0 2px}.meta{color:#6c7d75;font-size:12px;margin-bottom:8px}
  img{width:210px;height:210px;display:block;margin:6px auto 10px}
  .code{font-family:monospace;direction:ltr;background:#f4f7f4;border:1px solid #dfe8e2;border-radius:8px;padding:6px 8px;margin-top:7px;font-size:11px;word-break:break-all}
  .note{font-size:11px;color:#6c7d75;margin-top:12px;line-height:1.8}</style></head><body>
  <div class="card"><div class="brand"><span class="mark">RK</span><div style="text-align:right"><b>جمعية رواد الخير</b><small>إفطار صائم 15</small></div></div>
  <h1>${esc(p.full_name)}</h1><div class="meta">${Number(p.meals_allocated)} وجبات مخصصة · ${esc(p.zone || "بدون منطقة")}</div>
  <img src="${src}" alt="QR"><div class="code">${esc(p.qr_payload)}</div>
  <div class="note">احتفظ بهذه البطاقة واعرضها عند استلام الوجبة.<br>مرة واحدة كل 12 ساعة كحد أقصى.</div></div></body></html>`);
  doc.close();
  w.focus();
  const doPrint = () => { try { w.print(); } catch (e) { console.warn("Print failed", e); } };
  const printImg = w.document.querySelector("img");
  if (printImg) { if (printImg.complete) setTimeout(doPrint, 120); else { printImg.onload = () => setTimeout(doPrint, 120); printImg.onerror = doPrint; } } else setTimeout(doPrint, 200);
}

/* ------------------------------------------------------------------ */
/* Scanning + delivery + geolocation checkpoints                       */
/* ------------------------------------------------------------------ */
function setMsg(id, text, type = "") {
  const el = $(id); if (!el) return;
  el.textContent = text || "";
  el.className = `message ${type}`;
}

function openWorkspace(mode) {
  state.workspace = mode;
  state.cpDraft = null;
  $("homeDashboard").hidden = true;
  $("workspace").hidden = false;
  $("registerPanel").hidden = mode !== "register";
  $("distributionPanel").hidden = mode !== "distribute";
  $("workspaceEyebrow").textContent = mode === "register" ? "التسجيل" : "التوزيع";
  $("workspaceTitle").textContent = mode === "register" ? "تسجيل مستفيد جديد" : "توزيع وجبة وتسجيل الموقع";
  if (mode === "register") {
    state.showQrPersonId = null;
    resetRegisterPanel();
    renderQrCard();
    setTimeout(() => $("personName").focus(), 80);
  } else {
    resetPersonPanel();
    setMsg("scanMsg", state.online ? "شغّل الكاميرا ثم وجّهها نحو رمز QR." : "وضع دون اتصال: يمكنك المسح وتسجيل التسليم، وسيُزامن لاحقًا.");
    setTimeout(startCamera, 120);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function closeWorkspace() {
  await stopCamera();
  state.workspace = "home";
  $("workspace").hidden = true;
  $("homeDashboard").hidden = false;
  $("registerPanel").hidden = true;
  $("distributionPanel").hidden = true;
  renderAll();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function resetPersonPanel() {
  state.currentPersonId = null; state.geoCtx = null; state.geoSeq++;
  $("personPanel").hidden = true;
  $("personEmpty").hidden = false;
  $("geoFallback").hidden = true;
  setGeoBox("idle");
  setMsg("deliverMsg", "");
}

function setGeoBox(kind, title, body) {
  const box = $("geoBox");
  if (!box) return;
  box.className = `geo-box${kind === "ok" ? " is-ok" : kind === "busy" ? " is-busy" : kind === "error" ? " is-error" : ""}`;
  const icon = box.querySelector(".geo-icon");
  if (icon) icon.innerHTML = svg(kind === "ok" ? "check" : kind === "error" ? "alert" : "pin");
  const b = box.querySelector("b"), p = box.querySelector("p");
  if (b) b.textContent = title || "نقطة موقع التسليم";
  if (p) {
    p.textContent = body || "سيتم حفظ موقعك الحالي مع عملية التسليم. فعّل GPS للحصول على أدق نتيجة.";
    p.removeAttribute("dir");
  }
}

function unlockScanFeedback() {
  // No audio required; the overlay is visual and works offline.
}

function showScanFeedback(kind, title, sub, duration = 1000) {
  const el = $("scanFeedback"); if (!el) return;
  clearTimeout(state.timers.scan);
  el.className = `scan-feedback is-active${kind === "success" ? " is-success" : kind === "error" ? " is-error" : ""}`;
  $("scanFeedbackIcon").textContent = kind === "success" ? "✓" : kind === "error" ? "!" : "⌗";
  $("scanFeedbackTitle").textContent = title || "جاري قراءة الرمز";
  $("scanFeedbackSub").textContent = sub || "ثبّت الكاميرا على رمز QR";
  if (duration) state.timers.scan = setTimeout(hideScanFeedback, duration);
}
function hideScanFeedback() { const el = $("scanFeedback"); if (el) el.className = "scan-feedback"; }

async function startCamera() {
  if (state.scanning) return;
  unlockScanFeedback();
  if (!window.Html5Qrcode) { setMsg("scanMsg", "مكتبة قراءة QR لم تتحمّل. أعد فتح التطبيق.", "err"); return; }
  try {
    const scanner = new window.Html5Qrcode("reader", { verbose: false });
    state.scanner = scanner;
    $("startBtn").disabled = true;
    setMsg("scanMsg", "جاري تشغيل الكاميرا…");
    await scanner.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: (w, h) => { const s = Math.floor(Math.min(w, h) * 0.68); return { width: s, height: s }; }, aspectRatio: 1.15, disableFlip: false },
      (decoded) => handleScan(decoded),
      () => {}
    );
    state.scanning = true;
    document.querySelector(".reader-shell")?.classList.add("is-scanning");
    $("cameraBadge").textContent = "الكاميرا تعمل"; $("cameraBadge").className = "tag tag--amber camera-badge";
    $("startBtn").disabled = true; $("stopBtn").disabled = false;
    setMsg("scanMsg", "الكاميرا جاهزة. وجّهها نحو رمز QR الموجود على البطاقة.");
  } catch (e) {
    state.scanning = false; state.scanner = null;
    const raw = String(e?.message || e || "");
    const denied = /NotAllowed|Permission|denied/i.test(raw);
    setMsg("scanMsg", denied ? "لم يُسمح باستخدام الكاميرا. فعّل إذن الكاميرا من إعدادات المتصفح ثم أعد المحاولة." : "تعذّر تشغيل الكاميرا: " + raw, "err");
    $("startBtn").disabled = false; $("stopBtn").disabled = true;
    $("cameraBadge").textContent = "الكاميرا متوقفة"; $("cameraBadge").className = "tag tag--muted camera-badge";
  }
}

async function stopCamera() {
  hideScanFeedback();
  const scanner = state.scanner;
  if (scanner && state.scanning) { try { await scanner.stop(); } catch (e) { /* already stopped */ } try { await scanner.clear(); } catch (e) { /* ignore */ } }
  state.scanner = null; state.scanning = false;
  document.querySelector(".reader-shell")?.classList.remove("is-scanning");
  if ($("startBtn")) $("startBtn").disabled = false;
  if ($("stopBtn")) $("stopBtn").disabled = true;
  if ($("cameraBadge")) { $("cameraBadge").textContent = "الكاميرا متوقفة"; $("cameraBadge").className = "tag tag--muted camera-badge"; }
}

async function handleScan(decoded) {
  if (state.scanBusy || state.workspace !== "distribute") return;
  const payload = String(decoded || "").trim();
  if (!payload) return;
  const now = Date.now();
  if (payload === state.lastScan.value && now - state.lastScan.at < 1800) return;
  state.lastScan = { value: payload, at: now };
  state.scanBusy = true;
  try {
    showScanFeedback("scan", "جاري قراءة الرمز", "تم العثور على QR، جاري البحث…", 0);
    const person = state.people.find((p) => p.qr_payload === payload);
    if (person) {
      await sleep(160);
      showScanFeedback("success", "تم التعرّف على المستفيد", person.full_name, 950);
      displayPerson(person);
      $("deliverAmount").value = 1;
      setMsg("scanMsg", "تم التعرف على المستفيد. جاري تسجيل وجبة واحدة وتحديد الموقع تلقائيًا.");
      await sleep(220);
      if (state.currentPersonId === person.id) await beginDelivery();
    } else {
      await sleep(120);
      showScanFeedback("error", "رمز QR غير مسجّل", "سجّل المستفيد أولًا ثم أعد المسح.", 1800);
      setMsg("scanMsg", "هذا الرمز غير موجود في سجل المستفيدين على هذا الجهاز. انتقل إلى «تسجيل مستفيد» أولًا.", "err");
    }
  } finally {
    setTimeout(() => { state.scanBusy = false; hideScanFeedback(); }, 1050);
  }
}

function deliveryState(p) {
  const allocated = Number(p.meals_allocated || 0);
  const delivered = Number(p.meals_delivered || 0);
  const remaining = Math.max(0, allocated - delivered);
  const last = parseTime(p.last_delivery_at);
  const elapsed = last ? Date.now() - last : Infinity;
  const cooldown = last > 0 && elapsed < COOLDOWN_MS;
  const hoursLeft = cooldown ? Math.ceil((COOLDOWN_MS - elapsed) / HOUR_MS) : 0;
  return { allocated, delivered, remaining, last, cooldown, hoursLeft, done: remaining <= 0 };
}

function setDeliveryStatus(kind, html) {
  const el = $("deliveryStatus");
  el.className = `alert alert--${kind}`;
  el.innerHTML = html;
}

function displayPerson(p) {
  state.currentPersonId = p.id; state.geoCtx = null; state.geoSeq++;
  $("personEmpty").hidden = true; $("personPanel").hidden = false;
  $("geoFallback").hidden = true; setGeoBox("idle"); setMsg("deliverMsg", "");
  const st = deliveryState(p);
  $("personAvatar").textContent = (p.full_name || "؟").trim().charAt(0);
  $("personDisplayName").textContent = p.full_name || "بدون اسم";
  $("personContact").textContent = [p.phone || "بدون هاتف", p.zone || "بدون منطقة"].join(" · ");
  $("pmAllocated").textContent = st.allocated; $("pmDelivered").textContent = st.delivered; $("pmRemaining").textContent = st.remaining;
  const localTag = $("personLocalTag");
  if (p._local_only || p._pending) { localTag.hidden = false; localTag.textContent = "بانتظار المزامنة"; localTag.className = "tag tag--amber"; }
  else { localTag.hidden = true; }
  const amount = $("deliverAmount");
  const btn = $("deliverBtn");
  if (st.done) {
    setDeliveryStatus("ok", `<strong>اكتمل استلام الوجبات لهذا المستفيد</strong><p>تم تسليم ${st.delivered} من ${st.allocated} وجبة.</p>`);
    amount.value = 0; amount.disabled = true; btn.disabled = true;
    setMsg("deliverMsg", "لا توجد وجبات متبقية لهذا المستفيد.", "ok");
  } else if (st.cooldown) {
    const lastTxt = new Date(st.last).toLocaleString("ar-TN", { dateStyle: "medium", timeStyle: "short" });
    setDeliveryStatus("warn", `<strong>التسليم متوقف مؤقتًا — قاعدة 12 ساعة</strong><p>آخر تسليم: ${esc(lastTxt)} · يمكن التسليم بعد حوالي ${st.hoursLeft} ساعة.</p>`);
    amount.value = 0; amount.value = Math.min(1, st.remaining); amount.disabled = true; btn.disabled = true;
    setMsg("deliverMsg", "لن يُسمح بتسليم جديد قبل انقضاء 12 ساعة من آخر تسليم.", "warning");
  } else {
    setDeliveryStatus("ok", `<strong>مسموح بالتسليم</strong><p>${st.last ? "آخر تسليم كان قبل أكثر من 12 ساعة." : "لم يُسجَّل أي تسليم سابق لهذا المستفيد."}</p>`);
    amount.max = st.remaining; amount.min = 1; amount.value = Math.min(1, st.remaining); amount.disabled = false; btn.disabled = false;
    setMsg("deliverMsg", `أدخل الكمية ثم أكّد التسليم لتسجيل نقطة الموقع. المتبقي: ${st.remaining} وجبة.`);
  }
}

function getGeoPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(Object.assign(new Error("geolocation-unsupported"), { code: -1 })); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: Number(pos.coords.latitude), lng: Number(pos.coords.longitude), accuracy: Number(pos.coords.accuracy) || null }),
      (err) => reject(err),
      { enableHighAccuracy: true, timeout: 14000, maximumAge: 45000 }
    );
  });
}

function setGeoBusy(busy) {
  const btn = $("deliverBtn");
  const p = state.people.find((x) => x.id === state.currentPersonId);
  const st = p ? deliveryState(p) : null;
  const blocked = !p || !st || st.done || st.cooldown;
  btn.disabled = busy || blocked;
  const span = btn.querySelector("span");
  if (span) span.textContent = busy ? "جاري تحديد موقعك…" : "تأكيد التسليم وتسجيل الموقع";
  $("retryGeoBtn").disabled = busy;
  $("skipGeoBtn").disabled = busy;
  if (busy) { $("deliverAmount").disabled = true; } else if (p) { $("deliverAmount").disabled = blocked; }
}

async function beginDelivery() {
  if (state.deliveryInProgress) return;
  const p = state.people.find((x) => x.id === state.currentPersonId);
  if (!p) return;
  state.deliveryInProgress = true;
  $("deliverAmount").value = 1;
  const st = deliveryState(p);
  const amount = 1;
  if (!Number.isInteger(amount) || amount < 1 || amount > st.remaining) { setMsg("deliverMsg", `أدخل عددًا صحيحًا بين 1 و${st.remaining}.`, "err"); return; }
  if (st.cooldown) { setMsg("deliverMsg", "التسليم متوقف مؤقتًا بسبب قاعدة 12 ساعة.", "err"); return; }
  $("geoFallback").hidden = true; setMsg("deliverMsg", "");
  setGeoBusy(true);
  setGeoBox("busy", "جاري تحديد موقعك…", "انتظر قليلًا حتى يلتقط الجهاز إحداثيات GPS. قد يستغرق ذلك بضع ثوانٍ.");
  try {
    const geo = await getGeoPosition();
    if (!Number.isFinite(geo.lat) || !Number.isFinite(geo.lng)) throw new Error("invalid-position");
    if (state.currentPersonId !== p.id) return;
    await actualDelivery(geo, amount);
    state.deliveryInProgress = false;
  } catch (err) {
    state.deliveryInProgress = false;
    const msg = err?.code === 1 ? "تم رفض إذن الموقع. فعّل الموقع للمتصفح ثم أعد المحاولة، أو احفظ التسليم بدون موقع." :
      err?.code === 3 ? "استغرق تحديد الموقع وقتًا طويلًا. جرّب في مكان مكشوف أو أعد المحاولة." :
      "تعذّر تحديد الموقع. تأكد من تفعيل GPS ثم أعد المحاولة، أو احفظ التسليم بدون موقع.";
    setGeoBusy(false);
    setGeoBox("error", "لم نتمكن من تحديد الموقع", msg);
    $("geoFallback").hidden = false;
    setMsg("deliverMsg", msg + " لن تُحفظ العملية بعد.", "warning");
  }
}

async function actualDelivery(geo, amountOverride) {
  const p = state.people.find((x) => x.id === state.currentPersonId);
  if (!p) return;
  const st = deliveryState(p);
  const amount = Number(amountOverride ?? $("deliverAmount").value);
  if (!Number.isInteger(amount) || amount < 1 || amount > st.remaining) { setMsg("deliverMsg", `أدخل عددًا صحيحًا بين 1 و${st.remaining}.`, "err"); return; }
  if (st.cooldown) { setMsg("deliverMsg", "التسليم متوقف مؤقتًا بسبب قاعدة 12 ساعة.", "err"); return; }
  const now = new Date();
  const nowIso = now.toISOString();
  const deliveryId = uuid();
  const offline = !state.online;
  const label = p.zone || "نقطة استلام الوجبة";
  const cp = {
    id: deliveryId, person_id: p.id, person_name: p.full_name, quantity: amount,
    lat: geo?.lat ?? null, lng: geo?.lng ?? null, accuracy: geo?.accuracy ?? null,
    recorded_at: nowIso, label, status: "pending", kind: "meal_handover",
    source: offline ? "offline" : "online", _demo: state.demo, _seq: nextSeq(), error: null
  };
  const op = {
    id: deliveryId, type: "delivery", status: "pending", attempts: 0, created_at: nowIso, _seq: cp._seq, _demo: state.demo,
    payload: { id: deliveryId, person_id: p.id, quantity: amount, delivered_at: nowIso, lat: cp.lat, lng: cp.lng, accuracy: cp.accuracy, label, source: cp.source }
  };
  p.meals_delivered = st.delivered + amount; p.last_delivery_at = nowIso; p._pending = true;
  state.checkpoints.unshift(cp); state.outbox.push(op);
  await storePut("people", p); await storePut("checkpoints", cp); await storePut("outbox", op);

  // Paint the new checkpoint immediately, before any network work.
  renderAll();
  const paintLocation = () => setGeoBox("ok", geo ? "نقطة الموقع محفوظة" : "حُفظ التسليم بدون موقع", geo ? `الإحداثيات: ${geo.lat.toFixed(6)}, ${geo.lng.toFixed(6)}${geo.accuracy ? ` · دقة ±${Math.round(geo.accuracy)} م` : ""}` : "لم تتوفر إحداثيات GPS لهذه العملية.");
  const freshPanel = (msg, type) => {
    if (state.currentPersonId !== p.id) return;
    const fresh = state.people.find((x) => x.id === p.id);
    if (!fresh) return;
    displayPerson(fresh); paintLocation(); setGeoBusy(false); setMsg("deliverMsg", msg, type);
  };

  if (state.demo) {
    freshPanel(`جاري حفظ تسليم ${amount} وجبة…`, "ok");
    await flushOutbox();
    freshPanel(`تم تسجيل تسليم ${amount} وجبة ونقطة الموقع بنجاح (نسخة تجريبية محلية).`, "ok");
  } else if (!state.online) {
    freshPanel(`تم حفظ تسليم ${amount} وجبة ونقطة الموقع على الجهاز. ستُزامن تلقائيًا عند عودة الإنترنت.`, "warning");
  } else {
    freshPanel(`تم حفظ تسليم ${amount} وجبة محليًا، جاري تأكيد المزامنة…`, "ok");
    await flushOutbox();
    const opNow = state.outbox.find((o) => o.id === deliveryId);
    if (!opNow) freshPanel(`تم تسجيل تسليم ${amount} وجبة ونقطة الموقع بنجاح.`, "ok");
    else if (opNow.status === "failed") freshPanel(`تم الحفظ محليًا لكن الخادم رفض العملية: ${opNow.last_error}`, "err");
    else freshPanel(`تم حفظ تسليم ${amount} وجبة محليًا، والمزامنة بانتظار الاتصال.`, "warning");
  }
}

async function saveWithoutGeo() {
  const p = state.people.find((x) => x.id === state.currentPersonId);
  if (!p) return;
  const amount = Number($("deliverAmount").value);
  const st = deliveryState(p);
  if (!Number.isInteger(amount) || amount < 1 || amount > st.remaining) { setMsg("deliverMsg", `أدخل عددًا صحيحًا بين 1 و${st.remaining}.`, "err"); return; }
  $("geoFallback").hidden = true;
  setGeoBusy(true);
  setGeoBox("idle", "جاري حفظ التسليم بدون موقع…", "سيُسجَّل أن نقطة الموقع غير متاحة لهذه العملية.");
  await actualDelivery(null, amount);
}

/* ------------------------------------------------------------------ */
/* Donations + printable receipts                                      */
/* ------------------------------------------------------------------ */
function orgInfo() {
  return { ...DEFAULT_ORG, ...(state.meta.orgInfo || {}) };
}

function makeReceiptNo(date = new Date()) {
  const y = String(date.getFullYear()).slice(-2);
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const bytes = new Uint8Array(2);
  (window.crypto || window.msCrypto).getRandomValues(bytes);
  const tail = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `REC-${y}${m}${d}-${tail}`;
}

const fmtAmount = (n) => Number(n || 0).toLocaleString("ar-TN", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function donationSyncMeta(d) {
  if (d._sync === "synced") return { cls: "synced", tag: "مُزامن", tagCls: "tag", icon: "cloud-check" };
  if (d._sync === "failed") return { cls: "failed", tag: "تحتاج مراجعة", tagCls: "tag tag--red", icon: "alert" };
  if (d._sync === "local") return { cls: "local", tag: "محفوظ على هذا الجهاز فقط", tagCls: "tag tag--amber", icon: "cloud-off" };
  return { cls: "pending", tag: "بانتظار المزامنة", tagCls: "tag tag--amber", icon: "clock" };
}

/* Amount in Arabic words (Tunisian dinar + millimes), e.g.
 * 1250.5 → "فقط ألفان ومئتان وخمسون دينارًا وخمسمائة مليم لا غير" */
function tafqit(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || n >= 1e9) return "";
  const totalMillimes = Math.round(n * 1000);
  if (totalMillimes <= 0) return "";
  const dinars = Math.floor(totalMillimes / 1000);
  const millimes = totalMillimes % 1000;
  const ones = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة", "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر", "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر"];
  const tens = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"];
  const hundreds = ["", "مائة", "مئتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة", "تسعمائة"];
  const under1000 = (x) => {
    const parts = [];
    const h = Math.floor(x / 100), r = x % 100;
    if (h) parts.push(hundreds[h]);
    if (r) {
      if (r < 20) parts.push(ones[r]);
      else { const t = Math.floor(r / 10), o = r % 10; parts.push(o ? `${ones[o]} و${tens[t]}` : tens[t]); }
    }
    return parts.join(" و");
  };
  const scale = (x, one, two, few, many) => {
    if (!x) return "";
    if (x === 1) return one;
    if (x === 2) return two;
    const w = under1000(x);
    return x <= 10 ? `${w} ${few}` : `${w} ${many}`;
  };
  const join = (a, b) => (a && b ? `${a} و${b}` : a || b);

  const millions = Math.floor(dinars / 1e6);
  const thousands = Math.floor((dinars % 1e6) / 1000);
  const rest = dinars % 1000;
  let words = "";
  words = join(words, scale(millions, "مليون", "مليونان", "ملايين", "مليون"));
  words = join(words, scale(thousands, "ألف", "ألفان", "آلاف", "ألف"));
  if (rest) words = join(words, under1000(rest));

  const parts = [];
  if (dinars === 1) parts.push("دينار واحد");
  else if (dinars === 2) parts.push("ديناران");
  else if (dinars > 0) {
    if (dinars === 2000) parts.push("ألفا دينار");
    else if (dinars === 2000000) parts.push("مليونا دينار");
    else if (rest === 0 || (rest >= 100 && rest % 100 === 0)) parts.push(`${words} دينار`);
    else if (rest >= 3 && rest <= 10) parts.push(`${words} دنانير`);
    else parts.push(`${words} دينارًا`);
  }
  if (millimes > 0) {
    const mw = under1000(millimes);
    if (millimes === 1) parts.push("مليم واحد");
    else if (millimes === 2) parts.push("مليمان");
    else if (millimes % 100 === 0) parts.push(`${mw} مليم`);
    else if (millimes >= 3 && millimes <= 10) parts.push(`${mw} مليمات`);
    else parts.push(`${mw} مليمًا`);
  }
  if (!parts.length) return "";
  return `فقط ${parts.join(" و")} لا غير`;
}

/* Resize + re-encode a photo on the device so it can be stored offline and
 * synced without becoming huge. Transparent areas are flattened onto white. */
function compressImageFile(file, maxSide = RECEIPT_PHOTO_MAX_SIDE, quality = RECEIPT_PHOTO_QUALITY) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type || "")) { reject(new Error("الملف المختار ليس صورة.")); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const w0 = img.naturalWidth || 1, h0 = img.naturalHeight || 1;
        const scale = Math.min(1, maxSide / Math.max(w0, h0));
        const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch (e) { URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("تعذّر قراءة الصورة.")); };
    img.src = url;
  });
}

function updateDonationFormHints() {
  const type = $("dnType").value;
  const isCash = type === "cash";
  $("dnAmountLabel").innerHTML = isCash ? "المبلغ المستلم (د.ت) <i>*</i>" : "القيمة التقديرية (د.ت) <small>اختيارية</small>";
  $("dnDescLabel").innerHTML = isCash ? "ملاحظات <small>اختيارية</small>" : "وصف التبرع <i>*</i> <small>ما تم استلامه بالتفصيل</small>";
  $("dnDesc").placeholder = isCash ? "مثال: مساهمة في مشروع إفطار صائم 15" : (type === "food" ? "مثال: 20 كغ أرز، 10 لتر زيت…" : "اذكر نوع وكمية ما تم استلامه");
}

function resetDonationForm() {
  $("donationForm").reset();
  $("dnType").value = "cash";
  state.dnPhoto = null;
  $("dnPhotoPreview").hidden = true; $("dnPhotoImg").removeAttribute("src");
  $("dnPhotoHint").textContent = "صوّر المواد أو المنتوج المستلَم (تُضغط الصورة تلقائيًا).";
  setMsg("donationMsg", "");
  updateDonationFormHints();
}

function openDonationForm() {
  if (state.tab !== "donations") switchTab("donations");
  state.donationFormOpen = true;
  resetDonationForm();
  $("donationFormPanel").hidden = false;
  $("newDonationBtn").hidden = true;
  setTimeout(() => {
    $("donationFormPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    $("dnName").focus({ preventScroll: true });
  }, 60);
}

function closeDonationForm() {
  state.donationFormOpen = false;
  $("donationFormPanel").hidden = true;
  $("newDonationBtn").hidden = false;
  state.dnPhoto = null;
}

async function handleDonationPhotoFile(file) {
  if (!file) return;
  const hint = $("dnPhotoHint");
  hint.textContent = "جاري تجهيز الصورة…";
  try {
    const dataUrl = await compressImageFile(file);
    if (dataUrl.length > RECEIPT_PHOTO_MAX_CHARS) throw new Error("الصورة كبيرة جدًا. جرّب صورة أخرى.");
    state.dnPhoto = dataUrl;
    $("dnPhotoImg").src = dataUrl;
    $("dnPhotoPreview").hidden = false;
    hint.textContent = "تم إرفاق الصورة. ستظهر داخل الوصل.";
  } catch (e) {
    const msg = e?.message || "تعذّر قراءة الصورة.";
    hint.textContent = msg;
    showToast(msg, "error");
  }
}

async function handleSaveDonation(event) {
  event.preventDefault();
  const btn = $("saveDonationBtn");
  if (btn.disabled) return;
  const donor_name = $("dnName").value.trim();
  const donor_phone = $("dnPhone").value.trim();
  const donation_type = DONATION_TYPES[$("dnType").value] ? $("dnType").value : "other";
  const amountRaw = $("dnAmount").value.trim();
  const amount = amountRaw === "" ? null : Math.round(Number(amountRaw) * 1000) / 1000;
  const description = $("dnDesc").value.trim();
  const fail = (msg, focusId) => { setMsg("donationMsg", msg, "err"); if (focusId) $(focusId).focus(); };
  if (!donor_name) return fail("اكتب اسم المتبرع كما سيظهر في الوصل.", "dnName");
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) return fail("المبلغ غير صالح. أدخل رقمًا موجبًا.", "dnAmount");
  if (donation_type === "cash" && !(amount > 0)) return fail("أدخل المبلغ المستلم من التبرع النقدي.", "dnAmount");
  if (donation_type !== "cash" && !description) return fail("اكتب وصف التبرع: نوع وكمية ما تم استلامه.", "dnDesc");
  if (state.dnPhoto && state.dnPhoto.length > RECEIPT_PHOTO_MAX_CHARS) return fail("الصورة كبيرة جدًا. أعد التقاطها.", "dnPhotoBtn");

  btn.disabled = true;
  setMsg("donationMsg", "جاري حفظ التبرع على هذا الجهاز…");
  const now = new Date();
  const nowIso = now.toISOString();
  const id = uuid();
  const donation = {
    id, receipt_no: makeReceiptNo(now), donor_name, donor_phone, donation_type,
    amount, description, photo: state.dnPhoto || null, created_at: nowIso,
    _demo: state.demo, _sync: "pending", _sync_error: null, _seq: 0
  };
  const op = {
    id, type: "donation", status: "pending", attempts: 0, created_at: nowIso, _seq: nextSeq(), _demo: state.demo,
    payload: {
      id, receipt_no: donation.receipt_no, donor_name, donor_phone, donation_type, amount,
      description, photo: donation.photo, created_at: nowIso
    }
  };
  donation._seq = op._seq;
  state.donations.unshift(donation);
  state.outbox.push(op);
  try {
    await storePut("donations", donation); await storePut("outbox", op);
  } catch (e) {
    state.donations = state.donations.filter((d) => d.id !== id);
    state.outbox = state.outbox.filter((o) => o.id !== id);
    btn.disabled = false;
    console.error("Donation save failed", e);
    setMsg("donationMsg", "تعذّر الحفظ على الجهاز (المساحة ممتلئة؟). احذف صورًا قديمة أو أعد المحاولة.", "err");
    return;
  }
  renderAll();
  closeDonationForm();
  openReceipt(id);

  // Then try to sync; the receipt is already usable and printable either way.
  if (state.demo) {
    await flushOutbox();
    if (state.receiptId === id) setReceiptMsg("تم حفظ التبرع ومزامنته تجريبيًا (محليًا فقط).", "ok");
  } else if (!state.online) {
    if (state.receiptId === id) setReceiptMsg("التبرع محفوظ على الجهاز. سيُرسل إلى الخادم تلقائيًا عند عودة الإنترنت.", "warning");
  } else {
    if (state.receiptId === id) setReceiptMsg("جاري تأكيد الحفظ لدى الخادم…", "ok");
    await flushOutbox();
    const opNow = state.outbox.find((o) => o.id === id);
    if (state.receiptId === id) {
      if (!opNow) setReceiptMsg("تم حفظ التبرع ومزامنته مع الخادم.", "ok");
      else if (opNow.status === "failed") setReceiptMsg(`الوصل محفوظ على الجهاز، لكن الخادم رفض العملية: ${opNow.last_error}`, "err");
      else setReceiptMsg("الوصل محفوظ على الجهاز، والمزامنة بانتظار الاتصال.", "warning");
    }
  }
  showToast(`تم إصدار الوصل ${donation.receipt_no}`);
}

function setReceiptMsg(text, type = "") {
  setMsg("receiptMsg", text, type);
}

function openReceipt(id) {
  const d = state.donations.find((x) => x.id === id);
  if (!d) return;
  state.receiptId = id;
  renderReceiptSheet();
  setReceiptMsg("");
  $("receiptModal").hidden = false;
  document.body.classList.add("modal-open");
  $("receiptModal").querySelector(".receipt-scroll").scrollTop = 0;
}

function closeReceipt() {
  state.receiptId = null;
  $("receiptModal").hidden = true;
  if ($("orgModal").hidden) document.body.classList.remove("modal-open");
}

function renderReceiptSheet() {
  const d = state.donations.find((x) => x.id === state.receiptId);
  if (!d) return;
  $("receiptSheet").innerHTML = receiptHtml(d);
}

function printReceipt() {
  if (!state.receiptId) return;
  document.body.classList.add("print-receipt");
  const cleanup = () => document.body.classList.remove("print-receipt");
  window.addEventListener("afterprint", cleanup, { once: true });
  setTimeout(cleanup, 1500);
  try { window.print(); } catch (e) { console.warn("Print failed", e); cleanup(); }
}

function orgContactHtml(org) {
  const bits = [];
  if (org.address) bits.push(esc(org.address));
  if (org.phone) bits.push(`<span dir="ltr">${esc(org.phone)}</span>`);
  if (org.email) bits.push(`<span dir="ltr">${esc(org.email)}</span>`);
  if (org.reg) bits.push(`<span>س.ت / معرف جبائي: <span dir="ltr">${esc(org.reg)}</span></span>`);
  return bits.join('<span class="sep">·</span>');
}

function receiptHtml(d) {
  const org = orgInfo();
  const typeLabel = DONATION_TYPES[d.donation_type] || DONATION_TYPES.other;
  const when = new Date(d.created_at);
  const dateTxt = when.toLocaleDateString("ar-TN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const timeTxt = when.toLocaleTimeString("ar-TN", { hour: "2-digit", minute: "2-digit" });
  const hasAmount = d.amount !== null && d.amount !== undefined && Number.isFinite(Number(d.amount));
  const words = hasAmount ? tafqit(Number(d.amount)) : "";
  const sm = donationSyncMeta(d);
  const syncNote = d._sync === "synced" ? "" :
    `<div class="rs-sync">${d._sync === "failed" ? "تحتاج هذه العملية إلى مراجعة من لوحة المزامنة" : (d._sync === "local" ? "نسخة محفوظة على هذا الجهاز فقط" : "نسخة على الجهاز — بانتظار المزامنة")}</div>`;
  const rows = [
    `<div class="rs-row"><span>اسم المتبرع</span><b>${esc(d.donor_name || "—")}</b></div>`,
    d.donor_phone ? `<div class="rs-row"><span>الهاتف</span><b dir="ltr" style="text-align:right;unicode-bidi:plaintext">${esc(d.donor_phone)}</b></div>` : "",
    `<div class="rs-row"><span>نوع التبرع</span><b>${esc(typeLabel)}</b></div>`,
    hasAmount ? `<div class="rs-row"><span>${d.donation_type === "cash" ? "المبلغ المستلم" : "القيمة التقديرية"}</span><b><span class="amount">${esc(fmtAmount(d.amount))} د.ت</span></b></div>` : "",
    words ? `<div class="rs-row"><span>المبلغ بالحروف</span><span class="words">${esc(words)}</span></div>` : "",
    d.description ? `<div class="rs-row"><span>${d.donation_type === "cash" ? "ملاحظات" : "وصف التبرع"}</span><b style="font-weight:600;line-height:1.9">${esc(d.description)}</b></div>` : ""
  ].join("");
  const contact = orgContactHtml(org);
  return `
    ${d._demo ? `<div class="rs-demo">نسخة تجريبية</div>` : ""}
    <div class="rs-head">
      <span class="rs-mark">RK</span>
      <div><h1>${esc(org.name || DEFAULT_ORG.name)}</h1>${org.tagline ? `<p>${esc(org.tagline)}</p>` : ""}</div>
    </div>
    <div class="rs-meta-row">
      <span>رقم الوصل <code>${esc(d.receipt_no || "—")}</code></span>
      <span>${esc(dateTxt)} · ${esc(timeTxt)}</span>
    </div>
    <div class="rs-title"><span>وصل استلام تبرع</span></div>
    <div class="rs-rows">${rows}</div>
    ${d.photo ? `<div class="rs-photo"><img src="${esc(d.photo)}" alt="صورة التبرع المستلم"><small>صورة ما تم استلامه — ${esc(dateTxt)}</small></div>` : ""}
    <div class="rs-sign"><div>توقيع المتبرع</div><div>ختم وتوقيع الجمعية</div></div>
    <div class="rs-foot">
      ${org.note ? `<b>${esc(org.note)}</b><br>` : ""}
      ${contact ? `${contact}<br>` : ""}
      <span>حرّر هذا الوصل إلكترونيًا عبر تطبيق «${esc(org.tagline || "إفطار صائم")}» — ${esc(sm.tag)}</span>
    </div>
    ${syncNote}`;
}

function openOrgModal() {
  const org = orgInfo();
  $("orgName").value = org.name || ""; $("orgTagline").value = org.tagline || ""; $("orgAddress").value = org.address || "";
  $("orgPhone").value = org.phone || ""; $("orgEmail").value = org.email || ""; $("orgReg").value = org.reg || ""; $("orgNote").value = org.note || "";
  setMsg("orgMsg", "");
  $("orgModal").hidden = false;
  document.body.classList.add("modal-open");
  setTimeout(() => $("orgName").focus({ preventScroll: true }), 60);
}

function closeOrgModal() {
  $("orgModal").hidden = true;
  if ($("receiptModal").hidden) document.body.classList.remove("modal-open");
}

async function handleSaveOrg(event) {
  event.preventDefault();
  const name = $("orgName").value.trim();
  if (!name) { setMsg("orgMsg", "اسم الجمعية إجباري لأنه يظهر أعلى الوصل.", "err"); $("orgName").focus(); return; }
  const info = {
    name, tagline: $("orgTagline").value.trim(), address: $("orgAddress").value.trim(), phone: $("orgPhone").value.trim(),
    email: $("orgEmail").value.trim(), reg: $("orgReg").value.trim(), note: $("orgNote").value.trim()
  };
  await saveMeta("orgInfo", info);
  closeOrgModal();
  renderAll();
  showToast("تم حفظ معلومات الجمعية على هذا الجهاز");
}

function donationCard(d) {
  const sm = donationSyncMeta(d);
  const when = new Date(d.created_at).toLocaleString("ar-TN", { dateStyle: "medium", timeStyle: "short" });
  const typeLabel = DONATION_TYPES[d.donation_type] || DONATION_TYPES.other;
  const hasAmount = d.amount !== null && d.amount !== undefined && Number.isFinite(Number(d.amount));
  const amountTxt = hasAmount ? `<span class="dn-card-amount">${esc(fmtAmount(d.amount))} د.ت</span>${d.donation_type === "cash" ? "" : ' <span style="font-weight:600;color:var(--muted);font-size:11.5px">تقديري</span>'}` : "";
  const iconHtml = d.photo ? `<img class="dn-thumb" src="${esc(d.photo)}" alt="صورة التبرع">` : `<span class="cp-card-icon">${svg("heart")}</span>`;
  const error = d._sync === "failed" && d._sync_error ? `<div class="cp-card-error">${esc(d._sync_error)}</div>` : "";
  return `<article class="cp-card dn-card is-${sm.cls}">
    ${iconHtml}
    <div class="cp-card-main">
      <div class="cp-card-top">
        <div><div class="cp-card-title">${esc(d.donor_name || "متبرع")} <span style="font-weight:600;color:var(--muted)">· ${esc(typeLabel)}</span></div>
        <div class="cp-card-sub">${d.description ? esc(d.description) : "بدون وصف"}</div></div>
        <span class="${sm.tagCls}">${sm.tag}</span>
      </div>
      <div class="cp-card-meta">
        <span>${svg("receipt")}${esc(d.receipt_no || "—")}</span>
        <span>${svg("clock")}${esc(when)}</span>
        ${amountTxt}
        ${d._demo ? `<span class="tag tag--gold">تجريبي</span>` : ""}
      </div>
      <div class="dn-card-actions">
        <button class="btn btn-soft btn-sm" type="button" data-receipt="${esc(d.id)}">${svg("receipt")}<span>عرض / طباعة الوصل</span></button>
      </div>
      ${error}
    </div>
  </article>`;
}

function renderDailyMeals() {
  const total = Math.max(0, Number(state.meta.dailyMealsTotal) || 0);
  const today = new Date().toDateString();
  const delivered = state.checkpoints.filter((cp) => cp.kind === "meal_handover" && new Date(cp.recorded_at).toDateString() === today)
    .reduce((sum, cp) => sum + (Number(cp.quantity) || 0), 0);
  $("dailyMealsTotal").value = state.meta.dailyMealsTotal ?? "";
  $("dailyMealsAvailable").textContent = nfmt(total);
  $("dailyMealsDelivered").textContent = nfmt(delivered);
  $("dailyMealsRemaining").textContent = nfmt(Math.max(0, total - delivered));
}

function renderDonations() {
  const all = state.donations;
  const cash = all.reduce((sum, d) => sum + (d.donation_type === "cash" && Number.isFinite(Number(d.amount)) ? Number(d.amount) : 0), 0);
  const inkind = all.filter((d) => d.donation_type !== "cash").length;
  $("dnTotal").textContent = nfmt(all.length);
  $("dnCash").textContent = fmtAmount(cash);
  $("dnInkind").textContent = nfmt(inkind);
  $("donationList").innerHTML = all.map(donationCard).join("");
  $("donationsEmpty").hidden = all.length > 0 || state.donationFormOpen;
  $("donationFormPanel").hidden = !state.donationFormOpen;
  $("newDonationBtn").hidden = state.donationFormOpen;
}

/* ------------------------------------------------------------------ */
/* Team management (admins), receipt sharing + local backup            */
/* ------------------------------------------------------------------ */
const ROLE_LABELS = { admin: "مسؤول", volunteer: "متطوّع" };

function setTeamMsg(text, type = "") { setMsg("teamMsg", text, type); }

function openTeamModal() {
  if (state.demo) { showToast("إدارة الفريق تحتاج الاتصال بخادم الجمعية (غير متاحة في النسخة التجريبية).", "error"); return; }
  if (!state.staff || state.staff.role !== "admin") { showToast("إدارة الفريق متاحة للمسؤولين فقط.", "error"); return; }
  setTeamMsg("");
  if (!state.online) setTeamMsg("لا يوجد اتصال بالإنترنت. إدارة الفريق تحتاج الاتصال بالخادم.", "warning");
  renderTeam();
  $("teamModal").hidden = false;
  document.body.classList.add("modal-open");
  if (state.online && !state.teamBusy) loadTeam();
}

function closeTeamModal() {
  $("teamModal").hidden = true;
  if ($("receiptModal").hidden && $("orgModal").hidden) document.body.classList.remove("modal-open");
}

async function loadTeam() {
  if (state.teamBusy || state.demo || !dbClient) return;
  if (!state.online) { setTeamMsg("لا يوجد اتصال بالإنترنت. إدارة الفريق تحتاج الاتصال بالخادم.", "warning"); renderTeam(); return; }
  state.teamBusy = true;
  setTeamMsg("جاري تحميل أعضاء الفريق…");
  $("teamRefreshBtn").disabled = true;
  try {
    const { data, error } = await withTimeout(dbClient.rpc(RPC_STAFF_LIST), 12000, "انتهت مهلة تحميل الفريق");
    if (error) throw error;
    let rows = data;
    if (typeof rows === "string") { try { rows = JSON.parse(rows); } catch (e) { rows = []; } }
    state.teamRows = Array.isArray(rows) ? rows : [];
    setTeamMsg("");
  } catch (err) {
    console.error("Team load failed", err);
    if (isMissingFunction(err)) setTeamMsg("قاعدة البيانات تحتاج تحديثًا: شغّل الملف staff-signup.sql في Supabase.", "err");
    else if (isNetworkError(err)) setTeamMsg("تعذّر الاتصال بالخادم. تحقّق من الإنترنت ثم أعد المحاولة.", "err");
    else setTeamMsg("تعذّر تحميل الفريق: " + errorText(err), "err");
  } finally {
    state.teamBusy = false;
    $("teamRefreshBtn").disabled = false;
    renderTeam();
  }
}

function renderTeam() {
  const list = $("teamList");
  if (!list) return;
  const rows = state.teamRows;
  if (!rows) { list.innerHTML = `<div class="team-empty">${state.online ? "جاري تحميل أعضاء الفريق…" : "لا توجد بيانات معروضة دون اتصال."}</div>`; return; }
  if (!rows.length) { list.innerHTML = `<div class="team-empty">ما فماش أعضاء فريق مسجّلين بعد.</div>`; return; }
  const me = state.staff?.user_id;
  list.innerHTML = rows.map((m) => {
    const isMe = m.user_id === me;
    const pending = !m.active;
    const roleTag = `<span class="tag${m.role === "admin" ? " tag--gold" : ""}">${esc(ROLE_LABELS[m.role] || m.role || "متطوّع")}</span>`;
    const stateTag = isMe ? `<span class="tag">أنت</span>` : (pending ? `<span class="tag tag--amber">بانتظار التفعيل</span>` : `<span class="tag tag--green">نشط</span>`);
    const since = m.created_at ? new Date(m.created_at).toLocaleDateString("ar-TN", { day: "numeric", month: "short", year: "numeric" }) : "";
    const actions = isMe ? "" : `<button class="btn btn-sm ${pending ? "btn-primary" : "btn-ghost"}" type="button" data-team-action="active" data-team-id="${esc(m.user_id)}" data-team-value="${pending ? "1" : "0"}">${pending ? "تفعيل" : "إيقاف"}</button>${m.active ? `<button class="btn btn-soft btn-sm" type="button" data-team-action="role" data-team-id="${esc(m.user_id)}" data-team-value="${m.role === "admin" ? "volunteer" : "admin"}">${m.role === "admin" ? "إرجاع لمتطوّع" : "ترقية لمسؤول"}</button>` : ""}`;
    return `<article class="team-row">
      <div class="team-row-main">
        <div class="team-row-name">${esc(m.full_name || "بدون اسم")}</div>
        ${m.email ? `<div class="team-row-mail" dir="ltr">${esc(m.email)}</div>` : ""}
        <div class="team-row-meta">${roleTag} ${stateTag}${since ? `<span class="team-row-since">منذ ${esc(since)}</span>` : ""}</div>
      </div>
      ${actions ? `<div class="team-row-actions">${actions}</div>` : ""}
    </article>`;
  }).join("");
}

async function handleTeamAction(btn) {
  const id = btn.dataset.teamId, value = btn.dataset.teamValue, action = btn.dataset.teamAction;
  const row = (state.teamRows || []).find((m) => m.user_id === id);
  if (!row || !state.online || state.teamBusy || state.demo || !dbClient) return;
  const name = row.full_name || row.email || "العضو";
  if (action === "active" && value === "0" && !confirm(`إيقاف حساب «${name}»؟ لن يتمكّن من الدخول بعد ذلك (العمليات المحفوظة على جهازه تبقى كما هي).`)) return;
  state.teamBusy = true;
  btn.disabled = true;
  setTeamMsg("");
  let ok = false;
  try {
    const args = action === "role" ? { p_user_id: id, p_role: value } : { p_user_id: id, p_active: value === "1" };
    const { error } = await withTimeout(dbClient.rpc(action === "role" ? RPC_STAFF_ROLE : RPC_STAFF_ACTIVE, args), 12000, "انتهت مهلة تحديث العضو");
    if (error) throw error;
    ok = true;
    showToast(action === "role" ? `تم تحديث صلاحية «${name}»` : (value === "1" ? `تم تفعيل حساب «${name}»` : `تم إيقاف حساب «${name}»`));
  } catch (err) {
    console.error("Team update failed", err);
    if (isMissingFunction(err)) setTeamMsg("قاعدة البيانات تحتاج تحديثًا: شغّل الملف staff-signup.sql في Supabase.", "err");
    else if (isNetworkError(err)) setTeamMsg("تعذّر الاتصال بالخادم. تحقّق من الإنترنت ثم أعد المحاولة.", "err");
    else setTeamMsg("تعذّر تحديث العضو: " + errorText(err), "err");
  } finally {
    state.teamBusy = false;
    if (ok) await loadTeam(); else btn.disabled = false;
  }
}

function receiptShareText(d) {
  const org = orgInfo();
  const typeLabel = DONATION_TYPES[d.donation_type] || DONATION_TYPES.other;
  const hasAmount = d.amount !== null && d.amount !== undefined && Number.isFinite(Number(d.amount));
  const when = new Date(d.created_at).toLocaleString("ar-TN", { dateStyle: "medium", timeStyle: "short" });
  const lines = [
    `${org.name || DEFAULT_ORG.name}${org.tagline ? " — " + org.tagline : ""}`,
    "وصل استلام تبرع" + (d._demo ? " (نسخة تجريبية)" : ""),
    `رقم الوصل: ${d.receipt_no || "—"}`,
    `التاريخ: ${when}`,
    `المتبرع: ${d.donor_name || "—"}`,
    `نوع التبرع: ${typeLabel}`
  ];
  if (hasAmount) lines.push(`${d.donation_type === "cash" ? "المبلغ" : "القيمة التقديرية"}: ${fmtAmount(d.amount)} د.ت`);
  const words = hasAmount ? tafqit(Number(d.amount)) : "";
  if (words) lines.push(`المبلغ بالحروف: ${words}`);
  if (d.description) lines.push(`${d.donation_type === "cash" ? "ملاحظات" : "وصف التبرع"}: ${d.description}`);
  const contact = [org.phone, org.email, org.address].filter(Boolean).join(" · ");
  if (contact) lines.push(contact);
  lines.push("شكرًا لتبرعكم — جعله الله في ميزان حسناتكم.");
  return lines.join("\n");
}

function dataUrlToFile(dataUrl, name) {
  try {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl || "");
    if (!m) return null;
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: m[1] });
  } catch (e) { return null; }
}

async function copyText(text) {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch (e) { /* try fallback below */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.top = "0"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (e) { return false; }
}

async function shareReceipt() {
  const d = state.donations.find((x) => x.id === state.receiptId);
  if (!d) return;
  const text = receiptShareText(d);
  const title = `وصل استلام تبرع ${d.receipt_no || ""}`.trim();
  const file = d.photo ? dataUrlToFile(d.photo, `receipt-${d.receipt_no || "donation"}.jpg`) : null;
  if (navigator.share) {
    try {
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ title, text, files: [file] }); return; }
      await navigator.share({ title, text });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      console.warn("Share failed, falling back to copy", e);
    }
  }
  const ok = await copyText(text);
  if (ok) { setReceiptMsg("تم نسخ نص الوصل. ألصقه في واتساب أو الرسائل وأرسله للمتبرع.", "ok"); showToast("تم نسخ نص الوصل"); }
  else setReceiptMsg("المشاركة غير متاحة على هذا الجهاز. جرّب «طباعة الوصل / PDF» وأرسل الملف.", "warning");
}

function exportBackup() {
  try {
    const payload = {
      app: "iftar-saem-15", backup_version: 1, exported_at: new Date().toISOString(), demo: !!state.demo,
      staff: state.staff ? { full_name: state.staff.full_name, role: state.staff.role } : null,
      org: orgInfo(),
      counts: { people: state.people.length, checkpoints: state.checkpoints.length, donations: state.donations.length, outbox: state.outbox.length },
      people: state.people, checkpoints: state.checkpoints, donations: state.donations, outbox: state.outbox
    };
    const json = JSON.stringify(payload);
    const t = new Date(), p2 = (n) => String(n).padStart(2, "0");
    const name = `iftar-backup-${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}-${p2(t.getHours())}${p2(t.getMinutes())}.json`;
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const a = document.createElement("a"); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`تم تنزيل النسخة الاحتياطية (${nfmt(payload.counts.people)} مستفيد · ${nfmt(payload.counts.donations)} تبرع)`);
  } catch (e) {
    console.error("Backup failed", e);
    showToast("تعذّر إنشاء النسخة الاحتياطية على هذا الجهاز.", "error");
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */
function computeStats() {
  return state.people.reduce((acc, p) => {
    acc.people += 1; acc.allocated += Number(p.meals_allocated || 0); acc.delivered += Number(p.meals_delivered || 0); return acc;
  }, { people: 0, allocated: 0, delivered: 0, remaining: 0 });
}

function renderTopbar() {
  const online = state.online;
  const pending = state.outbox.filter((o) => o.status === "pending").length;
  const failed = state.outbox.filter((o) => o.status === "failed").length;
  const cp = $("connectionPill");
  if (online) { cp.className = "status-pill status-pill--ok"; cp.querySelector("span").textContent = state.serverReachable === false ? "الخادم غير متاح" : "متصل"; cp.innerHTML = `<i></i><span>${state.serverReachable === false ? "الخادم غير متاح" : "متصل"}</span>`; }
  else { cp.className = "status-pill status-pill--off"; cp.innerHTML = `<i></i><span>دون اتصال</span>`; }
  const sp = $("syncPill");
  let cls = "status-pill", icon = "cloud-check", text = "كل البيانات محفوظة";
  if (state.syncing) { cls += " status-pill--pending"; icon = "sync"; text = "جاري المزامنة…"; }
  else if (failed) { cls += " status-pill--error"; icon = "alert"; text = `${nfmt(failed)} تحتاج مراجعة`; }
  else if (pending) { cls += " status-pill--pending"; icon = "cloud-off"; text = `${nfmt(pending)} بانتظار المزامنة`; }
  else if (!online) { cls += " status-pill--pending"; icon = "cloud-off"; text = "محفوظ على الجهاز"; }
  sp.className = cls; sp.innerHTML = `${svg(icon)}<span>${esc(text)}</span>`;
  $("offlineBar").hidden = online;
  const staff = state.staff;
  $("userLine").textContent = staff ? `${staff.full_name || "عضو الفريق"} · ${staff.role === "admin" ? "مسؤول" : "متطوع"}${state.demo ? " · نسخة تجريبية" : ""}` : "—";
  const last = state.meta.lastSyncAt;
  $("lastSyncLine").textContent = last ? `آخر مزامنة: ${new Date(last).toLocaleString("ar-TN", { dateStyle: "medium", timeStyle: "short" })}` : (state.demo ? "بيانات محلية للاختبار" : "لم تتم مزامنة بعد");
  $("peopleTabCount").textContent = nfmt(state.people.length);
  $("cpTabCount").textContent = nfmt(state.checkpoints.length);
  $("donationsTabCount").textContent = nfmt(state.donations.length);
  // Team management only for active admins of the real association account.
  $("quickTeam").hidden = !(state.staff && state.staff.role === "admin" && !state.demo);
}

function renderStats() {
  const st = computeStats();
  st.remaining = Math.max(0, st.allocated - st.delivered);
  $("sPeople").textContent = nfmt(st.people); $("sAllocated").textContent = nfmt(st.allocated);
  $("sDelivered").textContent = nfmt(st.delivered); $("sRemaining").textContent = nfmt(st.remaining);
  const pct = st.allocated ? Math.round((Math.min(st.delivered, st.allocated) / st.allocated) * 100) : 0;
  $("heroRing").style.setProperty("--p", String(pct));
  $("heroPct").textContent = `${pct}%`; $("heroDelivered").textContent = nfmt(st.delivered); $("heroAllocated").textContent = nfmt(st.allocated);
  $("heroDate").textContent = new Date().toLocaleDateString("ar-TN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

function statusMeta(status) {
  if (status === "synced") return { cls: "synced", tag: "مُزامنة", tagCls: "tag", icon: "cloud-check" };
  if (status === "failed") return { cls: "failed", tag: "تحتاج مراجعة", tagCls: "tag tag--red", icon: "alert" };
  return { cls: "pending", tag: "بانتظار المزامنة", tagCls: "tag tag--amber", icon: "clock" };
}

function checkpointCard(cp, compact = false) {
  const meta = statusMeta(cp.status);
  const hasGeo = Number.isFinite(Number(cp.lat)) && Number.isFinite(Number(cp.lng)) && cp.lat !== null && cp.lng !== null;
  const when = new Date(cp.recorded_at);
  const dateTxt = when.toLocaleString("ar-TN", { dateStyle: "medium", timeStyle: "short" });
  let map = "";
  if (hasGeo) {
    const lat = Number(cp.lat), lng = Number(cp.lng);
    map = `<a class="cp-card-map" href="https://www.google.com/maps/search/?api=1&query=${lat},${lng}" target="_blank" rel="noopener">${svg("pin")}<span>فتح الموقع على الخريطة</span></a>`;
  }
  const demoTag = cp._demo ? `<span class="tag tag--gold">تجريبي</span>` : "";
  const error = cp.status === "failed" && cp.error ? `<div class="cp-card-error">${esc(cp.error)}</div>` : "";
  return `<article class="cp-card is-${meta.cls}">
    <span class="cp-card-icon">${svg(meta.icon)}</span>
    <div class="cp-card-main">
      <div class="cp-card-top">
        <div><div class="cp-card-title">${esc(cp.person_name || "مستفيد")} <span style="font-weight:600;color:var(--muted)">· ${nfmt(cp.quantity)} وجبة</span></div>
        <div class="cp-card-sub">${esc(cp.label || "نقطة استلام الوجبة")}</div></div>
        <span class="${meta.tagCls}">${meta.tag}</span>
      </div>
      <div class="cp-card-meta">
        <span>${svg("clock")}${esc(dateTxt)}</span>
        <span>${svg("pin")}${hasGeo ? `${Number(cp.lat).toFixed(5)}, ${Number(cp.lng).toFixed(5)}` : "بدون إحداثيات"}</span>
        ${hasGeo && cp.accuracy ? `<span>دقة ±${Math.round(Number(cp.accuracy))} م</span>` : ""}
        ${demoTag}
      </div>
      ${map}${error}
    </div>
  </article>`;
}

function renderRecentCheckpoints() {
  const list = state.checkpoints.slice(0, 4);
  $("recentCheckpoints").innerHTML = list.length ? list.map((cp) => checkpointCard(cp, true)).join("") : `<div class="cp-empty-mini">${svg("pin")} لا توجد نقاط استلام بعد. عند أول تسليم ستظهر هنا فورًا.</div>`;
}

function opLabel(op) {
  if (op.type === "register") return `تسجيل ${op.payload?.full_name || "مستفيد"}`;
  if (op.type === "donation") return `تبرع ${DONATION_TYPES[op.payload?.donation_type] || "تبرع"} · ${op.payload?.donor_name || "متبرع"}`;
  const p = state.people.find((x) => x.id === op.payload?.person_id);
  return `تسليم ${nfmt(op.payload?.quantity || 0)} وجبة · ${p?.full_name || "مستفيد"}`;
}

function renderSyncPanel() {
  const panel = $("syncPanel");
  const pending = state.outbox.filter((o) => o.status === "pending");
  const failed = state.outbox.filter((o) => o.status === "failed");
  const items = [...failed, ...pending];
  if (!items.length) { panel.hidden = true; return; }
  panel.hidden = false;
  panel.classList.toggle("is-error", failed.length > 0);
  const hasFailed = failed.length > 0, hasPending = pending.length > 0;
  $("syncTitle").textContent = hasFailed ? `${nfmt(failed.length)} عملية تحتاج مراجعة` : `${nfmt(pending.length)} عملية بانتظار المزامنة`;
  $("syncSub").textContent = hasFailed ? "افتح التفاصيل لإعادة المحاولة أو حذف العملية. البيانات المحفوظة على الجهاز آمنة." :
    state.syncing ? "جاري إرسال العمليات إلى الخادم…" : (!state.online ? "لا يوجد اتصال. ستُرسل تلقائيًا عند عودة الإنترنت." : "ستُرسل تلقائيًا إلى خادم الجمعية.");
  $("syncNowBtn").hidden = !hasPending || hasFailed;
  $("syncNowBtn").disabled = state.syncing || !state.online;
  const demo = state.demo;
  $("syncList").innerHTML = items.slice(0, 8).map((op) => {
    const isFailed = op.status === "failed";
    const when = new Date(op.created_at).toLocaleString("ar-TN", { dateStyle: "short", timeStyle: "short" });
    const sub = isFailed ? `${op.last_error || "تعذّر إرسال العملية"} · ${when}` : when;
    return `<div class="sync-item">
      <span class="sync-item-icon">${svg(isFailed ? "alert" : "clock")}</span>
      <div class="sync-item-main"><b>${esc(opLabel(op))}</b><small>${esc(sub)}</small></div>
      <div class="sync-item-actions">
        ${isFailed ? `<button type="button" data-retry="${op.id}" title="إعادة المحاولة" aria-label="إعادة المحاولة">${svg("refresh")}</button><button type="button" data-discard="${op.id}" title="حذف العملية" aria-label="حذف العملية">${svg("trash")}</button>` : ""}
      </div>
    </div>`;
  }).join("") + (items.length > 8 ? `<div class="cp-empty-mini">و${nfmt(items.length - 8)} عملية أخرى…</div>` : "");
}

function personStatus(p) {
  const st = deliveryState(p);
  if (st.done) return { key: "done", label: "اكتمل الاستلام", tag: "tag" };
  if (st.delivered > 0) return { key: "partial", label: "تسليم جزئي", tag: "tag tag--amber" };
  return { key: "waiting", label: "بانتظار الاستلام", tag: "tag tag--muted" };
}

function filteredPeople() {
  const q = ($("searchInput")?.value || "").trim().toLowerCase();
  return state.people.filter((p) => {
    const st = personStatus(p).key;
    const f = state.peopleFilter;
    if (f === "pending" && !(p._pending || p._local_only)) return false;
    if (f !== "all" && f !== "pending" && st !== f) return false;
    if (!q) return true;
    return [p.full_name, p.phone, p.zone, p.qr_payload].join(" ").toLowerCase().includes(q);
  });
}

function renderPeople() {
  const counts = { all: state.people.length, waiting: 0, partial: 0, done: 0, pending: 0 };
  state.people.forEach((p) => { counts[personStatus(p).key] += 1; if (p._pending || p._local_only) counts.pending += 1; });
  $("pfAll").textContent = nfmt(counts.all); $("pfWaiting").textContent = nfmt(counts.waiting); $("pfPartial").textContent = nfmt(counts.partial); $("pfDone").textContent = nfmt(counts.done); $("pfPending").textContent = nfmt(counts.pending);
  $$("#peopleFilters .chip").forEach((ch) => ch.classList.toggle("is-active", ch.dataset.peopleFilter === state.peopleFilter));
  const list = filteredPeople();
  const showEmpty = list.length === 0;
  $("peopleEmpty").hidden = !showEmpty;
  document.querySelector(".table-wrap").style.display = (showEmpty || window.innerWidth <= 760) ? "none" : "";
  $("peopleTable").innerHTML = list.map((p) => {
    const st = deliveryState(p), sm = personStatus(p);
    const pct = st.allocated ? Math.min(100, Math.round((st.delivered / st.allocated) * 100)) : 0;
    const syncTag = (p._local_only || p._pending) ? `<span class="tag tag--amber" style="margin-inline-start:5px">مزامنة</span>` : "";
    return `<tr>
      <td><div class="p-name"><span class="p-avatar">${esc((p.full_name || "؟").trim().charAt(0))}</span><div><b>${esc(p.full_name)}</b><small>${new Date(p.created_at).toLocaleDateString("ar-TN", { dateStyle: "medium" })}${p._demo ? " · تجريبي" : ""}</small></div></div></td>
      <td dir="ltr" style="text-align:end">${esc(p.phone || "—")}</td>
      <td>${esc(p.zone || "—")}</td>
      <td><div class="p-meals"><span style="font-weight:800;color:var(--green-950)">${st.delivered} / ${st.allocated}</span><small>${st.remaining} متبقية</small><div class="p-bar"><i style="width:${pct}%"></i></div></div></td>
      <td><span class="${sm.tag}">${sm.label}</span>${syncTag}</td>
      <td><span class="p-qr" title="${esc(p.qr_payload || "")}">${esc(p.qr_payload || "بانتظار QR")}</span></td>
    </tr>`;
  }).join("");
  $("peopleCards").innerHTML = list.map((p) => {
    const st = deliveryState(p), sm = personStatus(p);
    const pct = st.allocated ? Math.min(100, Math.round((st.delivered / st.allocated) * 100)) : 0;
    return `<article class="person-card">
      <div class="person-card-top"><div class="person-card-name"><span class="p-avatar">${esc((p.full_name || "؟").trim().charAt(0))}</span><div><b>${esc(p.full_name)}</b><small>${esc(p.zone || "بدون منطقة")} · ${esc(p.phone || "بدون هاتف")}</small></div></div><span class="${sm.tag}">${p._local_only || p._pending ? "بانتظار المزامنة" : sm.label}</span></div>
      <div class="person-card-meals"><span>${st.delivered} / ${st.allocated} وجبة</span><div class="p-bar"><i style="width:${pct}%"></i></div><span>${st.remaining} متبقية</span></div>
      <div class="person-card-foot"><span class="p-qr">${esc(p.qr_payload || "بانتظار QR")}</span><span>${new Date(p.created_at).toLocaleDateString("ar-TN", { dateStyle: "medium" })}</span></div>
    </article>`;
  }).join("");
}

function renderCheckpoints() {
  const all = state.checkpoints;
  const synced = all.filter((c) => c.status === "synced").length;
  const pending = all.filter((c) => c.status === "pending").length;
  $("cpTotal").textContent = nfmt(all.length); $("cpSynced").textContent = nfmt(synced); $("cpPending").textContent = nfmt(pending);
  $$("#cpFilters .chip").forEach((ch) => ch.classList.toggle("is-active", ch.dataset.cpFilter === state.cpFilter));
  const list = all.filter((c) => state.cpFilter === "all" || c.status === state.cpFilter);
  $("checkpointList").innerHTML = list.map((cp) => checkpointCard(cp)).join("");
  $("cpEmpty").hidden = list.length > 0;
  $("exportCpBtn").disabled = all.length === 0;
}

function renderDatalist() {
  const zones = [...new Set(state.people.map((p) => p.zone).filter(Boolean))];
  $("zoneSuggestions").innerHTML = zones.map((z) => `<option value="${esc(z)}"></option>`).join("");
}

function renderWorkspaceChrome() {
  // Keep the workspace visibility in sync with state (used after refresh/back).
  const inWorkspace = state.workspace !== "home";
  $("homeDashboard").hidden = inWorkspace;
  $("workspace").hidden = !inWorkspace;
  $("registerPanel").hidden = state.workspace !== "register";
  $("distributionPanel").hidden = state.workspace !== "distribute";
  if (state.workspace === "register") renderQrCard();
  if (state.workspace === "distribute" && state.currentPersonId) {
    const p = state.people.find((x) => x.id === state.currentPersonId);
    if (p) {
      const active = document.activeElement?.id;
      const geoWasOk = $("geoBox").classList.contains("is-ok");
      const amountVal = $("deliverAmount").value;
      displayPerson(p);
      if (geoWasOk && state.geoCtx) { setGeoBox("ok", "نقطة الموقع جاهزة", state.geoCtx); }
      if (document.activeElement !== $(active)) $("deliverAmount").value = amountVal || 1;
    } else { resetPersonPanel(); }
  }
}

function renderAll() {
  renderTopbar(); renderStats(); renderSyncPanel(); renderRecentCheckpoints();
  renderPeople(); renderCheckpoints(); renderDatalist(); renderDonations(); renderWorkspaceChrome(); renderDailyMeals();
  if (state.receiptId) renderReceiptSheet();
}

/* ------------------------------------------------------------------ */
/* Tabs + events                                                       */
/* ------------------------------------------------------------------ */
function switchTab(tab, force = false) {
  if (!force && state.workspace !== "home") { closeWorkspace(); }
  if (!$("receiptModal").hidden) closeReceipt();
  if (!$("orgModal").hidden) closeOrgModal();
  if (!$("teamModal").hidden) closeTeamModal();
  if (tab !== "donations" && state.donationFormOpen) closeDonationForm();
  state.tab = tab;
  $$(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === tab));
  $("homeView").hidden = tab !== "home"; $("peopleView").hidden = tab !== "people"; $("checkpointsView").hidden = tab !== "checkpoints"; $("donationsView").hidden = tab !== "donations"; $("mealsView").hidden = tab !== "meals";
  if (force) window.scrollTo(0, 0);
}

function bindEvents() {
  $("loginForm").addEventListener("submit", handleLogin);
  $("signupForm").addEventListener("submit", handleSignup);
  $("authSwitchBtn").addEventListener("click", () => {
    const next = state.authMode === "signup" ? "login" : "signup";
    setAuthMode(next);
    if (next === "signup") $("suName").focus(); else $("email").focus();
  });
  $("demoBtn").addEventListener("click", () => enterDemo(false));
  $("exitDemoBtn").addEventListener("click", exitDemo);
  $("logoutBtn").addEventListener("click", handleLogout);
  $("refreshBtn").addEventListener("click", async () => {
    const btn = $("refreshBtn"); btn.disabled = true; btn.querySelector("svg")?.classList.add("spin");
    try {
      if (state.demo) await flushOutbox(); else await syncAndRefresh();
      if (state.online) showToast(state.demo ? "تم تحديث البيانات التجريبية" : "تم تحديث البيانات والمزامنة");
    } finally { btn.disabled = false; btn.querySelector("svg")?.classList.remove("spin"); }
  });
  $("syncPill").addEventListener("click", async () => {
    if (state.workspace !== "home") await closeWorkspace();
    if (state.tab !== "home") switchTab("home");
    setTimeout(() => $("syncPanel")?.scrollIntoView({ behavior: "smooth", block: "center" }), 80);
  });
  $("syncPill").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("syncPill").click(); } });
  $("syncNowBtn").addEventListener("click", () => { if (state.demo) flushOutbox(); else syncAndRefresh(); });
  $$(".tab").forEach((b) => b.addEventListener("click", () => {
    if (state.workspace !== "home") closeWorkspace();
    switchTab(b.dataset.tab);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }));
  $$("[data-goto]").forEach((b) => b.addEventListener("click", () => { switchTab(b.dataset.goto); window.scrollTo({ top: 0, behavior: "smooth" }); }));

  $("openRegister").addEventListener("click", () => openWorkspace("register"));
  $("openDistribution").addEventListener("click", () => openWorkspace("distribute"));
  $("quickRegister").addEventListener("click", () => openWorkspace("register"));
  $("quickDistribute").addEventListener("click", () => openWorkspace("distribute"));
  $("quickTeam").addEventListener("click", openTeamModal);
  $("quickBackup").addEventListener("click", exportBackup);
  $("backHomeBtn").addEventListener("click", closeWorkspace);
  $("registerForm").addEventListener("submit", handleRegister);
  $("printQrBtn").addEventListener("click", printQrCard);
  $("newAfterRegisterBtn").addEventListener("click", () => {
    state.showQrPersonId = null; $("registerForm").classList.remove("hidden"); resetRegisterPanel(); renderQrCard(); $("personName").focus();
  });

  $("startBtn").addEventListener("click", startCamera);
  $("stopBtn").addEventListener("click", stopCamera);
  $("manualScanForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("manualScanInput");
    const value = input.value.trim();
    if (!value) { input.focus(); return; }
    input.value = "";
    state.lastScan = { value: "", at: 0 };
    handleScan(value);
  });
  $("deliverBtn").addEventListener("click", beginDelivery);
  $("retryGeoBtn").addEventListener("click", () => { if (state.currentPersonId) beginDelivery(); });
  $("skipGeoBtn").addEventListener("click", saveWithoutGeo);
  $("hidePersonBtn").addEventListener("click", () => {
    resetPersonPanel(); setMsg("scanMsg", "جاهز لمسح البطاقة التالية.");
    if (state.workspace === "distribute" && !state.scanning) startCamera();
  });

  // +/- steppers
  document.addEventListener("click", (e) => {
    const stepBtn = e.target.closest("[data-step]");
    if (stepBtn) {
      const input = $(stepBtn.dataset.target); if (!input) return;
      const step = Number(stepBtn.dataset.step), min = Number(input.min) || 1, max = Number(input.max) || 5000;
      const v = Math.min(max, Math.max(min, (Number(input.value) || 0) + step));
      input.value = v; input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const retry = e.target.closest("[data-retry]"); if (retry) { retryFailed(retry.dataset.retry); return; }
    const discard = e.target.closest("[data-discard]"); if (discard) { discardFailed(discard.dataset.discard); return; }
    const pf = e.target.closest("[data-people-filter]"); if (pf) { state.peopleFilter = pf.dataset.peopleFilter; renderPeople(); return; }
    const cf = e.target.closest("[data-cp-filter]"); if (cf) { state.cpFilter = cf.dataset.cpFilter; renderCheckpoints(); return; }
    const rc = e.target.closest("[data-receipt]"); if (rc) { openReceipt(rc.dataset.receipt); return; }
  });
  $("searchInput").addEventListener("input", renderPeople);
  $("deliverAmount").addEventListener("input", () => {
    const p = state.people.find((x) => x.id === state.currentPersonId); if (!p) return;
    const st = deliveryState(p); const v = Number($("deliverAmount").value);
    if (v > st.remaining) $("deliverAmount").value = st.remaining;
  });
  $("dailyMealsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const value = Number($("dailyMealsTotal").value);
    if (!Number.isInteger(value) || value < 0 || value > 100000) { setMsg("dailyMealsMsg", "أدخل عددًا صحيحًا من 0 إلى 100000.", "err"); return; }
    await saveMeta("dailyMealsTotal", value);
    renderDailyMeals();
    setMsg("dailyMealsMsg", "تم حفظ عدد الوجبات المتوفرة لهذا اليوم.", "ok");
  });
  $("exportCpBtn").addEventListener("click", exportCheckpointsCSV);

  // Donations + receipts
  $("newDonationBtn").addEventListener("click", openDonationForm);
  $("cancelDonationBtn").addEventListener("click", closeDonationForm);
  $("cancelDonationTop").addEventListener("click", closeDonationForm);
  $("donationForm").addEventListener("submit", handleSaveDonation);
  $("dnType").addEventListener("change", updateDonationFormHints);
  $("dnPhotoBtn").addEventListener("click", () => { $("dnPhoto").value = ""; $("dnPhoto").click(); });
  $("dnPhoto").addEventListener("change", () => { const f = $("dnPhoto").files?.[0]; if (f) handleDonationPhotoFile(f); });
  $("dnPhotoRemove").addEventListener("click", () => {
    state.dnPhoto = null; $("dnPhoto").value = "";
    $("dnPhotoPreview").hidden = true; $("dnPhotoImg").removeAttribute("src");
    $("dnPhotoHint").textContent = "صوّر المواد أو المنتوج المستلَم (تُضغط الصورة تلقائيًا).";
  });
  $("orgInfoBtn").addEventListener("click", openOrgModal);
  $("cancelOrgBtn").addEventListener("click", closeOrgModal);
  $("orgForm").addEventListener("submit", handleSaveOrg);
  $("printReceiptBtn").addEventListener("click", printReceipt);
  $("shareReceiptBtn").addEventListener("click", shareReceipt);
  $("teamRefreshBtn").addEventListener("click", () => { loadTeam(); });
  $("teamModal").addEventListener("click", (e) => {
    if (e.target.closest("[data-close-team]")) { closeTeamModal(); return; }
    const act = e.target.closest("[data-team-action]");
    if (act) handleTeamAction(act);
  });
  $("newDonationFromReceipt").addEventListener("click", () => { closeReceipt(); openDonationForm(); });
  $("receiptModal").addEventListener("click", (e) => { if (e.target.closest("[data-close-receipt]")) closeReceipt(); });
  $("orgModal").addEventListener("click", (e) => { if (e.target.closest("[data-close-org]")) closeOrgModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("receiptModal").hidden) closeReceipt();
    else if (!$("orgModal").hidden) closeOrgModal();
    else if (!$("teamModal").hidden) closeTeamModal();
  });

  window.addEventListener("online", async () => {
    state.online = true; renderTopbar();
    if (!state.staff) { showLogin(); return; }
    showToast("عاد الاتصال. جاري مزامنة العمليات المحفوظة…");
    if (state.demo) await flushOutbox(); else await syncAndRefresh();
  });
  window.addEventListener("offline", () => {
    state.online = false; state.serverReachable = false; renderTopbar(); renderSyncPanel();
    if (!state.staff) showLogin();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.staff && state.online && !state.syncing && state.workspace === "home") {
      if (state.demo) return;
      flushOutbox().then(() => loadRemoteData());
    }
  });
  window.addEventListener("beforeunload", () => { try { if (state.scanner && state.scanning) state.scanner.stop(); } catch (e) { /* ignore */ } });
  window.addEventListener("resize", () => { if (state.staff && state.tab === "people") renderPeople(); });
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function exportCheckpointsCSV() {
  if (!state.checkpoints.length) return;
  const rows = [["person_name", "quantity", "label", "lat", "lng", "accuracy_m", "recorded_at", "status", "source", "demo"]];
  state.checkpoints.forEach((c) => rows.push([c.person_name || "", c.quantity || 0, c.label || "", c.lat ?? "", c.lng ?? "", c.accuracy ?? "", c.recorded_at || "", c.status || "", c.source || "", c._demo ? "yes" : "no"]));
  const csv = "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a"); a.href = url; a.download = `iftar-checkpoints-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => console.warn("Service worker registration failed", err));
  });
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */
async function boot() {
  bindEvents();
  await openStorage();
  setupSupabase();
  registerServiceWorker();
  await loadLocal();
  state.demo = state.meta.demo === true;

  if (state.demo) {
    await loadLocal();
    await enterDemo(true);
    state.booted = true;
    return;
  }

  const params = new URLSearchParams(location.search);
  if (params.get("demo") === "1") await enterDemo(true);
  else {
    await initAuth();
    // Direct link for volunteers: ./?action=signup opens the sign-up form.
    if (!$("loginScreen").hidden && params.get("action") === "signup") setAuthMode("signup");
  }

  state.booted = true;
  clearInterval(state.timers.auto);
  state.timers.auto = setInterval(async () => {
    if (!state.staff || state.demo || !state.online || state.syncing) return;
    if (state.outbox.some((o) => o.status === "pending") && state.workspace === "home") await flushOutbox();
  }, 45000);
}

boot().catch((err) => {
  console.error("App failed to start", err);
  const login = $("loginScreen"); if (login) login.hidden = false;
  const app = $("appShell"); if (app) app.hidden = true;
  setLoginMsg("تعذّر تشغيل التطبيق: " + (err?.message || err) + ". أعد تحميل الصفحة.", "err");
});
