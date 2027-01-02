const DB_NAME = "MandobOfflineDB_Unified";
const DB_VERSION = 2;
const STORES = ["customers", "items", "invoices", "returns", "payments", "settings", "drafts"];
let db = null;
let useMemFallback = false;
const memStore = Object.fromEntries(STORES.map((s) => [s, new Map()]));

let currentDocType = "sale";
let editingDocId = null;
let currentLines = [];
let selectedCustomer = null;
let lastSavedRecord = null;
let printerDevice = null;

function getUnifiedSession() {
  try { return JSON.parse(localStorage.getItem("unified_session") || "null"); } catch (_) { return null; }
}

function logoutUnified() {
  localStorage.removeItem("unified_session");
  window.location.href = "../index.html";
}

function lsStoreKey(store) { return `mandob_idb_backup_${store}`; }
function readLSStore(store) {
  try {
    const arr = JSON.parse(localStorage.getItem(lsStoreKey(store)) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}
function writeLSStore(store, list) {
  try { localStorage.setItem(lsStoreKey(store), JSON.stringify(list)); } catch (_) {}
}

function openDB() {
  return new Promise((resolve) => {
    if (!("indexedDB" in window)) {
      useMemFallback = true;
      STORES.forEach((s) => readLSStore(s).forEach((v) => memStore[s].set(String(v.id), v)));
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        STORES.forEach((store) => {
          if (!d.objectStoreNames.contains(store)) d.createObjectStore(store, { keyPath: "id" });
        });
      };
      req.onsuccess = async () => {
        db = req.result;
        // استعادة أي بيانات احتياطية إذا كانت IndexedDB فارغة بعد إعادة تشغيل أو حظر
        for (const s of STORES) {
          const cur = await txGetAll(s);
          if (!cur.length) {
            const bak = readLSStore(s);
            for (const v of bak) {
              memStore[s].set(String(v.id), v);
              try { db.transaction(s, "readwrite").objectStore(s).put(v); } catch (_) {}
            }
          } else {
            writeLSStore(s, cur);
          }
        }
        resolve(db);
      };
      req.onerror = () => {
        useMemFallback = true;
        STORES.forEach((s) => readLSStore(s).forEach((v) => memStore[s].set(String(v.id), v)));
        resolve(null);
      };
      req.onblocked = () => {
        useMemFallback = true;
        STORES.forEach((s) => readLSStore(s).forEach((v) => memStore[s].set(String(v.id), v)));
        resolve(null);
      };
    } catch (_) {
      useMemFallback = true;
      resolve(null);
    }
  });
}

function txGetAll(store) {
  if (useMemFallback || !db) return Promise.resolve(Array.from(memStore[store].values()));
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, "readonly").objectStore(store).getAll();
      t.onsuccess = () => resolve(t.result || []);
      t.onerror = () => resolve(Array.from(memStore[store].values()));
    } catch (_) { resolve(Array.from(memStore[store].values())); }
  });
}

async function syncStoreBackup(store) {
  const list = await txGetAll(store);
  writeLSStore(store, list);
}

function txPut(store, v) {
  memStore[store].set(String(v.id), v);
  if (useMemFallback || !db) {
    writeLSStore(store, Array.from(memStore[store].values()));
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, "readwrite").objectStore(store).put(v);
      t.onsuccess = () => { syncStoreBackup(store); resolve(); };
      t.onerror = () => { writeLSStore(store, Array.from(memStore[store].values())); resolve(); };
    } catch (_) { writeLSStore(store, Array.from(memStore[store].values())); resolve(); }
  });
}

function txDelete(store, id) {
  memStore[store].delete(String(id));
  if (useMemFallback || !db) {
    writeLSStore(store, Array.from(memStore[store].values()));
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, "readwrite").objectStore(store).delete(id);
      t.onsuccess = () => { syncStoreBackup(store); resolve(); };
      t.onerror = () => { writeLSStore(store, Array.from(memStore[store].values())); resolve(); };
    } catch (_) { writeLSStore(store, Array.from(memStore[store].values())); resolve(); }
  });
}

function txClear(store) {
  if (!memStore[store]) memStore[store] = new Map();
  memStore[store].clear();
  writeLSStore(store, []);
  if (useMemFallback || !db) return Promise.resolve();
  if (!db.objectStoreNames || !db.objectStoreNames.contains(store)) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, "readwrite").objectStore(store).clear();
      t.onsuccess = () => resolve();
      t.onerror = () => resolve();
    } catch (_) { resolve(); }
  });
}

function todayFixed() {
  const now = new Date();
  const days = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  return `${days[now.getDay()]} - ${now.toISOString().slice(0, 10)}`;
}
function todayISO() { return new Date().toISOString().slice(0, 10); }

async function getActiveConfig() {
  const saved = (await txGetAll("settings")).find((s) => s.id === "config");
  const sess = getUnifiedSession();
  return {
    scriptUrl: saved?.scriptUrl || sess?.scriptUrl || "",
    secret: saved?.secret || sess?.secret || ""
  };
}

async function getCustomerLiveBalance(customerCode, excludeDocId = null) {
  const customers = await txGetAll("customers");
  const cust = customers.find((c) => String(c.code) === String(customerCode));
  if (!cust) return 0;
  let balance = Number(cust.prevBalance || 0);
  const [invoices, returns, payments] = await Promise.all([txGetAll("invoices"), txGetAll("returns"), txGetAll("payments")]);
  invoices.forEach((inv) => { if (inv.id !== excludeDocId && String(inv.customer?.code) === String(customerCode)) balance += Number(inv.net || 0) - (Number(inv.payCash || 0) + Number(inv.payBank || 0)); });
  returns.forEach((ret) => { if (ret.id !== excludeDocId && String(ret.customer?.code) === String(customerCode)) balance -= Number(ret.net || 0) - (Number(ret.payCash || 0) + Number(ret.payBank || 0)); });
  payments.forEach((pay) => { if (pay.id !== excludeDocId && String(pay.customer?.code) === String(customerCode)) balance -= (Number(pay.payCash || 0) + Number(pay.payBank || 0)); });
  return balance;
}

async function getItemLiveStock(itemCode, excludeDocId = null) {
  const items = await txGetAll("items");
  const item = items.find((i) => String(i.code) === String(itemCode));
  if (!item) return 0;
  let stock = Number(item.stock || 0);
  const [invoices, returns] = await Promise.all([txGetAll("invoices"), txGetAll("returns")]);
  invoices.forEach((inv) => { if (inv.id !== excludeDocId) (inv.lines || []).forEach((l) => { if (String(l.code) === String(itemCode)) stock -= Number(l.qty || 0); }); });
  returns.forEach((ret) => { if (ret.id !== excludeDocId) (ret.lines || []).forEach((l) => { if (String(l.code) === String(itemCode)) stock += Number(l.qty || 0); }); });
  return stock;
}

async function initApp() {
  const sess = getUnifiedSession();
  if (!sess) {
    alert("يرجى تسجيل الدخول برقم ID من الصفحة الرئيسية.");
    window.location.href = "../index.html";
    return;
  }
  if (sess.role !== "مندوب") {
    alert("هذا الحساب مخصص لـ (" + sess.role + ") وليس للمندوب.");
    window.location.href = "../index.html";
    return;
  }
  try { localStorage.setItem("unified_session_backup", JSON.stringify(sess)); } catch (_) {}
  const badge = document.getElementById("repUserBadge");
  if (badge) badge.textContent = `المندوب: ${sess.name} (${sess.id})`;

  await openDB();
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  updateNetStatus();
  window.addEventListener("online", updateNetStatus);
  window.addEventListener("offline", updateNetStatus);
  document.getElementById("homeDateLabel").textContent = todayFixed();
  document.getElementById("docFixedDate").textContent = todayFixed();

  const cfg = await getActiveConfig();
  document.getElementById("cfgScriptUrl").value = cfg.scriptUrl;
  document.getElementById("cfgSecret").value = cfg.secret;

  await refreshDatalists();
  await refreshSidebarAndCounters();
  await renderHomeCustomersCards();

  // إذا كانت قاعدة البيانات المحلية خالية من العملاء والإنترنت متصل، نسحب البيانات تلقائياً
  const curCusts = await txGetAll("customers");
  if (!curCusts.length && navigator.onLine && cfg.scriptUrl && cfg.secret) {
    try {
      await downloadMasterData();
      await renderHomeCustomersCards();
    } catch (_) {}
  }
}

function updateNetStatus() {
  const el = document.getElementById("netStatus");
  if (!el) return;
  el.textContent = navigator.onLine ? "متصل بالإنترنت" : "غير متصل";
  el.className = navigator.onLine ? "badge badge-online" : "badge badge-offline";
}

let printerCharacteristic = null;
let printerServer = null;

function setPrinterBadge(text, isOn = true) {
  const dot = document.getElementById("printerDot");
  const lbl = document.getElementById("printerLabel");
  if (dot) dot.className = isOn ? "dot dot-on" : "dot dot-off";
  if (lbl) lbl.textContent = text;
}

// اتصال بلوتوث مباشر بدون أي تطبيقات خارجية أو نوافذ prompt
async function pairPrinter() {
  if (!navigator.bluetooth) {
    alert("المتصفح لا يدعم Web Bluetooth. استخدم Chrome أو Edge عبر HTTPS أو localhost.");
    return;
  }
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    alert("الطباعة المباشرة عبر البلوتوث تتطلب فتح الصفحة عبر HTTPS أو localhost.");
    return;
  }

  try {
    printerDevice = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        "000018f0-0000-1000-8000-00805f9b34fb",
        "49535343-fe7d-4ae5-8fa9-9fafd205e455",
        "0000ff00-0000-1000-8000-00805f9b34fb",
        "e7810a71-73ae-499d-8c15-faa9aef0c3f2"
      ]
    });

    printerDevice.addEventListener("gattserverdisconnected", () => {
      printerCharacteristic = null;
      printerServer = null;
      setPrinterBadge("اقتران البرنتر", false);
    });

    printerServer = await printerDevice.gatt.connect();
    const services = await printerServer.getPrimaryServices();
    printerCharacteristic = null;

    for (const svc of services) {
      const chars = await svc.getCharacteristics();
      const writable = chars.find((c) => c.properties.writeWithoutResponse || c.properties.write);
      if (writable) {
        printerCharacteristic = writable;
        break;
      }
    }

    if (!printerCharacteristic) {
      throw new Error("لم يتم العثور على قناة إرسال (Write) في البرنتر");
    }

    localStorage.setItem("mandob_ble_printer_name", printerDevice.name || "Xprinter");
    setPrinterBadge(printerDevice.name || "برنتر متصل", true);
    alert("تم الاتصال بالبرنتر مباشرة بنجاح.");
  } catch (err) {
    setPrinterBadge("اقتران البرنتر", false);
    alert("تعذر الاتصال بالبرنتر: " + (err && err.message ? err.message : err));
  }
}

// تحويل Canvas/صورة الإيصال إلى أوامر ESC/POS Raster (GS v 0) لطباعة العربي والجدول مباشرة بدون تطبيقات
function canvasToEscPosRaster(canvas) {
  const targetWidth = 576; // 80mm thermal standard
  const scale = targetWidth / canvas.width;
  const targetHeight = Math.max(1, Math.round(canvas.height * scale));

  const work = document.createElement("canvas");
  work.width = targetWidth;
  work.height = targetHeight;
  const ctx = work.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(canvas, 0, 0, targetWidth, targetHeight);

  const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight).data;
  const widthBytes = Math.ceil(targetWidth / 8);
  const raster = new Uint8Array(targetHeight * widthBytes);

  for (let y = 0; y < targetHeight; y++) {
    for (let x = 0; x < targetWidth; x++) {
      const idx = (y * targetWidth + x) * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 175) {
        raster[y * widthBytes + (x >> 3)] |= (0x80 >> (x & 7));
      }
    }
  }

  const xL = widthBytes & 0xff;
  const xH = (widthBytes >> 8) & 0xff;
  const yL = targetHeight & 0xff;
  const yH = (targetHeight >> 8) & 0xff;

  const initCmd = new Uint8Array([0x1b, 0x40]); // ESC @
  const headerCmd = new Uint8Array([0x1d, 0x76, 0x30, 0x00, xL, xH, yL, yH]); // GS v 0
  const feedCutCmd = new Uint8Array([]);

  const out = new Uint8Array(initCmd.length + headerCmd.length + raster.length + feedCutCmd.length);
  out.set(initCmd, 0);
  out.set(headerCmd, initCmd.length);
  out.set(raster, initCmd.length + headerCmd.length);
  out.set(feedCutCmd, initCmd.length + headerCmd.length + raster.length);
  return out;
}

async function writeEscPosChunks(bytes) {
  if (!printerCharacteristic) throw new Error("البرنتر غير متصل");
  const chunkSize = 240;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.slice(i, i + chunkSize);
    if (printerCharacteristic.properties.writeWithoutResponse) {
      await printerCharacteristic.writeValueWithoutResponse(chunk);
    } else {
      await printerCharacteristic.writeValue(chunk);
    }
    await new Promise((r) => setTimeout(r, 8));
  }
}

function ensurePrintLoadingOverlay() {
  let el = document.getElementById("blePrintLoadingOverlay");
  if (!el) {
    el = document.createElement("div");
    el.id = "blePrintLoadingOverlay";
    el.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,0.72);z-index:99999;display:none;align-items:center;justify-content:center;padding:16px;";
    el.innerHTML = `<div style="background:#fff;color:#0f172a;padding:20px 24px;border-radius:14px;max-width:340px;width:100%;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,0.35);font-weight:800;">
      <div style="font-size:28px;margin-bottom:8px;">🖨️</div>
      <div id="blePrintLoadingText" style="font-size:15px;">جاري تجهيز الإيصال وإرساله للبرنتر...</div>
      <div style="margin-top:12px;height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
        <div style="height:100%;width:65%;background:#2563eb;border-radius:999px;"></div>
      </div>
    </div>`;
    document.body.appendChild(el);
  }
  return el;
}

function showPrintLoading(msg) {
  const el = ensurePrintLoadingOverlay();
  const txt = document.getElementById("blePrintLoadingText");
  if (txt) txt.textContent = msg || "جاري الإرسال للبرنتر...";
  el.style.display = "flex";
}

function hidePrintLoading() {
  const el = document.getElementById("blePrintLoadingOverlay");
  if (el) el.style.display = "none";
}

function trimCanvasVerticalWhitespace(canvas, threshold = 245) {
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;

  let top = 0;
  let bottom = height - 1;

  const rowHasInk = (y) => {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = rowStart + x * 4;
      if (data[i + 3] > 20 && (data[i] < threshold || data[i + 1] < threshold || data[i + 2] < threshold)) {
        return true;
      }
    }
    return false;
  };

  while (top < height && !rowHasInk(top)) top++;
  while (bottom > top && !rowHasInk(bottom)) bottom--;

  const pad = 2;
  const sy = Math.max(0, top - pad);
  const sh = Math.max(1, Math.min(height - sy, bottom - top + pad * 2));

  const trimmed = document.createElement("canvas");
  trimmed.width = width;
  trimmed.height = sh;
  trimmed.getContext("2d").drawImage(canvas, 0, sy, width, sh, 0, 0, width, sh);
  return trimmed;
}

async function printReceiptDirectBLE(rec) {
  showPrintLoading("جاري التحقق من اتصال البرنتر...");
  try {
    if (!printerCharacteristic || (printerDevice && printerDevice.gatt && !printerDevice.gatt.connected)) {
      await pairPrinter();
    }
    if (!printerCharacteristic) return false;

    if (typeof html2canvas !== "function") {
      throw new Error("مكتبة تحويل الإيصال غير متاحة");
    }

    showPrintLoading("جاري ضغط وتجهيز الفاتورة للطباعة...");
    const area = document.getElementById("printArea");
    area.innerHTML = buildReceiptHTML(rec);
    area.style.display = "block";
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "0";
    area.style.width = "384px";

    let canvas;
    try {
      const targetEl = area.firstElementChild;
      const exactH = Math.ceil(targetEl.getBoundingClientRect().height || targetEl.scrollHeight || 400);
      const rawCanvas = await html2canvas(targetEl, {
        scale: 1.5,
        height: exactH,
        windowHeight: exactH,
        backgroundColor: "#ffffff",
        useCORS: true
      });
      canvas = trimCanvasVerticalWhitespace(rawCanvas);
    } finally {
      area.style.display = "";
      area.style.position = "";
      area.style.left = "";
      area.style.top = "";
      area.style.width = "";
    }

    showPrintLoading("جاري الإرسال المباشر للبرنتر...");
    const escBytes = canvasToEscPosRaster(canvas);
    const tail = new Uint8Array([0x0a]);
    const combined = new Uint8Array(escBytes.length + tail.length);
    combined.set(escBytes, 0);
    combined.set(tail, escBytes.length);

    await writeEscPosChunks(combined);
    return true;
  } finally {
    hidePrintLoading();
  }
}

function sendToRawBT(text) {
  const b64 = btoa(unescape(encodeURIComponent(text)));
  window.location.href = "rawbt:base64," + b64;
}

async function sendToBLE(text) {
  if (!printerCharacteristic) throw new Error("لا يوجد اتصال BLE نشط");
  const enc = new TextEncoder();
  const initCmd = new Uint8Array([0x1b, 0x40, 0x1b, 0x74, 0x16]); // ESC @ + Arabic CP864 attempt
  const data = enc.encode(text);
  const cutCmd = new Uint8Array([0x0a, 0x0a, 0x0a]);
  const full = new Uint8Array(initCmd.length + data.length + cutCmd.length);
  full.set(initCmd, 0);
  full.set(data, initCmd.length);
  full.set(cutCmd, initCmd.length + data.length);
  const chunkSize = 180;
  for (let i = 0; i < full.length; i += chunkSize) {
    const chunk = full.slice(i, i + chunkSize);
    if (printerCharacteristic.properties.writeWithoutResponse) {
      await printerCharacteristic.writeValueWithoutResponse(chunk);
    } else {
      await printerCharacteristic.writeValue(chunk);
    }
  }
}

function resetDocForm() {
  editingDocId = null; currentLines = []; selectedCustomer = null; clearDocDraft();
  ["docCustomerSearch", "itemSearch"].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ""; });
  ["docCustomerInfo", "itemStockHint"].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ""; });
  document.getElementById("docPrevBalance").textContent = "0.00";
  document.getElementById("docExpectedBalance").textContent = "0.00";
  document.getElementById("itemQty").value = 1;
  document.getElementById("itemPrice").value = 0;
  document.getElementById("discCash").value = 0;
  document.getElementById("discPct").value = 0;
  renderDocLines(); recalcDoc();
}
function resetPaymentForm() {
  selectedCustomer = null;
  document.getElementById("payCustomerSearch").value = "";
  document.getElementById("payPrevBalance").value = "";
  document.getElementById("payCash").value = 0;
  document.getElementById("payBank").value = 0;
  document.getElementById("payNote").value = "";
  const rEl = document.getElementById("payBankReceiver"); if (rEl) rEl.value = "";
  const cEl = document.getElementById("payBankChannel"); if (cEl) cEl.value = "";
  toggleBankFields("pay");
  document.getElementById("payRemaining").textContent = "0.00";
}
function backToHomeAndReset() { resetDocForm(); resetPaymentForm(); showView("homeView"); }

