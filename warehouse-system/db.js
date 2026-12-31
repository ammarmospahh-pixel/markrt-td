const DB_NAME = "WarehouseOfflineDB_v2";
const DB_VERSION = 1;

function openWarehouseDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("invoices")) {
        const store = db.createObjectStore("invoices", { keyPath: "id" });
        store.createIndex("date", "date", { unique: false });
        store.createIndex("personName", "personName", { unique: false });
        store.createIndex("synced", "synced", { unique: false });
      }
      if (!db.objectStoreNames.contains("catalog")) {
        db.createObjectStore("catalog", { keyPath: "name" });
      }
      if (!db.objectStoreNames.contains("people")) {
        db.createObjectStore("people", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const WarehouseDB = {
  async saveInvoice(invoice) {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["invoices", "catalog"], "readwrite");
      tx.objectStore("invoices").put(invoice);
      const catalogStore = tx.objectStore("catalog");
      invoice.items.forEach((item) => {
        catalogStore.put({
          name: item.name,
          code: item.code || "",
          lastPerCarton: item.perCarton || 0,
          updatedAt: Date.now()
        });
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },

  async getAllInvoices() {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("invoices", "readonly");
      const req = tx.objectStore("invoices").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async markInvoicesSynced(ids) {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("invoices", "readwrite");
      const store = tx.objectStore("invoices");
      ids.forEach((id) => {
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          if (getReq.result) {
            getReq.result.synced = 1;
            store.put(getReq.result);
          }
        };
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },

  async getCatalog() {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("catalog", "readonly");
      const req = tx.objectStore("catalog").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async replaceCatalog(items) {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("catalog", "readwrite");
      const store = tx.objectStore("catalog");
      store.clear();
      items.forEach((it) => store.put(it));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },

  async getPeople() {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("people", "readonly");
      const req = tx.objectStore("people").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async replacePeople(people) {
    const db = await openWarehouseDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("people", "readwrite");
      const store = tx.objectStore("people");
      store.clear();
      people.forEach((p) => store.put(p));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
};
