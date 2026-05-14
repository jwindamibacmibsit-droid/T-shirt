import { client } from "./supabaseClient.js";
import {
  addActivityLog,
  assignDriver,
  fetchDashboardData,
  listActivityLogs,
  listDeliveries,
  listDrivers,
  listOrders,
  listProducts,
  listUsers,
  removeDelivery,
  removeOrder,
  removeOrders,
  saveOrder,
  saveProduct,
  updateDeliveryStatus,
  updateOrderStatus,
  uploadProductImage
} from "./services.js";
import { escapeHtml, formatCurrency, formatDate, normalize, qs, qsa, showStatus } from "./utils.js";

const STORE_KEYS = {
  session: "shopmate_staff_session",
  logoutAt: "shopmate_staff_logout_at",
  reauthRequired: "shopmate_staff_reauth_required",
  localLogs: "shopmate_staff_local_logs",
  support: "shopmate_staff_support",
  notifications: "shopmate_staff_notifications",
  notificationUnread: "shopmate_staff_notification_unread",
  tabSeenCounts: "shopmate_staff_tab_seen_counts",
  shipments: "shopmate_staff_shipments",
  receipts: "shopmate_customer_receipts",
  orderItemsByOrder: "shopmate_order_items_by_order",
  customerOrders: "shopmate_customer_orders",
  damagedItems: "shopmate_damaged_items"
};

const state = {
  staff: null,
  dashboard: null,
  orders: [],
  products: [],
  users: [],
  deliveries: [],
  drivers: [],
  remoteLogs: [],
  localLogs: [],
  supportItems: [],
  notifications: [],
  shipments: {},
  damagedItems: [],
  selectedSupportId: null,
  selectedDamagedItemId: null,
  receipts: [],
  productEditId: null,
  orderEditId: null,
  selectedOrderIds: [],
  orderStatusSeen: {},
  knownOrderIds: [],
  newOrderCount: 0,
  unreadNotificationCount: 0,
  activeTab: "overview",
  tabSeenCounts: {}
};
const OWN_DELIVERY_PARTNER = "Own Driver";
const LOW_STOCK_THRESHOLD = 30;

function showToast(message, tone = "ok") {
  let toast = qs("#staffToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "staffToast";
    toast.className = "toast";
    document.body.appendChild(toast);
  }

  const bg = tone === "error" ? "#b91c1c" : (tone === "warn" ? "#a16207" : "#166534");
  toast.textContent = message;
  toast.style.background = bg;
  toast.classList.remove("hidden");

  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), 1900);
}

function uid(prefix = "id") {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function metricIconSvg(kind) {
  const icons = {
    orders: '<svg viewBox="0 0 24 24"><path d="M7 4h10v16l-2-1-2 1-2-1-2 1-2-1z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
    pending: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg>',
    stock: '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3z"/><path d="M12 9v5M12 17h.01"/></svg>',
    sales: '<svg viewBox="0 0 24 24"><path d="M5 19V5"/><path d="M9 19v-6M13 19v-9M17 19V8M4 19h17"/></svg>',
    delivered: '<svg viewBox="0 0 24 24"><path d="M4 7h10v10H4z"/><path d="M14 10h3l3 3v4h-6z"/><path d="M7 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM17 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>',
    cancelled: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M9 9l6 6M15 9l-6 6"/></svg>'
  };
  return icons[kind] || icons.orders;
}

function renderMetric(kind, label, value, targetTab) {
  const actionAttrs = targetTab
    ? ` role="button" tabindex="0" data-metric-target="${targetTab}" aria-label="Open ${label}"`
    : "";
  return `
    <article class="metric metric-${kind}"${actionAttrs}>
      <span class="metric-icon" aria-hidden="true">${metricIconSvg(kind)}</span>
      <div class="metric-copy">
        <h3>${label}</h3>
        <p>${value}</p>
      </div>
    </article>
  `;
}

function openStaffTab(tab) {
  qs(`#staffNav .tab-btn[data-tab="${tab}"]`)?.click();
}

function bindMetricActions(section) {
  qsa("[data-metric-target]", section).forEach((card) => {
    const openTarget = () => {
      const target = card.dataset.metricTarget;
      if (target) openStaffTab(target);
    };

    card.addEventListener("click", openTarget);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openTarget();
      }
    });
  });
}

async function saveProductDetailsOnly(payload, id = null) {
  if (!id) return saveProduct(payload, null);

  const clean = {
    product_name: String(payload.product_name || "").trim(),
    description: String(payload.description || "").trim(),
    price: Number(payload.price || 0),
    category_id: String(payload.category_id || "").trim() || null
  };

  if (Object.prototype.hasOwnProperty.call(payload, "image_url")) {
    clean.image_url = String(payload.image_url || "").trim() || null;
  }

  const result = await client
    .from("products")
    .update(clean)
    .eq("id", id)
    .select("id")
    .maybeSingle();

  if (!result.error && !result.data?.id) {
    return { ...result, error: { message: "No product was updated. Check the product ID or Supabase update permission/RLS." } };
  }

  return result;
}

function getStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function setStorage(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function syncSelectedOrderIds() {
  const validIds = new Set((state.orders || []).map((order) => String(order?.id || "")).filter(Boolean));
  state.selectedOrderIds = state.selectedOrderIds.filter((id) => validIds.has(String(id || "")));
}

function updateMappedStore(key, updater) {
  const map = getStorage(key, {});
  const next = updater({ ...(map || {}) });
  setStorage(key, next);
}

function removeOrdersFromLocalState(orderIds = []) {
  const ids = new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map((id) => String(id || "")).filter(Boolean));
  if (!ids.size) return;

  state.orders = state.orders.filter((order) => !ids.has(String(order?.id || "")));
  state.receipts = state.receipts.filter((receipt) => !ids.has(String(receipt?.order_id || "")));

  ids.forEach((id) => {
    delete state.shipments[id];
  });
  setStorage(STORE_KEYS.shipments, state.shipments);

  updateMappedStore(STORE_KEYS.receipts, (map) => {
    Object.keys(map).forEach((key) => {
      const list = Array.isArray(map[key]) ? map[key] : [];
      map[key] = list.filter((receipt) => !ids.has(String(receipt?.order_id || "")));
    });
    return map;
  });

  updateMappedStore(STORE_KEYS.orderItemsByOrder, (map) => {
    ids.forEach((id) => {
      delete map[id];
    });
    return map;
  });

  updateMappedStore(STORE_KEYS.customerOrders, (map) => {
    Object.keys(map).forEach((key) => {
      const list = Array.isArray(map[key]) ? map[key] : [];
      map[key] = list.filter((order) => !ids.has(String(order?.id || "")));
    });
    return map;
  });

  state.knownOrderIds = state.knownOrderIds.filter((id) => !ids.has(String(id || "")));
  state.selectedOrderIds = state.selectedOrderIds.filter((id) => !ids.has(String(id || "")));
  if (ids.has(String(state.orderEditId || ""))) state.orderEditId = null;
}

async function deleteOrdersFlow(orderIds = [], label = "selected order") {
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map((id) => String(id || "")).filter(Boolean))];
  if (!ids.length) return { ok: false, count: 0 };

  const result = ids.length === 1 ? await removeOrder(ids[0]) : await removeOrders(ids);
  if (result.error) {
    showToast(`Delete failed: ${result.error.message}`, "error");
    return { ok: false, count: 0 };
  }

  removeOrdersFromLocalState(ids);
  await logAction(`Deleted ${label}: ${ids.join(", ")}.`);
  addAlert(`Deleted ${ids.length} order${ids.length === 1 ? "" : "s"}.`, "warn");
  await refreshData();
  renderOrders();
  renderSales();
  renderDelivery();
  showToast(`Deleted ${ids.length} order${ids.length === 1 ? "" : "s"}.`, "warn");
  return { ok: true, count: ids.length };
}

function flattenStoreMapRows(key) {
  return Object.values(getStorage(key, {}))
    .flatMap((value) => Array.isArray(value) ? value : [])
    .filter(Boolean);
}