function showView(viewId) {
  document.body.classList.toggle("not-home-view", viewId !== "homeView");
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  if (viewId === "salesView" || viewId === "returnView") {
    currentDocType = viewId === "returnView" ? "return" : "sale";
    resetDocForm();
    document.getElementById("docTitle").textContent = currentDocType === "return" ? "مرتجع عميل" : "شاشة المبيعات";
    document.getElementById("docView").classList.add("active");
    return;
  }
  if (viewId === "paymentView") resetPaymentForm();
  document.getElementById(viewId)?.classList.add("active");
  if (viewId === "homeView") renderHomeCustomersCards();
}

async function openStatementView() { showView("statementView"); await renderStatement(); }

async function buildSortedTransactions() {
  const [invoices, returns, payments] = await Promise.all([txGetAll("invoices"), txGetAll("returns"), txGetAll("payments")]);
  const rows = [
    ...invoices.map((r) => ({ ...r, kind: "فاتورة", ts: Number(String(r.id).split("_")[1] || 0) })),
    ...returns.map((r) => ({ ...r, kind: "مرتجع", ts: Number(String(r.id).split("_")[1] || 0) })),
    ...payments.map((r) => ({ ...r, kind: "سداد", ts: Number(String(r.id).split("_")[1] || 0) }))
  ];
  rows.sort((a, b) => {
    const cCmp = String(a.customer?.name || "").localeCompare(String(b.customer?.name || ""), "ar");
    if (cCmp !== 0) return cCmp;
    const dCmp = String(a.date || "").localeCompare(String(b.date || ""), "ar");
    if (dCmp !== 0) return dCmp;
    return a.ts - b.ts;
  });
  return rows;
}

async function renderStatement() {
  const mode = document.getElementById("stmtMode").value;
  const custInput = document.getElementById("stmtCustomerSearch").value;
  const cust = custInput ? await findCustomerByInput(custInput) : null;
  let rows = await buildSortedTransactions();
  if (mode === "by_customer") {
    if (!cust) {
      document.getElementById("statementBody").innerHTML = `<tr><td colspan="8">اختر عميلاً لعرض كشف الحساب</td></tr>`;
      const sfb = document.getElementById("stmtFinalBalance"); if (sfb) sfb.textContent = "0.00";
      return;
    }
    rows = rows.filter((r) => String(r.customer?.code) === String(cust.code));
  }

  const runningMap = new Map();
  const customers = await txGetAll("customers");
  customers.forEach((c) => runningMap.set(String(c.code), Number(c.prevBalance || 0)));

  const htmlRows = rows.map((r) => {
    const code = String(r.customer?.code || "");
    let bal = runningMap.get(code) ?? 0;
    const net = Number(r.net || 0);
    const paid = Number(r.payCash || 0) + Number(r.payBank || 0);
    if (r.type === "sale") bal += net - paid;
    else if (r.type === "return") bal -= net - paid;
    else bal -= paid;
    runningMap.set(code, bal);

    const linesSummary = (r.lines || []).length
      ? r.lines.map((l) => `${l.name} (${l.qty}×${Number(l.price).toFixed(2)})`).join(" | ")
      : (r.note || "تحصيل");

    return `<tr><td>${r.date || ""}</td><td>${r.customer?.name || ""}</td><td>${r.kind}</td><td>${linesSummary}</td><td>${net.toFixed(2)}</td><td>${Number(r.payCash || 0).toFixed(2)}</td><td>${Number(r.payBank || 0).toFixed(2)}</td><td><strong>${bal.toFixed(2)}</strong></td></tr>`;
  });

  document.getElementById("statementBody").innerHTML = htmlRows.join("") || `<tr><td colspan="8">لا توجد معاملات مسجلة</td></tr>`;
  const finalBal = mode === "by_customer" && cust
    ? (runningMap.get(String(cust.code)) ?? 0)
    : Array.from(runningMap.values()).reduce((s, v) => s + v, 0);
  const sfb = document.getElementById("stmtFinalBalance"); if (sfb) sfb.textContent = finalBal.toFixed(2);
}

