import { client } from "./supabaseClient.js";
import { listDeliveries, listDrivers, listOrders, listPayments, listUsers, updateDeliveryStatus, updateOrderStatus } from "./services.js";
import { escapeHtml, fileToDataUrl, formatCurrency, formatDate, normalize, qs, qsa, showStatus } from "./utils.js";

const STORE_KEYS = {
  session: "shopmate_driver_session",
  logoutAt: "shopmate_driver_logout_at",
  reauthRequired: "shopmate_driver_reauth_required",
  shipments: "shopmate_staff_shipments",
  liveLocations: "shopmate_driver_live_locations",
  notifications: "shopmate_driver_notifications",
  notificationUnread: "shopmate_driver_notification_unread",
  profile: "shopmate_driver_profile",
  receipts: "shopmate_customer_receipts",
  payments: "shopmate_customer_payments",
  orderItemsByOrder: "shopmate_order_items_by_order"
};

const state = {
  driver: null,
  driverAccount: null,
  drivers: [],
  users: [],
  orders: [],
  deliveries: [],
  payments: [],
  receipts: [],
  shipments: {},
  liveLocations: {},
  notifications: [],
  unreadNotificationCount: 0,
  assignmentStatusSnapshot: {},
  profile: {
    availability: "available",
    profile_photo: ""
  },
  activeTab: "dashboard",
  liveTrackingOrderId: "",
  liveTrackingWatchId: null
};

async function sha256(value) {
  const enc = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordMatches(inputPassword, storedPasswordHash, storedPassword) {
  const input = String(inputPassword || "");
  const hash = String(storedPasswordHash || "");
  const plain = String(storedPassword || "");

  if (plain && input === plain) return true;
  if (hash && input === hash) return true;
  if (!hash) return false;

  const hashedInput = await sha256(input);
  return hashedInput === hash;
}

function ensureDriverAccess(user) {
  return normalize(user?.role) === "driver";
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("63") && digits.length === 12) return `0${digits.slice(2)}`;
  return digits;
}

async function findDriverUserByIdentifier(identifier) {
  const value = normalize(identifier);
  const phone = normalizePhone(identifier);
  if (!value && !phone) return null;

  try {
    const { data, error } = await client
      .from("users")
      .select("id, full_name, email, username, phone, role, password_hash")
      .limit(1000);

    if (!error && Array.isArray(data) && data.length) {
      const match = data.find((row) => (
        normalize(row.email) === value
        || normalize(row.username) === value
        || normalizePhone(row.phone) === phone
      ));
      if (match) return match;
    }
  } catch {
    // Fall through to email-only lookup.
  }

  try {
    const { data, error } = await client
      .from("users")
      .select("id, full_name, email, phone, role, password_hash")
      .limit(1000);

    if (error || !Array.isArray(data) || !data.length) return null;
    return data.find((row) => normalize(row.email) === value || normalizePhone(row.phone) === phone) || null;
  } catch {
    return null;
  }
}

async function signInSupabaseDriver(identifier, password) {
  const user = await findDriverUserByIdentifier(identifier);
  const normalizedEmail = normalize(user?.email || identifier);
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

function resolveDriverRecord(user) {
  if (!user) return null;
  const byEmail = state.drivers.find((row) => normalize(row.email) === normalize(user.email));
  if (byEmail) return byEmail;

  const byPhone = state.drivers.find((row) => normalizePhone(row.phone) === normalizePhone(user.phone));
  if (byPhone) return byPhone;

  const byName = state.drivers.find((row) => normalize(row.full_name) === normalize(user.full_name));
  if (byName) return byName;

  return null;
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

function mapBounds(lat, lng, delta = 0.01) {
  const safeLat = Number(lat || 0);
  const safeLng = Number(lng || 0);
  return [
    safeLng - delta,
    safeLat - delta,
    safeLng + delta,
    safeLat + delta
  ].map((value) => Number(value).toFixed(6)).join("%2C");
}

function buildLiveMapEmbedUrl(lat, lng) {
  const safeLat = Number(lat || 0);
  const safeLng = Number(lng || 0);
  if (!Number.isFinite(safeLat) || !Number.isFinite(safeLng)) return "";
  return `https://www.openstreetmap.org/export/embed.html?bbox=${mapBounds(safeLat, safeLng)}&layer=mapnik&marker=${safeLat.toFixed(6)}%2C${safeLng.toFixed(6)}`;
}

function readLiveLocation(orderId) {
  return state.liveLocations?.[String(orderId || "")] || null;
}

function liveLocationStatusLabel(location) {
  if (!location) return "Location not shared yet";
  if (location.is_live === false) return `Last seen ${formatDate(location.updated_at)}`;
  return `Live now • ${formatDate(location.updated_at)}`;
}

function persistLiveLocation(orderId, patch = {}) {
  const id = String(orderId || "");
  if (!id) return;
  state.liveLocations = {
    ...(state.liveLocations || {}),
    [id]: {
      ...(state.liveLocations?.[id] || {}),
      order_id: id,
      driver_id: state.driver?.id || null,
      driver_name: state.driver?.full_name || "Driver",
      ...patch,
      updated_at: patch.updated_at || new Date().toISOString()
    }
  };
  setStorage(STORE_KEYS.liveLocations, state.liveLocations);
}

function stopDriverLocationTracking(options = {}) {
  const { silent = false, preserveLastLocation = true } = options;
  if (state.liveTrackingWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.liveTrackingWatchId);
  }

  if (state.liveTrackingOrderId) {
    const existing = readLiveLocation(state.liveTrackingOrderId);
    if (existing) {
      if (preserveLastLocation) {
        persistLiveLocation(state.liveTrackingOrderId, { is_live: false });
      } else {
        delete state.liveLocations[String(state.liveTrackingOrderId)];
        setStorage(STORE_KEYS.liveLocations, state.liveLocations);
      }
    }
  }

  state.liveTrackingWatchId = null;
  state.liveTrackingOrderId = "";

  if (!silent) {
    showToast("Live location sharing stopped.", "warn");
  }
}

function startDriverLocationTracking(orderId) {
  const id = String(orderId || "");
  if (!id) return;
  if (!navigator.geolocation) {
    showToast("This device does not support live location sharing.", "warn");
    return;
  }

  if (state.liveTrackingOrderId && state.liveTrackingOrderId !== id) {
    stopDriverLocationTracking({ silent: true, preserveLastLocation: true });
  }

  state.liveTrackingOrderId = id;
  persistLiveLocation(id, { is_live: true });

  state.liveTrackingWatchId = navigator.geolocation.watchPosition((position) => {
    persistLiveLocation(id, {
      latitude: Number(position.coords.latitude || 0),
      longitude: Number(position.coords.longitude || 0),
      accuracy: Number(position.coords.accuracy || 0),
      is_live: true
    });
    renderAssignments();
  }, (error) => {
    showToast(`Live tracking error: ${error.message || "Location permission was denied."}`, "warn");
    stopDriverLocationTracking({ silent: true, preserveLastLocation: true });
    renderAssignments();
  }, {
    enableHighAccuracy: true,
    maximumAge: 4000,
    timeout: 10000
  });

  showToast(`Live location sharing started for order ${id}.`, "ok");
  renderAssignments();
}

function showToast(message, tone = "ok") {
  let toast = qs("#driverToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "driverToast";
    toast.className = "toast";
    document.body.appendChild(toast);
  }

  const bg = tone === "error" ? "#b91c1c" : (tone === "warn" ? "#a16207" : "#166534");
  toast.textContent = message;
  toast.style.background = bg;
  toast.classList.remove("hidden");

  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), 2200);
}