function fallbackOrdersFromCustomerStore() {
  const map = getStorage(STORE_KEYS.customerOrders, {});
  const rows = Object.values(map)
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter(Boolean)
    .map((o) => ({
      id: String(o.id || uid("order")),
      user_id: o.user_id || null,
      total_amount: Number(o.total_amount || 0),
      status: String(o.status || "pending").trim().toLowerCase(),
      address: String(o.address || "").trim(),
      created_at: o.created_at || new Date().toISOString(),
      order_items: Array.isArray(o.order_items) ? o.order_items : []
    }));

  const seen = new Set();
  return rows.filter((o) => {
    const id = String(o.id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function sha256(value) {
  const enc = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function passwordMatches(inputPassword, storedPasswordHash) {
  const input = String(inputPassword || "");
  const stored = String(storedPasswordHash || "");
  if (!stored) return false;

  if (stored === input) return true;
  const hashedInput = await sha256(input);
  if (stored === hashedInput) return true;

  return false;
}


function parseProductMeta(description) {
  const text = String(description || "");
  const parts = text.split("|").map((x) => x.trim()).filter(Boolean);
  const summary = [];
  const meta = { summary: "", size: "", color: "" };

  parts.forEach((part) => {
    const lower = part.toLowerCase();
    if (lower.startsWith("size:")) {
      meta.size = part.slice(5).trim();
      return;
    }
    if (lower.startsWith("color:")) {
      meta.color = part.slice(6).trim();
      return;
    }
    summary.push(part);
  });

  meta.summary = summary.join(" | ") || text;
  return meta;
}

function composeDescription(summary, size, color) {
  const chunks = [];
  if (summary) chunks.push(summary.trim());
  if (size) chunks.push(`Size:${size.trim()}`);
  if (color) chunks.push(`Color:${color.trim()}`);
  return chunks.join(" | ");
}

function orderItemsForStockDeduction(orderId) {
  const order = state.orders.find((row) => String(row.id) === String(orderId)) || {};
  const receipt = (state.receipts || []).find((row) => String(row.order_id) === String(orderId)) || {};
  const orderItemMap = getStorage(STORE_KEYS.orderItemsByOrder, {});
  const mapItems = Array.isArray(orderItemMap[String(orderId)]) ? orderItemMap[String(orderId)] : [];
  const receiptItems = Array.isArray(receipt.items) ? receipt.items : [];
  const orderItems = Array.isArray(order.order_items) ? order.order_items : [];
  const items = receiptItems.length ? receiptItems : (orderItems.length ? orderItems : mapItems);
  const qtyByProduct = new Map();

  items.forEach((item) => {
    let productId = String(item?.product_id || "").trim();
    if (!productId) {
      const byName = state.products.find((p) => normalize(p.product_name) === normalize(item?.product || item?.product_name));
      productId = String(byName?.id || "").trim();
    }
    if (!productId) return;
    const qty = Math.max(1, Number(item?.qty || 1));
    qtyByProduct.set(productId, Number(qtyByProduct.get(productId) || 0) + qty);
  });

  return [...qtyByProduct.entries()].map(([product_id, qty]) => ({ product_id, qty }));
}

async function orderItemsForStockDeductionFromDb(orderId) {
  const { data: rawItems, error: itemsError } = await client
    .from("order_items")
    .select("product_variant_id, quantity")
    .eq("order_id", String(orderId));

  if (itemsError) {
    return { rows: [], error: itemsError.message || "Failed reading order_items." };
  }
  if (!Array.isArray(rawItems) || !rawItems.length) {
    return { rows: [], error: "No order_items rows found for this order." };
  }

  const qtyByVariant = new Map();
  rawItems.forEach((item) => {
    const variantId = String(item?.product_variant_id || "").trim();
    if (!variantId) return;
    const qty = Math.max(1, Number(item?.quantity || 1));
    qtyByVariant.set(variantId, Number(qtyByVariant.get(variantId) || 0) + qty);
  });

  const variantIds = [...qtyByVariant.keys()];
  if (!variantIds.length) {
    return { rows: [], error: "order_items has no valid product_variant_id values." };
  }

  const { data: variants, error: variantsError } = await client
    .from("product_variants")
    .select("id, product_id")
    .in("id", variantIds);

  if (variantsError) {
    return { rows: [], error: variantsError.message || "Failed reading product_variants." };
  }

  const productByVariant = new Map(
    (variants || []).map((v) => [String(v.id), String(v.product_id || "").trim() || null])
  );

  const rows = variantIds.map((variantId) => ({
    variant_id: variantId,
    product_id: productByVariant.get(variantId) || "",
    qty: Number(qtyByVariant.get(variantId) || 0)
  }));

  return { rows, error: null };
}

async function readOrderStockDeductedAt(orderId) {
  const result = await client
    .from("orders")
    .select("id, stock_deducted_at")
    .eq("id", String(orderId))
    .maybeSingle();

  if (result.error) {
    const msg = String(result.error.message || "").toLowerCase();
    if (msg.includes("stock_deducted_at") || msg.includes("column")) {
      return { data: null, error: null, columnMissing: true };
    }
    return { data: null, error: result.error, columnMissing: false };
  }

  return { data: result.data || null, error: null, columnMissing: false };
}

async function writeOrderStockDeductedAt(orderId, timestamp) {
  const result = await client
    .from("orders")
    .update({ stock_deducted_at: timestamp })
    .eq("id", String(orderId))
    .select("id, stock_deducted_at")
    .maybeSingle();

  if (result.error) {
    const msg = String(result.error.message || "").toLowerCase();
    if (msg.includes("stock_deducted_at") || msg.includes("column")) {
      return { data: null, error: null, columnMissing: true };
    }
    return { data: null, error: result.error, columnMissing: false };
  }

  return { data: result.data || null, error: null, columnMissing: false };
}

async function deductStockForDeliveredOrder(orderId) {
  const shipment = state.shipments[String(orderId)] || {};
  const orderMarker = await readOrderStockDeductedAt(orderId);
  if (orderMarker.error) {
    return { ok: false, skipped: true, message: orderMarker.error.message || "Failed reading order stock deduction state." };
  }

  if (orderMarker.data?.stock_deducted_at) {
    state.shipments[String(orderId)] = {
      ...shipment,
      stock_deducted_at_delivery: orderMarker.data.stock_deducted_at
    };
    setStorage(STORE_KEYS.shipments, state.shipments);
    const localOrder = state.orders.find((row) => String(row.id) === String(orderId));
    if (localOrder) localOrder.stock_deducted_at = orderMarker.data.stock_deducted_at;
    return { ok: true, skipped: true };
  }

  if (shipment.stock_deducted_at_delivery) {
    if (!orderMarker.columnMissing) {
      const markerSync = await writeOrderStockDeductedAt(orderId, shipment.stock_deducted_at_delivery);
      if (markerSync.error) {
        return { ok: false, skipped: true, message: markerSync.error.message || "Failed syncing stock deduction marker." };
      }
      const localOrder = state.orders.find((row) => String(row.id) === String(orderId));
      if (localOrder) localOrder.stock_deducted_at = shipment.stock_deducted_at_delivery;
    }
    return { ok: true, skipped: true };
  }

  let rows = orderItemsForStockDeduction(orderId).map((r) => ({
    product_id: String(r.product_id || "").trim(),
    variant_id: "",
    qty: Math.max(1, Number(r.qty || 1))
  }));

  // Primary source for this schema: order_items -> product_variants -> products
  if (!rows.length) {
    const dbRows = await orderItemsForStockDeductionFromDb(orderId);
    if (dbRows.error) {
      return { ok: false, skipped: true, message: dbRows.error };
    }
    rows = dbRows.rows;
  }

  if (!rows.length) {
    return { ok: false, skipped: true, message: "No product item IDs found for stock deduction." };
  }

  const qtyByVariant = new Map();
  const qtyByProduct = new Map();
  rows.forEach((row) => {
    const qty = Math.max(1, Number(row.qty || 1));
    const variantId = String(row.variant_id || "").trim();
    const productId = String(row.product_id || "").trim();

    if (variantId) qtyByVariant.set(variantId, Number(qtyByVariant.get(variantId) || 0) + qty);
    if (productId) qtyByProduct.set(productId, Number(qtyByProduct.get(productId) || 0) + qty);
  });

  const errors = [];

  for (const [variantId, qty] of qtyByVariant.entries()) {
    const readVariant = await client
      .from("product_variants")
      .select("id, stock")
      .eq("id", variantId)
      .maybeSingle();
    if (readVariant.error || !readVariant.data) {
      errors.push(readVariant.error?.message || `Variant ${variantId} not found`);
      continue;
    }
    const nextVariantStock = Math.max(0, Number(readVariant.data.stock || 0) - qty);
    const updateVariant = await client
      .from("product_variants")
      .update({ stock: nextVariantStock })
      .eq("id", variantId);
    if (updateVariant.error) {
      errors.push(updateVariant.error.message || `Failed variant stock update for ${variantId}`);
    }
  }

  for (const [productId, qty] of qtyByProduct.entries()) {
    const read = await client.from("products").select("id, stock, product_name").eq("id", productId).maybeSingle();
    if (read.error || !read.data) {
      errors.push(read.error?.message || `Product ${productId} not found`);
      continue;
    }

    const currentStock = Math.max(0, Number(read.data.stock || 0));
    const nextStock = Math.max(0, currentStock - qty);
    const update = await client.from("products").update({ stock: nextStock }).eq("id", productId);
    if (update.error) {
      errors.push(update.error.message || `Failed stock update for ${read.data.product_name || productId}`);
      continue;
    }

    const local = state.products.find((p) => String(p.id) === productId);
    if (local) local.stock = nextStock;
  }

  if (errors.length) {
    return { ok: false, skipped: false, message: errors.join("; ") };
  }

  const deductedAt = new Date().toISOString();
  state.shipments[String(orderId)] = {
    ...shipment,
    stock_deducted_at_delivery: deductedAt
  };
  setStorage(STORE_KEYS.shipments, state.shipments);

  const localOrder = state.orders.find((row) => String(row.id) === String(orderId));
  if (localOrder) localOrder.stock_deducted_at = deductedAt;

  if (!orderMarker.columnMissing) {
    const markerSync = await writeOrderStockDeductedAt(orderId, deductedAt);
    if (markerSync.error) {
      return {
        ok: false,
        skipped: false,
        message: `Stock deducted, but failed to save stock_deducted_at: ${markerSync.error.message || "Unknown error"}`
      };
    }
  }

  return { ok: true, skipped: false };
}

function addLocalLog(action) {
  const row = {
    id: uid("log"),
    action,
    created_at: new Date().toISOString(),
    actor: state.staff?.email || ""
  };
  state.localLogs.unshift(row);
  setStorage(STORE_KEYS.localLogs, state.localLogs);
}

async function logAction(action) {
  addLocalLog(action);
  if (state.staff?.email) {
    try {
      await addActivityLog(action, state.staff.email);
    } catch {
      // Keep local fallback log.
    }
  }
  renderLogs();
}

function addAlert(message, tone = "warn") {
  const row = { id: uid("alert"), message, tone, created_at: new Date().toISOString() };
  state.notifications.unshift(row);
  state.notifications = state.notifications.slice(0, 50);
  setStorage(STORE_KEYS.notifications, state.notifications);
  if (state.activeTab !== "notifications") {
    state.unreadNotificationCount = Number(state.unreadNotificationCount || 0) + 1;
    setStorage(STORE_KEYS.notificationUnread, state.unreadNotificationCount);
  }
  updateStaffTabCounts();
  renderNotifications();
}

function markStaffNotificationsAsRead() {
  state.unreadNotificationCount = 0;
  setStorage(STORE_KEYS.notificationUnread, 0);
  markStaffTabAsViewed("notifications");
  updateStaffTabCounts();
}

function saveDamagedItems() {
  setStorage(STORE_KEYS.damagedItems, state.damagedItems);
}

function productNameById(productId) {
  const product = state.products.find((row) => String(row.id) === String(productId));
  return product?.product_name || "";
}

async function addDamagedItemRecord(payload, actor = "staff") {
  const product = state.products.find((row) => String(row.id) === String(payload.product_id));
  const qty = Math.max(1, Number(payload.qty || 1));
  const row = {
    id: uid("damage"),
    order_id: String(payload.order_id || "").trim(),
    product_id: String(payload.product_id || "").trim(),
    product_variant_id: String(payload.product_variant_id || "").trim(),
    product_name: String(payload.product_name || product?.product_name || "Damaged item"),
    size: String(payload.size || "-"),
    color: String(payload.color || "-"),
    qty,
    reason: String(payload.reason || "Damaged item").trim(),
    source: actor,
    status: "reported",
    customer_name: String(payload.customer_name || "").trim(),
    customer_email: String(payload.customer_email || "").trim(),
    created_at: new Date().toISOString()
  };

  state.damagedItems.unshift(row);
  saveDamagedItems();
  addAlert(`Damaged item recorded: ${row.product_name} x${qty}.`, "warn");
  await logAction(`Recorded damaged item ${row.product_name} x${qty}.`);
  return row;
}

function statusBadge(status) {
  const value = normalize(status || "pending");
  const css = [
    "pending",
    "confirmed",
    "packed",
    "shipped",
    "delivered",
    "completed",
    "cancelled",
    "returned_damaged",
    "preparing",
    "out_for_delivery"
  ].includes(value) ? (value === "returned_damaged" ? "cancelled" : value) : "pending";
  return `<span class="badge ${escapeHtml(css)}">${escapeHtml(orderStatusLabel(status))}</span>`;
}

function orderStatusLabel(status) {
  const value = normalize(status || "pending");
  if (value === "pending") return "Pending";
  if (value === "confirmed") return "Confirmed";
  if (value === "packed") return "To Ship (Packed)";
  if (value === "shipped" || value === "out_for_delivery") return "To Receive";
  if (value === "delivered") return "Delivered";
  if (value === "completed") return "Completed";
  if (value === "cancelled") return "Cancelled";
  if (value === "returned_damaged") return "Returned Damaged";
  return String(status || "pending");
}

function driverNameById(id) {
  const row = state.drivers.find((d) => String(d.id) === String(id));
  return row?.full_name || "Unassigned";
}
function isRlsError(error) {
  const text = String(error?.message || "").toLowerCase();
  return text.includes("row-level security") || text.includes("rls") || text.includes("policy");
}


function ensureStaffAccess(user) {
  return normalize(user?.role) === "staff";
}

async function findUserByIdentifier(identifier) {
  const value = normalize(identifier);
  if (!value) return null;

  try {
    // Primary lookup: fetch users and match in JS to avoid query-operator edge cases.
    const { data, error } = await client
      .from("users")
      .select("id, full_name, email, username, phone, role, password_hash")
      .limit(1000);

    if (!error && Array.isArray(data) && data.length) {
      const match = data.find((row) => normalize(row.email) === value || normalize(row.username) === value);
      if (match) return match;
    }
  } catch {
    // Fall through to narrow email-only lookup.
  }

  try {
    // Fallback for schemas without username column.
    const { data, error } = await client
      .from("users")
      .select("id, full_name, email, phone, role, password_hash")
      .limit(1000);

    if (error || !Array.isArray(data) || !data.length) return null;
    return data.find((row) => normalize(row.email) === value) || null;
  } catch {
    return null;
  }
}

async function signInSupabaseStaff(email, password) {
  const normalizedEmail = normalize(email);
  if (!normalizedEmail || !String(password || "").trim()) {
    return { ok: false, user: null, error: null };
  }

  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: normalizedEmail,
      password: String(password || "")
    });
    if (error) return { ok: false, user: null, error };
    return { ok: true, user: data?.user || null, error: null };
  } catch (error) {
    return { ok: false, user: null, error };
  }
}

function showAuthView() {
  qs("#staffLoginView")?.classList.remove("hidden");
  qs("#staffView")?.classList.add("hidden");
}

function showStaffView() {
  qs("#staffLoginView")?.classList.add("hidden");
  qs("#staffView")?.classList.remove("hidden");
  qs("#staffIdentity").textContent = `${state.staff.full_name || "Staff"} (${state.staff.email})`;
  updateStaffTabCounts();
}

function staffHistoryCount() {
  return state.orders.filter((order) => ["delivered", "cancelled", "completed", "returned_damaged"].includes(normalize(order?.status || ""))).length;
}

function staffOpenSupportCount() {
  return state.supportItems.filter((item) => normalize(item?.status || "open") !== "resolved").length;
}

function staffDeliveryCount() {
  const shipmentIds = new Set(Object.keys(state.shipments || {}).filter(Boolean));
  const deliveryIds = new Set((state.deliveries || []).map((delivery) => String(delivery?.order_id || "")).filter(Boolean));
  return new Set([...shipmentIds, ...deliveryIds]).size;
}

function staffLogsCount() {
  return (state.remoteLogs?.length || 0) + (state.localLogs?.length || 0);
}

function staffTabBadgeCount(tab) {
  const raw = staffTabRawCount(tab);
  if (tab === "notifications") return Number(state.unreadNotificationCount || 0);
  const seen = Number(state.tabSeenCounts?.[tab] || 0);
  return Math.max(0, raw - seen);
}

function staffTabRawCount(tab) {
  if (tab === "overview") return state.orders.length;
  if (tab === "inventory") return state.products.filter((product) => Number(product?.stock || 0) <= LOW_STOCK_THRESHOLD).length;
  if (tab === "damaged") return state.damagedItems.length;
  if (tab === "products") return state.products.length;
  if (tab === "sales") return staffHistoryCount();
  if (tab === "support") return staffOpenSupportCount();
  if (tab === "notifications") return Number(state.unreadNotificationCount || 0);
  if (tab === "delivery") return staffDeliveryCount();
  if (tab === "profile") return state.staff ? 1 : 0;
  if (tab === "logs") return staffLogsCount();
  return 0;
}

function markStaffTabAsViewed(tab) {
  if (!tab || tab === "notifications") return;
  state.tabSeenCounts = {
    ...(state.tabSeenCounts || {}),
    [tab]: staffTabRawCount(tab)
  };
  setStorage(STORE_KEYS.tabSeenCounts, state.tabSeenCounts);
}

function updateStaffTabCounts() {
  qsa("#staffNav .tab-btn").forEach((btn) => {
    const tab = btn.dataset.tab || "";
    const count = staffTabBadgeCount(tab);
    if (count > 0) {
      let badge = btn.querySelector(".tab-count");
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "tab-count";
        btn.appendChild(badge);
      }
      badge.textContent = count > 99 ? "99+" : String(count);
    } else {
      btn.querySelector(".tab-count")?.remove();
    }
  });
}

function bindTabs() {
  qsa("#staffNav .tab-btn").forEach((btn) => {
    if (!btn.dataset.label) {
      btn.dataset.label = (btn.textContent || "").trim();
    }
    btn.addEventListener("click", () => {
      state.activeTab = btn.dataset.tab || "overview";
      markStaffTabAsViewed(state.activeTab);
      qsa("#staffNav .tab-btn").forEach((x) => x.classList.toggle("active", x === btn));
      qsa(".tab-section").forEach((s) => s.classList.toggle("active", s.id === btn.dataset.tab));
      qs("#staffTabTitle").textContent = btn.dataset.label || "Overview";
      if (state.activeTab === "notifications") markStaffNotificationsAsRead();
      updateStaffTabCounts();
    });
  });
}

function renderOverview() {
  const section = qs("#overview");
  const totals = state.dashboard?.totals || {};
  const low = state.products.filter((p) => Number(p.stock || 0) <= LOW_STOCK_THRESHOLD).length;
  const pending = state.orders.filter((o) => normalize(o.status) === "pending").length;
  const topItems = getTopSellingItems(5);

  section.innerHTML = `
    <div class="metrics">
      ${renderMetric("orders", "Total Orders", state.orders.length, "orders")}
      ${renderMetric("pending", "Pending Orders", pending, "orders")}
      ${renderMetric("stock", "Low Stock", low, "inventory")}
      ${renderMetric("sales", "Today Sales", formatCurrency(totals.todaySales || 0), "sales")}
    </div>
    <div class="layout-2">
      <article class="panel">
        <h3>Recent Alerts</h3>
        <div class="note-list">
          ${(state.notifications.slice(0, 8).map((n) => `<div class="note-item">${escapeHtml(n.message)}<br><span class="small">${escapeHtml(formatDate(n.created_at))}</span></div>`).join("")) || "<p class=\"small\">No alerts yet.</p>"}
        </div>
      </article>
      <article class="panel">
        <h3>Staff Reminders</h3>
        <ul>
          <li>Verify new orders before confirming.</li>
          <li>Check low stock items each shift.</li>
          <li>Coordinate packed orders with drivers.</li>
        </ul>
      </article>
    </div>
    <article class="panel">
      <h3>Top Selling Items</h3>
      <p class="small">Best-performing products based on quantity sold from non-cancelled orders.</p>
      <div class="top-sales-list">
        ${topItems.length ? topItems.map((item, index) => `
          <article class="top-sales-item">
            <div class="top-sales-rank">${index + 1}</div>
            <div class="top-sales-copy">
              <strong>${escapeHtml(item.productName || "Unnamed item")}</strong>
              <p>${escapeHtml(String(item.qty))} item${item.qty === 1 ? "" : "s"} sold</p>
            </div>
            <div class="top-sales-value">${formatCurrency(item.revenue)}</div>
          </article>
        `).join("") : `<p class="small">No sold item data available yet.</p>`}
      </div>
    </article>
  `;
  bindMetricActions(section);
}

function renderOrders() {
  const section = qs("#orders");
  if (!section) return;
  syncSelectedOrderIds();
  const customerRows = state.users.filter((row) => normalize(row.role) === "customer");
  const editing = state.orders.find((row) => String(row.id) === String(state.orderEditId)) || null;
  const allSelected = state.orders.length > 0 && state.orders.every((order) => state.selectedOrderIds.includes(String(order.id || "")));
  const customerNameById = (userId) => {
    const user = state.users.find((row) => String(row.id) === String(userId));
    return user?.full_name || user?.email || userId || "-";
  };
  const productNameByOrder = (order) => {
    const firstItem = Array.isArray(order?.order_items) ? order.order_items[0] : null;
    if (firstItem?.product) return firstItem.product;
    if (firstItem?.product_name) return firstItem.product_name;
    if (firstItem?.product_id) {
      const product = state.products.find((row) => String(row.id) === String(firstItem.product_id));
      if (product?.product_name) return product.product_name;
    }
    return "Product unavailable";
  };
  const selectedStatus = normalize(editing?.status || "pending");
  section.innerHTML = `
    <div class="layout-2">
      <form id="orderCrudForm" class="panel">
        <h3>${state.orderEditId ? "Edit Order" : "Create Order"}</h3>
        <div class="field">
          <label>Customer</label>
          <select id="orderCustomerId" required>
            <option value="">Select customer</option>
            ${customerRows.map((user) => `<option value="${escapeHtml(user.id)}" ${String(editing?.user_id || "") === String(user.id) ? "selected" : ""}>${escapeHtml(user.full_name || user.email || user.id)}</option>`).join("")}
          </select>
        </div>
        <div class="field"><label>Total Amount</label><input id="orderTotalAmount" type="number" min="0" step="0.01" value="${escapeHtml(String(editing?.total_amount ?? ""))}" required></div>
        <div class="field">
          <label>Status</label>
          <select id="orderStatus">
            <option value="pending" ${selectedStatus === "pending" ? "selected" : ""}>Pending</option>
            <option value="confirmed" ${selectedStatus === "confirmed" ? "selected" : ""}>Confirmed</option>
            <option value="packed" ${selectedStatus === "packed" ? "selected" : ""}>To Ship (Packed)</option>
            <option value="shipped" ${selectedStatus === "shipped" ? "selected" : ""}>To Receive</option>
            <option value="delivered" ${selectedStatus === "delivered" ? "selected" : ""}>Delivered</option>
            <option value="completed" ${selectedStatus === "completed" ? "selected" : ""}>Completed</option>
            <option value="cancelled" ${selectedStatus === "cancelled" ? "selected" : ""}>Cancelled</option>
            <option value="returned_damaged" ${selectedStatus === "returned_damaged" ? "selected" : ""}>Returned Damaged</option>
          </select>
        </div>
        <div class="field"><label>Address</label><input id="orderAddress" value="${escapeHtml(editing?.address || "")}" placeholder="Delivery address"></div>
        <div class="actions">
          <button class="btn" type="submit">${state.orderEditId ? "Update Order" : "Create Order"}</button>
          <button id="cancelOrderEditBtn" class="btn btn-outline" type="button" ${state.orderEditId ? "" : "style='display:none;'"}>Cancel</button>
        </div>
        <p id="orderCrudStatus" class="status"></p>
      </form>

      <article class="panel">
        <div class="panel-head panel-head-spread">
          <div>
            <h3>Order Management</h3>
            <p class="small">${state.selectedOrderIds.length} selected</p>
          </div>
          <div class="actions order-bulk-actions">
            <button id="selectAllOrdersBtn" class="btn btn-outline" type="button">${allSelected ? "Clear Selection" : "Select All"}</button>
            <button id="deleteSelectedOrdersBtn" class="btn btn-outline" type="button" ${state.selectedOrderIds.length ? "" : "disabled"}>Delete Selected</button>
            <button id="deleteAllOrdersBtn" class="btn btn-outline" type="button" ${state.orders.length ? "" : "disabled"}>Delete All</button>
          </div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th><input id="selectAllOrdersCheckbox" type="checkbox" ${allSelected ? "checked" : ""} aria-label="Select all orders"></th><th>Order ID</th><th>Customer</th><th>Product</th><th>Total</th><th>Status</th><th>Address</th><th>Date</th><th>Action</th></tr></thead>
            <tbody>
              ${state.orders.map((o) => `
                <tr>
                  <td><input data-select-order="${escapeHtml(o.id)}" type="checkbox" ${state.selectedOrderIds.includes(String(o.id || "")) ? "checked" : ""} aria-label="Select order ${escapeHtml(o.id)}"></td>
                  <td>${escapeHtml(o.id)}</td>
                  <td>${escapeHtml(customerNameById(o.user_id))}</td>
                  <td>${escapeHtml(productNameByOrder(o))}</td>
                  <td>${formatCurrency(o.total_amount)}</td>
                  <td>${statusBadge(o.status)}</td>
                  <td>${escapeHtml(o.address || "-")}</td>
                  <td>${escapeHtml(formatDate(o.created_at))}</td>
                  <td>
                    <button class="btn btn-outline" data-edit-order="${escapeHtml(o.id)}" type="button">Edit</button>
                    <button class="btn btn-outline" data-delete-order="${escapeHtml(o.id)}" type="button">Delete</button>
                  </td>
                </tr>
              `).join("") || "<tr><td colspan=\"9\">No orders found.</td></tr>"}
            </tbody>
          </table>
        </div>
      </article>
    </div>
  `;

  qs("#orderCrudForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const statusNode = qs("#orderCrudStatus");
    const payload = {
      user_id: qs("#orderCustomerId")?.value || "",
      total_amount: Number(qs("#orderTotalAmount")?.value || 0),
      status: qs("#orderStatus")?.value || "pending",
      address: qs("#orderAddress")?.value?.trim() || null
    };

    const { error } = await saveOrder(payload, state.orderEditId);
    if (error) return showStatus(statusNode, `Order save failed: ${error.message}`, "error");

    await logAction(`${state.orderEditId ? "Updated" : "Created"} order ${state.orderEditId || "(new)"}.`);
    showStatus(statusNode, `Order ${state.orderEditId ? "updated" : "created"} successfully.`, "ok");
    state.orderEditId = null;
    await refreshData();
    renderOrders();
    renderSales();
    renderDelivery();
  });

  qs("#cancelOrderEditBtn")?.addEventListener("click", () => {
    state.orderEditId = null;
    renderOrders();
  });

  qsa("button[data-edit-order]").forEach((button) => {
    button.addEventListener("click", () => {
      state.orderEditId = button.dataset.editOrder || null;
      renderOrders();
    });
  });

  qs("#selectAllOrdersBtn")?.addEventListener("click", () => {
    state.selectedOrderIds = allSelected ? [] : state.orders.map((order) => String(order.id || ""));
    renderOrders();
  });

  qs("#selectAllOrdersCheckbox")?.addEventListener("change", (event) => {
    state.selectedOrderIds = event.target.checked ? state.orders.map((order) => String(order.id || "")) : [];
    renderOrders();
  });

  qsa("input[data-select-order]").forEach((input) => {
    input.addEventListener("change", () => {
      const orderId = String(input.dataset.selectOrder || "");
      if (!orderId) return;
      if (input.checked) {
        if (!state.selectedOrderIds.includes(orderId)) state.selectedOrderIds.push(orderId);
      } else {
        state.selectedOrderIds = state.selectedOrderIds.filter((id) => id !== orderId);
      }
      renderOrders();
    });
  });

  qs("#deleteSelectedOrdersBtn")?.addEventListener("click", async () => {
    if (!state.selectedOrderIds.length) return;
    if (!confirm(`Delete ${state.selectedOrderIds.length} selected order(s)?`)) return;
    await deleteOrdersFlow(state.selectedOrderIds, "selected orders");
  });

  qs("#deleteAllOrdersBtn")?.addEventListener("click", async () => {
    if (!state.orders.length) return;
    if (!confirm(`Delete all ${state.orders.length} orders? This cannot be undone.`)) return;
    await deleteOrdersFlow(state.orders.map((order) => String(order.id || "")), "all orders");
  });

  qsa("button[data-delete-order]").forEach((button) => {
    button.addEventListener("click", async () => {
      const orderId = String(button.dataset.deleteOrder || "");
      if (!orderId) return;
      if (!confirm(`Delete order ${orderId}?`)) return;
      await deleteOrdersFlow([orderId], `order ${orderId}`);
    });
  });
}

