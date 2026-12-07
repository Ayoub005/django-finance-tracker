// Live-demo database for the website. It has the same functions and the same sync
// rules as the desktop app's db.js (SQLite), but keeps everything in memory, so
// every visitor gets a fresh copy and nothing is saved anywhere.
let expenses = [];
let contacts = [];
let ledgers = [];
let nextLocalId = 1;

const isLocalId = (id) => String(id).startsWith("local_");
const localNum = (id) => Number(String(id).replace("local_", ""));
const withId = (r) => ({ ...r, id: r.server_id || `local_${r.local_id}` });
const byDateDesc = (a, b) => (b.date || "").localeCompare(a.date || "") || b.local_id - a.local_id;
const findRow = (rows, id) => (isLocalId(id) ? rows.find((r) => r.local_id === localNum(id)) : rows.find((r) => r.server_id === Number(id)));

export async function initDB() {}

// ---------- Expenses ----------
export async function cacheExpensesFromServer(serverExpenses) {
  for (const e of serverExpenses) {
    const data = {
      server_id: e.id,
      amount: parseFloat(e.amount) || 0,
      currency: e.currency || "CNY",
      amount_in_cny: parseFloat(e.amount_in_cny) || parseFloat(e.amount) || 0,
      date: e.date,
      category: e.category,
      project: e.project || "",
      payment_method: e.payment_method || "Cash",
      notes: e.notes || "",
      receipt: e.receipt || "",
      is_deleted: e.is_deleted ? 1 : 0,
      sync_status: "synced",
    };
    const row = expenses.find((x) => x.server_id === e.id);
    if (!row) expenses.push({ local_id: nextLocalId++, ...data });
    else if (row.sync_status === "synced") Object.assign(row, data); // never overwrite unsynced local changes
  }
}

export async function pruneExpensesMissingOnServer(serverExpenses) {
  const ids = new Set(serverExpenses.map((e) => Number(e.id)));
  expenses = expenses.filter((r) => !(r.server_id && r.sync_status === "synced" && !ids.has(r.server_id)));
}

export async function getLocalExpenses() {
  return expenses.filter((e) => e.is_deleted === 0).sort(byDateDesc).map(withId);
}

export async function getDeletedExpenses() {
  return expenses.filter((e) => e.is_deleted === 1).sort(byDateDesc).map(withId);
}

export async function addLocalExpense(exp, syncStatus = "pending_create", serverId = null) {
  const row = {
    local_id: nextLocalId++,
    server_id: serverId,
    amount: parseFloat(exp.amount) || 0,
    currency: exp.currency || "CNY",
    amount_in_cny: parseFloat(exp.amount_in_cny) || parseFloat(exp.amount) || 0,
    date: exp.date,
    category: exp.category,
    project: exp.project || "",
    payment_method: exp.payment_method || "Cash",
    notes: exp.notes || "",
    receipt: exp.receipt || "",
    is_deleted: 0,
    sync_status: syncStatus,
  };
  expenses.push(row);
  return row.local_id;
}

export async function markLocalExpenseDeleted(id) {
  const r = findRow(expenses, id);
  if (!r) return;
  r.is_deleted = 1;
  if (r.server_id) r.sync_status = "pending_delete";
}

export async function restoreLocalExpense(id) {
  const r = findRow(expenses, id);
  if (!r) return;
  r.is_deleted = 0;
  if (r.server_id) r.sync_status = "pending_restore";
}

export async function permanentlyDeleteLocalExpense(id) {
  const r = findRow(expenses, id);
  if (!r) return;
  if (!r.server_id) expenses = expenses.filter((x) => x !== r);
  else Object.assign(r, { is_deleted: 2, sync_status: "pending_permanent_delete" });
}

export async function removeLocalExpenseRow(localId) {
  expenses = expenses.filter((x) => x.local_id !== localId);
}

export async function getPendingExpenses() {
  return expenses.filter((e) => e.sync_status !== "synced" && !(e.sync_status === "pending_create" && e.is_deleted === 1)).map((e) => ({ ...e }));
}

export async function requeueExpenseAsCreate(localId) {
  const r = expenses.find((x) => x.local_id === localId);
  if (r) Object.assign(r, { server_id: null, is_deleted: 0, sync_status: "pending_create" });
}

export async function markExpenseSynced(localId, serverId = null) {
  const r = expenses.find((x) => x.local_id === localId);
  if (!r) return;
  if (serverId) r.server_id = serverId;
  r.sync_status = "synced";
}