function showAuthView() {
  qs("#driverLoginView")?.classList.remove("hidden");
  qs("#driverView")?.classList.add("hidden");
}

function showDriverView() {
  qs("#driverLoginView")?.classList.add("hidden");
  qs("#driverView")?.classList.remove("hidden");
  qs("#driverIdentity").textContent = `${state.driver?.full_name || "Driver"} (${state.driverAccount?.email || state.driver?.phone || "-"})`;
  qs("#driverTabTitle").textContent = ({
    dashboard: "Driver Dashboard",
    assignments: "Assigned Orders",
    notifications: "Notifications",
    proofs: "Proof of Delivery",
    history: "Delivery History",
    profile: "Driver Profile"
  })[state.activeTab] || "Driver Dashboard";
}

function loadNotifications() {
  if (!state.driverAccount?.email) return;
  state.notifications = getStorage(STORE_KEYS.notifications, {})[normalize(state.driverAccount.email)] || [];
  state.unreadNotificationCount = Number(getStorage(STORE_KEYS.notificationUnread, {})[normalize(state.driverAccount.email)] || 0);
}

function persistNotifications() {
  if (!state.driverAccount?.email) return;
  const map = getStorage(STORE_KEYS.notifications, {});
  const unreadMap = getStorage(STORE_KEYS.notificationUnread, {});
  map[normalize(state.driverAccount.email)] = state.notifications;
  unreadMap[normalize(state.driverAccount.email)] = Number(state.unreadNotificationCount || 0);
  setStorage(STORE_KEYS.notifications, map);
  setStorage(STORE_KEYS.notificationUnread, unreadMap);
}

function addNotification(message) {
  state.notifications.unshift({
    id: `note-${Date.now()}`,
    message,
    created_at: new Date().toISOString()
  });
  state.notifications = state.notifications.slice(0, 30);
  if (state.activeTab !== "notifications") {
    state.unreadNotificationCount = Number(state.unreadNotificationCount || 0) + 1;
  }
  persistNotifications();
  updateDriverNotificationBadge();
}

function markDriverNotificationsAsRead() {
  state.unreadNotificationCount = 0;
  persistNotifications();
  updateDriverNotificationBadge();
}

function loadProfile() {
  if (!state.driverAccount?.email) return;
  state.profile = {
    availability: "available",
    profile_photo: "",
    ...(getStorage(STORE_KEYS.profile, {})[normalize(state.driverAccount.email)] || {})
  };
}

function persistProfile() {
  if (!state.driverAccount?.email) return;
  const map = getStorage(STORE_KEYS.profile, {});
  map[normalize(state.driverAccount.email)] = state.profile;
  setStorage(STORE_KEYS.profile, map);
}

function flattenStoreMapRows(key) {
  return Object.values(getStorage(key, {}))
    .flatMap((value) => Array.isArray(value) ? value : [])
    .filter(Boolean);
}