function renderInventory() {
  const section = qs("#inventory");
  section.innerHTML = `
    <article class="panel">
      <h3>Inventory Monitoring</h3>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Product</th><th>Price</th><th>Stock</th><th>Alert</th></tr></thead>
          <tbody>
            ${state.products.map((p) => {
              const low = Number(p.stock || 0) <= LOW_STOCK_THRESHOLD;
              return `
                <tr>
                  <td>${escapeHtml(p.product_name || "Unnamed")}</td>
                  <td>${formatCurrency(p.price)}</td>
                  <td>${escapeHtml(String(p.stock ?? 0))}</td>
                  <td>${low ? '<span class="badge low">LOW STOCK</span>' : "OK"}</td>
                </tr>
              `;
            }).join("") || "<tr><td colspan=\"4\">No products found.</td></tr>"}
          </tbody>
        </table>
      </div>
    </article>
  `;
}

function renderDamagedItems() {
  const section = qs("#damaged");
  if (!section) return;

  const totalQty = state.damagedItems.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  const selectedItem = state.damagedItems.find((item) => String(item.id) === String(state.selectedDamagedItemId)) || state.damagedItems[0] || null;
  const productImageById = (productId) => state.products.find((product) => String(product.id) === String(productId))?.image_url || "";
  if (selectedItem) state.selectedDamagedItemId = selectedItem.id;
  section.innerHTML = `
    <div class="return-policy-layout">
      <form id="damagedItemForm" class="panel return-policy-form">
        <div class="panel-head return-policy-head">
          <div>
            <h3>Record Return Policy</h3>
            <p class="small">Use this for returned items or items that should not go back to sellable stock.</p>
          </div>
        </div>
        <div class="field"><label>Product</label><select id="damagedProduct" required><option value="">Select product</option>${state.products.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.product_name || p.id)}</option>`).join("")}</select></div>
        <div class="grid-2">
          <div class="field"><label>Qty</label><input id="damagedQty" type="number" min="1" value="1" required></div>
          <div class="field"><label>Order ID</label><input id="damagedOrderId" placeholder="Optional"></div>
        </div>
        <div class="field"><label>Reason</label><textarea id="damagedReason" placeholder="Example: Customer returned the item because the print was damaged" required></textarea></div>
        <button class="btn" type="submit">Save Return Policy</button>
        <p id="damagedStatus" class="status"></p>
      </form>

      <article class="panel return-policy-list-panel">
        <div class="panel-head return-policy-head">
          <div>
            <h3>Return Policy Records</h3>
            <p class="small">${state.damagedItems.length} record${state.damagedItems.length === 1 ? "" : "s"} &middot; ${totalQty} total item${totalQty === 1 ? "" : "s"}</p>
          </div>
        </div>
        <div class="return-policy-list">
          ${state.damagedItems.map((item) => `
            <article class="return-policy-item ${String(item.id) === String(state.selectedDamagedItemId) ? "is-active" : ""}">
              <button class="return-policy-card" type="button" data-damage-select="${escapeHtml(item.id)}">
                <div class="return-policy-card-top">
                  <div class="return-policy-product">
                    <img class="return-policy-thumb" src="${escapeHtml(productImageById(item.product_id) || "https://via.placeholder.com/72x72?text=No+Image")}" alt="${escapeHtml(item.product_name || productNameById(item.product_id) || "Returned item")}">
                    <div>
                      <strong>${escapeHtml(item.product_name || productNameById(item.product_id) || "Returned item")}</strong>
                    </div>
                  </div>
                  <span class="return-policy-qty">Qty ${escapeHtml(String(item.qty || 0))}</span>
                </div>
                <p>${escapeHtml(item.reason || "No reason provided.")}</p>
                <div class="return-policy-meta">
                  <span>${escapeHtml(item.order_id || "No order ID")}</span>
                  <span>${escapeHtml(item.source || "-")}</span>
                  <span>${escapeHtml(formatDate(item.created_at))}</span>
                </div>
              </button>
              <button class="btn btn-outline return-policy-delete" data-damage-delete="${escapeHtml(item.id)}" type="button">Delete</button>
            </article>
          `).join("") || `<p class="small">No return policy records yet.</p>`}
        </div>
        ${selectedItem ? `
          <section class="return-policy-detail">
            <h4>Selected Record</h4>
            <img class="return-policy-detail-image" src="${escapeHtml(productImageById(selectedItem.product_id) || "https://via.placeholder.com/240x240?text=No+Image")}" alt="${escapeHtml(selectedItem.product_name || productNameById(selectedItem.product_id) || "Returned item")}">
            <p><strong>Product:</strong> ${escapeHtml(selectedItem.product_name || productNameById(selectedItem.product_id) || "Returned item")}</p>
            <p><strong>Qty:</strong> ${escapeHtml(String(selectedItem.qty || 0))}</p>
            <p><strong>Order ID:</strong> ${escapeHtml(selectedItem.order_id || "-")}</p>
            <p><strong>Reason:</strong> ${escapeHtml(selectedItem.reason || "-")}</p>
          </section>
        ` : ""}
      </article>
    </div>
  `;

  qs("#damagedItemForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = qs("#damagedStatus");
    const productId = qs("#damagedProduct")?.value || "";
    const reason = qs("#damagedReason")?.value.trim() || "";
    if (!productId || !reason) return showStatus(status, "Product and reason are required.", "error");

    await addDamagedItemRecord({
      product_id: productId,
      qty: qs("#damagedQty")?.value || 1,
      order_id: qs("#damagedOrderId")?.value || "",
      reason
    }, "staff");
    showStatus(status, "Return policy saved.", "ok");
    state.selectedDamagedItemId = state.damagedItems[0]?.id || null;
    renderDamagedItems();
  });

  qsa("button[data-damage-select]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDamagedItemId = String(btn.dataset.damageSelect || "");
      renderDamagedItems();
    });
  });

  qsa("button[data-damage-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = String(btn.dataset.damageDelete || "");
      const item = state.damagedItems.find((row) => String(row.id) === id);
      if (!item) return;
      if (!confirm(`Delete damaged record for ${item.product_name || "item"}?`)) return;
      state.damagedItems = state.damagedItems.filter((row) => String(row.id) !== id);
      if (String(state.selectedDamagedItemId) === id) {
        state.selectedDamagedItemId = state.damagedItems[0]?.id || null;
      }
      saveDamagedItems();
      await logAction(`Deleted damaged item record ${id}.`);
      renderDamagedItems();
    });
  });
}

function renderProducts() {
  const section = qs("#products");

  section.innerHTML = `
    <div class="layout-2">
      <form id="productForm" class="panel">
        <h3>${state.productEditId ? "Edit Product" : "Add New Product"}</h3>
        <div class="field"><label>Name</label><input id="staffProductName" required></div>
        <div class="field"><label>Price</label><input id="staffProductPrice" type="number" min="0" step="0.01" required></div>
        <div class="field"><label>Size</label><input id="staffProductSize" placeholder="S, M, L"></div>
        <div class="field"><label>Color</label><input id="staffProductColor" placeholder="Black"></div>
        <div class="field"><label>Description</label><textarea id="staffProductDescription"></textarea></div>
        <div class="field"><label>Image</label><input id="staffProductImage" type="file" accept="image/*"></div>
        <div class="actions">
          <button class="btn" type="submit">${state.productEditId ? "Update Product" : "Save Product"}</button>
          <button id="cancelProductEdit" class="btn btn-outline" type="button">Cancel</button>
        </div>
        <p id="staffProductStatus" class="status"></p>
      </form>

      <article class="panel">
        <h3>Products</h3>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Name</th><th>Price</th><th>Stock</th><th>Size</th><th>Color</th><th>Action</th></tr></thead>
            <tbody>
              ${state.products.map((p) => {
                const meta = parseProductMeta(p.description);
                return `
                  <tr>
                    <td>${escapeHtml(p.product_name || "Unnamed")}</td>
                    <td>${formatCurrency(p.price)}</td>
                    <td>${escapeHtml(String(p.stock ?? 0))}</td>
                    <td>${escapeHtml(meta.size || "-")}</td>
                    <td>${escapeHtml(meta.color || "-")}</td>
                    <td><button class="btn btn-outline" data-edit-product="${escapeHtml(p.id)}" type="button">Edit</button></td>
                  </tr>
                `;
              }).join("") || "<tr><td colspan=\"6\">No products found.</td></tr>"}
            </tbody>
          </table>
        </div>
      </article>
    </div>
  `;

  qsa("button[data-edit-product]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.editProduct;
      const item = state.products.find((p) => p.id === id);
      if (!item) return;
      const meta = parseProductMeta(item.description);
      state.productEditId = id;
      renderProducts();
      qs("#staffProductName").value = item.product_name || "";
      qs("#staffProductPrice").value = Number(item.price || 0);
      qs("#staffProductSize").value = meta.size || "";
      qs("#staffProductColor").value = meta.color || "";
      qs("#staffProductDescription").value = meta.summary || "";
    });
  });

  qs("#cancelProductEdit")?.addEventListener("click", () => {
    state.productEditId = null;
    renderProducts();
  });

  qs("#productForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#staffProductStatus");
    const name = qs("#staffProductName").value.trim();
    const price = Number(qs("#staffProductPrice").value || 0);
    const size = qs("#staffProductSize").value.trim();
    const color = qs("#staffProductColor").value.trim();
    const summary = qs("#staffProductDescription").value.trim();
    const file = qs("#staffProductImage").files?.[0];
    const existing = state.products.find((p) => p.id === state.productEditId);
    const stock = Number(existing?.stock || 0);

    if (!name) return showStatus(status, "Product name is required.", "error");

    let image_url = null;
    if (file) {
      const uploaded = await uploadProductImage(file);
      if (uploaded.error) return showStatus(status, `Image upload failed: ${uploaded.error.message}`, "error");
      image_url = uploaded.url;
    }

    const payload = {
      product_name: name,
      price,
      stock,
      description: composeDescription(summary, size, color),
      category_id: existing?.category_id || null
    };

    if (!state.productEditId || image_url) {
      payload.image_url = image_url || null;
    }

    const { error } = await saveProductDetailsOnly(payload, state.productEditId);
    if (error) return showStatus(status, `Save failed: ${error.message}`, "error");

    showStatus(status, state.productEditId ? "Product updated." : "Product saved.", "ok");
    await logAction(`${state.productEditId ? "Updated" : "Added"} product ${name}.`);
    state.productEditId = null;
    await refreshData();
    renderProducts();
  });
}

function renderProcessing() {
  const section = qs("#processing");
  if (!section) return;
  const rows = state.orders.filter((o) => ["pending", "confirmed"].includes(normalize(o.status)));

  section.innerHTML = `
    <article class="panel">
      <h3>Order Processing</h3>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Packed</th><th>Order</th><th>Status</th><th>Total</th><th>Address</th><th>Action</th></tr></thead>
          <tbody>
            ${rows.map((o) => `
              <tr>
                <td><input type="checkbox" data-packed-order="${escapeHtml(o.id)}"></td>
                <td>${escapeHtml(o.id)}</td>
                <td>${statusBadge(o.status)}</td>
                <td>${formatCurrency(o.total_amount)}</td>
                <td>${escapeHtml(o.address || "-")}</td>
                <td><button class="btn" data-pack-order="${escapeHtml(o.id)}" type="button">Mark Packed</button></td>
              </tr>
            `).join("") || "<tr><td colspan=\"6\">No active orders.</td></tr>"}
          </tbody>
        </table>
      </div>
    </article>
  `;

  qsa("button[data-pack-order]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.packOrder;
      if (!qs(`input[data-packed-order=\"${orderId}\"]`)?.checked) {
        return showToast("Confirm packed items before processing.", "warn");
      }

      const { data, error } = await updateOrderStatus(orderId, "packed");
      if (error) return showToast(`Process update failed: ${error.message}`, "error");
      if (!data?.id) {
        showToast("Process update was blocked (no row updated). Check database permissions.", "error");
        await refreshData();
        renderProcessing();
        renderOrders();
        return;
      }

      const row = state.orders.find((o) => o.id === orderId);
      if (row) row.status = "packed";
      addAlert(`Order ${orderId} is now packed.`, "ok");
      await logAction(`Packed order ${orderId}.`);
      await refreshData();
      renderProcessing();
      renderOrders();
    });
  });
}

