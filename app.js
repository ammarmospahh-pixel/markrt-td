let draftItems = [];
let editingIndex = -1;
let selectedPersonFilter = "ALL";

const todayISO = () => new Date().toISOString().slice(0, 10);

document.addEventListener("DOMContentLoaded", async () => {
  registerSW();
  initDates();
  bindNavigation();
  bindBuilderEvents();
  bindFiltersAndPrint();
  bindSyncAndSettings();
  updateNetworkBadge();
  await refreshAllViews();
});

function registerSW() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(console.error);
  }
}

function initDates() {
  const today = todayISO();
  document.getElementById("invoiceDate").value = today;
  document.getElementById("repFilterDate").value = today;
  document.getElementById("summaryDateInput").value = today;
}

function bindNavigation() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
      await refreshAllViews();
    });
  });

  document.querySelectorAll('input[name="moveType"]').forEach((radio) => {
    radio.addEventListener("change", (e) => {
      const isOut = e.target.value === "OUT";
      document.getElementById("requesterLabel").textContent = isOut
        ? "اسم طالب الأوردر / العميل"
        : "جهة الاستلام / رقم إذن التوريد";
      document.getElementById("personLabel").textContent = isOut
        ? "اسم المندوب المستلم"
        : "اسم المورد";
    });
  });
}

function calcItemQty() {
  const cartons = Number(document.getElementById("cartonsInput").value) || 0;
  const perCarton = Number(document.getElementById("perCartonInput").value) || 0;
  const direct = Number(document.getElementById("directQtyInput").value) || 0;
  const total = cartons * perCarton + direct;
  document.getElementById("calcTotalPreview").value = total;
  return { cartons, perCarton, direct, total };
}

function bindBuilderEvents() {
  ["cartonsInput", "perCartonInput", "directQtyInput"].forEach((id) => {
    document.getElementById(id).addEventListener("input", calcItemQty);
  });

  // تعبئة عدد القطع في الكرتونة تلقائياً إذا كان الصنف مسجلاً مسبقاً
  document.getElementById("itemNameInput").addEventListener("change", async (e) => {
    const val = e.target.value.trim();
    const catalog = await WarehouseDB.getCatalog();
    const found = catalog.find((c) => c.name === val);
    if (found && found.lastPerCarton > 0 && !document.getElementById("perCartonInput").value) {
      document.getElementById("perCartonInput").value = found.lastPerCarton;
      calcItemQty();
    }
  });

  document.getElementById("addItemBtn").addEventListener("click", () => {
    const name = document.getElementById("itemNameInput").value.trim();
    const { cartons, perCarton, direct, total } = calcItemQty();

    if (!name) return alert("اكتب اسم الصنف أولاً");
    if (total <= 0) return alert("أدخل الكمية المباشرة أو عدد الكراتين والعبوة");

    const itemObj = { name, cartons, perCarton, direct, totalQty: total };

    if (editingIndex >= 0) {
      draftItems[editingIndex] = itemObj;
      editingIndex = -1;
      document.getElementById("addItemBtn").textContent = "+ إضافة الصنف للفاتورة";
      document.getElementById("cancelEditBtn").classList.add("hidden");
    } else {
      draftItems.push(itemObj);
    }

    clearItemInputs();
    renderDraftTable();
  });

  document.getElementById("cancelEditBtn").addEventListener("click", () => {
    editingIndex = -1;
    clearItemInputs();
    document.getElementById("addItemBtn").textContent = "+ إضافة الصنف للفاتورة";
    document.getElementById("cancelEditBtn").classList.add("hidden");
  });

  document.getElementById("saveInvoiceBtn").addEventListener("click", async () => {
    const moveType = document.querySelector('input[name="moveType"]:checked').value;
    const requesterName = document.getElementById("requesterName").value.trim() || "غير محدد";
    const personName = document.getElementById("personName").value.trim();
    const date = document.getElementById("invoiceDate").value || todayISO();

    if (!personName) return alert("يرجى إدخال اسم المندوب أو المورد");
    if (draftItems.length === 0) return alert("أضف صنفاً واحداً على الأقل قبل الحفظ");

    const invoice = {
      id: "INV-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
      moveType,
      requesterName,
      personName,
      date,
      createdAt: new Date().toISOString(),
      synced: 0,
      items: [...draftItems]
    };

    await WarehouseDB.saveInvoice(invoice);
    draftItems = [];
    document.getElementById("requesterName").value = "";
    renderDraftTable();
    await refreshAllViews();
    alert("تم حفظ الفاتورة محلياً بنجاح!");

    if (navigator.onLine && getSettings().scriptUrl) {
      syncPendingData(true);
    }
  });
}