function currentAssignments() {
  const driverId = String(state.driver?.id || "");
  if (!driverId) return [];

  const orderMap = Object.fromEntries(state.orders.map((order) => [String(order.id), order]));
  const deliveryMap = Object.fromEntries(state.deliveries.map((delivery) => [String(delivery.order_id), delivery]));
  const userMap = Object.fromEntries(state.users.map((user) => [String(user.id), user]));
  const receiptMap = Object.fromEntries(state.receipts.map((receipt) => [String(receipt.order_id), receipt]));
  const paymentMap = Object.fromEntries(state.payments.map((payment) => [String(payment.order_id), payment]));
  const assignedIds = new Set([
    ...Object.entries(state.shipments)
      .filter(([, shipment]) => String(shipment?.driver_id || "") === driverId)
      .map(([orderId]) => String(orderId)),
    ...state.deliveries
      .filter((delivery) => String(delivery?.driver_id || "") === driverId)
      .map((delivery) => String(delivery.order_id || ""))
  ].filter(Boolean));

  return [...assignedIds].map((orderId) => {
    const shipment = state.shipments[orderId] || {};
    const delivery = deliveryMap[orderId] || {};
    const order = orderMap[orderId] || {};
    const customer = userMap[String(order.user_id)] || {};
    const receipt = receiptMap[orderId] || {};
    const payment = paymentMap[orderId] || {};
    const orderStatus = normalize(order.status || "pending");
    const shipmentStatus = normalize(shipment.delivery_status || delivery.delivery_status || "");
    const rawStatus = orderStatus === "cancelled" ? "cancelled" : (shipmentStatus || orderStatus || "pending");
    const deliveryStatus = rawStatus === "preparing" ? "pending" : rawStatus;
    return {
      id: orderId,
      address: order.address || receipt.address || "-",
      customer_name: customer.full_name || receipt.customer_name || "Customer",
      customer_phone: customer.phone || "",
      customer_email: customer.email || "",
      total: Number(order.total_amount || receipt.total_amount || payment.amount || 0),
      created_at: order.created_at || receipt.created_at || delivery.delivery_date || shipment.updated_at || "",
      tracking_no: shipment.tracking_no || "-",
      delivery_status: deliveryStatus,
      payment_method: String(payment.payment_method || receipt.payment_method || "-").toUpperCase(),
      payment_status: payment.payment_status || "-",
      items: Array.isArray(receipt.items) ? receipt.items : [],
      maps_url: order.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(order.address)}` : "",
      proof_status: shipment.proof_status || (shipment.delivery_proof_url ? "confirmed" : (shipment.driver_submitted_proof_url ? "submitted" : "none")),
      submitted_proof_url: shipment.driver_submitted_proof_url || "",
      submitted_proof_name: shipment.driver_submitted_proof_name || "",
      confirmed_proof_url: shipment.delivery_proof_url || "",
      delivery_date: delivery.delivery_date || "",
      accepted_at: shipment.accepted_at || "",
      delivered_at: shipment.delivered_at || shipment.proof_confirmed_at || "",
      cancelled_at: shipment.cancelled_at || "",
      status_updated_at: shipment.updated_at || delivery.delivery_date || ""
    };
  }).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
}

function currentAssignmentStatusMap() {
  const map = {};
  currentAssignments().forEach((row) => {
    map[String(row.id)] = {
      delivery_status: normalize(row.delivery_status || "pending"),
      proof_status: normalize(row.proof_status || "none")
    };
  });
  return map;
}

function syncAssignmentStatusNotifications() {
  const nextMap = currentAssignmentStatusMap();
  const prevMap = state.assignmentStatusSnapshot || {};

  if (!Object.keys(prevMap).length) {
    state.assignmentStatusSnapshot = nextMap;
    return;
  }

  Object.entries(nextMap).forEach(([orderId, nextSnapshot]) => {
    const prevSnapshot = prevMap[orderId];
    if (!prevSnapshot) {
      addNotification(`New delivery assignment received for order ${orderId}.`);
      showToast(`New order assigned: ${orderId}`, "ok");
      return;
    }

    const prevStatus = normalize(prevSnapshot.delivery_status || "pending");
    const nextStatus = normalize(nextSnapshot.delivery_status || "pending");
    if (prevStatus !== nextStatus) {
      if (nextStatus === "cancelled") {
        addNotification(`Order ${orderId} was cancelled by staff.`);
        showToast(`Order ${orderId} is now cancelled.`, "warn");
      } else {
        addNotification(`Order ${orderId} status changed to ${statusLabel(nextStatus)}.`);
        showToast(`Order ${orderId} updated to ${statusLabel(nextStatus)}.`, "ok");
      }
    }

    const prevProof = normalize(prevSnapshot.proof_status || "none");
    const nextProof = normalize(nextSnapshot.proof_status || "none");
    if (prevProof !== nextProof && nextProof === "confirmed") {
      addNotification(`Delivery proof confirmed for order ${orderId}.`);
      showToast(`Proof confirmed for order ${orderId}.`, "ok");
    } else if (prevProof !== nextProof && nextProof === "submitted") {
      addNotification(`Proof submitted for order ${orderId} is waiting for review.`);
    } else if (prevProof !== nextProof && nextProof === "none" && prevProof === "submitted") {
      addNotification(`Proof for order ${orderId} needs to be uploaded again.`);
      showToast(`Proof needs another upload for ${orderId}.`, "warn");
    }
  });

  Object.keys(prevMap).forEach((orderId) => {
    if (!nextMap[orderId]) {
      addNotification(`Order ${orderId} was cancelled by staff.`);
      showToast(`Order ${orderId} is now cancelled.`, "warn");
    }
  });

  state.assignmentStatusSnapshot = nextMap;
}

function statusLabel(status) {
  const value = normalize(status || "pending");
  if (value === "out_for_delivery") return "Out for Delivery";
  if (value === "accepted") return "Accepted";
  if (value === "delivered") return "Delivered";
  if (value === "cancelled") return "Cancelled";
  if (value === "completed") return "Completed";
  return "Pending";
}

function availabilityLabel(status) {
  return normalize(status) === "unavailable" ? "Unavailable" : "Available";
}

function activeAssignments() {
  return currentAssignments().filter((row) => !["delivered", "cancelled", "completed"].includes(normalize(row.delivery_status)));
}

function updateDriverAssignmentBadge() {
  const btn = qs('#driverNav .tab-btn[data-tab="assignments"]');
  if (!btn) return;

  let badge = btn.querySelector(".tab-count");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "tab-count hidden";
    btn.appendChild(badge);
  }

  const count = activeAssignments().length;
  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.remove("hidden");
  } else {
    badge.textContent = "0";
    badge.classList.add("hidden");
  }
}

function updateDriverNotificationBadge() {
  const btn = qs('#driverNav .tab-btn[data-tab="notifications"]');
  if (!btn) return;

  let badge = btn.querySelector(".tab-count");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "tab-count hidden";
    btn.appendChild(badge);
  }

  const count = Number(state.unreadNotificationCount || 0);
  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.remove("hidden");
  } else {
    badge.textContent = "0";
    badge.classList.add("hidden");
  }
}

function historyAssignments() {
  return currentAssignments().filter((row) => ["delivered", "cancelled", "completed"].includes(normalize(row.delivery_status)));
}

function updateShipment(orderId, patch, message) {
  const nextPatch = { ...(patch || {}) };
  const nextStatus = normalize(nextPatch.delivery_status || "");
  if (nextStatus === "accepted" && !nextPatch.accepted_at) {
    nextPatch.accepted_at = new Date().toISOString();
  }
  if (nextStatus === "delivered" && !nextPatch.delivered_at) {
    nextPatch.delivered_at = new Date().toISOString();
  }
  if (nextStatus === "cancelled" && !nextPatch.cancelled_at) {
    nextPatch.cancelled_at = new Date().toISOString();
  }

  state.shipments[String(orderId)] = {
    ...(state.shipments[String(orderId)] || {}),
    driver_id: state.driver?.id || null,
    driver_name: state.driver?.full_name || "Driver",
    ...nextPatch,
    updated_at: new Date().toISOString()
  };
  setStorage(STORE_KEYS.shipments, state.shipments);
  if (nextPatch && typeof nextPatch.delivery_status !== "undefined") {
    state.assignmentStatusSnapshot = currentAssignmentStatusMap();
  }
  if (message) {
    addNotification(`${message} (${orderId})`);
    showToast(message, "ok");
  }
  renderAll();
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

  const fallbackProducts = state.productsByNameCache || {};
  const productNameMap = new Map(Object.entries(fallbackProducts));

  items.forEach((item) => {
    let productId = String(item?.product_id || "").trim();
    if (!productId) {
      const name = normalize(item?.product || item?.product_name);
      productId = String(productNameMap.get(name) || "").trim();
    }
    if (!productId) return;
    const qty = Math.max(1, Number(item?.qty || 1));
    qtyByProduct.set(productId, Number(qtyByProduct.get(productId) || 0) + qty);
  });

  return [...qtyByProduct.entries()].map(([product_id, qty]) => ({ product_id, qty }));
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
    return { ok: true, skipped: true };
  }

  if (shipment.stock_deducted_at_delivery) {
    if (!orderMarker.columnMissing) {
      const markerSync = await writeOrderStockDeductedAt(orderId, shipment.stock_deducted_at_delivery);
      if (markerSync.error) {
        return { ok: false, skipped: true, message: markerSync.error.message || "Failed syncing stock deduction marker." };
      }
    }
    return { ok: true, skipped: true };
  }

  // Build a lightweight product-name cache so driver devices can map receipt names to product IDs.
  if (!state.productsByNameCache) {
    const productsRes = await client.from("products").select("id, product_name");
    const map = {};
    (productsRes.data || []).forEach((row) => {
      const key = normalize(row?.product_name);
      if (!key) return;
      map[key] = String(row.id || "");
    });
    state.productsByNameCache = map;
  }

  const rows = orderItemsForStockDeduction(orderId);
  if (!rows.length) {
    return { ok: false, skipped: true, message: "No product item IDs found for stock deduction." };
  }

  const errors = [];
  for (const row of rows) {
    const productId = String(row.product_id || "");
    const qty = Math.max(1, Number(row.qty || 1));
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
    }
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

function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

function startOfWeek() {
  const date = startOfToday();
  const day = date.getDay();
  const daysSinceMonday = (day + 6) % 7;
  date.setDate(date.getDate() - daysSinceMonday);
  return date;
}

function deliveryEventDate(row) {
  const status = normalize(row?.delivery_status);
  const value = status === "delivered"
    ? (row.delivered_at || row.status_updated_at || row.delivery_date || row.created_at)
    : status === "cancelled"
      ? (row.cancelled_at || row.status_updated_at || row.delivery_date || row.created_at)
      : (row.status_updated_at || row.delivery_date || row.created_at);
  const date = new Date(value || 0);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function saveDashboardAvailability(value) {
  state.profile.availability = value;
  if (state.driver) state.driver.status = value;
  persistProfile();
  let synced = true;
  try {
    if (state.driver?.id) {
      const result = await client.from("drivers").update({ status: value }).eq("id", state.driver.id);
      if (result?.error) synced = false;
    }
  } catch {
    synced = false;
  }
  addNotification(`Availability set to ${value}`);
  showToast(synced ? `Availability set to ${value}.` : "Availability saved locally.", synced ? "ok" : "warn");
  renderAll();
}

function renderDashboard() {
  const assigned = currentAssignments();
  const active = activeAssignments();
  const history = historyAssignments();
  const completed = history.filter((row) => normalize(row.delivery_status) === "delivered");
  const cancelled = history.filter((row) => normalize(row.delivery_status) === "cancelled");
  const todayStart = startOfToday();
  const weekStart = startOfWeek();
  const todayDone = completed.filter((row) => {
    const date = deliveryEventDate(row);
    return date && date >= todayStart;
  }).length;
  const weekDone = completed.filter((row) => {
    const date = deliveryEventDate(row);
    return date && date >= weekStart;
  }).length;
  const availability = state.profile.availability || "available";

  qs("#dashboard").innerHTML = `
    <article class="panel">
      <h3>Driver Dashboard</h3>
      <p class="small">Quick summary of your deliveries, notifications, and availability.</p>
      <div class="stat-grid">
        <button class="stat-card" data-dashboard-tab="assignments" type="button"><span class="small">Assigned</span><strong>${assigned.length}</strong></button>
        <button class="stat-card" data-dashboard-tab="assignments" type="button"><span class="small">Active</span><strong>${active.length}</strong></button>
        <button class="stat-card" data-dashboard-tab="history" type="button"><span class="small">Completed</span><strong>${completed.length}</strong></button>
        <button class="stat-card" data-dashboard-tab="history" type="button"><span class="small">Cancelled</span><strong>${cancelled.length}</strong></button>
        <button class="stat-card" data-dashboard-tab="history" type="button"><span class="small">Today</span><strong>${todayDone}</strong></button>
        <button class="stat-card" data-dashboard-tab="history" type="button"><span class="small">This Week</span><strong>${weekDone}</strong></button>
      </div>
      <div class="driver-grid">
        <div class="mini-card">
          <div class="mini-head">
            <h4>Recent Orders</h4>
            <button class="btn btn-outline compact-btn" data-dashboard-tab="assignments" type="button">View All</button>
          </div>
          <div class="stack-list">
            ${active.slice(0, 4).map((row) => `
              <div class="dashboard-order-row">
                <div>
                  <strong>Order ${escapeHtml(row.id)}</strong><br>
                  <span class="small">${escapeHtml(row.customer_name)} - ${escapeHtml(row.address)}</span><br>
                  <span class="status-badge ${escapeHtml(row.delivery_status)}">${escapeHtml(statusLabel(row.delivery_status))}</span>
                </div>
                <button class="btn btn-outline compact-btn" data-dashboard-tab="assignments" type="button">Manage</button>
              </div>
            `).join("") || `<p class="small">No active assigned orders.</p>`}
          </div>
        </div>
        <div class="mini-card">
          <div class="mini-head">
            <h4>Notifications</h4>
            <button class="btn btn-outline compact-btn" data-dashboard-tab="notifications" type="button">Open</button>
            ${state.notifications.length ? `<button class="btn btn-outline compact-btn" id="clearDriverNotifications" type="button">Clear</button>` : ""}
          </div>
          <div class="stack-list">
            ${state.notifications.slice(0, 5).map((note) => `<div><strong>${escapeHtml(formatDate(note.created_at))}</strong><br><span class="small">${escapeHtml(note.message)}</span></div>`).join("") || `<p class="small">No alerts yet.</p>`}
          </div>
        </div>
        <div class="mini-card availability-card">
          <h4>Availability</h4>
          <p class="small">Current status: <strong>${escapeHtml(availabilityLabel(availability))}</strong></p>
          <div class="segmented-control">
            <button class="${availability === "available" ? "active" : ""}" data-dashboard-availability="available" type="button">Available</button>
            <button class="${availability === "unavailable" ? "active" : ""}" data-dashboard-availability="unavailable" type="button">Unavailable</button>
          </div>
        </div>
      </div>
    </article>
  `;

  qsa("[data-dashboard-tab]").forEach((button) => {
    button.addEventListener("click", () => switchTab(button.dataset.dashboardTab || "dashboard"));
  });

  qsa("[data-dashboard-availability]").forEach((button) => {
    button.addEventListener("click", () => saveDashboardAvailability(button.dataset.dashboardAvailability || "available"));
  });

  qs("#clearDriverNotifications")?.addEventListener("click", () => {
    state.notifications = [];
    state.unreadNotificationCount = 0;
    persistNotifications();
    renderNotifications();
    renderDashboard();
    updateDriverNotificationBadge();
    showToast("Notifications cleared.", "ok");
  });
}

function renderNotifications() {
  qs("#notifications").innerHTML = `
    <article class="panel">
      <div class="mini-head">
        <h3>Notifications</h3>
        ${state.notifications.length ? `<button class="btn btn-outline compact-btn" id="clearDriverNotificationList" type="button">Clear</button>` : ""}
      </div>
      <p class="small">Order assignments, delivery status changes, and proof review updates appear here.</p>
      <div class="stack-list">
        ${state.notifications.map((note) => `<div class="note-item"><strong>${escapeHtml(formatDate(note.created_at))}</strong><br><span class="small">${escapeHtml(note.message)}</span></div>`).join("") || `<p class="small">No notifications yet.</p>`}
      </div>
    </article>
  `;

  qs("#clearDriverNotificationList")?.addEventListener("click", () => {
    state.notifications = [];
    state.unreadNotificationCount = 0;
    persistNotifications();
    renderNotifications();
    renderDashboard();
    updateDriverNotificationBadge();
    showToast("Notifications cleared.", "ok");
  });
}

function renderAssignments() {
  const rows = activeAssignments();
  qs("#assignments").innerHTML = `
    <article class="panel">
      <h3>Assigned Orders</h3>
      <p class="small">View customer information, accept tasks, update delivery status, and open the route on a map.</p>
      <div class="assignment-grid">
        ${rows.map((row) => `
          <section class="assignment-card">
            <div class="badge-row">
              <h4>Order ${escapeHtml(row.id)}</h4>
              <span class="status-badge ${escapeHtml(row.delivery_status)}">${escapeHtml(statusLabel(row.delivery_status))}</span>
            </div>
            <div class="meta-list">
              <p><strong>Customer:</strong> ${escapeHtml(row.customer_name)}</p>
              <p><strong>Contact:</strong> ${escapeHtml(row.customer_phone || "-")}</p>
              <p><strong>Email:</strong> ${escapeHtml(row.customer_email || "-")}</p>
              <p><strong>Address:</strong> ${escapeHtml(row.address)}</p>
              <p><strong>Payment:</strong> ${escapeHtml(row.payment_method)} <span class="small">(${escapeHtml(row.payment_status)})</span></p>
              <p><strong>Total:</strong> ${formatCurrency(row.total)}</p>
              <p><strong>Tracking:</strong> ${escapeHtml(row.tracking_no)}</p>
            </div>
            <div class="item-chip-list">
              ${row.items.length ? row.items.map((item) => `<span class="item-chip">${escapeHtml(item.product || "Item")} x${escapeHtml(String(item.qty || 1))}</span>`).join("") : `<span class="item-chip">No item details</span>`}
            </div>
            <div class="action-row">
              ${normalize(row.delivery_status) === "pending" ? `<button class="btn" data-accept-order="${escapeHtml(row.id)}" type="button">Accept Task</button>` : ""}
              ${row.customer_phone ? `<a class="btn btn-outline" href="tel:${escapeHtml(row.customer_phone)}">Call Customer</a>` : ""}
              ${row.maps_url ? `<a class="btn btn-outline" href="${escapeHtml(row.maps_url)}" target="_blank" rel="noreferrer">Open Map</a>` : ""}
            </div>
            ${(() => {
              const liveLocation = readLiveLocation(row.id);
              const isTrackingThisOrder = String(state.liveTrackingOrderId || "") === String(row.id);
              const hasCoords = Number.isFinite(Number(liveLocation?.latitude)) && Number.isFinite(Number(liveLocation?.longitude));
              const mapUrl = hasCoords ? buildLiveMapEmbedUrl(liveLocation.latitude, liveLocation.longitude) : "";
              return `
                <div class="live-map-card">
                  <div class="badge-row">
                    <strong>Live Customer Tracking</strong>
                    <span class="live-location-pill ${liveLocation?.is_live !== false && hasCoords ? "active" : ""}">${escapeHtml(liveLocationStatusLabel(liveLocation))}</span>
                  </div>
                  <div class="action-row">
                    ${isTrackingThisOrder
                      ? `<button class="btn" data-stop-live-track="${escapeHtml(row.id)}" type="button">Stop Sharing</button>`
                      : `<button class="btn" data-start-live-track="${escapeHtml(row.id)}" type="button">Start Live Tracking</button>`}
                    ${hasCoords ? `<a class="btn btn-outline" href="https://www.google.com/maps?q=${escapeHtml(String(liveLocation.latitude))},${escapeHtml(String(liveLocation.longitude))}" target="_blank" rel="noreferrer">Open Live Pin</a>` : ""}
                  </div>
                  ${hasCoords
                    ? `<iframe class="live-map-frame" src="${escapeHtml(mapUrl)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Live map for order ${escapeHtml(row.id)}"></iframe>
                       <p class="small">Accuracy: ${escapeHtml(String(Math.round(Number(liveLocation?.accuracy || 0))))}m</p>`
                    : `<div class="live-map-empty">Start sharing location when you are on the way so the customer can follow your route.</div>`}
                </div>
              `;
            })()}
            <div class="inline-form">
              <select data-driver-status="${escapeHtml(row.id)}">
                <option value="pending" ${normalize(row.delivery_status) === "pending" ? "selected" : ""}>Pending</option>
                <option value="accepted" ${normalize(row.delivery_status) === "accepted" ? "selected" : ""}>Accepted</option>
                <option value="out_for_delivery" ${normalize(row.delivery_status) === "out_for_delivery" ? "selected" : ""}>Out for Delivery</option>
                <option value="delivered" ${normalize(row.delivery_status) === "delivered" ? "selected" : ""}>Delivered</option>
                <option value="cancelled" ${normalize(row.delivery_status) === "cancelled" ? "selected" : ""}>Cancelled</option>
              </select>
              <button class="btn" data-save-driver-status="${escapeHtml(row.id)}" type="button">Save Status</button>
            </div>
          </section>
        `).join("") || `<p class="small">No active assigned orders yet.</p>`}
      </div>
    </article>
  `;

  qsa("button[data-accept-order]").forEach((btn) => {
    btn.addEventListener("click", () => {
      updateShipment(btn.dataset.acceptOrder, { delivery_status: "accepted", accepted_at: new Date().toISOString() }, "Delivery task accepted");
    });
  });

  qsa("button[data-start-live-track]").forEach((btn) => {
    btn.addEventListener("click", () => {
      startDriverLocationTracking(btn.dataset.startLiveTrack);
    });
  });

  qsa("button[data-stop-live-track]").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopDriverLocationTracking({ preserveLastLocation: true });
      renderAssignments();
    });
  });

  qsa("button[data-save-driver-status]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.saveDriverStatus;
      const value = qs(`select[data-driver-status="${orderId}"]`)?.value || "pending";
      updateShipment(orderId, { delivery_status: value }, `Delivery status updated to ${statusLabel(value)}`);

      const deliverySync = await updateDeliveryStatus(orderId, value);
      if (deliverySync?.error) {
        showToast(`Saved locally, but delivery sync failed: ${deliverySync.error.message}`, "warn");
      }

      if (value === "delivered") {
        const orderSync = await updateOrderStatus(orderId, "delivered");
        if (orderSync?.error) {
          showToast(`Delivered locally, but order sync failed: ${orderSync.error.message}`, "warn");
        }

        const stockSync = await deductStockForDeliveredOrder(orderId);
        if (!stockSync.ok && !stockSync.skipped) {
          showToast(`Delivered, but stock sync failed: ${stockSync.message}`, "warn");
        } else if (stockSync.skipped && stockSync.message) {
          showToast(`Delivered, but stock was not deducted: ${stockSync.message}`, "warn");
        } else if (stockSync.ok && !stockSync.skipped) {
          showToast("Stock deducted for this delivered order.", "ok");
        }
      } else if (value === "cancelled") {
        const orderSync = await updateOrderStatus(orderId, "cancelled");
        if (orderSync?.error) {
          showToast(`Cancelled locally, but order sync failed: ${orderSync.error.message}`, "warn");
        }
      }

      if (["delivered", "cancelled"].includes(normalize(value)) && String(state.liveTrackingOrderId || "") === String(orderId || "")) {
        stopDriverLocationTracking({ silent: true, preserveLastLocation: true });
      }

      await refreshData();
      renderAll();
    });
  });
}

function renderProofs() {
  const rows = currentAssignments();
  qs("#proofs").innerHTML = `
    <article class="panel">
      <h3>Upload Delivery Proof</h3>
      <p class="small">Upload a successful delivery photo for an assigned order. Staff will review it first before the customer can see it.</p>
      <div class="proof-grid">
        ${rows.map((row) => `
          <section class="proof-card">
            <strong>Order ${escapeHtml(row.id)}</strong>
            <span class="proof-status ${escapeHtml(row.proof_status === "confirmed" ? "confirmed" : (row.proof_status === "submitted" ? "" : "none"))}">
              ${escapeHtml(row.proof_status === "confirmed" ? "Confirmed by staff" : (row.proof_status === "submitted" ? "Submitted" : "No proof yet"))}
            </span>
            <span class="small">${escapeHtml(row.address)}</span>
            <span class="small">Tracking: ${escapeHtml(row.tracking_no)}</span>
            ${row.submitted_proof_url ? `<a href="${escapeHtml(row.submitted_proof_url)}" target="_blank" rel="noreferrer">View submitted proof</a>` : `<span class="small">No photo submitted yet.</span>`}
            ${row.confirmed_proof_url ? `<a href="${escapeHtml(row.confirmed_proof_url)}" target="_blank" rel="noreferrer">View confirmed proof</a>` : ""}
            <input data-proof-file="${escapeHtml(row.id)}" type="file" accept="image/*">
            <button class="btn" data-upload-proof="${escapeHtml(row.id)}" type="button">Upload Proof</button>
          </section>
        `).join("") || `<section class="proof-card"><strong>No assignments yet.</strong><span class="small">Ask staff to assign a delivery first.</span></section>`}
      </div>
    </article>
  `;

  qsa("button[data-upload-proof]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.uploadProof || "");
      const input = qs(`input[data-proof-file="${orderId}"]`);
      const file = input?.files?.[0] || null;

      if (!file) {
        return showToast("Choose a proof image first.", "warn");
      }
      if (!String(file.type || "").startsWith("image/")) {
        return showToast("Only image files are allowed for delivery proof.", "warn");
      }

      try {
        const dataUrl = await fileToDataUrl(file);
        updateShipment(orderId, {
          driver_submitted_proof_name: file.name || "Delivery proof",
          driver_submitted_proof_url: dataUrl,
          driver_submitted_at: new Date().toISOString(),
          proof_status: "submitted"
        }, "Proof uploaded. Staff can review it now");
      } catch {
        showToast("Could not read the selected image.", "error");
      }
    });
  });
}

function renderHistory() {
  const rows = historyAssignments();
  qs("#history").innerHTML = `
    <article class="panel">
      <h3>Delivery History</h3>
      <p class="small">Completed and cancelled delivery records are shown here.</p>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Order</th><th>Customer</th><th>Address</th><th>Status</th><th>Total</th><th>Date</th></tr></thead>
          <tbody>
            ${rows.map((row) => `<tr><td>${escapeHtml(row.id)}</td><td>${escapeHtml(row.customer_name)}</td><td>${escapeHtml(row.address)}</td><td><span class="status-badge ${escapeHtml(row.delivery_status)}">${escapeHtml(statusLabel(row.delivery_status))}</span></td><td>${formatCurrency(row.total)}</td><td>${escapeHtml(formatDate(row.created_at))}</td></tr>`).join("") || `<tr><td colspan="6">No delivery history yet.</td></tr>`}
          </tbody>
        </table>
      </div>
    </article>
  `;
}

function renderProfile() {
  const photo = state.profile.profile_photo || "https://via.placeholder.com/88x88?text=Driver";
  qs("#profile").innerHTML = `
    <article class="panel">
      <h3>Profile Management</h3>
      <div class="profile-grid">
        <section class="profile-card">
          <div class="badge-row">
            <img class="avatar-preview" src="${escapeHtml(photo)}" alt="Driver profile">
            <div>
              <strong>${escapeHtml(state.driver?.full_name || "Driver")}</strong><br>
              <span class="small">${escapeHtml(state.driverAccount?.email || "-")}</span>
            </div>
          </div>
          <input id="driverProfilePhoto" class="full-input" type="file" accept="image/*">
          <input id="driverFullName" class="full-input" value="${escapeHtml(state.driver?.full_name || "")}" placeholder="Full name">
          <input id="driverPhone" class="full-input" value="${escapeHtml(state.driver?.phone || "")}" placeholder="Phone number">
          <select id="driverAvailability" class="full-input">
            <option value="available" ${state.profile.availability === "available" ? "selected" : ""}>Available</option>
            <option value="unavailable" ${state.profile.availability === "unavailable" ? "selected" : ""}>Unavailable</option>
          </select>
          <input id="driverNewPassword" class="full-input" type="password" placeholder="New password (optional)">
          <button id="saveDriverProfileBtn" class="btn" type="button">Save Profile</button>
          <p id="driverProfileStatus" class="status"></p>
        </section>
      </div>
    </article>
  `;

  qs("#driverProfilePhoto")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.profile.profile_photo = await fileToDataUrl(file);
      persistProfile();
      renderProfile();
      showToast("Profile picture updated.", "ok");
    } catch {
      showToast("Unable to attach that profile picture.", "error");
    }
  });

  qs("#saveDriverProfileBtn")?.addEventListener("click", async () => {
    const status = qs("#driverProfileStatus");
    const fullName = qs("#driverFullName")?.value.trim() || "";
    const phone = qs("#driverPhone")?.value.trim() || "";
    const availability = qs("#driverAvailability")?.value || "available";
    const newPassword = qs("#driverNewPassword")?.value || "";
    if (!fullName) return showStatus(status, "Full name is required.", "error");

    state.driver.full_name = fullName;
    state.driver.phone = phone;
    state.driverAccount.full_name = fullName;
    state.driverAccount.phone = phone;
    state.profile.availability = availability;
    persistProfile();
    Object.keys(state.shipments).forEach((orderId) => {
      if (String(state.shipments[orderId]?.driver_id || "") === String(state.driver?.id || "")) {
        state.shipments[orderId].driver_name = fullName;
      }
    });
    setStorage(STORE_KEYS.shipments, state.shipments);
    try {
      if (state.driverAccount?.id) await client.from("users").update({ full_name: fullName, phone }).eq("id", state.driverAccount.id);
      if (state.driver?.id) await client.from("drivers").update({ full_name: fullName, phone, status: availability }).eq("id", state.driver.id);
      if (newPassword && state.driverAccount?.id) {
        await client.from("users").update({ password_hash: await sha256(newPassword) }).eq("id", state.driverAccount.id);
      }
    } catch {
      // local profile fallback
    }
    addNotification("Profile updated");
    showStatus(status, "Profile saved.", "ok");
    renderAll();
  });
}

function renderAll() {
  updateDriverAssignmentBadge();
  updateDriverNotificationBadge();
  renderDashboard();
  renderAssignments();
  renderNotifications();
  renderProofs();
  renderHistory();
  renderProfile();
}

function switchTab(tabId) {
  state.activeTab = tabId;
  qsa("#driverNav .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabId);
  });
  qsa(".tab-section").forEach((section) => {
    section.classList.toggle("active", section.id === tabId);
  });
  if (tabId === "notifications") markDriverNotificationsAsRead();
  showDriverView();
}

async function refreshData() {
  const [driversRes, usersRes, ordersRes, deliveriesRes, paymentsRes] = await Promise.all([
    listDrivers(),
    listUsers(),
    listOrders(),
    listDeliveries(),
    listPayments()
  ]);

  state.drivers = driversRes?.data || [];
  state.users = usersRes?.data || [];
  state.orders = ordersRes?.data || [];
  state.deliveries = deliveriesRes?.data || [];
  state.payments = [
    ...(paymentsRes?.data || []),
    ...flattenStoreMapRows(STORE_KEYS.payments)
  ].filter(Boolean);
  state.receipts = flattenStoreMapRows(STORE_KEYS.receipts);
  state.shipments = getStorage(STORE_KEYS.shipments, {});
  state.liveLocations = getStorage(STORE_KEYS.liveLocations, {});
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  const status = qs("#driverLoginStatus");
  showStatus(status, "Signing in...", "warn");
  await refreshData();

  const identifier = qs("#driverIdentifier").value.trim();
  const password = qs("#driverPassword").value;
  let user = await findDriverUserByIdentifier(identifier);
  let usedSupabaseAuth = false;

  if (!user) {
    const authAttempt = await signInSupabaseDriver(identifier, password);
    if (authAttempt.ok) {
      usedSupabaseAuth = true;
      user = await findDriverUserByIdentifier(authAttempt.user?.email || identifier);
    }
  }

  if (!user) {
    return showStatus(status, "Driver account not found. Check your email, username, or phone.", "error");
  }
  if (!ensureDriverAccess(user)) {
    if (usedSupabaseAuth) await client.auth.signOut();
    return showStatus(status, "Access denied. Driver role only.", "error");
  }
  if (!usedSupabaseAuth && !(await passwordMatches(password, user.password_hash, ""))) {
    return showStatus(status, "Driver login failed. Check your account identifier and password.", "error");
  }

  const driverRecord = resolveDriverRecord(user);
  state.driverAccount = {
    id: user.id,
    full_name: user.full_name || "Driver",
    email: normalize(user.email),
    phone: user.phone || "",
    role: user.role || "driver"
  };
  state.driver = {
    id: driverRecord?.id || user.id,
    full_name: driverRecord?.full_name || user.full_name || "Driver",
    phone: driverRecord?.phone || user.phone || "",
    status: driverRecord?.status || ""
  };
  setStorage(STORE_KEYS.session, { email: state.driverAccount.email, identifier: normalize(user.email || identifier), loginAt: Date.now() });
  localStorage.removeItem(STORE_KEYS.logoutAt);
  localStorage.removeItem(STORE_KEYS.reauthRequired);
  loadProfile();
  loadNotifications();
  state.assignmentStatusSnapshot = currentAssignmentStatusMap();
  addNotification("Logged in to driver module");
  showDriverView();
  renderAll();
  switchTab("dashboard");
  showStatus(status, "Login successful.", "ok");
  showToast("Welcome, driver.", "ok");
}

async function restoreSession() {
  if (localStorage.getItem(STORE_KEYS.reauthRequired) === "1") {
    localStorage.removeItem(STORE_KEYS.session);
    return false;
  }

  const session = getStorage(STORE_KEYS.session, null);
  if (!session?.email && !session?.identifier) return false;
  const logoutAt = Number(localStorage.getItem(STORE_KEYS.logoutAt) || 0);
  const loginAt = Number(session?.loginAt || 0);
  if (logoutAt && (!loginAt || loginAt <= logoutAt)) {
    localStorage.removeItem(STORE_KEYS.session);
    return false;
  }

  await refreshData();
  const user = await findDriverUserByIdentifier(session.email || session.identifier);
  if (!user || !ensureDriverAccess(user)) return false;

  const driverRecord = resolveDriverRecord(user);
  state.driverAccount = {
    id: user.id,
    full_name: user.full_name || "Driver",
    email: normalize(user.email),
    phone: user.phone || "",
    role: user.role || "driver"
  };
  state.driver = {
    id: driverRecord?.id || user.id,
    full_name: driverRecord?.full_name || user.full_name || "Driver",
    phone: driverRecord?.phone || user.phone || "",
    status: driverRecord?.status || ""
  };
  loadProfile();
  loadNotifications();
  state.assignmentStatusSnapshot = currentAssignmentStatusMap();
  showDriverView();
  renderAll();
  switchTab(state.activeTab || "dashboard");
  return true;
}

function bindTabs() {
  qsa("#driverNav .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab || "dashboard"));
  });
}

function bindAuth() {
  qs("#driverLoginForm")?.addEventListener("submit", handleLoginSubmit);
  qs("#driverLogoutBtn")?.addEventListener("click", async () => {
    stopDriverLocationTracking({ silent: true, preserveLastLocation: true });
    localStorage.removeItem(STORE_KEYS.session);
    localStorage.setItem(STORE_KEYS.logoutAt, String(Date.now()));
    localStorage.setItem(STORE_KEYS.reauthRequired, "1");
    state.driver = null;
    state.driverAccount = null;
    try {
      await client.auth.signOut();
    } catch {
      // no-op if fallback client is active
    }
    window.location.replace("index.html?login=1");
  });
}

async function init() {
  bindTabs();
  bindAuth();
  const restored = await restoreSession();
  if (!restored) {
    window.location.replace("index.html?login=1");
    return;
  }

  window.addEventListener("storage", async (event) => {
    if (![STORE_KEYS.shipments, STORE_KEYS.liveLocations].includes(event.key) || !state.driver) return;
    await refreshData();
    syncAssignmentStatusNotifications();
    renderAll();
  });

  setInterval(async () => {
    if (!state.driver) return;
    await refreshData();
    syncAssignmentStatusNotifications();
    renderAll();
  }, 20000);
}

init();