function renderSales() {
  const section = qs("#sales");
  const delivered = state.orders.filter((o) => normalize(o.status) === "delivered");
  const historyRows = state.orders
    .filter((o) => ["delivered", "cancelled"].includes(normalize(o.status)))
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  const total = delivered.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
  const topItems = getTopSellingItems(5);

  section.innerHTML = `
    <div class="metrics">
      ${renderMetric("delivered", "Delivered Orders", delivered.length, "orders")}
      ${renderMetric("cancelled", "Cancelled Orders", historyRows.filter((o) => normalize(o.status) === "cancelled").length, "orders")}
      ${renderMetric("sales", "Revenue (Delivered)", formatCurrency(total), "sales")}
      ${renderMetric("sales", "Today Sales", formatCurrency(state.dashboard?.totals?.todaySales || 0), "sales")}
    </div>
    <article class="panel">
      <h3>Top Selling Items</h3>
      <p class="small">Ranked by sold quantity using order item data from non-cancelled orders.</p>
      <div class="top-sales-list">
        ${topItems.length ? topItems.map((item, index) => `
          <article class="top-sales-item">
            <div class="top-sales-rank">${index + 1}</div>
            <div class="top-sales-copy">
              <strong>${escapeHtml(item.productName || "Unnamed item")}</strong>
              <p>${escapeHtml(String(item.qty))} item${item.qty === 1 ? "" : "s"} sold</p>
            </div>
            <div class="top-sales-value">${formatCurrency(item.revenue)}</div>
          </article>
        `).join("") : `<p class="small">No sold item data available yet.</p>`}
      </div>
    </article>
    <article class="panel">
      <h3>Purchase History</h3>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Order</th><th>Total</th><th>Status</th><th>Date</th><th>Action</th></tr></thead>
          <tbody>
            ${historyRows.map((o) => `
              <tr>
                <td>${escapeHtml(o.id)}</td>
                <td>${formatCurrency(o.total_amount)}</td>
                <td>${statusBadge(o.status)}</td>
                <td>${escapeHtml(formatDate(o.created_at))}</td>
                <td>
                  <button class="btn btn-outline" data-history-edit="${escapeHtml(o.id)}" type="button">Edit</button>
                  <button class="btn btn-outline" data-history-delete="${escapeHtml(o.id)}" type="button">Delete</button>
                </td>
              </tr>
            `).join("") || "<tr><td colspan=\"5\">No delivered or cancelled orders yet.</td></tr>"}
          </tbody>
        </table>
      </div>
    </article>
  `;
  bindMetricActions(section);

  qsa("button[data-history-edit]").forEach((button) => {
    button.addEventListener("click", () => {
      state.orderEditId = button.dataset.historyEdit || null;
      qs('#staffNav .tab-btn[data-tab="orders"]')?.click();
      renderOrders();
    });
  });

  qsa("button[data-history-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const orderId = String(button.dataset.historyDelete || "");
      if (!orderId) return;
      if (!confirm(`Delete order ${orderId} from history?`)) return;

      const { error } = await removeOrder(orderId);
      if (error) return showToast(`Delete failed: ${error.message}`, "error");

      delete state.shipments[orderId];
      setStorage(STORE_KEYS.shipments, state.shipments);
      await logAction(`Deleted history order ${orderId}.`);
      addAlert(`History order ${orderId} deleted.`, "warn");
      if (String(state.orderEditId || "") === orderId) state.orderEditId = null;
      await refreshData();
      renderSales();
      renderOrders();
      renderDelivery();
    });
  });
}

