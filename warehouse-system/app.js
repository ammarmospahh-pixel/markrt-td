let draftItems = [];
let editingIndex = -1;
let selectedPersonFilter = "ALL";
let validPeopleList = [];
let validCatalogList = [];

const todayISO = () => new Date().toISOString().slice(0, 10);

function getUnifiedSession() {
  try { return JSON.parse(localStorage.getItem("unified_session") || "null"); } catch (_) { return null; }
}

function getSettings() {
  const sess = getUnifiedSession();
  return {
    scriptUrl: localStorage.getItem("wh_script_url") || sess?.scriptUrl || "",
    secretToken: localStorage.getItem("wh_secret_token") || sess?.secret || ""
  };
}

function logoutUnified() {
  localStorage.removeItem("unified_session");
  window.location.href = "../index.html";
}

document.addEventListener("DOMContentLoaded", async () => {
  const sess = getUnifiedSession();
  if (!sess || sess.role !== "مخزن") {
    alert("يرجى تسجيل الدخول برقم ID التابع لقسم (مخزن) من الصفحة الرئيسية.");
    window.location.href = "../index.html";
    return;
  }
  document.getElementById("userBadge").textContent = `أمين المخزن: ${sess.name} (${sess.id})`;

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  initDates();
  bindNavigation();
  bindBuilderEvents();
  bindFiltersAndPrint();
  bindSyncAndSettings();
  updateNetworkBadge();

  if (navigator.onLine && getSettings().scriptUrl) {
    await downloadMasterFromSheet(true);
  }
  await refreshAllViews();
});

function initDates() {
  const today = todayISO();
  document.getElementById("invoiceDate").value = today;
  document.getElementById("repFilterDate").value = today;
  document.getElementById("summaryDateInput").value = today;
}

function bindNavigation() {
  document.querySelectorAll(".tab-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
      await refreshAllViews();
    });
  });

  document.querySelectorAll('input[name="moveType"]').forEach((radio) => {
    radio.addEventListener("change", async (e) => {
      const isOut = e.target.value === "OUT";
      document.getElementById("requesterLabel").textContent = isOut
        ? "اسم طالب الأوردر / العميل"
        : "جهة الاستلام / رقم إذن التوريد";
      document.getElementById("personLabel").textContent = isOut
        ? "اسم المندوب المستلم (من الداتا في Google Sheet)"
        : "اسم المورد (من الداتا في Google Sheet)";
      document.getElementById("personName").value = "";
      await updatePeopleDatalist();
    });
  });
}

async function updatePeopleDatalist() {
  const moveType = document.querySelector('input[name="moveType"]:checked').value;
  const allPeople = await WarehouseDB.getPeople();
  // إذا كان الصرف لمندوب نعرض المندوبين (أو كل الأسماء المسجلة في الداتا إذا لم يُحدد نوع)
  const filtered = allPeople.filter((p) => {
    const r = String(p.role || "").trim();
    if (moveType === "OUT") return r === "مندوب" || r === "rep" || r === "";
    return r === "مورد" || r === "supplier" || r === "مندوب" || r === "";
  });
  validPeopleList = filtered.length ? filtered : allPeople;
  document.getElementById("peopleList").innerHTML = validPeopleList
    .map((p) => `<option value="${p.id ? `${p.id} - ${p.name}` : p.name}"></option>`)
    .join("");
}

function findMatchedPerson(rawInput) {
  const q = String(rawInput || "").trim().toLowerCase();
  if (!q) return null;
  return validPeopleList.find((p) => {
    const label = p.id ? `${p.id} - ${p.name}` : p.name;
    return label.toLowerCase() === q || String(p.name).toLowerCase() === q || String(p.id).toLowerCase() === q;
  }) || null;
}