function clearItemInputs() {
  document.getElementById("itemNameInput").value = "";
  document.getElementById("cartonsInput").value = "";
  document.getElementById("perCartonInput").value = "";
  document.getElementById("directQtyInput").value = "";
  document.getElementById("calcTotalPreview").value = "0";
}

function renderDraftTable() {
  const tbody = document.getElementById("draftItemsBody");
  if (draftItems.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty">لم يتم إضافة أصناف بعد</td></tr>`;
    document.getElementById("draftLinesCount").textContent = "0";
    document.getElementById("draftPiecesCount").textContent = "0";
    return;
  }

  let totalPieces = 0;
  tbody.innerHTML = draftItems.map((item, idx) => {
    totalPieces += item.totalQty;
    return `
      <tr>
        <td>${idx + 1}</td>
        <td>${item.name}</td>
        <td>${item.cartons}</td>
        <td>${item.perCarton}</td>
        <td>${item.direct}</td>
        <td><strong>${item.totalQty}</strong></td>
        <td>
          <button class="btn btn-sm btn-secondary" onclick="editDraftItem(${idx})">تعديل</button>
          <button class="btn btn-sm btn-danger" onclick="deleteDraftItem(${idx})">حذف</button>
        </td>
      </tr>
    `;
  }).join("");

  document.getElementById("draftLinesCount").textContent = draftItems.length;
  document.getElementById("draftPiecesCount").textContent = totalPieces;
}

window.editDraftItem = function (idx) {
  const item = draftItems[idx];
  editingIndex = idx;
  document.getElementById("itemNameInput").value = item.name;
  document.getElementById("cartonsInput").value = item.cartons || "";
  document.getElementById("perCartonInput").value = item.perCarton || "";
  document.getElementById("directQtyInput").value = item.direct || "";
  calcItemQty();
  document.getElementById("addItemBtn").textContent = "تحديث البند";
  document.getElementById("cancelEditBtn").classList.remove("hidden");
};

window.deleteDraftItem = function (idx) {
  draftItems.splice(idx, 1);
  renderDraftTable();
};

function bindFiltersAndPrint() {
  document.getElementById("repFilterDate").addEventListener("change", renderRepsView);
  document.getElementById("repFilterType").addEventListener("change", () => {
    selectedPersonFilter = "ALL";
    renderRepsView();
  });

  document.getElementById("printAllRepsBtn").addEventListener("click", () => {
    selectedPersonFilter = "ALL";
    renderRepsView();
    document.getElementById("printTitle").textContent = "سجل جميع المندوبين والموردين";
    document.getElementById("printMeta").textContent = "التاريخ: " + (document.getElementById("repFilterDate").value || "الكل");
    window.print();
  });

  document.getElementById("printSelectedRepBtn").addEventListener("click", () => {
    if (selectedPersonFilter === "ALL") {
      return alert("اضغط على اسم المندوب أو المورد من البطاقات بالأسفل أولاً لطباعة سجله");
    }
    document.getElementById("printTitle").textContent = "كشف حساب / حركات: " + selectedPersonFilter;
    document.getElementById("printMeta").textContent = "التاريخ: " + (document.getElementById("repFilterDate").value || "الكل");
    window.print();
  });
}