function getTopSellingItems(limit = 5) {
  const sold = new Map();
  const validOrders = state.orders.filter((order) => normalize(order.status) !== "cancelled");

  validOrders.forEach((order) => {
    const items = Array.isArray(order.order_items) ? order.order_items : [];
    items.forEach((item) => {
      const productId = String(item?.product_id || "").trim();
      const fallbackName = item?.product || item?.product_name || state.products.find((row) => String(row.id) === productId)?.product_name || "Unnamed item";
      const key = productId || normalize(fallbackName);
      const qty = Math.max(0, Number(item?.qty || item?.quantity || 0));
      const revenue = Number(item?.subtotal || 0) || (Number(item?.price || 0) * qty);

      if (!key || !qty) return;

      const current = sold.get(key) || {
        productId,
        productName: fallbackName,
        qty: 0,
        revenue: 0
      };

      current.productId = current.productId || productId;
      current.productName = current.productName || fallbackName;
      current.qty += qty;
      current.revenue += revenue;
      sold.set(key, current);
    });
  });

  return [...sold.values()]
    .sort((a, b) => {
      if (b.qty !== a.qty) return b.qty - a.qty;
      if (b.revenue !== a.revenue) return b.revenue - a.revenue;
      return String(a.productName || "").localeCompare(String(b.productName || ""));
    })
    .slice(0, limit);
}