async function exportStatementExcelCSV() {
  const rows = await buildSortedTransactions();
  if (!rows.length) return alert("لا توجد بيانات لتصديرها");
  const header = ["Date", "CustomerCode", "CustomerName", "DocType", "DocID", "ItemCode", "ItemName", "Qty", "Price", "LineTotal", "DocNet", "Cash", "Bank", "Note"];
  const csv = ["\uFEFF" + header.join(",")];
  rows.forEach((r) => {
    const c = r.customer || {};
    if (Array.isArray(r.lines) && r.lines.length) {
      r.lines.forEach((l) => csv.push([r.date, c.code, c.name, r.kind, r.id, l.code, l.name, l.qty, l.price, l.total, r.net || 0, r.payCash || 0, r.payBank || 0, r.note || ""].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")));
    } else {
      csv.push([r.date, c.code, c.name, r.kind, r.id, "", "", "", "", "", r.net || 0, r.payCash || 0, r.payBank || 0, r.note || ""].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","));
    }
  });
  const blob = new Blob([csv.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `statement_details_${todayISO()}.csv`;
  a.click();
}

async function refreshDatalists() {
  const [customers, items] = await Promise.all([txGetAll("customers"), txGetAll("items")]);
  cachedCustomersDD = customers;
  cachedItemsDD = items;
}
async function findCustomerByInput(val) {
  const customers = await txGetAll("customers");
  const q = (val || "").trim().toLowerCase();
  return customers.find((c) => `${c.code} - ${c.name}`.toLowerCase() === q || String(c.code).toLowerCase() === q || c.name.toLowerCase() === q) || null;
}
async function findItemByInput(val) {
  const items = await txGetAll("items");
  const q = (val || "").trim().toLowerCase();
  return items.find((i) => `${i.code} - ${i.name}`.toLowerCase() === q || String(i.code).toLowerCase() === q || i.name.toLowerCase() === q) || null;
}
async function onDocCustomerSelect() {
  const c = await findCustomerByInput(document.getElementById("docCustomerSearch").value);
  if (!c) { alert("يجب اختيار عميل موجود في الداتا فقط"); selectedCustomer = null; return; }
  selectedCustomer = c;
  document.getElementById("docPrevBalance").textContent = (await getCustomerLiveBalance(c.code, editingDocId)).toFixed(2);
  document.getElementById("docCustomerInfo").textContent = `📞 ${c.phone || "-"} | 📍 ${c.address || "-"}`;
  recalcDoc();
  if (document.getElementById("itemSearch")?.value) await onItemSearchPreview();
}
async function onItemSearchPreview() {
  const item = await findItemByInput(document.getElementById("itemSearch").value);
  const hint = document.getElementById("itemStockHint");
  const lastHint = document.getElementById("customerLastItemHint");
  if (!item) {
    hint.textContent = "";
    if (lastHint) { lastHint.textContent = ""; lastHint.classList.add("hidden"); }
    return;
  }
  hint.textContent = `المتاح بالمخزن حالياً: ${await getItemLiveStock(item.code, editingDocId)} قطعة`;

  // تعبئة السعر الافتراضي للصنف إن وُجد وكان السعر الحالي 0
  const priceInp = document.getElementById("itemPrice");
  if (priceInp) {
    priceInp.value = Number(item.price || 0);
  }

  // إظهار آخر مرة أخذ فيها هذا العميل نفس الصنف (السعر + التاريخ + رقم الفاتورة)
  if (lastHint) {
    const cust = selectedCustomer || await findCustomerByInput(document.getElementById("docCustomerSearch")?.value || "");
    const lastRec = await getCustomerLastItemPurchase(cust?.code, cust?.name, item.code, item.name, editingDocId);
    if (lastRec) {
      lastHint.innerHTML = `📌 آخر مرة أخذها العميل: بسعر <strong>${Number(lastRec.price).toFixed(2)}</strong> (كمية ${lastRec.qty}) — بتاريخ <strong>${lastRec.dateLabel}</strong> — فاتورة رقم <strong>${lastRec.docId}</strong>`;
      lastHint.classList.remove("hidden");
      if (priceInp && Number(priceInp.value || 0) === 0) {
        priceInp.value = Number(lastRec.price);
      }
    } else {
      lastHint.innerHTML = `ℹ️ لم يسبق لهذا العميل أخذ هذا الصنف في السجل المسجل.`;
      lastHint.classList.remove("hidden");
    }
  }
}
async function addOrUpdateLineItem() {
  const item = await findItemByInput(document.getElementById("itemSearch").value);
  if (!item) return alert("يجب اختيار صنف موجود في الداتا فقط");
  const qty = Number(document.getElementById("itemQty").value || 0);
  const price = Number(document.getElementById("itemPrice").value || 0);
  if (qty <= 0) return alert("أدخل كمية صحيحة");
  const idx = currentLines.findIndex((l) => l.code === item.code);
  const line = { code: item.code, name: item.name, qty, price, total: qty * price };
  if (idx >= 0) currentLines[idx] = line; else currentLines.push(line);
  document.getElementById("itemSearch").value = ""; document.getElementById("itemStockHint").textContent = ""; const lh = document.getElementById("customerLastItemHint"); if (lh) { lh.textContent = ""; lh.classList.add("hidden"); }
  document.getElementById("itemQty").value = 1; document.getElementById("itemPrice").value = 0;
  renderDocLines(); recalcDoc();
}
function renderDocLines() {
  document.getElementById("docLinesBody").innerHTML = currentLines.map((l, idx) => `
    <tr>
      <td>${l.code}</td>
      <td>${l.name}</td>
      <td><input type="number" min="0" step="1" class="inline-cell-input" value="${Number(l.qty || 0)}" oninput="updateLineCell(${idx}, 'qty', this.value, this.closest('tr'))" /></td>
      <td><input type="number" min="0" step="0.01" class="inline-cell-input" value="${Number(l.price || 0)}" oninput="updateLineCell(${idx}, 'price', this.value, this.closest('tr'))" /></td>
      <td><strong class="line-total-cell">${Number(l.total || 0).toFixed(2)}</strong></td>
      <td>
        <button type="button" class="btn btn-sm btn-danger" onclick="deleteLine(${idx})">حذف</button>
      </td>
    </tr>
  `).join("");
}

function updateLineCell(idx, field, val, trEl) {
  const l = currentLines[idx];
  if (!l) return;
  const num = Math.max(0, Number(val || 0));
  if (field === "qty") l.qty = num;
  if (field === "price") l.price = num;
  l.total = Number(l.qty || 0) * Number(l.price || 0);
  if (trEl) {
    const totalCell = trEl.querySelector(".line-total-cell");
    if (totalCell) totalCell.textContent = l.total.toFixed(2);
  }
  recalcDoc();
}

function deleteLine(idx) { currentLines.splice(idx, 1); renderDocLines(); recalcDoc(); saveDocDraft(); }
function calcDocTotals() {
  const sub = currentLines.reduce((s, l) => s + l.total, 0);
  const discCash = Number(document.getElementById("discCash").value || 0);
  const discPct = Number(document.getElementById("discPct").value || 0);
  const afterCash = Math.max(0, sub - discCash);
  const net = Math.max(0, afterCash - (afterCash * discPct) / 100);
  return { sub, discCash, discPct, discValue: sub - net, net };
}

const DOC_DRAFT_ID = "active_doc_draft";

async function saveDocDraft() {
  try {
    const mode = document.getElementById("docMode")?.value || "sale";
    const custText = document.getElementById("docCustomerSearch")?.value || "";
    const discCash = document.getElementById("discCash")?.value || 0;
    const discPct = document.getElementById("discPct")?.value || 0;
    const note = document.getElementById("docNote")?.value || "";
    const activeView = document.querySelector(".view.active")?.id || "";
    const payload = {
      id: DOC_DRAFT_ID,
      editingDocId,
      docMode: mode,
      selectedCustomer,
      custText,
      currentLines,
      discCash,
      discPct,
      note,
      activeView,
      savedAt: Date.now()
    };
    await txPut("drafts", payload);
  } catch (_) {}
}

async function clearDocDraft() {
  try {
    if (memStore.drafts) memStore.drafts.delete(DOC_DRAFT_ID);
    if (!useMemFallback && db && db.objectStoreNames.contains("drafts")) {
      await new Promise((resolve) => {
        try {
          const req = db.transaction("drafts", "readwrite").objectStore("drafts").delete(DOC_DRAFT_ID);
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
    }
  } catch (_) {}
}

async function restoreDocDraftIfAny() {
  try {
    const drafts = await txGetAll("drafts");
    const d = drafts.find((x) => x.id === DOC_DRAFT_ID);
    if (!d || ((!Array.isArray(d.currentLines) || !d.currentLines.length) && !d.selectedCustomer && !d.note)) return false;
    editingDocId = d.editingDocId || null;
    const modeEl = document.getElementById("docMode");
    if (modeEl && d.docMode) modeEl.value = d.docMode;
    selectedCustomer = d.selectedCustomer || null;
    const custInp = document.getElementById("docCustomerSearch");
    if (custInp) custInp.value = d.custText || (selectedCustomer ? `${selectedCustomer.code} - ${selectedCustomer.name}` : "");
    currentLines = Array.isArray(d.currentLines) ? d.currentLines : [];
    const dc = document.getElementById("discCash"); if (dc) dc.value = d.discCash ?? 0;
    const dp = document.getElementById("discPct"); if (dp) dp.value = d.discPct ?? 0;
    const nt = document.getElementById("docNote"); if (nt) nt.value = d.note || "";
    renderDocLines();
    await recalcDoc();
    if (d.activeView === "docView") {
      showView("docView");
    }
    return true;
  } catch (_) {
    return false;
  }
}

function recalcDoc() {
  const { sub, discValue, net } = calcDocTotals();
  document.getElementById("subTotalLbl").textContent = sub.toFixed(2);
  document.getElementById("discValueLbl").textContent = discValue.toFixed(2);
  document.getElementById("netTotalLbl").textContent = net.toFixed(2);
  const prev = Number(document.getElementById("docPrevBalance").textContent || 0);
  document.getElementById("docExpectedBalance").textContent = (currentDocType === "return" ? prev - net : prev + net).toFixed(2);
}
async function openSaveDocModal() {
  if (!selectedCustomer) return alert("اختر عميلاً أولاً");
  if (!currentLines.length) return alert("أضف صنفاً واحداً على الأقل");
  const livePrev = await getCustomerLiveBalance(selectedCustomer.code, editingDocId);
  const { net } = calcDocTotals();
  const grandDue = currentDocType === "return" ? livePrev - net : livePrev + net;
  document.getElementById("modalPrevBal").textContent = livePrev.toFixed(2);
  document.getElementById("modalNetTotal").textContent = net.toFixed(2);
  document.getElementById("modalGrandDue").textContent = grandDue.toFixed(2);
  document.getElementById("docPayCash").value = 0; document.getElementById("docPayBank").value = 0;
  recalcModalDue();
  document.getElementById("saveDocModal").classList.remove("hidden");
}
function recalcModalDue() {
  const grandDue = Number(document.getElementById("modalGrandDue").textContent || 0);
  const paid = Number(document.getElementById("docPayCash").value || 0) + Number(document.getElementById("docPayBank").value || 0);
  document.getElementById("modalAfterPayRem").textContent = (currentDocType === "return" ? grandDue + paid : grandDue - paid).toFixed(2);
}
async function confirmSaveDoc(triggerBtn) {
  const btn = triggerBtn || document.getElementById("btnConfirmSaveDoc");
  if (btn && btn.dataset.saving === "1") return;
  if (btn) {
    btn.dataset.saving = "1";
    setExportBtnBusy(btn, true, "جاري الحفظ النهائي...");
  }
  if (typeof showPrintLoading === "function") {
    showPrintLoading("جاري تأكيد وحفظ الفاتورة نهائياً...");
  }
  await new Promise((r) => setTimeout(r, 30));
  try {

  const sess = getUnifiedSession();
  const totals = calcDocTotals();
  const payCash = Number(document.getElementById("docPayCash").value || 0);
  const payBank = Number(document.getElementById("docPayBank").value || 0);
  const bankInfo = validateAndCollectBankInfo(payBank, "docPayBankReceiver", "docPayBankChannel");
  if (payBank > 0 && !bankInfo) return;
  const livePrev = await getCustomerLiveBalance(selectedCustomer.code, editingDocId);
  const remainingAfter = currentDocType === "return" ? livePrev - totals.net + payCash + payBank : livePrev + totals.net - payCash - payBank;
  const record = { id: editingDocId || `${currentDocType}_${Date.now()}`, type: currentDocType, date: todayFixed(), isoDate: todayISO(), repId: sess?.id || "", repName: sess?.name || "", customer: selectedCustomer, lines: [...currentLines], ...totals, payCash, payBank, bankReceiver: bankInfo?.receiver || "", bankChannel: bankInfo?.channel || "", prevBalance: livePrev, remainingAfter };
  await txPut(currentDocType === "return" ? "returns" : "invoices", record);
  lastSavedRecord = record;
  try { await saveLastInvoicePreviewToIDB(record); } catch (_) {}
  resetDocForm(); closeModal("saveDocModal"); await refreshSidebarAndCounters();
  renderInvoicePreviewBox(record); document.getElementById("exportModal").classList.remove("hidden");

  } finally {
    if (typeof hidePrintLoading === "function") hidePrintLoading();
    if (btn) {
      btn.dataset.saving = "0";
      setExportBtnBusy(btn, false);
    }
  }
}
function finishAndClearExport() { closeModal("exportModal"); resetDocForm(); resetPaymentForm(); }
async function refreshSidebarAndCounters() {
  const [invs, rets, pays] = await Promise.all([txGetAll("invoices"), txGetAll("returns"), txGetAll("payments")]);
  document.getElementById("invCount").textContent = invs.length;
  if (typeof renderHomeCustomersCards === "function") renderHomeCustomersCards();
  document.getElementById("payCount").textContent = pays.length;
  const retEl = document.getElementById("retCount"); if (retEl) retEl.textContent = rets.length;

  const combined = [
    ...invs.map((r) => ({ ...r, store: "invoices", label: "فاتورة", amountText: `صافي: ${Number(r.net || 0).toFixed(2)}` })),
    ...rets.map((r) => ({ ...r, store: "returns", label: "مرتجع", amountText: `مرتجع: ${Number(r.net || 0).toFixed(2)}` })),
    ...pays.map((r) => ({ ...r, store: "payments", label: "سداد", amountText: `سداد: ${(Number(r.payCash || 0) + Number(r.payBank || 0)).toFixed(2)}` }))
  ].sort((a, b) => {
    const ta = Number(String(a.id).split("_")[1] || 0);
    const tb = Number(String(b.id).split("_")[1] || 0);
    return tb - ta;
  });

  document.getElementById("invoiceCustomersList").innerHTML = combined.map((rec) => `
    <li class="inv-item">
      <div class="inv-name" onclick="handleDocClick('${rec.store}','${rec.id}')">
        ${rec.customer?.name || "-"} <span style="font-size:11px;color:#2563eb;">[${rec.label}]</span>
        <span class="inv-badge">${rec.amountText}</span>
      </div>
      <button type="button" class="btn btn-sm btn-dark" onclick="openExportForRecord('${rec.store}','${rec.id}')">طباعة</button>
    </li>
  `).join("") || `<li class="inv-item"><div class="inv-badge">لا توجد حركات مسجلة اليوم</div></li>`;
}

async function handleDocClick(store, id) {
  const rec = (await txGetAll(store)).find((x) => x.id === id);
  if (!rec) return;

  if (store === "payments") {
    if (confirm("هل تريد التعديل على فاتورة السداد؟")) {
      showView("paymentView");
      selectedCustomer = rec.customer;
      document.getElementById("payCustomerSearch").value = `${rec.customer?.code || ""} - ${rec.customer?.name || ""}`;
      document.getElementById("payPrevBalance").value = (await getCustomerLiveBalance(rec.customer?.code, rec.id)).toFixed(2);
      document.getElementById("payCash").value = rec.payCash || 0;
      document.getElementById("payBank").value = rec.payBank || 0;
      document.getElementById("payNote").value = rec.note || "";
      recalcPayment();
      // نحذف القديمة عند الحفظ الجديد أو نسمح بحذفها مباشرة
      if (confirm("ملاحظة: سيتم استبدال السداد القديم عند الضغط على «حفظ السداد». هل تريد حذف القديم الآن؟")) {
        await txDelete("payments", id);
        await refreshSidebarAndCounters();
      }
    } else if (confirm("هل تريد حذف فاتورة السداد؟")) {
      await txDelete("payments", id);
      await refreshSidebarAndCounters();
    }
    return;
  }

  // invoices أو returns
  if (confirm("هل تريد التعديل على المستند؟")) {
    showView(store === "returns" ? "returnView" : "salesView");
    editingDocId = rec.id;
    currentDocType = store === "returns" ? "return" : "sale";
    selectedCustomer = rec.customer;
    currentLines = [...(rec.lines || [])];
    document.getElementById("docCustomerSearch").value = `${rec.customer?.code || ""} - ${rec.customer?.name || ""}`;
    document.getElementById("docPrevBalance").textContent = (await getCustomerLiveBalance(rec.customer?.code, rec.id)).toFixed(2);
    document.getElementById("discCash").value = rec.discCash || 0;
    document.getElementById("discPct").value = rec.discPct || 0;
    renderDocLines();
    recalcDoc();
  } else if (confirm("هل تريد حذف المستند؟")) {
    await txDelete(store, id);
    await refreshSidebarAndCounters();
  }
}
async function handleInvoiceClick(id) {
  const inv = (await txGetAll("invoices")).find((x) => x.id === id);
  if (!inv) return;
  if (confirm("هل تريد التعديل على الفاتورة؟")) {
    showView("salesView"); editingDocId = inv.id; currentDocType = "sale"; selectedCustomer = inv.customer; currentLines = [...inv.lines];
    document.getElementById("docCustomerSearch").value = `${inv.customer.code} - ${inv.customer.name}`;
    document.getElementById("docPrevBalance").textContent = (await getCustomerLiveBalance(inv.customer.code, inv.id)).toFixed(2);
    document.getElementById("discCash").value = inv.discCash || 0; document.getElementById("discPct").value = inv.discPct || 0;
    renderDocLines(); recalcDoc();
  } else if (confirm("هل تريد حذف الفاتورة؟")) {
    await txDelete("invoices", id); await refreshSidebarAndCounters();
  }
}
async function openExportForRecord(store, id) {
  lastSavedRecord = (await txGetAll(store)).find((x) => x.id === id) || null;
  if (lastSavedRecord) document.getElementById("exportModal").classList.remove("hidden");
}
async function onPayCustomerSelect() {
  const c = await findCustomerByInput(document.getElementById("payCustomerSearch").value);
  if (!c) return alert("اختر عميلاً موجوداً في الداتا");
  selectedCustomer = c;
  document.getElementById("payPrevBalance").value = (await getCustomerLiveBalance(c.code)).toFixed(2);
  recalcPayment();
}
function recalcPayment() {
  const prev = Number(document.getElementById("payPrevBalance").value || 0);
  const paid = Number(document.getElementById("payCash").value || 0) + Number(document.getElementById("payBank").value || 0);
  document.getElementById("payRemaining").textContent = (prev - paid).toFixed(2);
}
async function savePayment() {
  if (!selectedCustomer) return alert("اختر عميلاً");
  const sess = getUnifiedSession();
  const prev = await getCustomerLiveBalance(selectedCustomer.code);
  const cash = Number(document.getElementById("payCash").value || 0);
  const bank = Number(document.getElementById("payBank").value || 0);
  if (cash + bank <= 0) return alert("أدخل قيمة السداد النقدي أو البنكي");
  const bankInfo = validateAndCollectBankInfo(bank, "payBankReceiver", "payBankChannel");
  if (bank > 0 && !bankInfo) return;
  const baseNote = document.getElementById("payNote").value || "";
  const mergedNote = bankInfo ? (baseNote ? `${baseNote} | ${bankInfo.summary}` : bankInfo.summary) : baseNote;
  const rec = { id: `pay_${Date.now()}`, type: "payment", date: todayFixed(), isoDate: todayISO(), repId: sess?.id || "", repName: sess?.name || "", customer: selectedCustomer, prevBalance: prev, payCash: cash, payBank: bank, bankReceiver: bankInfo?.receiver || "", bankChannel: bankInfo?.channel || "", remaining: prev - (cash + bank), note: mergedNote };
  await txPut("payments", rec); lastSavedRecord = rec;
  resetPaymentForm(); await refreshSidebarAndCounters();
  document.getElementById("exportModal").classList.remove("hidden");
}
async function openCashBankModal() {
  const [invs, pays, rets] = await Promise.all([txGetAll("invoices"), txGetAll("payments"), txGetAll("returns")]);
  const cash = [...invs, ...pays].reduce((s, r) => s + Number(r.payCash || 0), 0) - rets.reduce((s, r) => s + Number(r.payCash || 0), 0);
  const bank = [...invs, ...pays].reduce((s, r) => s + Number(r.payBank || 0), 0) - rets.reduce((s, r) => s + Number(r.payBank || 0), 0);
  document.getElementById("totalCashLbl").textContent = cash.toFixed(2);
  document.getElementById("totalBankLbl").textContent = bank.toFixed(2);
  document.getElementById("totalBothLbl").textContent = (cash + bank).toFixed(2);
  document.getElementById("cashBankModal").classList.remove("hidden");
}
async function saveSettings(e) {
  e.preventDefault();
  await txPut("settings", { id: "config", scriptUrl: document.getElementById("cfgScriptUrl").value.trim(), secret: document.getElementById("cfgSecret").value });
  alert("تم حفظ الإعدادات"); showView("homeView");
}

async function resetAppAndReload(afterMsg = "") {
  try {
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch (_) {}
  try {
    sessionStorage.setItem("mandob_post_reset_msg", afterMsg || "تم تحديث البيانات وإعادة تشغيل البرنامج بنجاح");
  } catch (_) {}
  const url = new URL(location.href);
  url.searchParams.set("_r", String(Date.now()));
  location.replace(url.toString());
}

window.addEventListener("DOMContentLoaded", () => {
  setTimeout(() => { restoreLastInvoicePreviewOnLoad(); }, 400);
  try {
    const msg = sessionStorage.getItem("mandob_post_reset_msg");
    if (msg) {
      sessionStorage.removeItem("mandob_post_reset_msg");
      setTimeout(() => alert(msg), 250);
    }
  } catch (_) {}
});

async function downloadMasterData() {
  const cfg = await getActiveConfig();
  if (!cfg.scriptUrl) return alert("اضبط رابط السكربت أولاً");
  try {
    const sep = cfg.scriptUrl.includes("?") ? "&" : "?";
    const [cRes, iRes] = await Promise.all([
      fetch(`${cfg.scriptUrl}${sep}action=customers&secret=${encodeURIComponent(cfg.secret)}`).then((r) => r.json()),
      fetch(`${cfg.scriptUrl}${sep}action=items&secret=${encodeURIComponent(cfg.secret)}`).then((r) => r.json())
    ]);
    await Promise.all(["customers","items","invoices","returns","payments","item_history","drafts"].map((s) => txClear(s))); clearDocDraft();
    for (const r of (cRes.rows || [])) await txPut("customers", { id: String(r[0]), code: String(r[0]), name: String(r[1] || ""), prevBalance: Number(r[2] || 0), phone: String(r[3] || ""), address: String(r[4] || "") });
    for (const r of (iRes.rows || [])) await txPut("items", { id: String(r[0]), code: String(r[0]), name: String(r[1] || ""), price: Number(r[2] || 0), stock: Number(r[3] || 0) });
    await syncItemHistoryFromCloud(false);
    if (cfg.scriptUrl) await txPut("settings", { id: "config", scriptUrl: cfg.scriptUrl, secret: cfg.secret || "" });
    await resetAppAndReload("تم حذف القديم وتحديث البيانات وإعادة تشغيل البرنامج بنجاح");
  } catch (_) { alert("تعذر التحميل، تأكد من الاتصال والرابط وكلمة السر"); }
}
async function uploadAndArchiveData() {
  const cfg = await getActiveConfig();
  const sess = getUnifiedSession();
  if (!cfg.scriptUrl) return alert("اضبط رابط الأرشفة أولاً");
  const [invoices, returns, payments] = await Promise.all([txGetAll("invoices"), txGetAll("returns"), txGetAll("payments")]);
  if (!invoices.length && !returns.length && !payments.length) return alert("لا توجد معاملات محلية لرفعها");
  try {
    const res = await fetch(cfg.scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "mandob_sync", secret: cfg.secret, date: todayISO(), dateLabel: todayFixed(),
        repId: sess?.id || "", repName: sess?.name || "", invoices, returns, payments
      })
    });
    const data = await res.json();
    if (!data.ok) return alert("فشل الرفع: " + (data.error || "تحقق من كلمة السر"));
    for (const s of ["invoices", "returns", "payments"]) await txClear(s);
    resetDocForm(); resetPaymentForm(); await refreshSidebarAndCounters();
    alert(`تم الرفع والأرشفة في: ${data.folderName} (${data.loggedCount} حركة) وربطها بجرد المخزن`);
  } catch (_) { alert("تعذر تأكيد الرفع من السيرفر؛ لم يتم مسح البيانات المحلية حفاظاً عليها."); }
}
function openResetModal() {
  if (confirm("تحذير: سيتم مسح جميع بيانات المندوب المحلية. متابعة؟")) {
    Promise.all(STORES.map(txClear)).then(() => location.reload());
  }
}

const STORE_URL = "https://ammarmospahh-pixel.github.io/my-store/";

// مولّد QR حقيقي (Version 3-L / Mode Byte) بدون إنترنت + رسم SVG/Canvas مضمون
const QR_ENCODE_HELPER = (() => {
  // GF(256) arithmetic for Reed-Solomon ECC (primitive polynomial 0x11d)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeECC(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const ecc = new Array(ecLen).fill(0);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ ecc[0];
      ecc.shift();
      ecc.push(0);
      for (let j = 0; j < ecLen; j++) {
        ecc[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return ecc;
  }

  // Select smallest QR version (1..10, ECC Level L) that fits byte length
  const SPECS = [
    null,
    { size: 21, total: 26, ec: 7,  cap: 17 },
    { size: 25, total: 44, ec: 10, cap: 32 },
    { size: 29, total: 70, ec: 15, cap: 53 },
    { size: 33, total: 100, ec: 20, cap: 78 },
    { size: 37, total: 134, ec: 26, cap: 106 },
    { size: 41, total: 172, ec: 18, cap: 134, blocks: 2 },
    { size: 45, total: 196, ec: 22, cap: 154, blocks: 2 },
    { size: 49, total: 242, ec: 24, cap: 192, blocks: 2 },
    { size: 53, total: 292, ec: 30, cap: 230, blocks: 2 },
    { size: 57, total: 346, ec: 18, cap: 271, blocks: 4 }
  ];

  const ALIGN = {
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50]
  };

  function buildMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text || "")));
    let ver = 1;
    while (ver < SPECS.length && bytes.length > SPECS[ver].cap) ver++;
    if (ver >= SPECS.length) ver = SPECS.length - 1;
    const spec = SPECS[ver];
    const n = spec.size;
    const blocks = spec.blocks || 1;
    const dataTotal = spec.total - spec.ec * blocks;

    // Bit stream: 0100 (byte mode) + 8-bit count + bytes + terminator + pad
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(Math.min(bytes.length, spec.cap), 8);
    for (let i = 0; i < Math.min(bytes.length, spec.cap); i++) pushBits(bytes[i], 8);
    const maxBits = dataTotal * 8;
    pushBits(0, Math.min(4, maxBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      codewords.push(b);
    }
    const pads = [0xec, 0x11];
    let pi = 0;
    while (codewords.length < dataTotal) {
      codewords.push(pads[pi++ % 2]);
    }

    // Split into blocks & compute ECC
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;
    for (let b = 0; b < blocks; b++) {
      const remBlocks = blocks - b;
      const bLen = Math.floor((dataTotal - offset) / remBlocks);
      const chunk = codewords.slice(offset, offset + bLen);
      offset += bLen;
      dataBlocks.push(chunk);
      eccBlocks.push(rsComputeECC(chunk, spec.ec));
    }

    const finalCW = [];
    const maxDataLen = Math.max(...dataBlocks.map((d) => d.length));
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < blocks; b++) {
        if (i < dataBlocks[b].length) finalCW.push(dataBlocks[b][i]);
      }
    }
    for (let i = 0; i < spec.ec; i++) {
      for (let b = 0; b < blocks; b++) {
        finalCW.push(eccBlocks[b][i]);
      }
    }

    const finalBits = [];
    for (const cw of finalCW) {
      for (let i = 7; i >= 0; i--) finalBits.push((cw >> i) & 1);
    }

    const grid = Array.from({ length: n }, () => Array(n).fill(false));
    const reserved = Array.from({ length: n }, () => Array(n).fill(false));

    const placeFinder = (r0, c0) => {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = r0 + r, cc = c0 + c;
          if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
          reserved[rr][cc] = true;
          const inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const border = r === 0 || r === 6 || c === 0 || c === 6;
          const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          grid[rr][cc] = inBox && (border || center);
        }
      }
    };
    placeFinder(0, 0);
    placeFinder(0, n - 7);
    placeFinder(n - 7, 0);

    // Alignment patterns
    if (ALIGN[ver]) {
      const coords = ALIGN[ver];
      for (const r0 of coords) {
        for (const c0 of coords) {
          if ((r0 < 9 && c0 < 9) || (r0 < 9 && c0 > n - 10) || (r0 > n - 10 && c0 < 9)) continue;
          for (let r = -2; r <= 2; r++) {
            for (let c = -2; c <= 2; c++) {
              const rr = r0 + r, cc = c0 + c;
              reserved[rr][cc] = true;
              grid[rr][cc] = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
            }
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
      const val = i % 2 === 0;
      grid[6][i] = val; reserved[6][i] = true;
      grid[i][6] = val; reserved[i][6] = true;
    }

    // Dark module
    grid[n - 8][8] = true;
    reserved[n - 8][8] = true;

    // Reserve format info areas
    for (let i = 0; i < 9; i++) {
      if (i < n) { reserved[8][i] = true; reserved[i][8] = true; }
    }
    for (let i = 0; i < 8; i++) {
      reserved[8][n - 1 - i] = true;
      reserved[n - 1 - i][8] = true;
    }

    // Place data bits (mask 0: (r + c) % 2 === 0)
    let bitIdx = 0;
    let dir = -1;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col = 5;
      for (let count = 0; count < n; count++) {
        const r = dir === -1 ? (n - 1 - count) : count;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (reserved[r][c]) continue;
          let bit = bitIdx < finalBits.length ? finalBits[bitIdx++] : 0;
          if ((r + c) % 2 === 0) bit ^= 1;
          grid[r][c] = bit === 1;
        }
      }
      dir = -dir;
    }

    // Format info for ECC L (01) + mask 0 (000) -> BCH 0x77c4
    const fmtBits = 0x77c4;
    const getFmtBit = (i) => ((fmtBits >> (14 - i)) & 1) === 1;
    const rPos = [0,1,2,3,4,5,7,8,n-7,n-6,n-5,n-4,n-3,n-2,n-1];
    const cPos = [n-1,n-2,n-3,n-4,n-5,n-6,n-7,8,7,5,4,3,2,1,0];
    for (let i = 0; i < 15; i++) {
      const b = getFmtBit(i);
      grid[8][rPos[i]] = b;
      grid[cPos[i]][8] = b;
    }

    return { n, grid };
  }

  function toSVG(text, size = 120) {
    const { n, grid } = buildMatrix(text);
    const quiet = 2;
    const total = n + quiet * 2;
    const rects = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c]) {
          rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" fill="#0f172a"/>`);
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" style="display:block;background:#fff;">${rects.join("")}</svg>`;
  }

  function toDataURL(text, scale = 8) {
    const { n, grid } = buildMatrix(text);
    const quiet = 2;
    const total = (n + quiet * 2) * scale;
    const canvas = document.createElement("canvas");
    canvas.width = total;
    canvas.height = total;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, total, total);
    ctx.fillStyle = "#0f172a";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
    return canvas.toDataURL("image/png");
  }

  return { toSVG, toDataURL };
})();

function generateOfflineQRDataURL(text, _modules = 29, scale = 8) {
  return QR_ENCODE_HELPER.toDataURL(text, scale);
}

function getStoreQRDataURL() {
  if (!window.__mandobStoreQRDataURL) {
    try { window.__mandobStoreQRDataURL = QR_ENCODE_HELPER.toDataURL(STORE_URL, 8); } catch (_) { window.__mandobStoreQRDataURL = ""; }
  }
  return window.__mandobStoreQRDataURL;
}