async function renderRepsView() {
  const all = await WarehouseDB.getAllInvoices();
  const filterDate = document.getElementById("repFilterDate").value;
  const filterType = document.getElementById("repFilterType").value;

  const filtered = all.filter((inv) => {
    const matchDate = !filterDate || inv.date === filterDate;
    const matchType = filterType === "ALL" || inv.moveType === filterType;
    return matchDate && matchType;
  });

  // حساب عدد الفواتير لكل مندوب / مورد
  const countsMap = {};
  filtered.forEach((inv) => {
    countsMap[inv.personName] = (countsMap[inv.personName] || 0) + 1;
  });

  const cardsWrap = document.getElementById("repsCardsContainer");
  let cardsHTML = `
    <div class="rep-card ${selectedPersonFilter === "ALL" ? "active" : ""}" onclick="selectRep('ALL')">
      <span>الكل</span>
      <span class="count-pill">${filtered.length} فاتورة</span>
    </div>
  `;

  Object.entries(countsMap).forEach(([name, count]) => {
    cardsHTML += `
      <div class="rep-card ${selectedPersonFilter === name ? "active" : ""}" onclick="selectRep('${name.replace(/'/g, "\\'")}')">
        <span>${name}</span>
        <span class="count-pill">${count} فاتورة</span>
      </div>
    `;
  });
  cardsWrap.innerHTML = cardsHTML;

  const visibleInvoices = selectedPersonFilter === "ALL"
    ? filtered
    : filtered.filter((inv) => inv.personName === selectedPersonFilter);

  const listWrap = document.getElementById("invoicesRecordsList");
  if (visibleInvoices.length === 0) {
    listWrap.innerHTML = `<p class="empty">لا توجد سجلات مطابقة لهذا التاريخ</p>`;
    return;
  }

  listWrap.innerHTML = visibleInvoices.map((inv) => {
    const isOut = inv.moveType === "OUT";
    const rowsHTML = inv.items.map((it, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${it.name}</td>
        <td>${it.cartons} × ${it.perCarton}</td>
        <td>${it.direct}</td>
        <td><strong>${it.totalQty}</strong></td>
      </tr>
    `).join("");

    return `
      <div class="invoice-box">
        <div class="invoice-head">
          <span class="${isOut ? "tag-out" : "tag-in"}">${isOut ? "صرف لمندوب" : "وارد من مورد"}: ${inv.personName}</span>
          <span>الطالب/الجهة: ${inv.requesterName}</span>
          <span>التاريخ: ${inv.date}</span>
          <span>الحالة: ${inv.synced ? "مرفوع ✓" : "محلي ⏳"}</span>
        </div>
        <table>
          <thead>
            <tr><th>#</th><th>الصنف</th><th>كراتين × عبوة</th><th>مباشر</th><th>الإجمالي</th></tr>
          </thead>
          <tbody>${rowsHTML}</tbody>
        </table>
      </div>
    `;
  }).join("");
}

window.selectRep = function (name) {
  selectedPersonFilter = name;
  renderRepsView();
};

async function renderDailySummary() {
  const targetDate = document.getElementById("summaryDateInput").value || todayISO();
  const all = await WarehouseDB.getAllInvoices();
  const dayInvoices = all.filter((inv) => inv.date === targetDate);

  const summaryMap = {};
  dayInvoices.forEach((inv) => {
    inv.items.forEach((item) => {
      if (!summaryMap[item.name]) {
        summaryMap[item.name] = { outQty: 0, inQty: 0, invoices: new Set() };
      }
      if (inv.moveType === "OUT") summaryMap[item.name].outQty += item.totalQty;
      else summaryMap[item.name].inQty += item.totalQty;
      summaryMap[item.name].invoices.add(inv.id);
    });
  });

  const tbody = document.getElementById("dailySummaryBody");
  const entries = Object.entries(summaryMap);
  if (entries.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">لا توجد حركات مسجلة في تاريخ ${targetDate}</td></tr>`;
    return;
  }

  tbody.innerHTML = entries.map(([name, data]) => `
    <tr>
      <td>${targetDate}</td>
      <td><strong>${name}</strong></td>
      <td class="tag-out">${data.outQty}</td>
      <td class="tag-in">${data.inQty}</td>
      <td><strong>${data.inQty - data.outQty}</strong></td>
      <td>${data.invoices.size}</td>
    </tr>
  `).join("");
}

function getSettings() {
  return {
    scriptUrl: localStorage.getItem("wh_script_url") || "",
    secretToken: localStorage.getItem("wh_secret_token") || ""
  };
}

function bindSyncAndSettings() {
  const s = getSettings();
  document.getElementById("scriptUrlInput").value = s.scriptUrl;
  document.getElementById("secretTokenInput").value = s.secretToken;

  document.getElementById("saveSettingsBtn").addEventListener("click", () => {
    localStorage.setItem("wh_script_url", document.getElementById("scriptUrlInput").value.trim());
    localStorage.setItem("wh_secret_token", document.getElementById("secretTokenInput").value.trim());
    alert("تم حفظ إعدادات الربط على هذا الجهاز بنجاح");
  });

  document.getElementById("summaryDateInput").addEventListener("change", renderDailySummary);

  document.getElementById("refreshItemsBtn").addEventListener("click", async () => {
    await refreshAllViews();
    showSyncAlert("تم تحديث الأصناف والإجماليات من قاعدة البيانات المحلية.", "success");
  });

  document.getElementById("uploadDataBtn").addEventListener("click", () => syncPendingData(false));

  document.getElementById("exportBackupBtn").addEventListener("click", async () => {
    const all = await WarehouseDB.getAllInvoices();
    const blob = new Blob([JSON.stringify(all, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `warehouse_backup_${todayISO()}.json`;
    a.click();
  });

  window.addEventListener("online", () => {
    updateNetworkBadge();
    syncPendingData(true);
  });
  window.addEventListener("offline", updateNetworkBadge);
}

async function syncPendingData(silent = false) {
  const { scriptUrl, secretToken } = getSettings();
  if (!scriptUrl) {
    if (!silent) showSyncAlert("يرجى إدخال رابط Google Apps Script في تبويب الإعدادات أولاً.", "error");
    return;
  }
  if (!navigator.onLine) {
    if (!silent) showSyncAlert("لا يوجد إنترنت حالياً. البيانات محفوظة بأمان وستُرفع عند عودة الاتصال.", "error");
    return;
  }

  const all = await WarehouseDB.getAllInvoices();
  const pending = all.filter((inv) => !inv.synced);
  const summaryDate = document.getElementById("summaryDateInput").value || todayISO();
  const dayInvoices = all.filter((inv) => inv.date === summaryDate);

  if (pending.length === 0 && dayInvoices.length === 0) {
    if (!silent) showSyncAlert("لا توجد بيانات جديدة للرفع.", "success");
    return;
  }

  const btn = document.getElementById("uploadDataBtn");
  btn.disabled = true;
  btn.textContent = "جاري الرفع...";

  try {
    const res = await fetch(scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        token: secretToken,
        date: summaryDate,
        pendingInvoices: pending,
        dailySnapshot: dayInvoices
      })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "خطأ غير معروف");

    if (pending.length > 0) {
      await WarehouseDB.markInvoicesSynced(pending.map((p) => p.id));
    }
    await refreshAllViews();
    if (!silent) {
      showSyncAlert(`تم الرفع إلى Google Sheet وحفظ نسخة ZIP في Drive بنجاح (${data.zipName || ""})`, "success");
    }
  } catch (err) {
    if (!silent) showSyncAlert("فشل الرفع: " + err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "رفع البيانات (Google Sheet & Drive)";
  }
}

function showSyncAlert(msg, type) {
  const box = document.getElementById("syncAlertBox");
  box.textContent = msg;
  box.className = `alert ${type} no-print`;
}

function updateNetworkBadge() {
  const el = document.getElementById("netStatus");
  if (navigator.onLine) {
    el.textContent = "متصل بالإنترنت";
    el.className = "badge online";
  } else {
    el.textContent = "وضع بدون إنترنت (محلي)";
    el.className = "badge offline";
  }
}

async function refreshAllViews() {
  const all = await WarehouseDB.getAllInvoices();
  const catalog = await WarehouseDB.getCatalog();

  const pendingCount = all.filter((i) => !i.synced).length;
  document.getElementById("pendingBadge").textContent = `بانتظار الرفع: ${pendingCount}`;

  // تحديث قوائم الإكمال التلقائي للأصناف والمناديب
  document.getElementById("itemsCatalogList").innerHTML = catalog
    .map((c) => `<option value="${c.name}">`)
    .join("");

  const uniquePeople = [...new Set(all.map((i) => i.personName))];
  document.getElementById("peopleList").innerHTML = uniquePeople
    .map((p) => `<option value="${p}">`)
    .join("");

  await renderRepsView();
  await renderDailySummary();
}
// === استبدال كامل للأصناف المحلية مع منع قراءة XLSX كنص خام ===
(function initExcelCatalogImporter() {
  let xlsxReady = typeof XLSX !== "undefined";

  function loadXlsxLib() {
    return new Promise((resolve) => {
      if (typeof XLSX !== "undefined") {
        xlsxReady = true;
        return resolve(true);
      }
      const existing = document.getElementById("sheetjsLib");
      if (existing) {
        existing.addEventListener("load", () => resolve(typeof XLSX !== "undefined"));
        existing.addEventListener("error", () => resolve(false));
        return;
      }
      const script = document.createElement("script");
      script.id = "sheetjsLib";
      script.src = "https://cdn.sheetjs.com/xlsx-0.20.2/package/dist/xlsx.full.min.js";
      script.onload = () => {
        xlsxReady = typeof XLSX !== "undefined";
        resolve(xlsxReady);
      };
      script.onerror = () => resolve(false);
      document.head.appendChild(script);
    });
  }

  loadXlsxLib();

  const settingsActions = document.querySelector("#settingsTab .actions-row");
  if (settingsActions && !document.getElementById("importCatalogFile")) {
    const label = document.createElement("label");
    label.className = "btn btn-green";
    label.style.cursor = "pointer";
    label.innerHTML = `استيراد شيت الأصناف (استبدال الكل)
      <input type="file" id="importCatalogFile" accept=".xlsx,.xls,.csv" hidden />`;
    settingsActions.appendChild(label);
  }

  const origRefresh = window.refreshAllViews;
  window.refreshAllViews = async function () {
    if (typeof origRefresh === "function") await origRefresh();
    const catalog = await WarehouseDB.getCatalog();
    const listEl = document.getElementById("itemsCatalogList");
    if (listEl) {
      listEl.innerHTML = catalog
        .filter((c) => c && (c.name || c.code) && !String(c.name).includes("xl/"))
        .map((c) => {
          const fullLabel = c.code ? `${c.code} - ${c.rawName || c.name}` : c.name;
          return `<option value="${fullLabel.replace(/"/g, "&quot;")}">`;
        })
        .join("");
    }
  };

  document.addEventListener("change", async (e) => {
    if (e.target.id !== "importCatalogFile") return;
    const file = e.target.files?.[0];
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    const isExcel = lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls");

    try {
      let rows = [];

      if (isExcel) {
        const ok = await loadXlsxLib();
        if (!ok || typeof XLSX === "undefined") {
          return alert("تعذر تحميل مكتبة قراءة Excel (تأكد من الاتصال بالإنترنت أو احفظ الملف كـ CSV UTF-8).");
        }
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
      } else {
        const text = await file.text();
        if (text.startsWith("PK\x03\x04")) {
          return alert("هذا ملف Excel مضغوط وليس CSV؛ اختر ملف .xlsx أو احفظه كـ CSV.");
        }
        const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
        const delim = lines[0]?.includes(";") ? ";" : ",";
        rows = lines.map((l) => l.split(delim).map((c) => c.replace(/^"|"$/g, "").trim()));
      }

      if (rows.length < 2) return alert("الملف فارغ أو لا يحتوي على بيانات");

      const newItems = [];
      for (let i = 1; i < rows.length; i++) {
        const code = String(rows[i]?.[0] ?? "").trim();
        const name = String(rows[i]?.[1] ?? "").trim();
        const perCarton = Number(rows[i]?.[2]) || 0;

        if (!code && !name) continue;
        if (code.includes("xl/") || name.includes("xl/")) continue;

        const fullName = code && name ? `${code} - ${name}` : (name || code);
        newItems.push({
          name: fullName,
          code,
          rawName: name,
          lastPerCarton: perCarton,
          updatedAt: Date.now()
        });
      }

      if (newItems.length === 0) return alert("لم يتم العثور على أصناف صالحة في الملف");

      const db = await openWarehouseDB();
      const tx = db.transaction("catalog", "readwrite");
      const store = tx.objectStore("catalog");

      store.clear();
      newItems.forEach((item) => store.put(item));

      tx.oncomplete = async () => {
        await window.refreshAllViews();
        alert(`تم مسح القديم وتحديث ${newItems.length} صنف جديد بنجاح!`);
        e.target.value = "";
      };
    } catch (err) {
      alert("حدث خطأ أثناء قراءة الملف: " + err.message);
    }
  });
})();
// === زر ريسيت كامل للنظام المحلي (مع تأكيد مزدوج) ===
(function initFullResetButton() {
  const settingsActions = document.querySelector("#settingsTab .actions-row");
  if (!settingsActions || document.getElementById("fullResetBtn")) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "fullResetBtn";
  btn.className = "btn btn-danger";
  btn.textContent = "ريسيت كامل (مسح كل البيانات)";
  settingsActions.appendChild(btn);

  btn.addEventListener("click", async () => {
    const step1 = confirm(
      "تحذير: سيتم مسح جميع الفواتير والسجلات والأصناف المخزنة محلياً على هذا الجهاز.\nهل تريد المتابعة؟"
    );
    if (!step1) return;

    const step2 = prompt('للتأكيد النهائي اكتب كلمة "حذف" ثم اضغط موافق:');
    if (step2 !== "حذف") {
      return alert("تم إلغاء الريست الكامل.");
    }

    try {
      // 1. تفريغ مخازن IndexedDB
      const db = await openWarehouseDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["invoices", "catalog"], "readwrite");
        tx.objectStore("invoices").clear();
        tx.objectStore("catalog").clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });

      // 2. مسح إعدادات localStorage الخاصة بالمخزن
      ["wh_script_url", "wh_secret_token"].forEach((k) => localStorage.removeItem(k));

      // 3. مسح كاش Service Worker (إن وُجد)
      if ("caches" in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }

      alert("تم عمل الريست الكامل بنجاح. سيتم إعادة تحميل الصفحة.");
      location.reload();
    } catch (err) {
      // fallback إذا تعذر تفريغ المتاجر مباشرة
      indexedDB.deleteDatabase("WarehouseOfflineDB");
      localStorage.removeItem("wh_script_url");
      localStorage.removeItem("wh_secret_token");
      alert("تم حذف قاعدة البيانات المحلية. سيتم إعادة التحميل.");
      location.reload();
    }
  });
})();