function renderSupport() {
  const section = qs("#support");
  const openItems = state.supportItems.filter((item) => normalize(item.status || "open") !== "resolved");
  const resolvedItems = state.supportItems.filter((item) => normalize(item.status || "open") === "resolved");
  const selectedItem = state.supportItems.find((item) => String(item.id) === String(state.selectedSupportId || "")) || null;
  section.innerHTML = `
    <div class="layout-2">
      <form id="supportForm" class="panel">
        <h3>Customer Assistance</h3>
        <input id="supportRecordId" type="hidden" value="${escapeHtml(selectedItem?.id || "")}">
        <div class="field"><label>Customer Name</label><input id="supportCustomer" required value="${escapeHtml(selectedItem?.customer || "")}"></div>
        <div class="field"><label>Customer Email</label><input id="supportCustomerEmail" value="${escapeHtml(selectedItem?.customer_email || "")}" readonly></div>
        <div class="field"><label>Issue</label><textarea id="supportIssue" required>${escapeHtml(selectedItem?.issue || "")}</textarea></div>
        <div class="field"><label>Resolution</label><textarea id="supportResolution" placeholder="Optional">${escapeHtml(selectedItem?.resolution || "")}</textarea></div>
        <div class="note-item">
          <strong>Status:</strong> ${escapeHtml(selectedItem ? (normalize(selectedItem.status || "open") === "resolved" ? "Resolved" : "Open") : "New record")}<br>
          <span class="small">Created: ${escapeHtml(selectedItem?.created_at ? formatDate(selectedItem.created_at) : "-")}</span>
          ${selectedItem?.resolved_at ? `<br><span class="small">Resolved: ${escapeHtml(formatDate(selectedItem.resolved_at))}</span>` : ""}
        </div>
        <div class="actions">
          <button class="btn" type="submit">${selectedItem ? "Update Assistance Record" : "Save Assistance Record"}</button>
          <button id="supportClearBtn" class="btn btn-outline" type="button">Clear Form</button>
        </div>
        <p id="supportStatus" class="status"></p>
      </form>

      <article class="panel">
        <h3>Assistance Queue</h3>
        <p class="small">${openItems.length} open issue${openItems.length === 1 ? "" : "s"} &middot; ${resolvedItems.length} resolved</p>
        <div class="note-list">
          ${state.supportItems.map((item) => `
            <div class="note-item">
              <div class="support-card-head">
                <strong>${escapeHtml(item.customer)}</strong>
                <span class="badge ${normalize(item.status || "open") === "resolved" ? "completed" : "pending"}">${escapeHtml(normalize(item.status || "open") === "resolved" ? "Resolved" : "Open")}</span>
              </div>
              ${item.customer_email ? `<span class="small">${escapeHtml(item.customer_email)}</span><br>` : ""}
              <p>${escapeHtml(item.issue)}</p>
              <span class="small">Resolution: ${escapeHtml(item.resolution || "Pending")}</span><br>
              <span class="small">Created: ${escapeHtml(formatDate(item.created_at))}</span>
              ${item.resolved_at ? `<br><span class="small">Resolved: ${escapeHtml(formatDate(item.resolved_at))}</span>` : ""}
              <div class="support-actions">
                <button class="btn btn-outline" data-support-open="${escapeHtml(item.id)}" type="button">Open</button>
                ${normalize(item.status || "open") === "resolved"
                  ? `<button class="btn btn-outline" data-support-reopen="${escapeHtml(item.id)}" type="button">Reopen</button>`
                  : `<button class="btn" data-support-resolve="${escapeHtml(item.id)}" type="button">Mark Resolved</button>`}
                <button class="btn btn-outline" data-support-delete="${escapeHtml(item.id)}" type="button">Delete</button>
              </div>
            </div>
          `).join("") || "<p class=\"small\">No inquiries yet.</p>"}
        </div>
      </article>
    </div>
  `;

  qs("#supportForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const existingId = qs("#supportRecordId").value.trim();
    const customer = qs("#supportCustomer").value.trim();
    const customerEmail = normalize(qs("#supportCustomerEmail").value);
    const issue = qs("#supportIssue").value.trim();
    const resolution = qs("#supportResolution").value.trim();
    if (!customer || !issue) return showStatus(qs("#supportStatus"), "Customer name and issue are required.", "error");

    if (existingId) {
      const item = state.supportItems.find((row) => String(row.id) === existingId);
      if (!item) return showStatus(qs("#supportStatus"), "Selected assistance record was not found.", "error");
      item.customer = customer;
      item.customer_email = customerEmail;
      item.issue = issue;
      item.resolution = resolution;
      item.status = resolution ? "resolved" : "open";
      item.resolved_at = resolution ? (item.resolved_at || new Date().toISOString()) : "";
      item.updated_at = new Date().toISOString();
    } else {
      state.supportItems.unshift({
        id: uid("issue"),
        customer,
        customer_email: customerEmail,
        issue,
        resolution,
        status: resolution ? "resolved" : "open",
        resolved_at: resolution ? new Date().toISOString() : "",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    }

    setStorage(STORE_KEYS.support, state.supportItems);
    state.selectedSupportId = existingId || state.supportItems[0]?.id || null;
    showToast(existingId ? "Assistance record updated." : "Assistance record saved.", "ok");
    addAlert(`${existingId ? "Updated" : "New"} customer issue recorded for ${customer}.`, existingId ? "ok" : "warn");
    await logAction(`${existingId ? "Updated" : "Handled"} customer assistance for ${customer}.`);
    renderSupport();
  });

  qs("#supportClearBtn")?.addEventListener("click", () => {
    state.selectedSupportId = null;
    renderSupport();
  });

  qsa("button[data-support-open]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedSupportId = String(btn.dataset.supportOpen || "");
      renderSupport();
    });
  });

  qsa("button[data-support-resolve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const item = state.supportItems.find((row) => String(row.id) === String(btn.dataset.supportResolve));
      if (!item) return;
      state.selectedSupportId = item.id;
      item.resolution = item.resolution || "Resolved by staff.";
      item.status = "resolved";
      item.resolved_at = item.resolved_at || new Date().toISOString();
      item.updated_at = new Date().toISOString();
      setStorage(STORE_KEYS.support, state.supportItems);
      addAlert(`Customer issue opened for resolution for ${item.customer}.`, "ok");
      await logAction(`Opened customer assistance record for ${item.customer}.`);
      renderSupport();
    });
  });

  qsa("button[data-support-reopen]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const item = state.supportItems.find((row) => String(row.id) === String(btn.dataset.supportReopen));
      if (!item) return;
      item.status = "open";
      item.resolved_at = "";
      item.updated_at = new Date().toISOString();
      state.selectedSupportId = item.id;
      setStorage(STORE_KEYS.support, state.supportItems);
      addAlert(`Customer issue reopened for ${item.customer}.`, "warn");
      await logAction(`Reopened customer assistance for ${item.customer}.`);
      renderSupport();
    });
  });

  qsa("button[data-support-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const item = state.supportItems.find((row) => String(row.id) === String(btn.dataset.supportDelete));
      if (!item) return;
      if (!confirm(`Delete assistance record for ${item.customer}?`)) return;
      state.supportItems = state.supportItems.filter((row) => String(row.id) !== String(item.id));
      if (String(state.selectedSupportId || "") === String(item.id)) state.selectedSupportId = null;
      setStorage(STORE_KEYS.support, state.supportItems);
      addAlert(`Customer assistance record deleted for ${item.customer}.`, "warn");
      await logAction(`Deleted customer assistance record for ${item.customer}.`);
      renderSupport();
    });
  });
}

function renderNotifications() {
  if (state.activeTab === "notifications" && state.unreadNotificationCount > 0) {
    markStaffNotificationsAsRead();
  }
  const section = qs("#notifications");
  section.innerHTML = `
    <article class="panel">
      <h3>Notification System</h3>
      <div class="note-list">
        ${state.notifications.map((n) => `<div class="note-item">${escapeHtml(n.message)}<br><span class="small">${escapeHtml(formatDate(n.created_at))}</span></div>`).join("") || "<p class=\"small\">No notifications yet.</p>"}
      </div>
    </article>
  `;
}

function renderProfile() {
  const section = qs("#profile");
  const staff = state.staff || {};

  section.innerHTML = `
    <form id="staffProfileForm" class="panel">
      <h3>Account Management</h3>
      <div class="field"><label>Full Name</label><input id="staffProfileName" value="${escapeHtml(staff.full_name || "")}" required></div>
      <div class="field"><label>Email</label><input id="staffProfileEmail" value="${escapeHtml(staff.email || "")}" readonly></div>
      <div class="field"><label>Phone</label><input id="staffProfilePhone" value="${escapeHtml(staff.phone || "")}"></div>
      <div class="field"><label>Role</label><input value="${escapeHtml(staff.role || "staff")}" readonly></div>
      <button class="btn" type="submit">Update Profile</button>
      <p id="staffProfileStatus" class="status"></p>
    </form>
  `;

  qs("#staffProfileForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#staffProfileStatus");
    const full_name = qs("#staffProfileName").value.trim();
    const phone = qs("#staffProfilePhone").value.trim();

    const { error } = await client.from("users").update({ full_name, phone }).eq("id", state.staff.id);
    if (error) return showStatus(status, `Update failed: ${error.message}`, "error");

    state.staff.full_name = full_name;
    state.staff.phone = phone;
    setStorage(STORE_KEYS.session, { email: state.staff.email });
    qs("#staffIdentity").textContent = `${state.staff.full_name || "Staff"} (${state.staff.email})`;
    showStatus(status, "Profile updated.", "ok");
    await logAction("Updated staff profile.");
  });
}

function renderLogs() {
  const section = qs("#logs");
  const rows = [
    ...state.remoteLogs.map((l) => ({ action: l.action, created_at: l.created_at })),
    ...state.localLogs.map((l) => ({ action: l.action, created_at: l.created_at }))
  ].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  section.innerHTML = `
    <article class="panel">
      <h3>Activity Logging</h3>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Action</th><th>Date</th></tr></thead>
          <tbody>
            ${rows.map((r) => `<tr><td>${escapeHtml(r.action || "-")}</td><td>${escapeHtml(formatDate(r.created_at))}</td></tr>`).join("") || "<tr><td colspan=\"2\">No activity yet.</td></tr>"}
          </tbody>
        </table>
      </div>
    </article>
  `;
}