function buildInvoiceFooterHTML(compact = false) {
  const qrSize = compact ? 78 : 102;
  const fontSize = compact ? "10px" : "11.5px";
  let fallbackSvg = "";
  try {
    if (typeof QR_ENCODE_HELPER !== "undefined" && QR_ENCODE_HELPER.toSVG) {
      fallbackSvg = QR_ENCODE_HELPER.toSVG(STORE_URL, qrSize);
    }
  } catch (_) {}
  return `
    <div dir="rtl" style="margin-top:8px;padding-top:8px;border-top:1.5px dashed #0f172a;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:${fontSize};color:#0f172a;">
      <div style="flex:1;text-align:left;line-height:1.5;">
        <div style="font-weight:800;">برجاء مطابقة الحساب خلال ٢٤ ساعة والمطالبة بكشف حساب</div>
        <div style="font-weight:800;color:#1d4ed8;margin-top:2px;">اكتشف منتجاتنا</div>
      </div>
      <div style="flex:0 0 auto;display:flex;align-items:center;justify-content:center;padding:3px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;">
        <img src="store-qr.jpg" alt="QR" width="${qrSize}" height="${qrSize}" style="display:block;object-fit:contain;" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='block';" />
        <div style="display:none;">${fallbackSvg}</div>
      </div>
    </div>
  `;
}
function buildReceiptHTML(rec) {
  const titleMap = { sale: "فاتورة مبيعات", return: "إشعار مرتجع عميل", payment: "إيصال استلام نقدية" };
  const hasLines = Array.isArray(rec.lines) && rec.lines.length > 0;
  const linesTable = hasLines
    ? `<table style="width:100%;border-collapse:collapse;margin:6px 0;font-size:10.5px;table-layout:fixed;">
        <thead>
          <tr style="background:#0f172a;color:#fff;">
            <th style="padding:4px 4px;text-align:right;width:48%;">الصنف</th>
            <th style="padding:4px 2px;text-align:center;width:13%;">كمية</th>
            <th style="padding:4px 2px;text-align:center;width:18%;">سعر</th>
            <th style="padding:4px 4px;text-align:left;width:21%;">إجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${rec.lines.map((l, i) => `
            <tr style="background:${i % 2 ? "#f8fafc" : "#fff"};">
              <td style="padding:4px 4px;border:1px solid #cbd5e1;font-weight:700;word-break:break-word;">${l.name}</td>
              <td style="padding:4px 2px;border:1px solid #cbd5e1;text-align:center;">${l.qty}</td>
              <td style="padding:4px 2px;border:1px solid #cbd5e1;text-align:center;">${Number(l.price).toFixed(2)}</td>
              <td style="padding:4px 4px;border:1px solid #cbd5e1;text-align:left;font-weight:700;">${Number(l.total).toFixed(2)}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>`
    : "";
  const prev = Number(rec.prevBalance || 0);
  const net = Number(rec.net || 0);
  const paid = Number(rec.payCash || 0) + Number(rec.payBank || 0);
  const finalRem = rec.remaining !== undefined
    ? Number(rec.remaining)
    : Number(rec.remainingAfter !== undefined ? rec.remainingAfter : (rec.type === "return" ? prev - net + paid : prev + net - paid));
  return `<div dir="rtl" style="width:74mm;box-sizing:border-box;margin:0 auto;padding:7px;background:#fff;color:#0f172a;border:1px solid #94a3b8;border-radius:6px;font-family:Tahoma,Arial,sans-serif;">
    <div style="text-align:center;border-bottom:1.5px solid #0f172a;padding-bottom:5px;margin-bottom:5px;">
      <div style="font-size:15px;font-weight:800;line-height:1.25;">${titleMap[rec.type] || "مستند"}</div>
      <div style="font-size:9.5px;color:#475569;line-height:1.35;">رقم المستند: ${rec.id} | المندوب: ${rec.repName || ""}</div>
    </div>
    <div style="font-size:10.5px;line-height:1.5;background:#f8fafc;padding:5px 6px;border-radius:4px;border:1px solid #e2e8f0;margin-bottom:5px;">
      <div><strong>التاريخ:</strong> ${rec.date}</div>
      <div><strong>العميل:</strong> ${rec.customer?.name || "-"} (${rec.customer?.code || ""})</div>
      ${rec.note ? `<div><strong>ملاحظة:</strong> ${rec.note}</div>` : ""}
    </div>
    ${linesTable}
    <div style="font-size:10.5px;border-top:1px dashed #64748b;padding-top:5px;line-height:1.55;">
      <div style="display:flex;justify-content:space-between;"><span>الحساب السابق:</span><strong>${prev.toFixed(2)}</strong></div>
      ${hasLines ? `<div style="display:flex;justify-content:space-between;"><span>صافي ${rec.type === "return" ? "المرتجع" : "الفاتورة"}:</span><strong>${net.toFixed(2)}</strong></div>` : ""}
      <div style="display:flex;justify-content:space-between;"><span>سداد نقدي:</span><span>${Number(rec.payCash || 0).toFixed(2)}</span></div>
      <div style="display:flex;justify-content:space-between;"><span>سداد بنكي:</span><span>${Number(rec.payBank || 0).toFixed(2)}</span></div>
      <div style="display:flex;justify-content:space-between;background:#0f172a;color:#fff;padding:4px 7px;border-radius:4px;margin-top:4px;font-size:11.5px;font-weight:800;"><span>الرصيد المتبقي الحالي:</span><span>${finalRem.toFixed(2)}</span></div>
    </div>
    ${typeof buildInvoiceFooterHTML === "function" ? buildInvoiceFooterHTML(true) : ""}
  </div>`;
}
async function printThermal80mm() {
  if (!lastSavedRecord) lastSavedRecord = await loadLastInvoicePreviewFromIDB(); if (!lastSavedRecord) return;
  try {
    const ok = await printReceiptDirectBLE(lastSavedRecord);
    if (ok) {
      alert("تمت الطباعة مباشرة على البرنتر.");
      finishAndClearExport();
    }
  } catch (err) {
    alert("تعذر الطباعة المباشرة: " + (err && err.message ? err.message : err));
  }
}

function printThermalSystemDialog() {
  if (!lastSavedRecord) return;
  triggerPrintMode("print-receipt", buildReceiptHTML(lastSavedRecord));
  finishAndClearExport();
}

async function buildStatementInvoiceCardsHTML() {
  const sess = getUnifiedSession();
  const mode = document.getElementById("stmtMode").value;
  const custInput = document.getElementById("stmtCustomerSearch").value;
  const cust = custInput ? await findCustomerByInput(custInput) : null;
  if (mode === "by_customer" && !cust) {
    throw new Error("اختر عميلاً أولاً لعرض كشف حسابه");
  }

  const rows = await buildSortedTransactions();
  const filtered = mode === "by_customer"
    ? rows.filter((r) => String(r.customer?.code) === String(cust.code))
    : rows;

  const customers = await txGetAll("customers");
  const runningMap = new Map();
  customers.forEach((c) => runningMap.set(String(c.code), Number(c.prevBalance || 0)));

  const typeTitleMap = {
    sale: "فاتورة مبيعات",
    return: "إشعار مرتجع عميل",
    payment: "إيصال سداد عميل"
  };

  const cards = filtered.map((r) => {
    const code = String(r.customer?.code || "");
    const prevBal = runningMap.get(code) ?? 0;
    const net = Number(r.net || 0);
    const cash = Number(r.payCash || 0);
    const bank = Number(r.payBank || 0);
    const paid = cash + bank;

    let afterBal = prevBal;
    if (r.type === "sale") afterBal = prevBal + net - paid;
    else if (r.type === "return") afterBal = prevBal - net + paid;
    else afterBal = prevBal - paid;
    runningMap.set(code, afterBal);

    const lines = Array.isArray(r.lines) ? r.lines : [];
    const linesRowsHTML = lines.length
      ? lines.map((l) => `
          <tr>
            <td style="text-align:right;">${l.name || "-"}</td>
            <td>${Number(l.qty || 0)}</td>
            <td>${Number(l.price || 0).toFixed(2)}</td>
            <td><strong>${Number(l.total || 0).toFixed(2)}</strong></td>
          </tr>
        `).join("")
      : `
          <tr>
            <td style="text-align:right;">${r.note || "تحصيل / سداد نقدي وبنكي"}</td>
            <td>-</td>
            <td>-</td>
            <td><strong>${paid.toFixed(2)}</strong></td>
          </tr>
        `;

    const netLabel = r.type === "return" ? "صافي المرتجع:" : (r.type === "payment" ? "إجمالي السداد:" : "صافي الفاتورة:");
    const netValue = r.type === "payment" ? paid : net;

    return `
      <div class="stmt-invoice-card">
        <div class="stmt-inv-head">
          <h3>${typeTitleMap[r.type] || r.kind || "مستند"}</h3>
          <div class="stmt-inv-sub">رقم المستند: ${r.id || "-"} | المندوب: ${r.repName || sess?.name || "-"}</div>
        </div>
        <div class="stmt-inv-meta">
          <div><strong>التاريخ:</strong> ${r.date || todayFixed()}</div>
          <div><strong>العميل:</strong> ${r.customer?.name || "-"} (${r.customer?.code || ""})</div>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="text-align:right;">الصنف</th>
              <th>كمية</th>
              <th>سعر</th>
              <th>إجمالي</th>
            </tr>
          </thead>
          <tbody>${linesRowsHTML}</tbody>
        </table>
        <div class="stmt-inv-summary">
          <div class="stmt-inv-sum-row"><span>الحساب السابق:</span><span>${prevBal.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>${netLabel}</span><span>${netValue.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد نقدي:</span><span>${cash.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد بنكي:</span><span>${bank.toFixed(2)}</span></div>
          <div class="stmt-inv-total-bar"><span>الرصيد المتبقي الحالي:</span><span>${afterBal.toFixed(2)}</span></div>
        </div>
        ${buildInvoiceFooterHTML(false)}
      </div>
    `;
  });

  const headerTitle = mode === "by_customer"
    ? `كشف حساب عميل: ${cust.name} (${cust.code})`
    : "كشف معاملات اليوم الشامل (فواتير مرتبة تحت بعضها)";

  return `
    <div dir="rtl" class="stmt-cards-wrapper">
      <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:12px;">
        <div>
          <h2 style="margin:0 0 4px;">${headerTitle}</h2>
          <div style="font-size:12px;color:#475569;">المندوب: ${sess?.name || "-"} (${sess?.id || "-"}) | التاريخ: ${todayFixed()} | عدد المستندات: ${filtered.length}</div>
        </div>
      </div>
      <div class="stmt-cards-stack">
        ${cards.join("") || `<div class="stmt-invoice-card" style="text-align:center;">لا توجد معاملات مسجلة اليوم</div>`}
      </div>
    </div>
  `;
}

async function printStatementReport() {
  try {
    const html = await buildStatementInvoiceCardsHTML();
    triggerPrintMode("print-report", html);
  } catch (err) {
    alert(err.message || "تعذر تجهيز الطباعة");
  }
}

let repRecRows = [];

async function openRepReconcileView() {
  showView("reconcileView");
  const dateEl = document.getElementById("repRecDate");
  if (dateEl && !dateEl.value) dateEl.value = todayISO();
  await loadRepReconciliation();
}

async function loadRepReconciliation() {
  const sess = getUnifiedSession();
  const cfg = await getActiveConfig();
  const date = document.getElementById("repRecDate").value || todayISO();
  const sourceMode = document.getElementById("repRecSource").value;
  const statusEl = document.getElementById("repRecStatus");

  statusEl.textContent = "جاري تجميع بيانات الجرد...";

  // 1) تجميع الحركات المحلية للمندوب (قبل أو بعد الرفع)
  const [localItems, localInvs, localRets] = await Promise.all([
    txGetAll("items"),
    txGetAll("invoices"),
    txGetAll("returns")
  ]);

  const mergedMap = new Map();
  const ensure = (code, name) => {
    const key = String(code || name).trim();
    if (!mergedMap.has(key)) {
      mergedMap.set(key, {
        code: String(code || ""),
        name: String(name || code),
        warehouseOut: 0,
        mandobSold: 0,
        mandobReturn: 0
      });
    }
    return mergedMap.get(key);
  };

  // تسجيل أسماء وأكواد الأصناف فقط دون تحميل رصيد المخزن العام كعهدة للمندوب
  localItems.forEach((it) => {
    ensure(it.code, it.name);
  });

  // جمع فواتير ومرتجعات المندوب المحلية لنفس التاريخ
  localInvs.forEach((inv) => {
    if ((inv.isoDate || todayISO()) !== date) return;
    (inv.lines || []).forEach((l) => {
      const obj = ensure(l.code, l.name);
      obj.mandobSold += Number(l.qty || 0);
    });
  });
  localRets.forEach((ret) => {
    if ((ret.isoDate || todayISO()) !== date) return;
    (ret.lines || []).forEach((l) => {
      const obj = ensure(l.code, l.name);
      obj.mandobReturn += Number(l.qty || 0);
    });
  });

  // 2) إذا كان متصلاً بالإنترنت والوضع تلقائي: نسحب المنصرف الفعلي من شيت المخزن + أي حركات مرفوعة للشيت
  if (sourceMode === "auto" && navigator.onLine && cfg.scriptUrl && cfg.secret) {
    try {
      const sep = cfg.scriptUrl.includes("?") ? "&" : "?";
      const url = `${cfg.scriptUrl}${sep}action=reconcile&secret=${encodeURIComponent(cfg.secret)}&repId=${encodeURIComponent(sess?.id || "")}&repName=${encodeURIComponent(sess?.name || "")}&date=${encodeURIComponent(date)}`;
      const res = await fetch(url).then((r) => r.json());
      if (res.ok && Array.isArray(res.items)) {
        res.items.forEach((srv) => {
          const obj = ensure(srv.code, srv.name);
          obj.warehouseOut = Math.abs(Number(srv.warehouseOut || 0));
          // المبيعات والمرتجعات من السيرفر تمثل المرفوع بالفعل، ونضيف عليه المحلي غير المرفوع فقط
          obj.mandobSold = Number(srv.mandobSold || 0) + obj.mandobSold;
          obj.mandobReturn = Number(srv.mandobReturn || 0) + obj.mandobReturn;
        });
        statusEl.textContent = "متصل: تم الدمج مع شيت المخزن";
      } else {
        statusEl.textContent = "محلي (تعذر قراءة الشيت)";
      }
    } catch (_) {
      statusEl.textContent = "وضع أوفلاين (بيانات الجهاز)";
    }
  } else {
    statusEl.textContent = "بيانات محلية على الجهاز";
  }

  repRecRows = Array.from(mergedMap.values()).filter(
    (r) => r.warehouseOut !== 0 || r.mandobSold !== 0 || r.mandobReturn !== 0
  );
  renderRepReconcileTable();
}

function renderRepReconcileTable() {
  const tbody = document.getElementById("repRecBody");
  if (!repRecRows.length) {
    tbody.innerHTML = `<tr><td colspan="9">لا توجد أصناف أو حركات مسجلة لهذا التاريخ (اضغط «تحميل البيانات» أولاً)</td></tr>`;
    return;
  }
  tbody.innerHTML = repRecRows.map((r, idx) => {
    const expected = Number(r.warehouseOut || 0) - Number(r.mandobSold || 0) + Number(r.mandobReturn || 0);
    r.expected = expected;
    r.actual = expected;
    r.diff = 0;
    return `
      <tr>
        <td>${r.code || "-"}</td>
        <td><strong>${r.name}</strong></td>
        <td>${r.warehouseOut}</td>
        <td>${r.mandobSold}</td>
        <td>${r.mandobReturn}</td>
        <td><strong>${expected}</strong></td>
        <td><input type="number" min="0" step="1" value="${expected}" style="width:90px;text-align:center;margin:0;" oninput="updateRepRecDiff(${idx}, this.value)" /></td>
        <td id="repDiff_${idx}"><span class="ok-badge">0</span></td>
        <td id="repStat_${idx}"><span class="ok-badge">مطابق ✓</span></td>
      </tr>
    `;
  }).join("");
}

function updateRepRecDiff(idx, val) {
  const actual = Number(val) || 0;
  const row = repRecRows[idx];
  if (!row) return;
  const diff = actual - row.expected;
  row.actual = actual;
  row.diff = diff;

  const diffEl = document.getElementById(`repDiff_${idx}`);
  const statEl = document.getElementById(`repStat_${idx}`);
  if (diff === 0) {
    diffEl.innerHTML = `<span class="ok-badge">0</span>`;
    statEl.innerHTML = `<span class="ok-badge">مطابق ✓</span>`;
  } else {
    diffEl.innerHTML = `<span class="diff-badge">${diff > 0 ? "+" + diff : diff}</span>`;
    statEl.innerHTML = `<span class="diff-badge">${diff < 0 ? "عجز ⚠️" : "زيادة ⚠️"}</span>`;
  }
}

async function saveRepReconciliation() {
  const sess = getUnifiedSession();
  const cfg = await getActiveConfig();
  const date = document.getElementById("repRecDate").value || todayISO();
  if (!repRecRows.length) return alert("لا توجد بيانات جرد لحفظها");
  if (!cfg.scriptUrl || !cfg.secret) return alert("اضبط رابط السكربت وكلمة السر أولاً");

  try {
    const res = await fetch(cfg.scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "save_reconcile",
        secret: cfg.secret,
        date,
        repId: sess?.id || "",
        repName: sess?.name || "",
        rows: repRecRows
      })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "فشل الحفظ");
    alert("تم حفظ محضر جرد المندوب في شيت Inventory_Reconciliation بنجاح!");
  } catch (err) {
    alert("تعذر حفظ الجرد في الشيت: " + err.message);
  }
}

function printReconcileReport() {
  if (!repRecRows.length) return alert("لا توجد بيانات جرد للطباعة");
  const sess = getUnifiedSession();
  const date = document.getElementById("repRecDate").value || todayISO();
  const rowsHTML = repRecRows.map((r) => `
    <tr>
      <td>${r.code || "-"}</td>
      <td>${r.name}</td>
      <td>${r.warehouseOut}</td>
      <td>${r.mandobSold}</td>
      <td>${r.mandobReturn}</td>
      <td><strong>${r.expected}</strong></td>
      <td><strong>${r.actual}</strong></td>
      <td><strong>${r.diff > 0 ? "+" + r.diff : r.diff}</strong></td>
      <td>${r.diff === 0 ? "مطابق" : (r.diff < 0 ? "عجز" : "زيادة")}</td>
    </tr>
  `).join("");

  const html = `
    <div dir="rtl">
      <div style="border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:12px;">
        <h2 style="margin:0 0 4px;">محضر جرد عهدة المندوب ومطابقة المخزن</h2>
        <div style="font-size:12px;color:#475569;">المندوب: ${sess?.name || "-"} (${sess?.id || "-"}) | تاريخ الجرد: ${date}</div>
      </div>
      <table>
        <thead>
          <tr>
            <th>الكود</th>
            <th>الصنف</th>
            <th>منصرف المخزن (+)</th>
            <th>مباع (-)</th>
            <th>مرتجع (+)</th>
            <th>المفترض بالسيارة</th>
            <th>الفعلي بالسيارة</th>
            <th>الفرق</th>
            <th>الحالة</th>
          </tr>
        </thead>
        <tbody>${rowsHTML}</tbody>
      </table>
      <div style="display:flex;justify-content:space-between;margin-top:28px;font-weight:700;font-size:13px;">
        <div>توقيع المندوب: ............................</div>
        <div>توقيع أمين المخزن: ............................</div>
      </div>
    </div>
  `;
  triggerPrintMode("print-report", html);
}

window.__EMBEDDED_QR_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAANwAAADcAQAAAAAzIfIsAAACaUlEQVR42u2YQZKcOBBFXxYVIXbCKy+pixjVwbq76GhHzK1moHwRuIHYiQia7wXdYc+47JnZFFo4N4AygC/0f36RJn4a04FfxO9kpsnJzOw8n468VkztdKA3M8t1KkFKML6e4LO3ugNJ3Y6AZAdwQzH8MbZY/FQyW5k3E+bAuPiWx+pLyp+3blhgWqb23oDireR7Aax+TJoEJUfwrT9MT+CU9vp8R6A3CH8btW0G3+4c53AcHyuLKm8/troLWvQWiULSS8S/jyhmWTXPc7CzH5bRbOGJ6xTKTIWEFBuC5AZqxYukdaNmFt82/oj2TfbUikWEEBsCd0N7A1DjVieJ+iUW0ST1iVTnSE0k9VoJqd7Ec5HUuU5DrmhXt7qOeqkXLlJsXJ/uuNj/V0ghAVIxFGp96/sImTLhAFyd1Nlp4bViWqfHj30KuwE6gv/LIKTyuIjPseLqst1+bI60OlEv9Ut88CvQuC6TxY43a3zCaaEYHvxzDDFIN4RU3QXQL9+JFC01TluRav3qO94u434WSQqJhQfgsjnmd4AsL2p2BHUapA1v43p1+VZNgJAo1PrFt37d/D1f/+xcR71QxItWGtcn9vTP1LXfqexPWACGb3sTQkJqKSJ+hc38435VU5LTUiteoqlzSiRy3cebmZ3TyNhG/KVquEJZ7/Qb9N+6H3YqhueKSREaQtoT0Fu0P2+NpPr5tPUHz7OV/f5uX47b8bm6AvyzV1MM+BZ8rz7tt9jH95NUQhHxmj6szYzGXHs1phXc8BoezSpVn0pcR70joN6s/Bcm1FAMl4jv5sN8nk85yt5+t9z3SX4FLXef+AAeflUAAAAASUVORK5CYII=";
window.__preparedReceiptImage = null;

function renderInvoiceReceiptFallbackCanvas(rec) {
  const titleMap = { sale: "فاتورة مبيعات", return: "إشعار مرتجع عميل", payment: "إيصال استلام نقدية" };
  const lines = Array.isArray(rec.lines) ? rec.lines : [];
  const W = 720;
  const lineH = 42;
  const H = 430 + lines.length * lineH;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 4;
  ctx.strokeRect(16, 16, W - 32, H - 32);

  ctx.direction = "rtl";
  ctx.textAlign = "center";
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 30px Tahoma, Arial, sans-serif";
  ctx.fillText(titleMap[rec.type] || "مستند", W / 2, 66);

  ctx.font = "20px Tahoma, Arial, sans-serif";
  ctx.fillStyle = "#475569";
  ctx.fillText(`رقم المستند: ${rec.id || "-"} | المندوب: ${rec.repName || "-"}`, W / 2, 102);

  ctx.textAlign = "right";
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 22px Tahoma, Arial, sans-serif";
  ctx.fillText(`التاريخ: ${rec.date || "-"}`, W - 40, 152);
  ctx.fillText(`العميل: ${rec.customer?.name || "-"} (${rec.customer?.code || ""})`, W - 40, 188);

  let y = 230;
  if (lines.length) {
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(32, y - 28, W - 64, 38);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 20px Tahoma, Arial, sans-serif";
    ctx.fillText("الصنف", W - 46, y - 2);
    ctx.textAlign = "center";
    ctx.fillText("كمية", 290, y - 2);
    ctx.fillText("سعر", 190, y - 2);
    ctx.textAlign = "left";
    ctx.fillText("إجمالي", 46, y - 2);
    y += 34;

    ctx.font = "20px Tahoma, Arial, sans-serif";
    lines.forEach((l, idx) => {
      if (idx % 2 === 1) {
        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(32, y - 26, W - 64, lineH);
      }
      ctx.fillStyle = "#0f172a";
      ctx.textAlign = "right";
      ctx.fillText(String(l.name || "").slice(0, 26), W - 46, y);
      ctx.textAlign = "center";
      ctx.fillText(String(l.qty || 0), 290, y);
      ctx.fillText(Number(l.price || 0).toFixed(2), 190, y);
      ctx.textAlign = "left";
      ctx.fillText(Number(l.total || 0).toFixed(2), 46, y);
      y += lineH;
    });
  }

  y += 16;
  const prev = Number(rec.prevBalance || 0);
  const net = Number(rec.net || 0);
  const paid = Number(rec.payCash || 0) + Number(rec.payBank || 0);
  const finalRem = rec.remaining !== undefined
    ? Number(rec.remaining)
    : Number(rec.remainingAfter !== undefined ? rec.remainingAfter : (rec.type === "return" ? prev - net + paid : prev + net - paid));

  const rows = [
    ["الحساب السابق:", prev.toFixed(2)],
    ["صافي المستند:", net.toFixed(2)],
    ["المدفوع:", paid.toFixed(2)],
    ["الرصيد المتبقي:", finalRem.toFixed(2)]
  ];
  rows.forEach(([lbl, val], i) => {
    ctx.font = i === 3 ? "bold 24px Tahoma, Arial, sans-serif" : "21px Tahoma, Arial, sans-serif";
    ctx.fillStyle = "#0f172a";
    ctx.textAlign = "right";
    ctx.fillText(lbl, W - 44, y);
    ctx.textAlign = "left";
    ctx.fillText(val, 44, y);
    y += 34;
  });

  return canvas;
}

async function buildReceiptPNGBlob(rec) {
  let canvas = null;
  if (typeof html2canvas === "function") {
    const area = document.getElementById("printArea");
    area.innerHTML = buildReceiptHTML(rec);
    area.style.display = "block";
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "0";
    area.style.width = "384px";
    try {
      const target = area.firstElementChild || area;
      canvas = await html2canvas(target, { scale: 2, backgroundColor: "#ffffff", useCORS: false, allowTaint: true });
    } catch (_) {
      canvas = null;
    } finally {
      area.style.display = "";
      area.style.position = "";
      area.style.left = "";
      area.style.top = "";
      area.style.width = "";
    }
  }
  if (!canvas) {
    canvas = renderInvoiceReceiptFallbackCanvas(rec);
  }
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  return { blob, dataUrl: canvas.toDataURL("image/png") };
}

async function prepareReceiptImageCache(rec) {
  if (!rec) { window.__preparedReceiptImage = null; return null; }
  try {
    const { blob, dataUrl } = await buildReceiptPNGBlob(rec);
    const fileName = `${rec.id || "invoice"}.png`;
    const file = blob ? new File([blob], fileName, { type: "image/png" }) : null;
    window.__preparedReceiptImage = { id: rec.id, blob, file, fileName, dataUrl };
    return window.__preparedReceiptImage;
  } catch (_) {
    window.__preparedReceiptImage = null;
    return null;
  }
}

async function renderInvoicePreviewBox(rec) {
  const box = document.getElementById("invoicePreviewBox");
  if (!box) return;
  if (!rec) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="invoice-preview-scale">${buildReceiptHTML(rec)}</div>`;
}

function showDirectImageShareSheet(dataUrl, fileName, blob) {
  let modal = document.getElementById("directImageShareModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "directImageShareModal";
    modal.className = "modal";
    modal.innerHTML = `
      <div class="modal-card" style="width:min(460px,95vw);max-height:92vh;overflow-y:auto;text-align:center;">
        <h3 style="margin-bottom:6px;">صورة الفاتورة جاهزة للمشاركة</h3>
        <p style="font-size:13px;color:#334155;margin:0 0 10px;">اضغط مطولاً على الصورة واختر <strong>مشاركة</strong> أو <strong>نسخ</strong> لإرسالها فوراً:</p>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:8px;margin-bottom:10px;">
          <img id="directSharePreviewImg" alt="صورة الفاتورة" style="max-width:100%;height:auto;border-radius:6px;display:block;margin:0 auto;" />
        </div>
        <div class="actions-col">
          <a id="directShareDownloadLink" class="btn btn-primary btn-lg" style="text-decoration:none;display:block;">⬇️ حفظ الصورة (PNG)</a>
          <button type="button" class="btn btn-outline" onclick="document.getElementById('directImageShareModal').classList.add('hidden')">إغلاق</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }
  const img = document.getElementById("directSharePreviewImg");
  const dl = document.getElementById("directShareDownloadLink");
  if (img) img.src = dataUrl;
  if (dl) {
    const href = blob ? URL.createObjectURL(blob) : dataUrl;
    dl.href = href;
    dl.download = fileName;
  }
  modal.classList.remove("hidden");
}

async function exportWhatsAppPNG(triggerBtn) {
  const btn = triggerBtn || document.getElementById("btnShareInvoiceImg");
  if (!lastSavedRecord) lastSavedRecord = await loadLastInvoicePreviewFromIDB(); if (!lastSavedRecord) return alert("لا يوجد مستند محفوظ للمشاركة");
  setExportBtnBusy(btn, true, "جاري تجهيز ومشاركة الصورة...");
  if (typeof showPrintLoading === "function") {
    showPrintLoading("جاري تجهيز صورة الفاتورة للمشاركة...");
  }

  let pack = (window.__preparedReceiptImage && window.__preparedReceiptImage.id === lastSavedRecord.id)
    ? window.__preparedReceiptImage
    : null;
  if (!pack) {
    pack = await prepareReceiptImageCache(lastSavedRecord);
  }

  const fileName = pack?.fileName || `${lastSavedRecord.id || "invoice"}.png`;
  const shareTitle = `فاتورة ${lastSavedRecord.customer?.name || ""}`.trim();
  const shareText = `مستند رقم ${lastSavedRecord.id} - ${lastSavedRecord.customer?.name || ""}`;

  if (pack?.file && typeof navigator.share === "function") {
    try {
      if (typeof hidePrintLoading === "function") hidePrintLoading();
      setExportBtnBusy(btn, false);
      await navigator.share({ files: [pack.file], title: shareTitle, text: shareText });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") { setExportBtnBusy(btn, false); return; }
      try {
        await navigator.share({ files: [pack.file] });
        return;
      } catch (err2) {
        if (err2 && err2.name === "AbortError") { setExportBtnBusy(btn, false); return; }
      }
    }
  }

  if (pack?.blob && navigator.clipboard && typeof window.ClipboardItem === "function") {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pack.blob })]);
    } catch (_) {}
  }

  if (pack?.blob) {
    try {
      const url = URL.createObjectURL(pack.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
    } catch (_) {}
  }

  if (typeof hidePrintLoading === "function") hidePrintLoading();
      setExportBtnBusy(btn, false);

  if (pack?.dataUrl) {
    showDirectImageShareSheet(pack.dataUrl, fileName, pack.blob);
  }
}
async function exportPDF() {
  if (!lastSavedRecord || typeof html2canvas !== "function" || !window.jspdf) return alert("استخدم الطباعة أو تأكد من الإنترنت.");
  const area = document.getElementById("printArea"); area.innerHTML = buildReceiptHTML(lastSavedRecord); area.style.display = "block";
  const canvas = await html2canvas(area.firstElementChild, { scale: 2 }); area.style.display = "none";
  const imgData = canvas.toDataURL("image/png"); const imgH = (canvas.height * 80) / canvas.width;
  const { jsPDF } = window.jspdf; const pdf = new jsPDF({ unit: "mm", format: [80, Math.max(120, imgH + 6)] });
  pdf.addImage(imgData, "PNG", 0, 2, 80, imgH); pdf.save(`${lastSavedRecord.id}.pdf`); finishAndClearExport();
}
function closeModal(id) { document.getElementById(id).classList.add("hidden"); }
window.addEventListener("DOMContentLoaded", () => { initApp().then(() => restoreDocDraftIfAny()).catch((e) => alert("خطأ في تشغيل شاشة المندوب: " + e.message)); });


function buildA4SheetHTML(opts) {
  const sess = getUnifiedSession();
  const title = opts.title || "تقرير رسمي (A4)";
  const docCode = opts.docCode || ("DOC-" + Date.now());
  const dateLabel = opts.dateLabel || todayFixed();
  const kpis = opts.kpis || [];
  const tableHeaders = opts.headers || [];
  const tableRows = opts.rows || [];
  const notes = opts.notes || "تم إصدار هذا المستند آلياً من منظومة المندوب والمخزن.";

  const kpisHTML = kpis.length
    ? `<div class="a4-kpis">${kpis.map(k => `<div class="a4-kpi"><span>${k.label}</span><strong>${k.value}</strong></div>`).join("")}</div>`
    : "";

  const theadHTML = tableHeaders.length
    ? `<thead><tr>${tableHeaders.map(h => `<th>${h}</th>`).join("")}</tr></thead>`
    : "";

  const tbodyHTML = tableRows.length
    ? `<tbody>${tableRows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody>`
    : `<tbody><tr><td colspan="${Math.max(1, tableHeaders.length)}">لا توجد بيانات</td></tr></tbody>`;

  return `
    <div dir="rtl" class="a4-sheet">
      <div class="a4-header">
        <div>
          <h1 class="a4-title">${title}</h1>
          <div class="a4-sub">
            <strong>المندوب / المستخدم:</strong> ${sess?.name || "-"} (${sess?.id || "-"}) &nbsp;|&nbsp;
            <strong>التاريخ:</strong> ${dateLabel}
          </div>
          ${opts.subtitle ? `<div class="a4-sub">${opts.subtitle}</div>` : ""}
        </div>
        <div class="a4-badge">
          <div style="font-size:10px;color:#475569;">رقم المستند</div>
          <div>${docCode}</div>
        </div>
      </div>
      ${kpisHTML}
      ${opts.sectionTitle ? `<div class="a4-section-title">${opts.sectionTitle}</div>` : ""}
      <table class="a4-table">${theadHTML}${tbodyHTML}</table>
      <div class="a4-notes"><strong>ملاحظات:</strong> ${notes}</div>
      <div class="a4-sigs">
        <div><div class="a4-sig-line">توقيع المندوب</div></div>
        <div><div class="a4-sig-line">توقيع أمين المخزن</div></div>
        <div><div class="a4-sig-line">الاعتماد والمراجعة</div></div>
      </div>
    </div>
  `;
}

async function renderHTMLToA4PDF(html, filename) {
  const area = document.getElementById("printReportArea");
  area.innerHTML = html;
  area.style.display = "block";
  area.style.position = "fixed";
  area.style.left = "-9999px";
  area.style.top = "0";
  area.style.width = "794px";
  area.style.background = "#fff";
  area.style.padding = "24px";

  try {
    if (typeof html2canvas === "function" && window.jspdf) {
      const canvas = await html2canvas(area.firstElementChild, { scale: 2, useCORS: true, backgroundColor: "#ffffff" });
      const imgData = canvas.toDataURL("image/png");
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const margin = 8;
      const usableW = pageW - margin * 2;
      const imgH = (canvas.height * usableW) / canvas.width;

      let heightLeft = imgH;
      let position = margin;
      pdf.addImage(imgData, "PNG", margin, position, usableW, imgH);
      heightLeft -= (pageH - margin * 2);

      while (heightLeft > 0) {
        position = heightLeft - imgH + margin;
        pdf.addPage();
        pdf.addImage(imgData, "PNG", margin, position, usableW, imgH);
        heightLeft -= (pageH - margin * 2);
      }
      pdf.save(filename);
      return;
    }
  } catch (_) {}

  // fallback: طباعة A4 من المتصفح
  area.style.position = "static";
  area.style.left = "auto";
  document.body.classList.remove("print-receipt", "print-report", "print-a4");
  document.body.classList.add("print-report", "print-a4");
  window.print();
  setTimeout(() => document.body.classList.remove("print-report", "print-a4"), 600);
}

async function exportA4PDF(triggerBtn) {
  if (!lastSavedRecord) lastSavedRecord = await loadLastInvoicePreviewFromIDB(); if (!lastSavedRecord) return alert("لا يوجد مستند محفوظ لتصديره");
  const btn = triggerBtn || document.getElementById("btnDownloadInvoiceA4");
  setExportBtnBusy(btn, true, "جاري تجهيز وتحميل A4...");
  if (typeof showPrintLoading === "function") showPrintLoading("جاري تجهيز وتحميل الفاتورة A4 (PDF)...");
  await new Promise((r) => setTimeout(r, 40));
  const r = lastSavedRecord;
  const titleMap = { sale: "فاتورة مبيعات رسمية (A4)", return: "إشعار مرتجع عميل (A4)", payment: "إيصال استلام نقدية / تحصيل (A4)" };
  const prev = Number(r.prevBalance || 0);
  const net = Number(r.net || 0);
  const cash = Number(r.payCash || 0);
  const bank = Number(r.payBank || 0);
  const rem = r.remaining !== undefined ? Number(r.remaining) : Number(r.remainingAfter !== undefined ? r.remainingAfter : (r.type === "return" ? prev - net + cash + bank : prev + net - cash - bank));

  const headers = ["#", "الكود", "الصنف", "الكمية", "السعر", "الإجمالي"];
  const rows = (r.lines || []).length
    ? r.lines.map((l, i) => [i + 1, l.code || "-", l.name, l.qty, Number(l.price).toFixed(2), `<strong>${Number(l.total).toFixed(2)}</strong>`])
    : [[1, "-", r.note || "تحصيل / سداد", "-", "-", `<strong>${(cash + bank).toFixed(2)}</strong>`]];

  const html = buildA4SheetHTML({
    title: titleMap[r.type] || "مستند رسمي (A4)",
    docCode: r.id,
    dateLabel: r.date || todayFixed(),
    subtitle: `<strong>العميل:</strong> ${r.customer?.name || "-"} (${r.customer?.code || ""}) &nbsp;|&nbsp; <strong>الهاتف:</strong> ${r.customer?.phone || "-"}`,
    kpis: [
      { label: "الحساب السابق", value: prev.toFixed(2) },
      { label: "الصافي", value: net.toFixed(2) },
      { label: "المحصل (نقدي+بنكي)", value: (cash + bank).toFixed(2) },
      { label: "الرصيد المتبقي", value: rem.toFixed(2) }
    ],
    sectionTitle: "تفاصيل البنود",
    headers,
    rows,
    notes: r.note || "يرجى مراجعة الرصيد المتبقي قبل المغادرة."
  });

  try {
    await renderHTMLToA4PDF(html, `${r.id}_A4.pdf`);
    showQuickActionBanner("✅ تم تحميل فاتورة A4 بنجاح");
  } finally {
    setExportBtnBusy(btn, false);
    if (typeof hidePrintLoading === "function") hidePrintLoading();
  }
  finishAndClearExport();
}

async function generateA4PDFFileFromHTML(html, filename) {
  const area = document.getElementById("printReportArea");
  area.innerHTML = html;
  area.style.display = "block";
  area.style.position = "fixed";
  area.style.left = "-9999px";
  area.style.top = "0";
  area.style.width = "794px";
  area.style.background = "#fff";
  area.style.padding = "24px";

  try {
    if (typeof html2canvas !== "function" || !window.jspdf) return null;
    const canvas = await html2canvas(area.firstElementChild, { scale: 2, useCORS: true, backgroundColor: "#ffffff" });
    const imgData = canvas.toDataURL("image/png");
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const margin = 8;
    const usableW = pageW - margin * 2;
    const imgH = (canvas.height * usableW) / canvas.width;

    let heightLeft = imgH;
    let position = margin;
    pdf.addImage(imgData, "PNG", margin, position, usableW, imgH);
    heightLeft -= (pageH - margin * 2);

    while (heightLeft > 0) {
      position = heightLeft - imgH + margin;
      pdf.addPage();
      pdf.addImage(imgData, "PNG", margin, position, usableW, imgH);
      heightLeft -= (pageH - margin * 2);
    }

    const blob = pdf.output("blob");
    return new File([blob], filename, { type: "application/pdf" });
  } finally {
    area.style.display = "";
    area.style.position = "";
    area.style.left = "";
    area.style.top = "";
    area.style.width = "";
    area.style.background = "";
    area.style.padding = "";
  }
}

async function buildInvoicesListA4HTML(rows) {
  const sess = getUnifiedSession();
  if (!rows || !rows.length) return null;

  const customers = await txGetAll("customers");
  const runningMap = new Map();
  customers.forEach((c) => runningMap.set(String(c.code), Number(c.prevBalance || 0)));

  const typeTitleMap = {
    sale: "فاتورة مبيعات",
    return: "إشعار مرتجع عميل",
    payment: "إيصال سداد عميل"
  };

  const cards = rows.map((r) => {
    const code = String(r.customer?.code || "");
    const prevBal = runningMap.get(code) ?? 0;
    const net = Number(r.net || 0);
    const cash = Number(r.payCash || 0);
    const bank = Number(r.payBank || 0);
    const paid = cash + bank;

    let afterBal = prevBal;
    if (r.type === "sale") afterBal = prevBal + net - paid;
    else if (r.type === "return") afterBal = prevBal - net + paid;
    else afterBal = prevBal - paid;
    runningMap.set(code, afterBal);

    const lines = Array.isArray(r.lines) ? r.lines : [];
    const linesRowsHTML = lines.length
      ? lines.map((l) => `
          <tr>
            <td style="text-align:right;">${l.name || "-"}</td>
            <td>${Number(l.qty || 0)}</td>
            <td>${Number(l.price || 0).toFixed(2)}</td>
            <td><strong>${Number(l.total || 0).toFixed(2)}</strong></td>
          </tr>
        `).join("")
      : `
          <tr>
            <td style="text-align:right;">${r.note || "تحصيل / سداد نقدي وبنكي"}</td>
            <td>-</td>
            <td>-</td>
            <td><strong>${paid.toFixed(2)}</strong></td>
          </tr>
        `;

    const netLabel = r.type === "return" ? "صافي المرتجع:" : (r.type === "payment" ? "إجمالي السداد:" : "صافي الفاتورة:");
    const netValue = r.type === "payment" ? paid : net;
    const bankLine = (r.bankReceiver || r.bankChannel)
      ? `<div class="stmt-inv-sum-row"><span>بيانات التحويل:</span><span>${r.bankChannel || ""} - ${r.bankReceiver || ""}</span></div>`
      : "";

    return `
      <div class="stmt-invoice-card">
        <div class="stmt-inv-head">
          <h3>${typeTitleMap[r.type] || r.kind || "مستند"}</h3>
          <div class="stmt-inv-sub">رقم المستند: ${r.id || "-"} | المندوب: ${r.repName || sess?.name || "-"}</div>
        </div>
        <div class="stmt-inv-meta">
          <div><strong>التاريخ:</strong> ${r.date || todayFixed()}</div>
          <div><strong>العميل:</strong> ${r.customer?.name || "-"} (${code})</div>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="text-align:right;">الصنف</th>
              <th>كمية</th>
              <th>سعر</th>
              <th>إجمالي</th>
            </tr>
          </thead>
          <tbody>${linesRowsHTML}</tbody>
        </table>
        <div class="stmt-inv-summary">
          <div class="stmt-inv-sum-row"><span>الحساب السابق:</span><span>${prevBal.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>${netLabel}</span><span>${netValue.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد نقدي:</span><span>${cash.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد بنكي:</span><span>${bank.toFixed(2)}</span></div>
          ${bankLine}
          <div class="stmt-inv-total-bar"><span>الرصيد المتبقي الحالي:</span><span>${afterBal.toFixed(2)}</span></div>
        </div>
      </div>
    `;
  });

  return `
    <div dir="rtl" class="stmt-cards-wrapper">
      <div style="border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:12px;">
        <h2 style="margin:0 0 4px;">ملخص فواتير ومعاملات المندوب اليوم (A4)</h2>
        <div style="font-size:12px;color:#475569;">المندوب: ${sess?.name || "-"} (${sess?.id || "-"}) | التاريخ: ${todayFixed()} | إجمالي المستندات: ${rows.length}</div>
      </div>
      <div class="stmt-cards-stack">${cards.join("")}</div>
    </div>
  `;
}

async function buildAllTodayInvoicesA4HTML() {
  const rows = await buildSortedTransactions();
  return buildInvoicesListA4HTML(rows);
}

async function _unused_buildAllTodayInvoicesA4HTML() {
  const sess = getUnifiedSession();
  const rows = await buildSortedTransactions();
  if (!rows.length) return null;

  const customers = await txGetAll("customers");
  const runningMap = new Map();
  customers.forEach((c) => runningMap.set(String(c.code), Number(c.prevBalance || 0)));

  const typeTitleMap = {
    sale: "فاتورة مبيعات",
    return: "إشعار مرتجع عميل",
    payment: "إيصال سداد عميل"
  };

  const cards = rows.map((r) => {
    const code = String(r.customer?.code || "");
    const prevBal = runningMap.get(code) ?? 0;
    const net = Number(r.net || 0);
    const cash = Number(r.payCash || 0);
    const bank = Number(r.payBank || 0);
    const paid = cash + bank;

    let afterBal = prevBal;
    if (r.type === "sale") afterBal = prevBal + net - paid;
    else if (r.type === "return") afterBal = prevBal - net + paid;
    else afterBal = prevBal - paid;
    runningMap.set(code, afterBal);

    const lines = Array.isArray(r.lines) ? r.lines : [];
    const linesRowsHTML = lines.length
      ? lines.map((l) => `
          <tr>
            <td style="text-align:right;">${l.name || "-"}</td>
            <td>${Number(l.qty || 0)}</td>
            <td>${Number(l.price || 0).toFixed(2)}</td>
            <td><strong>${Number(l.total || 0).toFixed(2)}</strong></td>
          </tr>
        `).join("")
      : `
          <tr>
            <td style="text-align:right;">${r.note || "تحصيل / سداد نقدي وبنكي"}</td>
            <td>-</td>
            <td>-</td>
            <td><strong>${paid.toFixed(2)}</strong></td>
          </tr>
        `;

    const netLabel = r.type === "return" ? "صافي المرتجع:" : (r.type === "payment" ? "إجمالي السداد:" : "صافي الفاتورة:");
    const netValue = r.type === "payment" ? paid : net;

    return `
      <div class="stmt-invoice-card">
        <div class="stmt-inv-head">
          <h3>${typeTitleMap[r.type] || r.kind || "مستند"}</h3>
          <div class="stmt-inv-sub">رقم المستند: ${r.id || "-"} | المندوب: ${r.repName || sess?.name || "-"}</div>
        </div>
        <div class="stmt-inv-meta">
          <div><strong>التاريخ:</strong> ${r.date || todayFixed()}</div>
          <div><strong>العميل:</strong> ${r.customer?.name || "-"} (${code})</div>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="text-align:right;">الصنف</th>
              <th>كمية</th>
              <th>سعر</th>
              <th>إجمالي</th>
            </tr>
          </thead>
          <tbody>${linesRowsHTML}</tbody>
        </table>
        <div class="stmt-inv-summary">
          <div class="stmt-inv-sum-row"><span>الحساب السابق:</span><span>${prevBal.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>${netLabel}</span><span>${netValue.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد نقدي:</span><span>${cash.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد بنكي:</span><span>${bank.toFixed(2)}</span></div>
          <div class="stmt-inv-total-bar"><span>الرصيد المتبقي الحالي:</span><span>${afterBal.toFixed(2)}</span></div>
        </div>
      </div>
    `;
  });

  return `
    <div dir="rtl" class="stmt-cards-wrapper">
      <div style="border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:12px;">
        <h2 style="margin:0 0 4px;">ملخص فواتير ومعاملات المندوب اليوم (A4)</h2>
        <div style="font-size:12px;color:#475569;">المندوب: ${sess?.name || "-"} (${sess?.id || "-"}) | التاريخ: ${todayFixed()} | إجمالي المستندات: ${rows.length}</div>
      </div>
      <div class="stmt-cards-stack">${cards.join("")}</div>
    </div>
  `;
}

async function exportStatementA4PDF() {
  try {
    const html = await buildStatementInvoiceCardsHTML();
    await renderHTMLToA4PDF(html, `statement_cards_${todayISO()}_A4.pdf`);
  } catch (err) {
    alert(err.message || "تعذر تصدير كشف الحساب PDF");
  }
}

async function exportReconcileA4PDF() {
  if (!repRecRows.length) return alert("لا توجد بيانات جرد لتصديرها PDF");
  const date = document.getElementById("repRecDate").value || todayISO();
  const rows = repRecRows.map(r => [
    r.code || "-", r.name, r.warehouseOut, r.mandobSold, r.mandobReturn,
    `<strong>${r.expected}</strong>`, `<strong>${r.actual}</strong>`,
    `<strong>${r.diff > 0 ? "+" + r.diff : r.diff}</strong>`,
    r.diff === 0 ? "مطابق" : (r.diff < 0 ? "عجز" : "زيادة")
  ]);
  const html = buildA4SheetHTML({
    title: "محضر جرد عهدة المندوب ومطابقة المخزن (A4)",
    docCode: "REC-" + date,
    dateLabel: date,
    kpis: [
      { label: "عدد الأصناف", value: String(repRecRows.length) },
      { label: "إجمالي المنصرف", value: String(repRecRows.reduce((s, r) => s + Number(r.warehouseOut || 0), 0)) },
      { label: "إجمالي المباع", value: String(repRecRows.reduce((s, r) => s + Number(r.mandobSold || 0), 0)) },
      { label: "إجمالي الفروق", value: String(repRecRows.reduce((s, r) => s + Number(r.diff || 0), 0)) }
    ],
    sectionTitle: "جدول مطابقة العهدة",
    headers: ["الكود", "الصنف", "منصرف (+)", "مباع (-)", "مرتجع (+)", "المفترض", "الفعلي", "الفرق", "الحالة"],
    rows
  });
  await renderHTMLToA4PDF(html, `reconcile_${date}_A4.pdf`);
}


let cachedCustomersDD = [];
let cachedItemsDD = [];

function hideAllSearchDropdowns() {
  ["docCustomerDropdown", "payCustomerDropdown", "stmtCustomerDropdown", "itemDropdown"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.add("hidden");
  });
}

document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-dd-wrap")) hideAllSearchDropdowns();
});

async function filterCustomerDropdown(target) {
  const map = {
    doc: { inp: "docCustomerSearch", dd: "docCustomerDropdown", fn: "selectCustomerFromDD('doc', " },
    pay: { inp: "payCustomerSearch", dd: "payCustomerDropdown", fn: "selectCustomerFromDD('pay', " },
    stmt: { inp: "stmtCustomerSearch", dd: "stmtCustomerDropdown", fn: "selectCustomerFromDD('stmt', " }
  };
  const cfg = map[target];
  if (!cfg) return;
  if (!cachedCustomersDD.length) cachedCustomersDD = await txGetAll("customers");
  const q = (document.getElementById(cfg.inp)?.value || "").trim().toLowerCase();
  const matches = cachedCustomersDD.filter((c) =>
    !q || String(c.code).toLowerCase().includes(q) || String(c.name || "").toLowerCase().includes(q) || String(c.phone || "").toLowerCase().includes(q)
  ).slice(0, 25);

  const dd = document.getElementById(cfg.dd);
  if (!dd) return;
  if (!matches.length) {
    dd.innerHTML = `<div class="search-dd-item"><span class="search-dd-sub">لا توجد نتائج مطابقة</span></div>`;
  } else {
    dd.innerHTML = matches.map((c) => `
      <div class="search-dd-item" onmousedown="${cfg.fn}'${String(c.code).replace(/'/g, "\'")}')">
        <div><strong>${c.name}</strong> <span class="search-dd-sub">(${c.code})</span></div>
        <span class="search-dd-sub">${Number(c.prevBalance || 0).toFixed(2)}</span>
      </div>
    `).join("");
  }
  dd.classList.remove("hidden");
}

async function selectCustomerFromDD(target, code) {
  const cust = cachedCustomersDD.find((c) => String(c.code) === String(code));
  if (!cust) return;
  hideAllSearchDropdowns();
  if (target === "doc") {
    document.getElementById("docCustomerSearch").value = `${cust.code} - ${cust.name}`;
    await onDocCustomerSelect();
  } else if (target === "pay") {
    document.getElementById("payCustomerSearch").value = `${cust.code} - ${cust.name}`;
    await onPayCustomerSelect();
  } else if (target === "stmt") {
    document.getElementById("stmtCustomerSearch").value = `${cust.code} - ${cust.name}`;
    await renderStatement();
  }
}

async function filterItemDropdown() {
  if (!cachedItemsDD.length) cachedItemsDD = await txGetAll("items");
  const q = (document.getElementById("itemSearch")?.value || "").trim().toLowerCase();
  const matches = cachedItemsDD.filter((i) =>
    !q || String(i.code).toLowerCase().includes(q) || String(i.name || "").toLowerCase().includes(q)
  ).slice(0, 30);

  const dd = document.getElementById("itemDropdown");
  if (!dd) return;
  if (!matches.length) {
    dd.innerHTML = `<div class="search-dd-item"><span class="search-dd-sub">لا توجد أصناف مطابقة</span></div>`;
  } else {
    dd.innerHTML = matches.map((i) => `
      <div class="search-dd-item" onmousedown="selectItemFromDD('${String(i.code).replace(/'/g, "\'")}')">
        <div><strong>${i.name}</strong> <span class="search-dd-sub">(${i.code})</span></div>
        <span class="search-dd-sub">سعر: <strong>${Number(i.price || 0).toFixed(2)}</strong> | رصيد: ${Number(i.stock || 0)}</span>
      </div>
    `).join("");
  }
  dd.classList.remove("hidden");
}

async function selectItemFromDD(code) {
  const item = cachedItemsDD.find((i) => String(i.code) === String(code));
  if (!item) return;
  hideAllSearchDropdowns();
  const searchEl = document.getElementById("itemSearch");
  if (searchEl) searchEl.value = `${item.code} - ${item.name}`;
  const priceInp = document.getElementById("itemPrice");
  if (priceInp) priceInp.value = Number(item.price || 0);
  await onItemSearchPreview();
  const hint = document.getElementById("itemStockHint");
  if (hint) {
    const stock = await getItemLiveStock(item.code, editingDocId);
    hint.textContent = `سعر الصنف (العمود 3): ${Number(item.price || 0).toFixed(2)} | المتاح بالمخزن: ${stock} قطعة`;
  }
}


// =========================================================
// بطاقات العملاء في الشاشة الرئيسية + طباعة كل فواتير العميل اليوم
// =========================================================
async function renderHomeCustomersCards() {
  const grid = document.getElementById("homeCustomersGrid");
  const countEl = document.getElementById("homeCustomersCount");
  if (!grid) return;

  const [customers, invoices, returns, payments] = await Promise.all([
    txGetAll("customers"),
    txGetAll("invoices"),
    txGetAll("returns"),
    txGetAll("payments")
  ]);

  const validCustomers = customers.filter((c) => String(c.code || "").trim() || String(c.name || "").trim());
  const q = (document.getElementById("homeCustomerSearch")?.value || "").trim().toLowerCase();
  const filtered = validCustomers.filter((c) =>
    !q ||
    String(c.name || "").toLowerCase().includes(q) ||
    String(c.code || "").toLowerCase().includes(q) ||
    String(c.phone || "").toLowerCase().includes(q) ||
    String(c.address || "").toLowerCase().includes(q)
  );

  if (countEl) {
    countEl.textContent = `إجمالي العملاء: ${validCustomers.length} | المعروض: ${filtered.length}`;
  }

  if (!filtered.length) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:18px;color:#64748b;font-weight:700;">لا يوجد عملاء مطابقون للبحث</div>`;
    return;
  }

  grid.innerHTML = filtered.map((c) => {
    const code = String(c.code || "");
    // الحساب السابق الثابت قبل أي عملية (الرصيد الافتتاحي المخزن للعميل)
    const fixedPrevBalance = Number(c.prevBalance || 0);

    let lastBalance = fixedPrevBalance;
    let todayDocsCount = 0;

    invoices.forEach((inv) => {
      if (String(inv.customer?.code) === code) {
        lastBalance += Number(inv.net || 0) - (Number(inv.payCash || 0) + Number(inv.payBank || 0));
        todayDocsCount++;
      }
    });
    returns.forEach((ret) => {
      if (String(ret.customer?.code) === code) {
        lastBalance -= Number(ret.net || 0) - (Number(ret.payCash || 0) + Number(ret.payBank || 0));
        todayDocsCount++;
      }
    });
    payments.forEach((pay) => {
      if (String(pay.customer?.code) === code) {
        lastBalance -= Number(pay.payCash || 0) + Number(pay.payBank || 0);
        todayDocsCount++;
      }
    });

    const safeCode = code.replace(/'/g, "\'");
    return `
      <div class="cust-info-card">
        <div class="cust-card-top">
          <div class="cust-card-name">${c.name || "-"}</div>
          <span class="cust-card-code">#${code}</span>
        </div>
        <div class="cust-card-meta">
          <span>📞 ${c.phone || "بدون هاتف"}</span>
          <span>📍 ${c.address || "بدون عنوان"}</span>
          <span>🧾 حركات اليوم: <strong>${todayDocsCount}</strong></span>
        </div>
        <div class="cust-balances-row">
          <div class="cust-bal-box">
            <span>الحساب السابق (ثابت)</span>
            <strong>${fixedPrevBalance.toFixed(2)}</strong>
          </div>
          <div class="cust-bal-box final">
            <span>آخر حساب للعميل</span>
            <strong>${lastBalance.toFixed(2)}</strong>
          </div>
        </div>
        <div class="cust-card-actions">
          <button type="button" class="btn btn-primary" onclick="printCustomerTodayDocsA4('${safeCode}')">📄 طباعة فواتيره (A4 احترافي)</button>
          <button type="button" class="btn btn-dark" onclick="printCustomerTodayDocsThermal('${safeCode}')">🖨️ طباعة بالبرنتر (${todayDocsCount})</button>
          <button type="button" class="btn btn-success" onclick="shareCustomerAccountPNG('${safeCode}')">📲 مشاركة الحساب (PNG)</button>
          <button type="button" class="btn btn-outline" onclick="shareCustomerProInvoicePNG('${safeCode}')">🖼️ فاتورة احترافية (PNG)</button>
        </div>
      </div>
    `;
  }).join("");
}

async function getCustomerTodaySortedDocs(customerCode) {
  const customers = await txGetAll("customers");
  const cust = customers.find((c) => String(c.code) === String(customerCode));
  if (!cust) throw new Error("العميل غير موجود");

  const all = await buildSortedTransactions();
  const docs = all.filter((r) => String(r.customer?.code) === String(customerCode));
  return { cust, docs };
}

async function buildSingleCustomerCardsHTML(cust, docs) {
  const sess = getUnifiedSession();
  let running = Number(cust.prevBalance || 0);
  const typeTitleMap = {
    sale: "فاتورة مبيعات",
    return: "إشعار مرتجع عميل",
    payment: "إيصال سداد عميل"
  };

  const cards = docs.map((r) => {
    const prevBal = running;
    const net = Number(r.net || 0);
    const cash = Number(r.payCash || 0);
    const bank = Number(r.payBank || 0);
    const paid = cash + bank;

    if (r.type === "sale") running = prevBal + net - paid;
    else if (r.type === "return") running = prevBal - net + paid;
    else running = prevBal - paid;

    const lines = Array.isArray(r.lines) ? r.lines : [];
    const linesRowsHTML = lines.length
      ? lines.map((l) => `
          <tr>
            <td style="text-align:right;">${l.name || "-"}</td>
            <td>${Number(l.qty || 0)}</td>
            <td>${Number(l.price || 0).toFixed(2)}</td>
            <td><strong>${Number(l.total || 0).toFixed(2)}</strong></td>
          </tr>
        `).join("")
      : `
          <tr>
            <td style="text-align:right;">${r.note || "تحصيل / سداد نقدي وبنكي"}</td>
            <td>-</td>
            <td>-</td>
            <td><strong>${paid.toFixed(2)}</strong></td>
          </tr>
        `;

    const netLabel = r.type === "return" ? "صافي المرتجع:" : (r.type === "payment" ? "إجمالي السداد:" : "صافي الفاتورة:");
    const netValue = r.type === "payment" ? paid : net;

    return `
      <div class="stmt-invoice-card">
        <div class="stmt-inv-head">
          <h3>${typeTitleMap[r.type] || r.kind || "مستند"}</h3>
          <div class="stmt-inv-sub">رقم المستند: ${r.id || "-"} | المندوب: ${r.repName || sess?.name || "-"}</div>
        </div>
        <div class="stmt-inv-meta">
          <div><strong>التاريخ:</strong> ${r.date || todayFixed()}</div>
          <div><strong>العميل:</strong> ${cust.name} (${cust.code})</div>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="text-align:right;">الصنف</th>
              <th>كمية</th>
              <th>سعر</th>
              <th>إجمالي</th>
            </tr>
          </thead>
          <tbody>${linesRowsHTML}</tbody>
        </table>
        <div class="stmt-inv-summary">
          <div class="stmt-inv-sum-row"><span>الحساب السابق:</span><span>${prevBal.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>${netLabel}</span><span>${netValue.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد نقدي:</span><span>${cash.toFixed(2)}</span></div>
          <div class="stmt-inv-sum-row"><span>سداد بنكي:</span><span>${bank.toFixed(2)}</span></div>
          <div class="stmt-inv-total-bar"><span>الرصيد المتبقي الحالي:</span><span>${running.toFixed(2)}</span></div>
        </div>
        ${buildInvoiceFooterHTML(false)}
      </div>
    `;
  });

  return `
    <div dir="rtl" class="stmt-cards-wrapper">
      <div style="border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:12px;">
        <h2 style="margin:0 0 4px;">فواتير ومعاملات العميل اليوم: ${cust.name} (${cust.code})</h2>
        <div style="font-size:12px;color:#475569;">
          المندوب: ${sess?.name || "-"} (${sess?.id || "-"}) | التاريخ: ${todayFixed()} |
          الحساب السابق الثابت: <strong>${Number(cust.prevBalance || 0).toFixed(2)}</strong> |
          آخر حساب: <strong>${running.toFixed(2)}</strong>
        </div>
      </div>
      <div class="stmt-cards-stack">${cards.join("")}</div>
    </div>
  `;
}

// طباعة كل فواتير العميل اليوم دفعة واحدة بنموذج A4 احترافي
async function printCustomerTodayDocsA4(customerCode) {
  try {
    const { cust, docs } = await getCustomerTodaySortedDocs(customerCode);
    if (!docs.length) {
      alert(`لا توجد فواتير أو حركات مسجلة اليوم للعميل: ${cust.name}`);
      return;
    }
    const html = await buildSingleCustomerCardsHTML(cust, docs);
    await renderHTMLToA4PDF(html, `customer_${cust.code}_${todayISO()}_A4.pdf`);
  } catch (err) {
    alert(err.message || "تعذر طباعة فواتير العميل A4");
  }
}

// طباعة مباشرة على البرنتر فقط (بدون التحويل لصفحة طباعة المتصفح نهائياً)
async function printCustomerTodayDocsThermal(customerCode) {
  try {
    const { cust, docs } = await getCustomerTodaySortedDocs(customerCode);
    if (!docs.length) {
      alert(`لا توجد فواتير أو حركات مسجلة اليوم للعميل: ${cust.name}`);
      return;
    }

    let running = Number(cust.prevBalance || 0);
    const enrichedDocs = docs.map((r) => {
      const prevBal = running;
      const net = Number(r.net || 0);
      const cash = Number(r.payCash || 0);
      const bank = Number(r.payBank || 0);
      const paid = cash + bank;
      if (r.type === "sale") running = prevBal + net - paid;
      else if (r.type === "return") running = prevBal - net + paid;
      else running = prevBal - paid;
      return { ...r, prevBalance: prevBal, remaining: running, remainingAfter: running };
    });

    let printed = 0;
    for (const doc of enrichedDocs) {
      const ok = await printReceiptDirectBLE(doc);
      if (!ok) {
        alert("لم يتم الاقتران بالبرنتر. اضغط «اقتران البرنتر» أولاً ثم أعد المحاولة.");
        return;
      }
      printed++;
      await new Promise((res) => setTimeout(res, 250));
    }
    alert(`تمت الطباعة المباشرة لعدد (${printed}) مستند للعميل ${cust.name} على البرنتر.`);
  } catch (err) {
    alert("تعذر الطباعة المباشرة على البرنتر: " + (err && err.message ? err.message : err));
  }
}

// مساعد لتحويل أي HTML إلى صورة PNG عالية الدقة ومشاركتها عبر نافذة مشاركة الموبايل
async function renderHTMLAndSharePNG(html, fileName, shareTitle, shareText, renderWidth = 420) {
  if (typeof html2canvas !== "function") {
    throw new Error("مكتبة تحويل الصورة غير متاحة حالياً.");
  }
  const area = document.getElementById("printReportArea");
  area.innerHTML = html;
  area.style.display = "block";
  area.style.position = "fixed";
  area.style.left = "-9999px";
  area.style.top = "0";
  area.style.width = renderWidth + "px";
  area.style.background = "#ffffff";
  area.style.padding = "14px";

  let canvas;
  try {
    canvas = await html2canvas(area.firstElementChild, { scale: 2, useCORS: true, backgroundColor: "#ffffff" });
  } finally {
    area.style.display = "";
    area.style.position = "";
    area.style.left = "";
    area.style.top = "";
    area.style.width = "";
    area.style.background = "";
    area.style.padding = "";
  }

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("تعذر تجهيز الصورة PNG");

  const imageFile = new File([blob], fileName, { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [imageFile] }) && typeof navigator.share === "function") {
    try {
      await navigator.share({
        files: [imageFile],
        title: shareTitle,
        text: shareText
      });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// 1) مشاركة كشف حساب العميل المختصر كصورة PNG (الحساب السابق + حركات اليوم + آخر حساب)
async function shareCustomerAccountPNG(customerCode) {
  try {
    const { cust, docs } = await getCustomerTodaySortedDocs(customerCode);
    const sess = getUnifiedSession();
    const prevBal = Number(cust.prevBalance || 0);
    let running = prevBal;
    let totalSales = 0;
    let totalReturns = 0;
    let totalPaid = 0;

    const rowsHTML = docs.map((r) => {
      const net = Number(r.net || 0);
      const paid = Number(r.payCash || 0) + Number(r.payBank || 0);
      if (r.type === "sale") {
        running += net - paid;
        totalSales += net;
      } else if (r.type === "return") {
        running -= net - paid;
        totalReturns += net;
      } else {
        running -= paid;
      }
      totalPaid += paid;
      const typeLbl = r.type === "sale" ? "مبيعات" : (r.type === "return" ? "مرتجع" : "سداد");
      return `
        <tr>
          <td style="padding:6px;border:1px solid #cbd5e1;">${r.date || todayFixed()}</td>
          <td style="padding:6px;border:1px solid #cbd5e1;font-weight:700;">${typeLbl}</td>
          <td style="padding:6px;border:1px solid #cbd5e1;">${r.type === "payment" ? "-" : net.toFixed(2)}</td>
          <td style="padding:6px;border:1px solid #cbd5e1;">${paid.toFixed(2)}</td>
          <td style="padding:6px;border:1px solid #cbd5e1;font-weight:800;">${running.toFixed(2)}</td>
        </tr>
      `;
    }).join("") || `<tr><td colspan="5" style="padding:10px;border:1px solid #cbd5e1;text-align:center;color:#64748b;">لا توجد حركات مسجلة اليوم</td></tr>`;

    const accountCardHTML = `
      <div dir="rtl" style="background:#ffffff;color:#0f172a;border:2px solid #0f172a;border-radius:12px;padding:16px;font-family:Tajawal,Arial,sans-serif;">
        <div style="background:linear-gradient(135deg,#0f172a,#1e3a8a);color:#fff;padding:12px 14px;border-radius:8px;margin-bottom:12px;">
          <div style="font-size:17px;font-weight:800;">كشف حساب عميل</div>
          <div style="font-size:12px;opacity:0.9;margin-top:2px;">التاريخ: ${todayFixed()} | المندوب: ${sess?.name || "-"}</div>
        </div>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px;margin-bottom:12px;font-size:13px;">
          <div><strong>العميل:</strong> ${cust.name} (#${cust.code})</div>
          <div><strong>الهاتف:</strong> ${cust.phone || "-"}</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px;">
          <div style="background:#f1f5f9;border:1px solid #cbd5e1;border-radius:8px;padding:10px;text-align:center;">
            <div style="font-size:11.5px;color:#475569;font-weight:700;">الحساب السابق (ثابت)</div>
            <div style="font-size:18px;font-weight:900;color:#0f172a;margin-top:2px;">${prevBal.toFixed(2)}</div>
          </div>
          <div style="background:#0f172a;color:#fff;border-radius:8px;padding:10px;text-align:center;">
            <div style="font-size:11.5px;opacity:0.85;font-weight:700;">الرصيد الحالي المستحق</div>
            <div style="font-size:18px;font-weight:900;margin-top:2px;">${running.toFixed(2)}</div>
          </div>
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:12px;text-align:center;margin-bottom:10px;">
          <thead>
            <tr style="background:#e2e8f0;color:#0f172a;">
              <th style="padding:6px;border:1px solid #cbd5e1;">التاريخ</th>
              <th style="padding:6px;border:1px solid #cbd5e1;">البيان</th>
              <th style="padding:6px;border:1px solid #cbd5e1;">قيمة</th>
              <th style="padding:6px;border:1px solid #cbd5e1;">مسدد</th>
              <th style="padding:6px;border:1px solid #cbd5e1;">الرصيد</th>
            </tr>
          </thead>
          <tbody>${rowsHTML}</tbody>
        </table>
        <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:800;color:#334155;border-top:1px dashed #94a3b8;padding-top:8px;">
          <span>مبيعات: ${totalSales.toFixed(2)}</span>
          <span>مرتجع: ${totalReturns.toFixed(2)}</span>
          <span>مسدد: ${totalPaid.toFixed(2)}</span>
        </div>
      </div>
    `;

    await renderHTMLAndSharePNG(
      accountCardHTML,
      `account_${cust.code}_${todayISO()}.png`,
      `كشف حساب ${cust.name}`,
      `كشف حساب العميل ${cust.name} (${cust.code}) - الرصيد الحالي: ${running.toFixed(2)}`,
      480
    );
  } catch (err) {
    alert(err.message || "تعذر مشاركة كشف الحساب PNG");
  }
}

// 2) مشاركة فاتورة احترافية (PNG) بكامل البنود والتفاصيل والأرصدة
async function shareCustomerProInvoicePNG(customerCode) {
  try {
    const { cust, docs } = await getCustomerTodaySortedDocs(customerCode);
    if (!docs.length) {
      alert(`لا توجد فواتير أو حركات مسجلة اليوم للعميل: ${cust.name}`);
      return;
    }
    const proHTML = await buildSingleCustomerCardsHTML(cust, docs);
    await renderHTMLAndSharePNG(
      proHTML,
      `pro_invoice_${cust.code}_${todayISO()}.png`,
      `فاتورة احترافية - ${cust.name}`,
      `فواتير ومعاملات العميل ${cust.name} (${cust.code}) - ${todayFixed()}`,
      760
    );
  } catch (err) {
    alert(err.message || "تعذر مشاركة الفاتورة الاحترافية PNG");
  }
}

async function openCustomersView() {
  showView("customersView");
  await renderHomeCustomersCards();
}


// =========================================================
// سجل حركة الأصناف + آخر سعر وتاريخ فاتورة للعميل
// =========================================================
function getCachedCloudItemHistory() {
  try {
    const arr = JSON.parse(localStorage.getItem("mandob_item_history_cache") || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

async function syncItemHistoryFromCloud(showAlert = false) {
  const cfg = await getActiveConfig();
  if (!cfg.scriptUrl || !cfg.secret || !navigator.onLine) {
    if (showAlert) alert("لا يوجد اتصال بالإنترنت أو رابط السيرفر غير مضبوط. سيتم العرض من البيانات المحلية.");
    return;
  }
  try {
    const sep = cfg.scriptUrl.includes("?") ? "&" : "?";
    const res = await fetch(`${cfg.scriptUrl}${sep}action=item_history&secret=${encodeURIComponent(cfg.secret)}`).then((r) => r.json());
    if (res.ok && Array.isArray(res.rows)) {
      const mapped = res.rows.map((r) => ({
        isoDate: String(r[0] || "").slice(0, 10),
        dateLabel: String(r[1] || r[0] || ""),
        docType: String(r[2] || "sale"),
        docId: String(r[3] || ""),
        repId: String(r[4] || ""),
        repName: String(r[5] || ""),
        customerCode: String(r[6] || ""),
        customerName: String(r[7] || ""),
        itemCode: String(r[8] || ""),
        itemName: String(r[9] || ""),
        qty: Number(r[10] || 0),
        price: Number(r[11] || 0),
        total: Number(r[12] || 0),
        ts: Number(String(r[3] || "").split("_")[1] || 0)
      }));
      localStorage.setItem("mandob_item_history_cache", JSON.stringify(mapped));
      if (showAlert) alert(`تم تحديث سجل حركة الأصناف (${mapped.length} حركة).`);
    }
  } catch (_) {
    if (showAlert) alert("تعذر تحديث سجل الأصناف من السيرفر.");
  }
}

async function getAllMergedItemMovements() {
  const [localInvs, localRets] = await Promise.all([txGetAll("invoices"), txGetAll("returns")]);
  const cloudRows = getCachedCloudItemHistory();
  const seenDocItem = new Set();
  const all = [];

  const pushEntry = (e) => {
    const key = `${e.docId}__${e.itemCode}__${e.qty}__${e.price}`;
    if (seenDocItem.has(key)) return;
    seenDocItem.add(key);
    all.push(e);
  };

  // الحركات المحلية على الجهاز (الأحدث أولاً)
  localInvs.forEach((inv) => {
    const ts = Number(String(inv.id || "").split("_")[1] || 0);
    (inv.lines || []).forEach((l) => {
      pushEntry({
        isoDate: inv.isoDate || todayISO(),
        dateLabel: inv.date || todayFixed(),
        docType: "sale",
        docId: inv.id,
        repId: inv.repId || "",
        repName: inv.repName || "",
        customerCode: String(inv.customer?.code || ""),
        customerName: String(inv.customer?.name || ""),
        itemCode: String(l.code || ""),
        itemName: String(l.name || ""),
        qty: Number(l.qty || 0),
        price: Number(l.price || 0),
        total: Number(l.total || 0),
        ts
      });
    });
  });

  localRets.forEach((ret) => {
    const ts = Number(String(ret.id || "").split("_")[1] || 0);
    (ret.lines || []).forEach((l) => {
      pushEntry({
        isoDate: ret.isoDate || todayISO(),
        dateLabel: ret.date || todayFixed(),
        docType: "return",
        docId: ret.id,
        repId: ret.repId || "",
        repName: ret.repName || "",
        customerCode: String(ret.customer?.code || ""),
        customerName: String(ret.customer?.name || ""),
        itemCode: String(l.code || ""),
        itemName: String(l.name || ""),
        qty: Number(l.qty || 0),
        price: Number(l.price || 0),
        total: Number(l.total || 0),
        ts
      });
    });
  });

  // الحركات السحابية المحفوظة في الكاش
  cloudRows.forEach((r) => pushEntry(r));

  return all.sort((a, b) => {
    if ((b.ts || 0) !== (a.ts || 0)) return (b.ts || 0) - (a.ts || 0);
    return String(b.isoDate || "").localeCompare(String(a.isoDate || ""));
  });
}

async function getCustomerLastItemPurchase(custCode, custName, itemCode, itemName, excludeDocId = null) {
  if (!custCode && !custName) return null;
  const all = await getAllMergedItemMovements();
  const cCode = String(custCode || "").trim();
  const cName = String(custName || "").trim();
  const iCode = String(itemCode || "").trim();
  const iName = String(itemName || "").trim();

  return all.find((r) => {
    if (r.docType !== "sale") return false;
    if (excludeDocId && r.docId === excludeDocId) return false;
    const custMatch = (cCode && r.customerCode === cCode) || (cName && r.customerName === cName);
    const itemMatch = (iCode && r.itemCode === iCode) || (iName && r.itemName === iName);
    return custMatch && itemMatch;
  }) || null;
}

async function openItemMovementView() {
  showView("itemMovementView");
  await renderItemMovementTable();
  if (navigator.onLine) {
    syncItemHistoryFromCloud(false).then(() => renderItemMovementTable()).catch(() => {});
  }
}

async function renderItemMovementTable() {
  const tbody = document.getElementById("itemMoveBody");
  const summaryEl = document.getElementById("itemMoveSummary");
  const bannerEl = document.getElementById("itemMoveItemCard");
  if (!tbody) return;

  const [allMoves, itemsMaster] = await Promise.all([
    getAllMergedItemMovements(),
    txGetAll("items")
  ]);

  const q = (document.getElementById("itemMoveSearch")?.value || "").trim().toLowerCase();
  const filtered = allMoves.filter((r) =>
    !q ||
    String(r.itemName || "").toLowerCase().includes(q) ||
    String(r.itemCode || "").toLowerCase().includes(q) ||
    String(r.customerName || "").toLowerCase().includes(q) ||
    String(r.customerCode || "").toLowerCase().includes(q) ||
    String(r.docId || "").toLowerCase().includes(q)
  );

  // إظهار ملخص سعر الصنف إذا كان البحث يطابق صنفاً محدداً
  const matchedItem = q ? itemsMaster.find((it) => String(it.code).toLowerCase() === q || String(it.name || "").toLowerCase().includes(q)) : null;
  if (bannerEl) {
    if (matchedItem) {
      const salesOnly = filtered.filter((r) => r.docType === "sale" && (String(r.itemCode) === String(matchedItem.code) || r.itemName === matchedItem.name));
      const lastSale = salesOnly[0];
      const totalSoldQty = salesOnly.reduce((s, r) => s + Number(r.qty || 0), 0);
      bannerEl.innerHTML = `
        <span>الصنف: <strong>${matchedItem.name} (${matchedItem.code})</strong></span>
        <span>الرصيد المتاح: <strong>${Number(matchedItem.stock || 0)}</strong></span>
        <span>آخر سعر بيع: <strong>${lastSale ? Number(lastSale.price).toFixed(2) : (Number(matchedItem.price || 0) ? Number(matchedItem.price).toFixed(2) : "-")}</strong></span>
        <span>إجمالي الكمية المباعة في السجل: <strong>${totalSoldQty}</strong></span>
      `;
      bannerEl.classList.remove("hidden");
    } else {
      bannerEl.classList.add("hidden");
    }
  }

  if (summaryEl) {
    summaryEl.textContent = `عدد الحركات المعروضة: ${filtered.length} من إجمالي ${allMoves.length}`;
  }

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;">لا توجد حركات مطابقة للبحث</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.slice(0, 200).map((r) => `
    <tr>
      <td>${r.dateLabel || r.isoDate}</td>
      <td><strong>${r.docId}</strong></td>
      <td>${r.docType === "return" ? '<span style="color:#dc2626;font-weight:700;">مرتجع</span>' : '<span style="color:#16a34a;font-weight:700;">مبيعات</span>'}</td>
      <td>${r.customerName} <span style="font-size:11px;color:#64748b;">(${r.customerCode})</span></td>
      <td><strong>${r.itemName}</strong> <span style="font-size:11px;color:#64748b;">(${r.itemCode})</span></td>
      <td><strong>${r.qty}</strong></td>
      <td><strong>${Number(r.price).toFixed(2)}</strong></td>
      <td>${Number(r.total).toFixed(2)}</td>
    </tr>
  `).join("");
}


let pendingSyncMode = null;
let pendingUploadedA4PdfFile = null;

async function closeSyncModalAndSharePDF() {
  const fileToShare = pendingUploadedA4PdfFile;
  pendingUploadedA4PdfFile = null;
  const closeBtn = document.getElementById("syncDoneCloseBtn");
  if (closeBtn) closeBtn.textContent = "إغلاق";
  closeModal("syncProgressModal");

  if (!fileToShare) return;

  if (navigator.canShare && navigator.canShare({ files: [fileToShare] }) && typeof navigator.share === "function") {
    try {
      await navigator.share({
        files: [fileToShare],
        title: "فواتير المندوب اليوم (A4)",
        text: `ملف فواتير ومعاملات اليوم - ${todayFixed()}`
      });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  // بديل في حال عدم دعم مشاركة الملفات في المتصفح: تنزيل ملف PDF مباشرة
  const url = URL.createObjectURL(fileToShare);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileToShare.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function getFilteredStatementEnrichedDocs() {
  const mode = document.getElementById("stmtMode").value;
  const custInput = document.getElementById("stmtCustomerSearch").value;
  const cust = custInput ? await findCustomerByInput(custInput) : null;
  if (mode === "by_customer" && !cust) {
    throw new Error("اختر عميلاً أولاً لعرض الفواتير");
  }
  const rows = await buildSortedTransactions();
  const filtered = mode === "by_customer"
    ? rows.filter((r) => String(r.customer?.code) === String(cust.code))
    : rows;

  const customers = await txGetAll("customers");
  const runningMap = new Map();
  customers.forEach((c) => runningMap.set(String(c.code), Number(c.prevBalance || 0)));

  return filtered.map((r) => {
    const code = String(r.customer?.code || "");
    const prevBal = runningMap.get(code) ?? 0;
    const net = Number(r.net || 0);
    const cash = Number(r.payCash || 0);
    const bank = Number(r.payBank || 0);
    const paid = cash + bank;
    let afterBal = prevBal;
    if (r.type === "sale") afterBal = prevBal + net - paid;
    else if (r.type === "return") afterBal = prevBal - net + paid;
    else afterBal = prevBal - paid;
    runningMap.set(code, afterBal);
    return { ...r, prevBalance: prevBal, remaining: afterBal, remainingAfter: afterBal };
  });
}

async function openStatementReceiptModal() {
  try {
    const docs = await getFilteredStatementEnrichedDocs();
    if (!docs.length) return alert("لا توجد فواتير أو معاملات لعرضها.");
    const box = document.getElementById("stmtReceiptPreviewBox");
    box.innerHTML = docs.map((doc) => `<div style="margin-bottom:12px;border-bottom:2px dashed #0f172a;padding-bottom:10px;background:#fff;">${buildReceiptHTML(doc)}</div>`).join("");
    document.getElementById("stmtReceiptModal").classList.remove("hidden");
  } catch (err) {
    alert(err.message || "تعذر تجهيز معاينة الفواتير");
  }
}

async function printStatementReceiptsThermal() {
  try {
    const docs = await getFilteredStatementEnrichedDocs();
    if (!docs.length) return alert("لا توجد فواتير للطباعة.");
    let printed = 0;
    for (const doc of docs) {
      const ok = await printReceiptDirectBLE(doc);
      if (!ok) {
        alert("لم يتم الاقتران بالبرنتر. اضغط «اقتران البرنتر» أولاً ثم أعد المحاولة.");
        return;
      }
      printed++;
      await new Promise((r) => setTimeout(r, 250));
    }
    closeModal("stmtReceiptModal");
    alert(`تمت الطباعة المباشرة لعدد (${printed}) مستند على البرنتر.`);
  } catch (err) {
    alert("تعذر الطباعة المباشرة على البرنتر: " + (err && err.message ? err.message : err));
  }
}

async function shareStatementReceiptsPNG() {
  try {
    const docs = await getFilteredStatementEnrichedDocs();
    if (!docs.length) return alert("لا توجد فواتير للمشاركة.");
    if (typeof html2canvas !== "function") return alert("مكتبة تحويل الصورة غير متاحة حالياً.");

    const area = document.getElementById("printArea");
    area.innerHTML = `<div style="background:#fff;padding:8px;">${docs.map((doc) => `<div style="margin-bottom:12px;border-bottom:2px dashed #000;padding-bottom:8px;">${buildReceiptHTML(doc)}</div>`).join("")}</div>`;
    area.style.display = "block";
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "0";

    let canvas;
    try {
      canvas = await html2canvas(area.firstElementChild, { scale: 2, backgroundColor: "#ffffff", useCORS: true });
    } finally {
      area.style.display = "";
      area.style.position = "";
      area.style.left = "";
      area.style.top = "";
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return alert("تعذر تجهيز صورة الفواتير");

    const fileName = `statement_receipts_${todayISO()}.png`;
    const imageFile = new File([blob], fileName, { type: "image/png" });

    if (navigator.canShare && navigator.canShare({ files: [imageFile] }) && typeof navigator.share === "function") {
      try {
        await navigator.share({
          files: [imageFile],
          title: "فواتير كشف الحساب",
          text: `فواتير كشف الحساب - ${todayFixed()}`
        });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    alert(err.message || "تعذر مشاركة الصورة");
  }
}


async function startDirectDownloadSync() {
  pendingSyncMode = "download";
  document.getElementById("syncModalTitle").textContent = "تحميل البيانات";
  document.getElementById("syncModalDesc").textContent = "جاري حذف القديم وتحديث البيانات وإعادة تشغيل البرنامج...";
  document.getElementById("syncConfirmActions").classList.add("hidden");
  document.getElementById("syncProgressWrap").classList.remove("hidden");
  document.getElementById("syncDoneActions").classList.add("hidden");
  pendingUploadedA4PdfFile = null;
  const cBtn = document.getElementById("syncDoneCloseBtn");
  if (cBtn) cBtn.textContent = "إغلاق";
  document.getElementById("syncProgressBar").style.width = "10%";
  document.getElementById("syncProgressLabel").textContent = "10%";
  document.getElementById("syncProgressModal").classList.remove("hidden");
  await runConfirmedSync();
}

function openSyncConfirmModal(mode) {
  pendingSyncMode = mode;
  const isUpload = mode === "upload";
  document.getElementById("syncModalTitle").textContent = isUpload ? "تأكيد رفع البيانات" : "تأكيد تحميل البيانات";
  document.getElementById("syncModalDesc").textContent = isUpload
    ? "هل تريد رفع الفواتير والمرتجعات والسداد المسجلة محلياً إلى السيرفر؟"
    : "سيتم حذف البيانات والمعاملات المحلية الحالية بالكامل واستبدالها بأحدث بيانات من السيرفر. هل تريد المتابعة؟";
  document.getElementById("syncConfirmBtn").textContent = isUpload ? "تأكيد الرفع" : "تأكيد التحميل";
  document.getElementById("syncConfirmActions").classList.remove("hidden");
  document.getElementById("syncProgressWrap").classList.add("hidden");
  document.getElementById("syncDoneActions").classList.add("hidden"); pendingUploadedA4PdfFile = null; const cBtn = document.getElementById("syncDoneCloseBtn"); if (cBtn) cBtn.textContent = "إغلاق";
  document.getElementById("syncProgressBar").style.width = "0%";
  document.getElementById("syncProgressLabel").textContent = "0%";
  document.getElementById("syncProgressModal").classList.remove("hidden");
}

function setSyncProgress(pct, label) {
  const safe = Math.max(0, Math.min(100, pct));
  document.getElementById("syncProgressBar").style.width = safe + "%";
  document.getElementById("syncProgressLabel").textContent = label || (safe + "%");
}

async function runConfirmedSync() {
  const mode = pendingSyncMode;
  if (!mode) return;
  document.getElementById("syncConfirmActions").classList.add("hidden");
  document.getElementById("syncProgressWrap").classList.remove("hidden");
  document.getElementById("syncDoneActions").classList.add("hidden");
  setSyncProgress(15, "جاري الاتصال بالسيرفر... 15%");

  try {
    const cfg = await getActiveConfig();
    if (!cfg.scriptUrl) throw new Error("اضبط رابط السكربت أولاً من إعداد النظام.");

    if (mode === "download") {
      setSyncProgress(40, "جاري تحميل العملاء والأصناف... 40%");
      const sep = cfg.scriptUrl.includes("?") ? "&" : "?";
      const [cRes, iRes] = await Promise.all([
        fetch(`${cfg.scriptUrl}${sep}action=customers&secret=${encodeURIComponent(cfg.secret)}`).then((r) => r.json()),
        fetch(`${cfg.scriptUrl}${sep}action=items&secret=${encodeURIComponent(cfg.secret)}`).then((r) => r.json())
      ]);
      setSyncProgress(75, "جاري حفظ البيانات محلياً... 75%");
      await Promise.all(["customers","items","invoices","returns","payments","item_history","drafts"].map((s) => txClear(s)));
      clearDocDraft();
      for (const r of (cRes.rows || [])) await txPut("customers", { id: String(r[0]), code: String(r[0]), name: String(r[1] || ""), prevBalance: Number(r[2] || 0), phone: String(r[3] || ""), address: String(r[4] || "") });
      for (const r of (iRes.rows || [])) await txPut("items", { id: String(r[0]), code: String(r[0]), name: String(r[1] || ""), price: Number(r[2] || 0), stock: Number(r[3] || 0) });
      await syncItemHistoryFromCloud(false);
      if (cfg.scriptUrl) await txPut("settings", { id: "config", scriptUrl: cfg.scriptUrl, secret: cfg.secret || "" });
      setSyncProgress(100, "تم تحديث البيانات... جاري إعادة تشغيل البرنامج ✓");
      setTimeout(() => {
        resetAppAndReload("تم حذف القديم وتحديث البيانات وإعادة تشغيل البرنامج بنجاح");
      }, 600);
    } else {
      const [invoices, returns, payments] = await Promise.all([txGetAll("invoices"), txGetAll("returns"), txGetAll("payments")]);
      if (!invoices.length && !returns.length && !payments.length) {
        throw new Error("لا توجد معاملات محلية لرفعها.");
      }
      setSyncProgress(45, "جاري رفع المعاملات... 45%");
      const sess = getUnifiedSession();
      const res = await fetch(cfg.scriptUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          action: "mandob_sync",
          secret: cfg.secret,
          repId: sess.id,
          repName: sess.name,
          invoices,
          returns,
          payments
        })
      }).then((r) => r.json());
      if (!res.ok) throw new Error(res.error || "فشل الرفع");
      setSyncProgress(80, "جاري تحديث الحالة المحلية... 80%");
      for (const inv of invoices) await txPut("invoices", { ...inv, synced: true });
      for (const ret of returns) await txPut("returns", { ...ret, synced: true });
      for (const pay of payments) await txPut("payments", { ...pay, synced: true });
      await refreshSidebarAndCounters();
      setSyncProgress(90, "جاري تجهيز ملف الفواتير الاحترافي A4... 90%");
      pendingUploadedA4PdfFile = null;
      let a4ErrMsg = "";
      try {
        const uploadedDocs = [
          ...invoices.map((r) => ({ ...r, type: r.type || "sale", kind: r.kind || "invoice" })),
          ...returns.map((r) => ({ ...r, type: r.type || "return", kind: r.kind || "return" })),
          ...payments.map((r) => ({ ...r, type: r.type || "payment", kind: r.kind || "payment" }))
        ];
        const a4Html = await buildInvoicesListA4HTML(uploadedDocs);
        if (a4Html) {
          const sessObj = getUnifiedSession();
          const fname = `invoices_${sessObj?.id || "rep"}_${todayISO()}_A4.pdf`;
          pendingUploadedA4PdfFile = await generateA4PDFFileFromHTML(a4Html, fname);
          if (!pendingUploadedA4PdfFile) {
            a4ErrMsg = " (تعذر توليد PDF تلقائياً، راجع الاتصال بمكتبتي الطباعة)";
          }
        }
      } catch (e) {
        a4ErrMsg = " (تنبيه PDF: " + (e && e.message ? e.message : e) + ")";
      }
      setSyncProgress(100, pendingUploadedA4PdfFile
        ? "تم الرفع وتجهيز ملف الفواتير A4 بنجاح ✓ 100% (اضغط إغلاق للمشاركة)"
        : "تم الرفع بنجاح ✓ 100%" + a4ErrMsg);
      const closeBtn = document.getElementById("syncDoneCloseBtn");
      if (closeBtn) closeBtn.textContent = pendingUploadedA4PdfFile ? "إغلاق ومشاركة ملف الفواتير (PDF)" : "إغلاق";
      document.getElementById("syncDoneActions").classList.remove("hidden");
    }
  } catch (err) {
    setSyncProgress(100, "فشل: " + (err.message || "تعذر إتمام العملية"));
    document.getElementById("syncDoneActions").classList.remove("hidden");
  }
}


function toggleBankFields(prefix) {
  const amtEl = document.getElementById(prefix === "pay" ? "payBank" : "docPayBank");
  const wrapEl = document.getElementById(prefix === "pay" ? "payBankFields" : "docBankFields");
  if (!amtEl || !wrapEl) return;
  const amt = Number(amtEl.value || 0);
  wrapEl.classList.toggle("hidden", !(amt > 0));
}

function validateAndCollectBankInfo(amount, receiverId, channelId) {
  if (!(Number(amount || 0) > 0)) return null;
  const receiver = (document.getElementById(receiverId)?.value || "").trim();
  const channel = (document.getElementById(channelId)?.value || "").trim();
  if (!receiver) {
    alert("برجاء إدخال اسم المحوَّل له للتسديد البنكي.");
    document.getElementById(receiverId)?.focus();
    return null;
  }
  if (!channel) {
    alert("برجاء اختيار اسم البنك / المحفظة (إنستا باي أو فودافون كاش أو تحويل بنكي).");
    document.getElementById(channelId)?.focus();
    return null;
  }
  return {
    receiver,
    channel,
    summary: `تحويل: ${channel} - إلى: ${receiver}`
  };
}


window.addEventListener("pagehide", () => { saveDocDraft(); });
window.addEventListener("beforeunload", () => { saveDocDraft(); });


async function openCatalogPickerModal() {
  if (!cachedItemsDD.length) {
    try { cachedItemsDD = await txGetAll("items"); } catch (_) { cachedItemsDD = []; }
  }
  const modal = document.getElementById("catalogPickerModal");
  const inp = document.getElementById("catalogSearchInput");
  if (inp) {
    inp.value = document.getElementById("itemSearch")?.value || "";
  }
  if (modal) modal.classList.remove("hidden");
  await renderCatalogPickerList();
  setTimeout(() => inp && inp.focus(), 60);
}

function closeCatalogPickerModal() {
  const modal = document.getElementById("catalogPickerModal");
  if (modal) modal.classList.add("hidden");
}

async function renderCatalogPickerList() {
  const grid = document.getElementById("catalogPickerGrid");
  const badge = document.getElementById("catalogCountBadge");
  if (!grid) return;
  if (!cachedItemsDD.length) {
    try { cachedItemsDD = await txGetAll("items"); } catch (_) { cachedItemsDD = []; }
  }
  const q = (document.getElementById("catalogSearchInput")?.value || "").trim().toLowerCase();
  const matches = cachedItemsDD.filter((i) =>
    !q || String(i.code || "").toLowerCase().includes(q) || String(i.name || "").toLowerCase().includes(q)
  );
  if (badge) badge.textContent = `${matches.length} صنف`;

  const selectedCodes = new Set((currentLines || []).map((l) => String(l.code)));
  if (!matches.length) {
    grid.innerHTML = `<div class="catalog-empty">لا توجد منتجات مطابقة للبحث</div>`;
    return;
  }

  grid.innerHTML = matches.map((i) => {
    const codeStr = String(i.code || "");
    const safeCode = codeStr.replace(/'/g, "\\'");
    const isAdded = selectedCodes.has(codeStr);
    const priceVal = Number(i.price || 0).toFixed(2);
    const stockVal = Number(i.stock || 0);
    return `
      <button type="button" class="catalog-item-card ${isAdded ? "is-added" : ""}" onclick="pickCatalogItemToInvoice('${safeCode}')">
        <div class="catalog-item-top">
          <span class="catalog-item-code">#${codeStr}</span>
          <span class="catalog-item-status">${isAdded ? "✓ مضاف للفاتورة" : "اضغط للإضافة"}</span>
        </div>
        <div class="catalog-item-name">${i.name || "-"}</div>
        <div class="catalog-item-meta">
          <span class="catalog-item-price">السعر: <strong>${priceVal}</strong></span>
          <span class="catalog-item-stock">الرصيد: <strong>${stockVal}</strong></span>
        </div>
      </button>
    `;
  }).join("");
}

async function pickCatalogItemToInvoice(code) {
  const item = cachedItemsDD.find((i) => String(i.code) === String(code));
  if (!item) return;
  const existsIdx = currentLines.findIndex((l) => String(l.code) === String(item.code));
  if (existsIdx < 0) {
    const cust = selectedCustomer || await findCustomerByInput(document.getElementById("docCustomerSearch")?.value || "");
    const lastRec = cust ? await getCustomerLastItemPurchase(cust.code, cust.name, item.code, item.name, editingDocId) : null;
    const defaultPrice = lastRec ? Number(lastRec.price || 0) : Number(item.price || 0);
    currentLines.push({
      code: item.code,
      name: item.name,
      qty: 1,
      price: defaultPrice,
      total: defaultPrice
    });
    renderDocLines();
    await recalcDoc();
  }
  await renderCatalogPickerList();
}


function setExportBtnBusy(btn, busy, loadingText) {
  if (!btn) return;
  if (busy) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add("btn-is-loading");
    btn.innerHTML = `<span class="btn-inline-spinner"></span> ${loadingText}`;
    if (navigator.vibrate) { try { navigator.vibrate(25); } catch (_) {} }
  } else {
    btn.disabled = false;
    btn.classList.remove("btn-is-loading");
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }
}

function showQuickActionBanner(msg) {
  let banner = document.getElementById("quickActionBanner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "quickActionBanner";
    banner.className = "quick-action-banner";
    document.body.appendChild(banner);
  }
  banner.textContent = msg;
  banner.classList.add("show");
  clearTimeout(window.__quickBannerTimer);
  window.__quickBannerTimer = setTimeout(() => banner.classList.remove("show"), 2600);
}


const LAST_PREVIEW_KEY = "last_invoice_preview_v1";

async function saveLastInvoicePreviewToIDB(record) {
  if (!record) return;
  const payload = { id: LAST_PREVIEW_KEY, record, updatedAt: Date.now() };
  try {
    await txPut("drafts", payload);
  } catch (_) {}
  try {
    localStorage.setItem("mandob_last_preview_v1", JSON.stringify(payload));
  } catch (_) {}
}

async function loadLastInvoicePreviewFromIDB() {
  try {
    const rec = await txGet("drafts", LAST_PREVIEW_KEY);
    if (rec && rec.record) return rec.record;
  } catch (_) {}
  try {
    const raw = localStorage.getItem("mandob_last_preview_v1");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.record) return parsed.record;
    }
  } catch (_) {}
  return null;
}

async function restoreLastInvoicePreviewOnLoad() {
  try {
    const rec = await loadLastInvoicePreviewFromIDB();
    if (!rec) return;
    lastSavedRecord = rec;
    const box = document.getElementById("invoicePreviewBox");
    if (box && typeof buildReceiptHTML === "function") {
      box.innerHTML = `<div class="invoice-preview-scale">${buildReceiptHTML(rec)}</div>`;
    }
  } catch (_) {}
}

(function syncTopbarVisibility() {
  function apply() {
    const home = document.getElementById("homeView");
    const isHome = home && home.classList.contains("active");
    const modalOpen = ["exportModal", "saveDocModal", "stmtReceiptModal"].some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
    });
    const printing = document.body.classList.contains("print-receipt")
      || document.body.classList.contains("print-report")
      || document.body.classList.contains("print-a4");
    const hide = !isHome || modalOpen || printing;
    document.body.classList.toggle("not-home-view", hide);
    const tb = document.querySelector(".topbar");
    if (tb) tb.style.display = hide ? "none" : "";
  }
  window.addEventListener("DOMContentLoaded", () => {
    apply();
    const obs = new MutationObserver(apply);
    obs.observe(document.body, { attributes: true, subtree: true, attributeFilter: ["class"] });
  });
})();