function findMatchedCatalogItem(rawInput) {
  const q = String(rawInput || "").trim().toLowerCase();
  if (!q) return null;
  return validCatalogList.find((c) => {
    const label = c.code ? `${c.code} - ${c.rawName || c.name}` : c.name;
    return label.toLowerCase() === q || String(c.name).toLowerCase() === q || String(c.rawName || "").toLowerCase() === q || String(c.code || "").toLowerCase() === q;
  }) || null;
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

  document.getElementById("itemNameInput").addEventListener("change", (e) => {
    const found = findMatchedCatalogItem(e.target.value);
    if (found && found.lastPerCarton > 0 && !document.getElementById("perCartonInput").value) {
      document.getElementById("perCartonInput").value = found.lastPerCarton;
      calcItemQty();
    }
  });

  document.getElementById("addItemBtn").addEventListener("click", () => {
    const rawName = document.getElementById("itemNameInput").value.trim();
    const matchedItem = findMatchedCatalogItem(rawName);
    const { cartons, perCarton, direct, total } = calcItemQty();

    if (!rawName) return alert("اختر الصنف أولاً");
    if (validCatalogList.length > 0 && !matchedItem) {
      return alert("يجب اختيار صنف موجود في داتا Google Sheet فقط!");
    }
    if (total <= 0) return alert("أدخل الكمية المباشرة أو عدد الكراتين والعبوة");

    const displayName = matchedItem ? (matchedItem.code ? `${matchedItem.code} - ${matchedItem.rawName || matchedItem.name}` : matchedItem.name) : rawName;
    const itemObj = {
      code: matchedItem?.code || "",
      name: displayName,
      rawName: matchedItem?.rawName || rawName,
      cartons,
      perCarton,
      direct,
      totalQty: total
    };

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
    const personRaw = document.getElementById("personName").value.trim();
    const date = document.getElementById("invoiceDate").value || todayISO();

    if (!personRaw) return alert("يرجى اختيار اسم المستلم / المندوب من القائمة");
    const matchedPerson = findMatchedPerson(personRaw);
    if (!matchedPerson) {
      return alert("خطأ: الاسم المدخل غير موجود في الداتا في Google Sheet! يجب اختيار اسم من القائمة المنسدلة فقط.");
    }
    if (draftItems.length === 0) return alert("أضف صنفاً واحداً على الأقل قبل الحفظ");

    const sess = getUnifiedSession();
    const invoice = {
      id: "WH-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
      moveType,
      requesterName,
      personId: matchedPerson.id || "",
      personName: matchedPerson.name,
      warehouseUserId: sess?.id || "",
      warehouseUserName: sess?.name || "",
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
    alert("تم حفظ إذن المخزن محلياً بنجاح!");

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
    document.getElementById("printTitle").textContent = "كشف حركات: " + selectedPersonFilter;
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

  const countsMap = {};
  filtered.forEach((inv) => {
    countsMap[inv.personName] = (countsMap[inv.personName] || 0) + 1;
  });

  const cardsWrap = document.getElementById("repsCardsContainer");
  let cardsHTML = `
    <div class="rep-card ${selectedPersonFilter === "ALL" ? "active" : ""}" onclick="selectRep('ALL')">
      <span>الكل</span>
      <span class="count-pill">${filtered.length} إذن</span>
    </div>
  `;

  Object.entries(countsMap).forEach(([name, count]) => {
    cardsHTML += `
      <div class="rep-card ${selectedPersonFilter === name ? "active" : ""}" onclick="selectRep('${name.replace(/'/g, "\'")}')">
        <span>${name}</span>
        <span class="count-pill">${count} إذن</span>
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
          <span class="${isOut ? "tag-out" : "tag-in"}">${isOut ? "صرف لمندوب" : "وارد من مورد"}: ${inv.personName} ${inv.personId ? `(${inv.personId})` : ""}</span>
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
  document.getElementById("downloadMasterBtn").addEventListener("click", () => downloadMasterFromSheet(false));
  document.getElementById("uploadDataBtn").addEventListener("click", () => syncPendingData(false));

  document.getElementById("exportBackupBtn").addEventListener("click", async () => {
    const all = await WarehouseDB.getAllInvoices();
    const blob = new Blob([JSON.stringify(all, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `warehouse_backup_${todayISO()}.json`;
    a.click();
  });

  document.getElementById("fullResetBtn").addEventListener("click", async () => {
    if (!confirm("تحذير: سيتم مسح جميع بيانات المخزن المحلية. متابعة؟")) return;
    if (prompt('اكتب كلمة "حذف" للتأكيد:') !== "حذف") return;
    indexedDB.deleteDatabase(DB_NAME);
    ["wh_script_url", "wh_secret_token"].forEach((k) => localStorage.removeItem(k));
    location.reload();
  });

  window.addEventListener("online", () => {
    updateNetworkBadge();
    syncPendingData(true);
  });
  window.addEventListener("offline", updateNetworkBadge);
}

async function downloadMasterFromSheet(silent = false) {
  const { scriptUrl, secretToken } = getSettings();
  if (!scriptUrl) {
    if (!silent) showSyncAlert("أدخل رابط Google Apps Script في الإعدادات أولاً.", "error");
    return;
  }
  try {
    const sep = scriptUrl.includes("?") ? "&" : "?";
    const [itemsRes, staffRes] = await Promise.all([
      fetch(`${scriptUrl}${sep}action=items&secret=${encodeURIComponent(secretToken)}`).then((r) => r.json()),
      fetch(`${scriptUrl}${sep}action=staff&secret=${encodeURIComponent(secretToken)}`).then((r) => r.json())
    ]);
    if (!itemsRes.ok) throw new Error(itemsRes.error || "فشل جلب الأصناف");
    if (!staffRes.ok) throw new Error(staffRes.error || "فشل جلب المندوبين/الموظفين");

    const catalogItems = (itemsRes.rows || []).map((r) => {
      const code = String(r[0] ?? "").trim();
      const rawName = String(r[1] ?? "").trim();
      const perCarton = Number(r[2] ?? 0) || 0;
      const stock = Number(r[3] ?? 0) || 0;
      return {
        name: code && rawName ? `${code} - ${rawName}` : (rawName || code),
        code,
        rawName,
        lastPerCarton: perCarton,
        stock,
        updatedAt: Date.now()
      };
    }).filter((x) => x.name);

    const people = (staffRes.rows || []).map((r) => ({
      id: String(r[0] ?? "").trim(),
      name: String(r[1] ?? "").trim(),
      role: String(r[2] ?? "").trim()
    })).filter((p) => p.name);

    await WarehouseDB.replaceCatalog(catalogItems);
    await WarehouseDB.replacePeople(people);
    await refreshAllViews();
    if (!silent) showSyncAlert(`تم تحديث ${catalogItems.length} صنف و ${people.length} اسم من Google Sheet بنجاح.`, "success");
  } catch (err) {
    if (!silent) showSyncAlert("تعذر التحديث من Google Sheet: " + err.message, "error");
  }
}

async function syncPendingData(silent = false) {
  const { scriptUrl, secretToken } = getSettings();
  if (!scriptUrl) {
    if (!silent) showSyncAlert("يرجى إدخال رابط Google Apps Script في تبويب الإعدادات أولاً.", "error");
    return;
  }
  if (!navigator.onLine) {
    if (!silent) showSyncAlert("لا يوجد إنترنت حالياً. البيانات محفوظة محلياً.", "error");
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
        action: "warehouse_sync",
        secret: secretToken,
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
      showSyncAlert(`تم الرفع إلى Google Sheet وأرشفة الملفات في Drive بنجاح (${data.folderName || ""})`, "success");
    }
  } catch (err) {
    if (!silent) showSyncAlert("فشل الرفع: " + err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "⬆️ رفع البيانات (Google Sheet & Drive)";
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
  validCatalogList = await WarehouseDB.getCatalog();

  const pendingCount = all.filter((i) => !i.synced).length;
  document.getElementById("pendingBadge").textContent = `بانتظار الرفع: ${pendingCount}`;

  document.getElementById("itemsCatalogList").innerHTML = validCatalogList
    .map((c) => `<option value="${c.name}"></option>`)
    .join("");

  await updatePeopleDatalist();
  await renderRepsView();
  await renderDailySummary();
}