function renderDelivery() {
  const section = qs("#delivery");
  const deliveryByOrder = Object.fromEntries(state.deliveries.map((d) => [String(d.order_id), d]));
  const userById = Object.fromEntries(state.users.map((user) => [String(user.id || ""), user]));
  const receiptByOrder = Object.fromEntries((state.receipts || []).map((receipt) => [String(receipt.order_id || ""), receipt]));

  const renderDeliveryRow = (o) => {
    const d = deliveryByOrder[String(o.id)] || {};
    const shipment = state.shipments[String(o.id)] || {};
    const customer = userById[String(o.user_id)] || {};
    const receipt = receiptByOrder[String(o.id)] || {};
    const receiptItems = Array.isArray(receipt.items) ? receipt.items : [];
    const orderItems = Array.isArray(o.order_items) ? o.order_items : [];
    const items = receiptItems.length ? receiptItems : orderItems;
    const itemCards = items.slice(0, 4).map((item) => {
      const productId = String(item.product_id || "");
      const product = state.products.find((p) => String(p.id) === productId);
      const imageUrl = item.image_url || product?.image_url || "https://via.placeholder.com/48x48?text=Item";
      const title = item.product || item.product_name || product?.product_name || "Item";
      const qty = Number(item.qty || 1);
      return `
        <span class="purchase-item-card">
          <img class="purchase-item-thumb" src="${escapeHtml(imageUrl)}" alt="${escapeHtml(title)}">
          <span class="small">${escapeHtml(title)} x${escapeHtml(String(qty))}</span>
        </span>
      `;
    }).join("");
    const customerName = customer.full_name || receipt.customer_name || "Customer";
    const customerEmail = customer.email || "";
    const customerPhone = customer.phone || "";
    const address = o.address || receipt.address || "-";
    const itemSummary = items.length
      ? items.slice(0, 3).map((item) => `${item.product || item.product_name || "Item"} x${item.qty || 1}`).join(", ")
      : "No item details yet";
    const extraItemCount = Math.max(0, items.length - 3);
    const driverIdValue = shipment.driver_id || d.driver_id || "";
    const status = normalize(d.delivery_status || shipment.delivery_status || o.status || "preparing");
    const assignmentGroup = driverIdValue ? "assigned" : "unassigned";
    const submittedProofUrl = shipment.driver_submitted_proof_url || "";
    const confirmedProofUrl = shipment.delivery_proof_url || "";
    const confirmedProofName = shipment.delivery_proof_name || "";
    const proofStatus = normalize(shipment.proof_status || (confirmedProofUrl ? "confirmed" : (submittedProofUrl ? "submitted" : "pending")));
    return `
      <tr data-delivery-view-group="${escapeHtml(assignmentGroup)}" data-delivery-status-value="${escapeHtml(status)}">
        <td>
          <strong>${escapeHtml(o.id)}</strong><br>
          <span class="small">Customer: ${escapeHtml(customerName)}</span><br>
          ${customerEmail ? `<span class="small">Email: ${escapeHtml(customerEmail)}</span><br>` : ""}
          ${customerPhone ? `<span class="small">Phone: ${escapeHtml(customerPhone)}</span><br>` : ""}
          <span class="small">Address: ${escapeHtml(address)}</span><br>
          <span class="small">Items: ${escapeHtml(itemSummary)}${extraItemCount ? ` +${extraItemCount} more` : ""}</span><br>
          ${itemCards ? `<div class="purchase-item-grid">${itemCards}</div>` : ""}
          <span class="small">Total: ${formatCurrency(o.total_amount || receipt.total_amount || 0)}</span>
        </td>
        <td>${escapeHtml(OWN_DELIVERY_PARTNER)}</td>
        <td>${escapeHtml(driverNameById(driverIdValue))}</td>
        <td>${escapeHtml(shipment.tracking_no || "-")}</td>
        <td>${escapeHtml(status)}</td>
        <td>
          <select data-delivery-driver="${escapeHtml(o.id)}">
            <option value="">Unassigned</option>
            ${state.drivers.map((x) => `<option value="${escapeHtml(x.id)}" ${String(x.id) === String(driverIdValue) ? "selected" : ""}>${escapeHtml(x.full_name || x.id)}</option>`).join("")}
          </select>
          <input data-delivery-tracking="${escapeHtml(o.id)}" placeholder="Tracking No." value="${escapeHtml(shipment.tracking_no || "")}">
          <button class="btn btn-outline" data-assign-driver="${escapeHtml(o.id)}" type="button">Save</button>
        </td>
        <td>
          ${submittedProofUrl
            ? `<a class="btn btn-outline" href="${escapeHtml(submittedProofUrl)}" target="_blank" rel="noreferrer">View Submitted</a>`
            : `<span class="small">No proof uploaded yet</span>`}
          <br>
          <span class="small">${escapeHtml(proofStatus === "confirmed" ? "Confirmed by staff" : (proofStatus === "submitted" ? "Waiting for staff confirmation" : "No pending proof"))}</span>
          ${confirmedProofUrl ? `<br><a href="${escapeHtml(confirmedProofUrl)}" target="_blank" rel="noreferrer">Current customer proof</a>` : ""}
          ${submittedProofUrl && proofStatus !== "confirmed"
            ? `<br><button class="btn" data-confirm-proof="${escapeHtml(o.id)}" type="button">Confirm Proof</button>`
            : `${confirmedProofName ? `<br><span class="small">${escapeHtml(confirmedProofName)}</span>` : ""}`}
        </td>
        <td>
          <select data-delivery-status="${escapeHtml(o.id)}">
            <option value="preparing" ${status === "preparing" ? "selected" : ""}>Preparing</option>
            <option value="out_for_delivery" ${status === "out_for_delivery" ? "selected" : ""}>Out for delivery</option>
            <option value="delivered" ${status === "delivered" ? "selected" : ""}>Delivered</option>
            <option value="cancelled" ${status === "cancelled" ? "selected" : ""}>Cancelled</option>
          </select>
          <button class="btn" data-save-delivery="${escapeHtml(o.id)}" type="button">Save</button>
        </td>
        <td><button class="btn btn-outline" data-delete-delivery="${escapeHtml(o.id)}" type="button">Delete</button></td>
      </tr>
    `;
  };

  const unassignedOrders = state.orders.filter((o) => {
    const d = deliveryByOrder[String(o.id)] || {};
    const shipment = state.shipments[String(o.id)] || {};
    return !(shipment.driver_id || d.driver_id);
  });
  const assignedOrders = state.orders.filter((o) => {
    const d = deliveryByOrder[String(o.id)] || {};
    const shipment = state.shipments[String(o.id)] || {};
    return Boolean(shipment.driver_id || d.driver_id);
  });

  const tableHead = `<thead><tr><th>Order / Customer Purchase</th><th>Partner</th><th>Driver</th><th>Tracking</th><th>Delivery Status</th><th>Assign / Connect</th><th>Driver Proof Review</th><th>Update Status</th><th>Delete</th></tr></thead>`;

  section.innerHTML = `
    <article class="panel">
      <h3>Order Fulfillment</h3>
      <div class="delivery-view-controls">
        <button class="btn btn-outline delivery-filter-btn active" data-delivery-view="all" type="button">All Orders</button>
        <button class="btn btn-outline delivery-filter-btn" data-delivery-view="unassigned" type="button">Unassigned Only</button>
        <button class="btn btn-outline delivery-filter-btn" data-delivery-view="assigned" type="button">Assigned Only</button>
      </div>
      <div class="delivery-view-controls">
        <button class="btn btn-outline delivery-filter-btn active" data-delivery-status-filter="all" type="button">All Status</button>
        <button class="btn btn-outline delivery-filter-btn" data-delivery-status-filter="out_for_delivery" type="button">Out for delivery</button>
        <button class="btn btn-outline delivery-filter-btn" data-delivery-status-filter="delivered" type="button">Delivered</button>
        <button class="btn btn-outline delivery-filter-btn" data-delivery-status-filter="cancelled" type="button">Cancelled</button>
      </div>
      <div id="unassignedOrdersPanel">
      <h4>Unassigned Orders</h4>
      <div class="table-scroll">
        <table>
          ${tableHead}
          <tbody>
            ${unassignedOrders.map(renderDeliveryRow).join("") || "<tr><td colspan=\"9\">No unassigned orders.</td></tr>"}
          </tbody>
        </table>
      </div>
      </div>
      <div id="assignedOrdersPanel">
      <h4 style="margin-top:12px;">Assigned Orders</h4>
      <div class="table-scroll">
        <table>
          ${tableHead}
          <tbody>
            ${assignedOrders.map(renderDeliveryRow).join("") || "<tr><td colspan=\"9\">No assigned orders yet.</td></tr>"}
          </tbody>
        </table>
      </div>
      </div>
    </article>
  `;

  let activeView = "all";
  let activeStatusFilter = "all";

  const applyDeliveryFilters = () => {
    const view = activeView;
    const statusFilter = activeStatusFilter;
    const showUnassigned = view !== "assigned";
    const showAssigned = view !== "unassigned";
    qs("#unassignedOrdersPanel")?.classList.toggle("hidden", !showUnassigned);
    qs("#assignedOrdersPanel")?.classList.toggle("hidden", !showAssigned);
    qsa("button[data-delivery-view]").forEach((button) => {
      button.classList.toggle("active", button.dataset.deliveryView === view);
    });
    qsa("button[data-delivery-status-filter]").forEach((button) => {
      button.classList.toggle("active", button.dataset.deliveryStatusFilter === statusFilter);
    });
    qsa("tr[data-delivery-view-group]").forEach((row) => {
      const rowView = row.dataset.deliveryViewGroup || "";
      const rowStatus = row.dataset.deliveryStatusValue || "";
      const viewMatch = view === "all" || rowView === view;
      const statusMatch = statusFilter === "all" || rowStatus === statusFilter;
      row.classList.toggle("hidden", !(viewMatch && statusMatch));
    });
  };

  qsa("button[data-delivery-view]").forEach((button) => {
    button.addEventListener("click", () => {
      activeView = button.dataset.deliveryView || "all";
      applyDeliveryFilters();
    });
  });

  qsa("button[data-delivery-status-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      activeStatusFilter = button.dataset.deliveryStatusFilter || "all";
      applyDeliveryFilters();
    });
  });

  applyDeliveryFilters();

  qsa("button[data-assign-driver]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.assignDriver;
      const driverId = qs(`select[data-delivery-driver=\"${orderId}\"]`)?.value || null;
      const trackingNo = qs(`input[data-delivery-tracking=\"${orderId}\"]`)?.value.trim() || "";

      const assignedDriver = driverId;
      const { error } = await assignDriver(orderId, assignedDriver);
      if (error && !isRlsError(error)) return showToast(`Delivery connection failed: ${error.message}`, "error");

      state.shipments[String(orderId)] = {
        ...(state.shipments[String(orderId)] || {}),
        partner: "own",
        driver_id: assignedDriver,
        tracking_no: trackingNo,
        updated_at: new Date().toISOString(),
        sync_mode: error ? "local" : "remote"
      };
      setStorage(STORE_KEYS.shipments, state.shipments);

      if (error) {
        showToast("Saved locally only (RLS blocked database write).", "warn");
      }

      if (assignedDriver) {
        addAlert(`Driver assigned for order ${orderId}.`, "ok");
        await logAction(`Assigned driver for order ${orderId}${trackingNo ? ` (Tracking: ${trackingNo})` : ""}.`);
      } else {
        addAlert(`Driver unassigned for order ${orderId}.`, "warn");
        await logAction(`Unassigned driver for order ${orderId}.`);
      }
      await refreshData();
      renderDelivery();
    });
  });

  qsa("button[data-confirm-proof]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.confirmProof || "");
      const shipment = state.shipments[orderId] || {};
      const submittedProofUrl = shipment.driver_submitted_proof_url || "";
      const submittedProofName = shipment.driver_submitted_proof_name || "";

      if (!submittedProofUrl) {
        return showToast("No driver proof is waiting for confirmation.", "warn");
      }

      state.shipments[orderId] = {
        ...shipment,
        delivery_status: "delivered",
        delivery_proof_name: submittedProofName || "Delivery proof",
        delivery_proof_url: submittedProofUrl,
        proof_status: "confirmed",
        proof_confirmed_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      setStorage(STORE_KEYS.shipments, state.shipments);

      const localOrder = state.orders.find((order) => String(order.id) === orderId);
      if (localOrder) localOrder.status = "delivered";

      const deliveryUpdate = await updateDeliveryStatus(orderId, "delivered");
      if (deliveryUpdate.error && !isRlsError(deliveryUpdate.error)) {
        showToast(`Proof confirmed locally, but delivery sync failed: ${deliveryUpdate.error.message}`, "warn");
      }

      const orderUpdate = await updateOrderStatus(orderId, "delivered");
      if (orderUpdate.error) {
        showToast(`Proof confirmed locally, but order sync failed: ${orderUpdate.error.message}`, "warn");
      }

      addAlert(`Driver proof confirmed for order ${orderId}.`, "ok");
      await logAction(`Confirmed driver proof for order ${orderId}.`);

      const stockSync = await deductStockForDeliveredOrder(orderId);
      if (!stockSync.ok && !stockSync.skipped) {
        showToast(`Delivered, but stock sync failed: ${stockSync.message}`, "warn");
      } else if (stockSync.skipped && stockSync.message) {
        showToast(`Delivered, but stock was not deducted: ${stockSync.message}`, "warn");
      } else if (stockSync.ok && !stockSync.skipped) {
        addAlert(`Stock deducted for delivered order ${orderId}.`, "ok");
      }

      await refreshData();
      renderDelivery();
      renderOrders();
      renderProcessing();
      renderSales();
    });
  });

  qsa("button[data-save-delivery]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.saveDelivery;
      let localOnly = false;
      const hasDeliveryRow = state.deliveries.some((d) => String(d.order_id) === String(orderId));
      if (!hasDeliveryRow) {
        const setup = await assignDriver(orderId, null);
        if (setup.error && !isRlsError(setup.error)) return showToast("Set a delivery partner first.", "warn");
        if (setup.error && isRlsError(setup.error)) {
          localOnly = true;
        } else {
          await refreshData();
        }
      }
      const value = qs(`select[data-delivery-status=\"${orderId}\"]`)?.value || "preparing";

      let data = null;
      let error = null;
      if (!localOnly) {
        const result = await updateDeliveryStatus(orderId, value);
        data = result.data;
        error = result.error;
      }
      if (error && !isRlsError(error)) return showToast(`Delivery update failed: ${error.message}`, "error");
      if (!localOnly && (!Array.isArray(data) || data.length === 0)) {
        return showToast("Delivery status update was blocked (no row updated).", "error");
      }

      state.shipments[String(orderId)] = {
        ...(state.shipments[String(orderId)] || {}),
        delivery_status: value,
        updated_at: new Date().toISOString(),
        sync_mode: (localOnly || error) ? "local" : "remote"
      };
      setStorage(STORE_KEYS.shipments, state.shipments);

      if (localOnly || error) {
        showToast("Status saved locally only (RLS blocked database write).", "warn");
      }

      addAlert(`Delivery status for ${orderId} changed to ${value}.`, "ok");
      await logAction(`Updated delivery status for ${orderId} to ${value}.`);

      if (value === "delivered") {
        const localOrder = state.orders.find((order) => String(order.id) === String(orderId));
        if (localOrder) localOrder.status = "delivered";
        const orderUpdate = await updateOrderStatus(orderId, "delivered");
        if (orderUpdate.error) {
          showToast(`Delivery saved, but order status sync failed: ${orderUpdate.error.message}`, "warn");
        } else if (!orderUpdate.data?.id) {
          showToast("Delivery saved, but order status was blocked (no row updated).", "warn");
        } else {
          addAlert(`Order ${orderId} automatically marked as delivered.`, "ok");
          await logAction(`Auto-synced order ${orderId} to delivered from delivery update.`);
        }

        const stockSync = await deductStockForDeliveredOrder(orderId);
        if (!stockSync.ok && !stockSync.skipped) {
          showToast(`Delivered, but stock sync failed: ${stockSync.message}`, "warn");
        } else if (stockSync.skipped && stockSync.message) {
          showToast(`Delivered, but stock was not deducted: ${stockSync.message}`, "warn");
        } else if (stockSync.ok && !stockSync.skipped) {
          addAlert(`Stock deducted for delivered order ${orderId}.`, "ok");
        }
      } else if (value === "cancelled") {
        const localOrder = state.orders.find((order) => String(order.id) === String(orderId));
        if (localOrder) localOrder.status = "cancelled";
        const orderUpdate = await updateOrderStatus(orderId, "cancelled");
        if (orderUpdate.error) {
          showToast(`Delivery saved, but order status sync failed: ${orderUpdate.error.message}`, "warn");
        } else if (!orderUpdate.data?.id) {
          showToast("Delivery saved, but order status was blocked (no row updated).", "warn");
        } else {
          addAlert(`Order ${orderId} automatically marked as cancelled.`, "warn");
          await logAction(`Auto-synced order ${orderId} to cancelled from delivery update.`);
        }
      }

      await refreshData();
      renderDelivery();
      renderOrders();
      renderSales();
    });
  });

  qsa("button[data-delete-delivery]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.deleteDelivery || "");
      if (!orderId) return;
      if (!confirm(`Delete delivery coordination for order ${orderId}?`)) return;

      const result = await removeDelivery(orderId);
      const error = result?.error || null;
      if (error && !isRlsError(error)) {
        return showToast(`Delete failed: ${error.message}`, "error");
      }

      delete state.shipments[orderId];
      setStorage(STORE_KEYS.shipments, state.shipments);

      if (error && isRlsError(error)) {
        showToast("Delivery record removed locally only (RLS blocked DB delete).", "warn");
      }

      addAlert(`Delivery coordination record deleted for ${orderId}.`, "warn");
      await logAction(`Deleted delivery coordination for order ${orderId}.`);
      await refreshData();
      renderDelivery();
      renderOrders();
      renderSales();
    });
  });
}