// ---------- Trust Vault ----------
export async function cacheTrustVaultFromServer(serverContacts, serverLedgers) {
  for (const c of serverContacts) {
    const row = contacts.find((x) => x.server_id === c.id);
    if (row) row.name = c.name;
    else contacts.push({ local_id: nextLocalId++, server_id: c.id, name: c.name, sync_status: "synced" });
  }
  for (const l of serverLedgers) {
    const contactMatch = serverContacts.find((c) => c.id === l.contact);
    const data = {
      server_id: l.id,
      contact_server_id: typeof l.contact === "object" ? l.contact.id : l.contact,
      contact_name: l.contact_name || (contactMatch ? contactMatch.name : "Unknown Contact"),
      transaction_type: l.transaction_type,
      amount: parseFloat(l.amount) || 0,
      date: l.date,
      due_date: l.due_date || "",
      description: l.description || "",
      receipt: l.receipt || "",
      is_settled: l.is_settled ? 1 : 0,
      is_deleted: l.is_deleted ? 1 : 0,
      sync_status: "synced",
    };
    const row = ledgers.find((x) => x.server_id === l.id);
    if (!row) ledgers.push({ local_id: nextLocalId++, ...data });
    else if (row.sync_status === "synced") Object.assign(row, data);
  }
}

export async function pruneTrustVaultMissingOnServer(serverContacts, serverLedgers) {
  const lids = new Set(serverLedgers.map((l) => Number(l.id)));
  const cids = new Set(serverContacts.map((c) => Number(c.id)));
  ledgers = ledgers.filter((r) => !(r.server_id && r.sync_status === "synced" && !lids.has(r.server_id)));
  contacts = contacts.filter((r) => !(r.server_id && r.sync_status === "synced" && !cids.has(r.server_id)));
}

export async function getLocalContacts() {
  return [...contacts].sort((a, b) => a.name.localeCompare(b.name)).map(withId);
}

const ledgerOut = (r) => ({ ...withId(r), contact: r.contact_server_id });

export async function getLocalLedgers() {
  return ledgers.filter((l) => l.is_deleted === 0 && l.is_settled === 0).sort(byDateDesc).map(ledgerOut);
}

export async function getDeletedLedgers() {
  return ledgers.filter((l) => l.is_deleted === 1).sort(byDateDesc).map(ledgerOut);
}

export async function addLocalLedger(ledger, syncStatus = "pending_create", serverId = null) {
  const row = {
    local_id: nextLocalId++,
    server_id: serverId,
    contact_server_id: ledger.contact_server_id || null,
    contact_name: ledger.contact_name,
    transaction_type: ledger.transaction_type,
    amount: parseFloat(ledger.amount) || 0,
    date: ledger.date,
    due_date: ledger.due_date || "",
    description: ledger.description || "",
    receipt: ledger.receipt || "",
    is_settled: 0,
    is_deleted: 0,
    sync_status: syncStatus,
  };
  ledgers.push(row);
  return row.local_id;
}

export async function markLocalLedgerDeleted(id) {
  const r = findRow(ledgers, id);
  if (!r) return;
  r.is_deleted = 1;
  if (r.server_id) r.sync_status = "pending_delete";
}

export async function restoreLocalLedger(id) {
  const r = findRow(ledgers, id);
  if (!r) return;
  r.is_deleted = 0;
  if (r.server_id) r.sync_status = "pending_restore";
}

export async function permanentlyDeleteLocalLedger(id) {
  const r = findRow(ledgers, id);
  if (!r) return;
  if (!r.server_id) ledgers = ledgers.filter((x) => x !== r);
  else Object.assign(r, { is_deleted: 2, sync_status: "pending_permanent_delete" });
}

export async function removeLocalLedgerRow(localId) {
  ledgers = ledgers.filter((x) => x.local_id !== localId);
}

export async function getPendingLedgers() {
  return ledgers.filter((l) => l.sync_status !== "synced" && !(l.sync_status === "pending_create" && l.is_deleted === 1)).map((l) => ({ ...l }));
}

export async function requeueLedgerAsCreate(localId) {
  const r = ledgers.find((x) => x.local_id === localId);
  if (r) Object.assign(r, { server_id: null, is_deleted: 0, sync_status: "pending_create" });
}

export async function markLedgerSynced(localId, serverId = null) {
  const r = ledgers.find((x) => x.local_id === localId);
  if (!r) return;
  if (serverId) r.server_id = serverId;
  r.sync_status = "synced";
}

export async function reassignLocalExpenseCategory(oldCategory, newCategory = "General") {
  const key = String(oldCategory).trim().toLowerCase();
  expenses.forEach((e) => { if (String(e.category).trim().toLowerCase() === key) e.category = newCategory; });
}

export async function clearLocalDB() {
  expenses = [];
  ledgers = [];
  contacts = [];
}