function renderAll() {
  updateStaffTabCounts();
  renderOverview();
  renderInventory();
  renderDamagedItems();
  renderProducts();
  renderSales();
  renderSupport();
  renderNotifications();
  renderDelivery();
  renderProfile();
  renderLogs();
}

function detectAlertsFromData() {
  const currentIds = state.orders.map((o) => o.id);
  if (state.knownOrderIds.length) {
    const added = currentIds.filter((id) => !state.knownOrderIds.includes(id));
    if (added.length) {
      added.forEach((id) => addAlert(`New customer purchase received. Order ID: ${id}`, "warn"));
      const onOrdersTab = qs('#staffNav .tab-btn[data-tab="orders"]')?.classList.contains("active");
      if (!onOrdersTab) {
        state.newOrderCount += added.length;
        updateStaffTabCounts();
      }
      const label = added.length === 1 ? "1 new customer order" : `${added.length} new customer orders`;
      showToast(`${label} just came in.`, "ok");
    }
  }
  state.knownOrderIds = currentIds;

  const low = state.products.filter((p) => Number(p.stock || 0) <= LOW_STOCK_THRESHOLD);
  low.forEach((item) => {
    const key = `low-${item.id}`;
    if (!state.orderStatusSeen[key]) {
      state.orderStatusSeen[key] = true;
      addAlert(`Low stock: ${item.product_name} (${item.stock})`, "warn");
    }
  });

  state.orders.forEach((o) => {
    const key = `order-${o.id}`;
    const prev = state.orderStatusSeen[key];
    const now = normalize(o.status);
    if (prev && prev !== now) addAlert(`Order ${o.id} status changed: ${prev} -> ${now}`, "ok");
    state.orderStatusSeen[key] = now;
  });
}

function syncOrderStatusesFromDeliveries() {
  const deliveredOrderIds = new Set(
    [
      ...state.deliveries
        .filter((delivery) => normalize(delivery?.delivery_status) === "delivered")
        .map((delivery) => String(delivery.order_id || "")),
      ...Object.entries(state.shipments || {})
        .filter(([, shipment]) => normalize(shipment?.delivery_status) === "delivered")
        .map(([orderId]) => String(orderId || ""))
    ].filter(Boolean)
  );

  state.orders.forEach((order) => {
    if (deliveredOrderIds.has(String(order.id || ""))) {
      order.status = "delivered";
    }
  });
}

async function syncDeliveredStockDeductions() {
  const deliveredOrderIds = new Set(
    [
      ...state.orders
        .filter((order) => normalize(order?.status) === "delivered")
        .map((order) => String(order.id || "")),
      ...state.deliveries
        .filter((delivery) => normalize(delivery?.delivery_status) === "delivered")
        .map((delivery) => String(delivery.order_id || "")),
      ...Object.entries(state.shipments || {})
        .filter(([, shipment]) => normalize(shipment?.delivery_status) === "delivered")
        .map(([orderId]) => String(orderId || ""))
    ].filter(Boolean)
  );

  for (const orderId of deliveredOrderIds) {
    const warnKey = `stock-sync-missing-${orderId}`;
    const shipment = state.shipments[String(orderId)] || {};
    if (shipment.stock_deducted_at_delivery) continue;

    const stockSync = await deductStockForDeliveredOrder(orderId);
    if (!stockSync.ok && !stockSync.skipped) {
      showToast(`Stock sync failed for delivered order ${orderId}: ${stockSync.message}`, "warn");
      addAlert(`Stock sync failed for delivered order ${orderId}.`, "warn");
      continue;
    }

    if (stockSync.skipped && stockSync.message) {
      if (!state.orderStatusSeen[warnKey]) {
        state.orderStatusSeen[warnKey] = true;
        showToast(`Delivered order ${orderId} has no item mapping yet, stock not deducted.`, "warn");
        addAlert(`Delivered order ${orderId} is missing item mapping for stock deduction.`, "warn");
      }
      continue;
    }

    if (stockSync.ok && !stockSync.skipped) {
      delete state.orderStatusSeen[warnKey];
      addAlert(`Stock deducted for delivered order ${orderId}.`, "ok");
    }
  }
}

async function refreshData() {
  const [dash, ordersRes, productsRes, deliveriesRes, driversRes, logsRes, usersRes] = await Promise.all([
    fetchDashboardData(),
    listOrders(),
    listProducts(),
    listDeliveries(),
    listDrivers(),
    listActivityLogs(),
    listUsers()
  ]);

  state.dashboard = dash || null;
  state.orders = ordersRes?.data || [];
  state.products = productsRes?.data || [];
  state.deliveries = deliveriesRes?.data || [];
  state.drivers = driversRes?.data || [];
  state.remoteLogs = logsRes?.data || [];
  state.users = usersRes?.data || [];
  state.shipments = getStorage(STORE_KEYS.shipments, {});
  state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
  state.receipts = flattenStoreMapRows(STORE_KEYS.receipts);

  if (!state.orders.length && (ordersRes?.error || ordersRes?.missing)) {
    const localOrders = fallbackOrdersFromCustomerStore();
    if (localOrders.length) {
      state.orders = localOrders;
      addAlert(`Loaded ${localOrders.length} order(s) from local customer cache.`, "warn");
    }
  }

  if (ordersRes?.error) {
    console.error("[staff] listOrders error:", ordersRes.error);
    addAlert(`Orders load error: ${ordersRes.error.message || "Unknown error"}`, "error");
  }
  if (deliveriesRes?.error) {
    console.error("[staff] listDeliveries error:", deliveriesRes.error);
    addAlert(`Deliveries load error: ${deliveriesRes.error.message || "Unknown error"}`, "error");
  }

  syncOrderStatusesFromDeliveries();
  await syncDeliveredStockDeductions();

  detectAlertsFromData();
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  const status = qs("#staffLoginStatus");
  showStatus(status, "Signing in...", "warn");

  const identifier = normalize(qs("#staffEmail").value);
  const passwordInput = qs("#staffPassword").value;
  let user = await findUserByIdentifier(identifier);
  let usedSupabaseAuth = false;

  if (!user) {
    const authAttempt = await signInSupabaseStaff(identifier, passwordInput);
    if (authAttempt.ok) {
      usedSupabaseAuth = true;
      user = await findUserByIdentifier(authAttempt.user?.email || identifier);
    }
  }

  if (!user) {
    return showStatus(status, "User not found. Your account may exist in Auth but not in users table.", "error");
  }
  if (!ensureStaffAccess(user)) {
    if (usedSupabaseAuth) await client.auth.signOut();
    return showStatus(status, "Access denied. Staff role only.", "error");
  }
  if (!usedSupabaseAuth && !(await passwordMatches(passwordInput, user.password_hash))) {
    return showStatus(status, "Invalid credentials.", "error");
  }

  state.staff = {
    id: user.id,
    full_name: user.full_name || "Staff",
    email: normalize(user.email),
    phone: user.phone || "",
    role: user.role || "staff"
  };

  setStorage(STORE_KEYS.session, { email: state.staff.email, loginAt: Date.now() });
  localStorage.removeItem(STORE_KEYS.logoutAt);
  localStorage.removeItem(STORE_KEYS.reauthRequired);
  await refreshData();
  showStaffView();
  renderAll();
  showStatus(status, "Login successful.", "ok");
  showToast("Welcome, staff.", "ok");
  await logAction("Logged in to staff portal.");
}

async function restoreSession() {
  if (localStorage.getItem(STORE_KEYS.reauthRequired) === "1") {
    localStorage.removeItem(STORE_KEYS.session);
    return false;
  }

  const session = getStorage(STORE_KEYS.session, null);
  if (!session?.email) return false;
  const logoutAt = Number(localStorage.getItem(STORE_KEYS.logoutAt) || 0);
  const loginAt = Number(session?.loginAt || 0);
  if (logoutAt && (!loginAt || loginAt <= logoutAt)) {
    localStorage.removeItem(STORE_KEYS.session);
    return false;
  }

  const user = await findUserByIdentifier(session.email);
  if (!user || !ensureStaffAccess(user)) return false;

  state.staff = {
    id: user.id,
    full_name: user.full_name || "Staff",
    email: normalize(user.email),
    phone: user.phone || "",
    role: user.role || "staff"
  };

  await refreshData();
  showStaffView();
  renderAll();
  return true;
}

async function enforceStaffSession() {
  const restored = await restoreSession();
  if (!restored) {
    state.staff = null;
    showAuthView();
    window.location.replace("index.html?login=1");
    return false;
  }
  return true;
}

function bindAuth() {
  qs("#staffLoginForm")?.addEventListener("submit", handleLoginSubmit);
  qs("#staffLogoutBtn")?.addEventListener("click", async () => {
    if (state.staff) await logAction("Logged out from staff portal.");
    localStorage.removeItem(STORE_KEYS.session);
    localStorage.setItem(STORE_KEYS.logoutAt, String(Date.now()));
    localStorage.setItem(STORE_KEYS.reauthRequired, "1");
    try {
      await client.auth.signOut();
    } catch {
      // no-op if fallback client is active
    }
    state.staff = null;
    window.location.replace("index.html?login=1");
  });
}

async function init() {
  state.localLogs = getStorage(STORE_KEYS.localLogs, []);
  state.supportItems = getStorage(STORE_KEYS.support, []);
  state.notifications = getStorage(STORE_KEYS.notifications, []);
  state.unreadNotificationCount = Number(getStorage(STORE_KEYS.notificationUnread, 0) || 0);
  state.tabSeenCounts = getStorage(STORE_KEYS.tabSeenCounts, {});
  state.shipments = getStorage(STORE_KEYS.shipments, {});
  state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
  state.receipts = flattenStoreMapRows(STORE_KEYS.receipts);

  bindTabs();
  bindAuth();

  const restored = await enforceStaffSession();
  if (!restored) {
    return;
  }

  window.addEventListener("pageshow", async () => {
    await enforceStaffSession();
  });

  window.addEventListener("popstate", async () => {
    await enforceStaffSession();
  });

  window.addEventListener("storage", async (event) => {
    if (![STORE_KEYS.shipments, STORE_KEYS.damagedItems].includes(event.key) || !state.staff) return;
    state.shipments = getStorage(STORE_KEYS.shipments, {});
    state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
    await refreshData();
    renderAll();
  });

  setInterval(async () => {
    if (!state.staff) return;
    await refreshData();
    renderAll();
  }, 20000);
}

init();











