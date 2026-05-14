import { client } from "./supabaseClient.js";
import { escapeHtml, formatCurrency, formatDate, qs, qsa, showStatus } from "./utils.js";

const STORE_KEYS = {
  users: "shopmate_customer_users",
  session: "shopmate_customer_session",
  logoutAt: "shopmate_customer_logout_at",
  reauthRequired: "shopmate_customer_reauth_required",
  support: "shopmate_staff_support",
  cart: "shopmate_customer_cart",
  orders: "shopmate_customer_orders",
  deletedOrders: "shopmate_customer_deleted_orders",
  payments: "shopmate_customer_payments",
  receipts: "shopmate_customer_receipts",
  orderItemsByOrder: "shopmate_order_items_by_order",
  deliveryConfirmations: "shopmate_customer_delivery_confirmations",
  reviews: "shopmate_customer_reviews",
  publicReviews: "shopmate_customer_public_reviews",
  wishlist: "shopmate_customer_wishlist",
  notifications: "shopmate_customer_notifications",
  notificationUnread: "shopmate_customer_notification_unread",
  preferences: "shopmate_customer_preferences",
  staffShipments: "shopmate_staff_shipments",
  liveLocations: "shopmate_driver_live_locations",
  damagedItems: "shopmate_damaged_items",
  addresses: "shopmate_customer_addresses"
};

const state = {
  products: [],
  productVariants: [],
  categories: [],
  rawCategories: [],
  currentUser: null,
  filters: { search: "", category: "", size: "", color: "", maxPrice: "" },
  browseCurrentPage: 1,
  browseItemsPerPage: 12,
  cart: [],
  orders: [],
  deletedOrderIds: [],
  payments: [],
  receipts: [],
  addresses: [],
  deliveryConfirmations: {},
  deliveryProofs: {},
  reviews: [],
  wishlist: [],
  notifications: [],
  unreadNotificationCount: 0,
  supportTickets: [],
  supportDraftIssue: "",
  receiptModalState: {
    kind: "",
    orderId: "",
    liveMode: false
  },
  selectedCartKeys: [],
  selectedOrderIds: [],
  selectedNotificationIds: [],
  cartSelectionInitialized: false,
  orderFilter: "all",
  showAllNotifications: false,
  preferences: {
    contact_method: "email",
    order_updates: true,
    marketing: false
  },
  activeProductId: null,
  lastDeliveryAddress: "",
  shippingFeePerItem: 50,
  liveOrderSnapshot: {},
  liveOrderPollingTimer: null,
  liveOrderRefreshInFlight: false,
  liveLocations: {},
  pendingVerification: null
};

const seededProducts = [
  { id: "p1", product_name: "Basic T-Shirt", category_id: "mens", description: "Comfort fit | Size:M | Color:Black", price: 299, stock: 100, image_url: "https://via.placeholder.com/700x700?text=Basic+Tee", created_at: "2026-03-30T13:17:08.000Z" },
  { id: "p5", product_name: "Classic Mens Tee", category_id: "mens", description: "Daily wear | Size:L | Color:Navy", price: 349, stock: 35, image_url: "https://via.placeholder.com/700x700?text=Mens+Classic", created_at: "2026-03-29T13:17:08.000Z" },
  { id: "p6", product_name: "Mens Street Shirt", category_id: "mens", description: "Street style | Size:XL | Color:Gray", price: 399, stock: 16, image_url: "https://via.placeholder.com/700x700?text=Mens+Street", created_at: "2026-03-27T13:17:08.000Z" }
];

const seededCategories = [
  { id: "mens", category_name: "Men" }
];

function consumeAuthIntent() {
  const url = new URL(window.location.href);
  const mode = url.searchParams.get("auth");
  const normalizedMode = ["signup", "login", "reset"].includes(mode) ? mode : "";

  if (normalizedMode) {
    url.searchParams.delete("auth");
    window.history.replaceState({}, "", url.pathname + url.search + url.hash);
  }

  return normalizedMode;
}

function debounce(fn, wait = 120) {
  let timer = null;
  return (...args) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), wait);
  };
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeName(value) {
  return normalize(value)
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function paymentDbStatus(status = "pending") {
  const normalized = normalize(status);
  if (normalized === "paid") return "paid";
  if (normalized === "failed") return "failed";
  return "pending";
}

function paymentUiStatus(payment = null) {
  const base = paymentDbStatus(payment?.payment_status || "pending");
  if (base === "pending" && normalize(payment?.payment_method) !== "cod" && String(payment?.proof_name || "").trim()) {
    return "proof_submitted";
  }
  return base;
}

function paymentStatusLabel(payment = null) {
  const status = paymentUiStatus(payment);
  if (status === "proof_submitted") return "proof_submitted";
  return status || "-";
}

function isColumnMissing(error, column = "") {
  const msg = normalize(error?.message || "");
  if (!msg) return false;
  if (column && msg.includes(normalize(column))) return true;
  return msg.includes("column") && (msg.includes("does not exist") || msg.includes("not found"));
}

function uid(prefix = "id") {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildLiveOrderSnapshot() {
  const paymentsByOrder = Object.fromEntries(
    (state.payments || []).map((payment) => [String(payment?.order_id || ""), payment]).filter(([id]) => id)
  );

  const snapshot = {};
  (state.orders || []).forEach((order) => {
    const orderId = String(order?.id || "");
    if (!orderId) return;
    const payment = paymentsByOrder[orderId] || null;
    const deliveryConfirmation = state.deliveryConfirmations?.[orderId] || {};
    const deliveryProof = state.deliveryProofs?.[orderId] || {};

    snapshot[orderId] = {
      status: normalize(order?.status || "pending"),
      payment_status: paymentUiStatus(payment),
      payment_proof_name: String(payment?.proof_name || ""),
      confirmed_at: String(deliveryConfirmation?.confirmed_at || ""),
      driver_proof_name: String(deliveryProof?.name || ""),
      driver_proof_url: String(deliveryProof?.url || "")
    };
  });

  return snapshot;
}

function syncLiveOrderNotifications() {
  const nextSnapshot = buildLiveOrderSnapshot();
  const previousSnapshot = state.liveOrderSnapshot || {};

  if (!Object.keys(previousSnapshot).length) {
    state.liveOrderSnapshot = nextSnapshot;
    return;
  }

  if (!state.preferences?.order_updates) {
    state.liveOrderSnapshot = nextSnapshot;
    return;
  }

  Object.entries(nextSnapshot).forEach(([orderId, next]) => {
    const prev = previousSnapshot[orderId];
    if (!prev) return;

    if (prev.status !== next.status) {
      const order = state.orders.find((row) => String(row?.id || "") === orderId) || { status: next.status };
      addNotification(`Order ${orderId} is now ${orderDisplayStatus(order).text}.`);
      showToast(`Order ${orderId} updated.`, "ok");
    }

    if (prev.payment_status !== next.payment_status) {
      if (next.payment_status === "paid") {
        addNotification(`Payment confirmed for order ${orderId}.`);
        showToast(`Payment confirmed for ${orderId}.`, "ok");
      } else if (next.payment_status === "failed") {
        addNotification(`Payment failed for order ${orderId}.`);
        showToast(`Payment failed for ${orderId}.`, "warn");
      } else if (next.payment_status === "proof_submitted") {
        addNotification(`Payment proof received for order ${orderId}.`);
      }
    }

    if (prev.driver_proof_name !== next.driver_proof_name && next.driver_proof_name) {
      addNotification(`Delivery proof uploaded for order ${orderId}.`);
    }

    if (prev.confirmed_at !== next.confirmed_at && next.confirmed_at) {
      addNotification(`Delivery confirmed for order ${orderId}.`);
    }
  });

  state.liveOrderSnapshot = nextSnapshot;
}

function rememberLiveOrderSnapshot() {
  state.liveOrderSnapshot = buildLiveOrderSnapshot();
}

async function refreshLiveOrderNotifications() {
  if (!state.currentUser || state.liveOrderRefreshInFlight) return;
  state.liveOrderRefreshInFlight = true;
  try {
    state.liveLocations = getStorage(STORE_KEYS.liveLocations, {});
    await loadRemoteCustomerAddresses();
    await loadRemoteOrdersAndPayments();
    syncLiveOrderNotifications();
    renderAll();
  } finally {
    state.liveOrderRefreshInFlight = false;
  }
}

function stopLiveOrderNotifications() {
  window.clearInterval(state.liveOrderPollingTimer);
  state.liveOrderPollingTimer = null;
  state.liveOrderRefreshInFlight = false;
}

function startLiveOrderNotifications() {
  stopLiveOrderNotifications();
  if (!state.currentUser) return;
  rememberLiveOrderSnapshot();
  state.liveOrderPollingTimer = window.setInterval(() => {
    refreshLiveOrderNotifications();
  }, 4000);
}

function computeCartAmounts(rows) {
  const subtotal = rows.reduce((sum, r) => sum + r.subtotal, 0);
  const totalQty = rows.reduce((sum, r) => sum + Number(r.qty || 0), 0);
  const shippingFee = Number(state.shippingFeePerItem || 0) * totalQty;
  return {
    subtotal,
    shippingFee,
    grandTotal: subtotal + shippingFee
  };
}

function cartItemKey(item, index = 0) {
  return [
    String(item?.product_id || ""),
    String(item?.product_variant_id || ""),
    String(item?.size || ""),
    String(item?.color || ""),
    String(item?.delivery_address || ""),
    String(index)
  ].join("::");
}

function syncSelectedCartKeys() {
  const keys = state.cart.map((item, index) => cartItemKey(item, index));
  if (!state.cartSelectionInitialized) {
    state.selectedCartKeys = [...keys];
    state.cartSelectionInitialized = true;
    return;
  }

  const existing = new Set(state.selectedCartKeys);
  state.selectedCartKeys = keys.filter((key) => existing.has(key));
}

function selectedCartRows() {
  const selected = new Set(state.selectedCartKeys);
  return cartRows().filter((row) => selected.has(row.cart_key));
}

function syncSelectedOrderIds(orderRows = state.orders) {
  const validIds = new Set((orderRows || []).map((order) => String(order?.id || "")).filter(Boolean));
  state.selectedOrderIds = state.selectedOrderIds.filter((id) => validIds.has(String(id || "")));
}

function orderFilterKey(order) {
  const orderId = String(order?.id || "");
  const status = normalize(order?.status || "pending");
  const isCompleted = status === "completed" || (status === "delivered" && Boolean(state.deliveryConfirmations?.[orderId]));

  if (isCompleted) return "completed";
  if (status === "pending") return "pending";
  if (status === "confirmed") return "confirmed";
  if (["packed", "processing"].includes(status)) return "packed";
  if (["shipped", "out_for_delivery"].includes(status)) return "to_receive";
  if (status === "delivered") return "delivered";
  if (status === "cancelled") return "cancelled";
  if (status === "returned_damaged") return "cancelled";
  return "all";
}

function orderStageLabel(order) {
  const bucket = orderFilterKey(order);
  if (bucket === "pending") return "Pending";
  if (bucket === "confirmed") return "Confirmed";
  if (bucket === "packed") return "To Ship";
  if (bucket === "to_receive") return "To Receive";
  if (bucket === "delivered") return "Delivered";
  if (bucket === "completed") return "Completed";
  if (bucket === "cancelled") return "Cancelled";
  return "All";
}

function orderDisplayStatus(order) {
  const orderId = String(order?.id || "");
  const status = normalize(order?.status || "pending");
  const completed = status === "completed" || (status === "delivered" && Boolean(state.deliveryConfirmations?.[orderId]));
  if (completed) return { css: "completed", text: "completed" };
  if (status === "returned_damaged") return { css: "cancelled", text: "returned damaged" };
  return { css: status || "pending", text: order?.status || "pending" };
}

function filteredOrders() {
  if (state.orderFilter === "all") return [...state.orders];
  return state.orders.filter((order) => orderFilterKey(order) === state.orderFilter);
}

function showToast(message, variant = "ok") {
  let toast = qs("#appToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "appToast";
    document.body.appendChild(toast);
  }

  const bg = variant === "error" ? "#b91c1c" : (variant === "warn" ? "#a16207" : "#166534");
  toast.textContent = message;
  toast.style.cssText = `
    position: fixed;
    top: 16px;
    right: 16px;
    z-index: 9999;
    background: ${bg};
    color: #fff;
    padding: 10px 14px;
    border-radius: 10px;
    font-weight: 700;
    box-shadow: 0 10px 22px rgba(0, 0, 0, 0.22);
    opacity: 1;
    transform: translateY(0);
    transition: opacity 220ms ease, transform 220ms ease;
  `;

  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(-8px)";
  }, 1700);
}

function closeReceiptModal() {
  qs("#receiptModal")?.classList.add("hidden");
  qs("#receiptModal .receipt-modal-card")?.classList.remove("live-detail-modal");
  qs("#receiptContent")?.classList.remove("live-detail-content");
  state.receiptModalState = {
    kind: "",
    orderId: "",
    liveMode: false
  };
}

function openReceiptModalWithHtml(html, options = {}) {
  const panel = qs("#receiptContent");
  const modal = qs("#receiptModal");
  const card = qs("#receiptModal .receipt-modal-card");
  if (!panel || !modal) return;
  panel.classList.remove("hidden");
  panel.innerHTML = html;
  panel.classList.toggle("live-detail-content", Boolean(options.liveMode));
  card?.classList.toggle("live-detail-modal", Boolean(options.liveMode));
  modal.classList.remove("hidden");
}

function createOrderId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return uid("ord");
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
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

function liveLocationSummary(location) {
  if (!location) return "Driver has not started live tracking yet.";
  if (location.is_live === false) return `Last location update: ${formatDate(location.updated_at)}`;
  return `Driver live now: ${formatDate(location.updated_at)}`;
}

function normalizeOrderIds(orderIds = []) {
  return [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map((id) => String(id || "").trim()).filter(Boolean))];
}

function currentCustomerKey() {
  return normalize(state.currentUser?.email || "");
}

function deletedOrderSet() {
  return new Set(normalizeOrderIds(state.deletedOrderIds));
}

function isDeletedOrderId(orderId) {
  return deletedOrderSet().has(String(orderId || "").trim());
}

function rememberDeletedOrderIds(orderIds = []) {
  if (!state.currentUser) return;
  const ids = normalizeOrderIds(orderIds);
  if (!ids.length) return;

  const emailKey = currentCustomerKey();
  const deletedMap = getStorage(STORE_KEYS.deletedOrders, {});
  const merged = normalizeOrderIds([...(state.deletedOrderIds || []), ...(deletedMap[emailKey] || []), ...ids]);

  state.deletedOrderIds = merged;
  deletedMap[emailKey] = merged;
  setStorage(STORE_KEYS.deletedOrders, deletedMap);
}

function filterDeletedOrderData() {
  const hidden = deletedOrderSet();
  if (!hidden.size) return;

  state.orders = state.orders.filter((order) => !hidden.has(String(order?.id || "")));
  state.payments = state.payments.filter((payment) => !hidden.has(String(payment?.order_id || "")));
  state.receipts = state.receipts.filter((receipt) => !hidden.has(String(receipt?.order_id || "")));
  Object.keys(state.deliveryConfirmations || {}).forEach((id) => {
    if (hidden.has(String(id || ""))) delete state.deliveryConfirmations[id];
  });
  Object.keys(state.deliveryProofs || {}).forEach((id) => {
    if (hidden.has(String(id || ""))) delete state.deliveryProofs[id];
  });
  state.selectedOrderIds = state.selectedOrderIds.filter((id) => !hidden.has(String(id || "")));
}

function hydrateDeliveryProofsFromStaffShipments() {
  const shipmentMap = getStorage(STORE_KEYS.staffShipments, {});
  Object.entries(shipmentMap || {}).forEach(([orderId, shipment]) => {
    const proofName = shipment?.delivery_proof_name || shipment?.driver_submitted_proof_name || "";
    const proofUrl = shipment?.delivery_proof_url || shipment?.driver_submitted_proof_url || "";
    const proofStatus = shipment?.delivery_proof_url ? "confirmed" : (shipment?.driver_submitted_proof_url ? "submitted" : "");
    if (!proofName && !proofUrl) return;

    const existing = state.deliveryProofs[String(orderId)] || {};
    state.deliveryProofs[String(orderId)] = {
      name: existing.name || proofName || "Delivery proof",
      url: existing.url || proofUrl || "",
      status: existing.status || proofStatus || ""
    };
  });
}

async function sha256(value) {
  const enc = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordMatches(inputPassword, storedPassword = "") {
  const input = String(inputPassword || "");
  const stored = String(storedPassword || "");
  if (!stored) return false;
  if (input === stored) return true;
  const hashedInput = await sha256(input);
  return hashedInput === stored;
}

async function findSupabaseUserByEmail(email) {
  try {
    const { data, error } = await client
      .from("users")
      .select("id, full_name, email, phone, address, role, password_hash")
      .eq("email", normalize(email))
      .maybeSingle();

    if (error) return null;
    return data || null;
  } catch {
    return null;
  }
}

async function createSupabaseCustomer(user) {
  const username = String(user.email || "").split("@")[0] || uid("user");
  const payload = {
    full_name: user.full_name,
    email: normalize(user.email),
    phone: user.phone || null,
    address: user.address || null,
    username,
    password_hash: user.password_hash,
    role: "customer"
  };

  const { data, error } = await client
    .from("users")
    .insert(payload)
    .select("id, full_name, email, phone, address, role, password_hash")
    .maybeSingle();
  return { ok: !error, error, data };
}

function syncLocalUser(user) {
  const users = getStorage(STORE_KEYS.users, []);
  const idx = users.findIndex((u) => normalize(u.email) === normalize(user.email));
  if (idx >= 0) users[idx] = { ...users[idx], ...user };
  else users.push(user);
  setStorage(STORE_KEYS.users, users);
}

function getLocalUserByEmail(email) {
  const users = getStorage(STORE_KEYS.users, []);
  return users.find((u) => normalize(u.email) === normalize(email)) || null;
}

function hydrateUserWithLocalProfile(user) {
  const localUser = getLocalUserByEmail(user?.email);
  return localUser ? { ...localUser, ...user, profile_photo: user?.profile_photo || localUser.profile_photo || "" } : user;
}

function formatCustomerAddress(address = {}) {
  return [
    address.house_street,
    address.barangay,
    address.city,
    address.province,
    address.zip_code
  ].map((part) => String(part || "").trim()).filter(Boolean).join(", ");
}

function activeCustomerAddresses() {
  return state.addresses.filter((address) => normalize(address.status || "active") === "active");
}

function defaultCustomerAddress() {
  return activeCustomerAddresses().find((address) => Boolean(address.is_default))
    || activeCustomerAddresses()[0]
    || state.addresses[0]
    || null;
}

function addressById(id) {
  const value = String(id || "");
  return state.addresses.find((address) => String(address.id || "") === value) || null;
}

function localAddressMap() {
  return getStorage(STORE_KEYS.addresses, {});
}

function persistAddressesLocal() {
  if (!state.currentUser) return;
  const map = localAddressMap();
  map[currentCustomerKey()] = state.addresses;
  setStorage(STORE_KEYS.addresses, map);
}

function syncDefaultAddressToUser() {
  if (!state.currentUser) return;
  const address = defaultCustomerAddress();
  const formatted = address ? formatCustomerAddress(address) : (state.currentUser.address || "");
  state.currentUser.address = formatted;
  state.currentUser.addresses = state.addresses.map(formatCustomerAddress).filter(Boolean);
  state.lastDeliveryAddress = formatted || state.lastDeliveryAddress || "";
}

function fillAddressForm(address = null) {
  const fallback = {
    id: "",
    label: "Home",
    full_name: state.currentUser?.full_name || "",
    contact_number: state.currentUser?.phone || "",
    house_street: "",
    barangay: "",
    city: "",
    province: "",
    zip_code: "",
    landmark: "",
    delivery_notes: "",
    status: "active",
    is_default: !state.addresses.length
  };
  const row = { ...fallback, ...(address || {}) };

  if (qs("#addressEditId")) qs("#addressEditId").value = row.id || "";
  if (qs("#addressLabel")) qs("#addressLabel").value = row.label || "Home";
  if (qs("#addressFullName")) qs("#addressFullName").value = row.full_name || "";
  if (qs("#addressContact")) qs("#addressContact").value = row.contact_number || "";
  if (qs("#addressStreet")) qs("#addressStreet").value = row.house_street || "";
  if (qs("#addressBarangay")) qs("#addressBarangay").value = row.barangay || "";
  if (qs("#addressCity")) qs("#addressCity").value = row.city || "";
  if (qs("#addressProvince")) qs("#addressProvince").value = row.province || "";
  if (qs("#addressZip")) qs("#addressZip").value = row.zip_code || "";
  if (qs("#addressLandmark")) qs("#addressLandmark").value = row.landmark || "";
  if (qs("#addressNotes")) qs("#addressNotes").value = row.delivery_notes || "";
  if (qs("#addressStatus")) qs("#addressStatus").value = row.status || "active";
  if (qs("#addressDefault")) qs("#addressDefault").checked = Boolean(row.is_default);
  if (qs("#saveAddressBtn")) qs("#saveAddressBtn").textContent = row.id ? "Update Address" : "Save Address";
}

function readAddressForm() {
  return {
    id: qs("#addressEditId")?.value.trim() || "",
    user_id: state.currentUser?.id || "",
    label: qs("#addressLabel")?.value || "Home",
    full_name: qs("#addressFullName")?.value.trim() || "",
    contact_number: qs("#addressContact")?.value.trim() || "",
    house_street: qs("#addressStreet")?.value.trim() || "",
    barangay: qs("#addressBarangay")?.value.trim() || "",
    city: qs("#addressCity")?.value.trim() || "",
    province: qs("#addressProvince")?.value.trim() || "",
    zip_code: qs("#addressZip")?.value.trim() || "",
    landmark: qs("#addressLandmark")?.value.trim() || "",
    delivery_notes: qs("#addressNotes")?.value.trim() || "",
    is_default: Boolean(qs("#addressDefault")?.checked),
    status: qs("#addressStatus")?.value || "active"
  };
}

function validateAddressPayload(payload) {
  const required = [
    ["full_name", "Full name"],
    ["contact_number", "Contact number"],
    ["house_street", "House no./street"],
    ["barangay", "Barangay"],
    ["city", "City/Municipality"],
    ["province", "Province"],
    ["zip_code", "Zip code"]
  ];
  const missing = required.find(([key]) => !String(payload[key] || "").trim());
  if (missing) return `${missing[1]} is required.`;
  if (!/^[0-9+() -]{7,20}$/.test(payload.contact_number)) return "Contact number format is invalid.";
  if (!/^[0-9]{4,6}$/.test(payload.zip_code)) return "Zip code must be 4 to 6 digits.";
  return "";
}

async function loadRemoteCustomerAddresses() {
  if (!state.currentUser?.id || !isUuid(state.currentUser.id)) return;
  try {
    const { data, error } = await client
      .from("customer_addresses")
      .select("id, user_id, label, full_name, contact_number, house_street, barangay, city, province, zip_code, landmark, delivery_notes, latitude, longitude, is_default, status, created_at, updated_at")
      .eq("user_id", state.currentUser.id)
      .order("is_default", { ascending: false })
      .order("created_at", { ascending: false });
    if (error || !Array.isArray(data)) return;
    state.addresses = data;
    persistAddressesLocal();
    syncDefaultAddressToUser();
  } catch {
    // Local fallback remains available when Supabase cannot be reached.
  }
}

async function persistAddressRemote(payload) {
  const clean = { ...payload };

  if (!isUuid(clean.user_id)) return { error: { message: "Login with a valid customer account first." } };

  if (payload.is_default) {
    await client
      .from("customer_addresses")
      .update({ is_default: false })
      .eq("user_id", clean.user_id);
  }

  if (payload.id) {
    return client
      .from("customer_addresses")
      .update(clean)
      .eq("id", payload.id)
      .select("id")
      .maybeSingle();
  }

  clean.id = createOrderId();
  const result = await client
    .from("customer_addresses")
    .insert(clean);
  return result?.error ? result : { data: { id: clean.id }, error: null };
}

async function setDefaultAddress(id) {
  const target = addressById(id);
  if (!target) return;

  state.addresses = state.addresses.map((address) => ({
    ...address,
    is_default: String(address.id) === String(id)
  }));
  persistAddressesLocal();
  syncDefaultAddressToUser();
  renderProfile();
  renderCart();

  try {
    await client.from("customer_addresses").update({ is_default: false }).eq("user_id", state.currentUser.id);
    await client.from("customer_addresses").update({ is_default: true }).eq("id", id);
    showToast("Default address updated.", "ok");
  } catch {
    showToast("Default address saved locally.", "warn");
  }
}

function renderAddressSelect(selectId, selectedId = "") {
  const select = qs(`#${selectId}`);
  if (!select) return;
  const addresses = activeCustomerAddresses();
  const fallback = state.currentUser?.address || "";
  const options = addresses.map((address) => `<option value="${escapeHtml(String(address.id || ""))}" ${String(address.id || "") === String(selectedId || "") ? "selected" : ""}>${escapeHtml(address.label || "Address")} - ${escapeHtml(formatCustomerAddress(address))}</option>`).join("");
  select.innerHTML = options || `<option value="">${escapeHtml(fallback || "No saved address yet")}</option>`;
}

function profilePhotoSrc() {
  return state.currentUser?.profile_photo || "https://via.placeholder.com/144x144?text=You";
}

function openDetailModal(id) {
  qs(`#${id}`)?.classList.remove("hidden");
}

function closeDetailModal(id) {
  qs(`#${id}`)?.classList.add("hidden");
}

function updateScrollTopButton() {
  qs("#scrollTopBtn")?.classList.toggle("show", window.scrollY > 260);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Unable to read file."));
    reader.readAsDataURL(file);
  });
}

function parseProductMeta(description) {
  const text = String(description || "");
  const meta = { summary: text, size: "", color: "" };
  const parts = text.split("|").map((x) => x.trim()).filter(Boolean);
  const summary = [];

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

function categoryNameById(id) {
  const found = state.rawCategories.find((c) => String(c.id || "") === String(id || ""));
  if (!found) return "Uncategorized";
  return isMensCategory(found) ? "Mens" : (found.category_name || "Uncategorized");
}

function isMensCategory(category) {
  const id = normalize(category?.id);
  const name = normalize(category?.category_name);
  return id === "mens" || id === "men" || name === "men" || name === "mens" || name === "men's";
}

function canonicalCategory(category) {
  if (!category) return null;
  if (isMensCategory(category)) {
    return { id: "mens-group", category_name: "Mens" };
  }

  return {
    id: normalize(category.category_name || category.id),
    category_name: String(category.category_name || "Category").trim()
  };
}

function categoryFilterKeyForProduct(product) {
  const row = state.rawCategories.find((category) => String(category.id || "") === String(product?.category_id || ""));
  if (isMensCategory(row) || isMensCategory({ id: product?.category_id, category_name: product?.category_id })) {
    return "mens-group";
  }

  return normalize(row?.category_name || product?.category_id);
}

function randomOrderValue(product) {
  const text = String(product?.id || product?.product_name || "");
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) - hash) + text.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash);
}

function openAuthView(mode = "login", message = "") {
  const authView = qs("#authView");
  const loginForm = qs("#loginForm");
  const registerForm = qs("#registerForm");
  const resetForm = qs("#resetForm");
  const verifyForm = qs("#verifyForm");
  const customerView = qs("#customerView");
  const showLoginBtn = qs("#showLoginBtn");
  const showSignupBtn = qs("#showSignupBtn");

  loginForm?.classList.toggle("hidden", mode !== "login");
  registerForm?.classList.toggle("hidden", mode !== "signup");
  resetForm?.classList.toggle("hidden", mode !== "reset");
  verifyForm?.classList.toggle("hidden", mode !== "verify");
  showLoginBtn?.classList.toggle("active", mode === "login");
  showSignupBtn?.classList.toggle("active", mode === "signup");
  authView?.classList.remove("hidden");
  customerView?.classList.add("hidden");

  const loginStatus = qs("#loginStatus");
  const registerStatus = qs("#registerStatus");
  const resetStatus = qs("#resetStatus");
  const verifyStatus = qs("#verifyStatus");
  if (mode === "signup") {
    showStatus(registerStatus, message || "Create an account to continue.", "warn");
    showStatus(loginStatus, "", "");
    showStatus(resetStatus, "", "");
    showStatus(verifyStatus, "", "");
    qs("#regName")?.focus();
  } else if (mode === "reset") {
    showStatus(resetStatus, message || "Reset your customer password here.", "warn");
    showStatus(loginStatus, "", "");
    showStatus(registerStatus, "", "");
    showStatus(verifyStatus, "", "");
    qs("#resetEmail")?.focus();
  } else if (mode === "verify") {
    showStatus(verifyStatus, message || "Enter your verification code to finish logging in.", "warn");
    showStatus(loginStatus, "", "");
    showStatus(registerStatus, "", "");
    showStatus(resetStatus, "", "");
    qs("#verifyCode")?.focus();
  } else {
    showStatus(loginStatus, message || "Please login to continue.", "warn");
    showStatus(registerStatus, "", "");
    showStatus(resetStatus, "", "");
    showStatus(verifyStatus, "", "");
    qs("#loginEmail")?.focus();
  }
}

function closeAuthView() {
  qs("#authView")?.classList.add("hidden");
  showStatus(qs("#loginStatus"), "", "");
  showStatus(qs("#registerStatus"), "", "");
  showStatus(qs("#resetStatus"), "", "");
  showStatus(qs("#verifyStatus"), "", "");
}

function promptLogin(message = "Please login or create an account to continue.") {
  openAuthView("login", message);
}

function createVerificationCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function completeCustomerLogin(sessionUser, tone = "ok", toastMessage = "Logged in successfully.") {
  syncLocalUser(sessionUser);
  state.currentUser = hydrateUserWithLocalProfile(sessionUser);
  setStorage(STORE_KEYS.session, { email: sessionUser.email, loginAt: Date.now() });
  localStorage.removeItem(STORE_KEYS.logoutAt);
  localStorage.removeItem(STORE_KEYS.reauthRequired);
  state.pendingVerification = null;
  loadCustomerData();
  await loadRemoteCustomerAddresses();
  await loadRemoteOrdersAndPayments();
  startLiveOrderNotifications();
  ensureAuth();
  renderAll();
  showToast(toastMessage, "ok");
}

function setGuestTabAccess() {
  const isGuest = !state.currentUser;
  const activeTab = qs(".tab-btn.active")?.dataset.tab || "browse";

  qsa(".tab-btn").forEach((btn) => {
    const isBrowse = btn.dataset.tab === "browse";
    const disabled = isGuest && !isBrowse;
    btn.classList.toggle("disabled", disabled);
    btn.setAttribute("aria-disabled", disabled ? "true" : "false");
  });

  if (isGuest && activeTab !== "browse") {
    qsa(".tab-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === "browse"));
    qsa(".tab-section").forEach((section) => section.classList.toggle("active", section.id === "browse"));
  }
}

function ensureAuth() {
  const authView = qs("#authView");
  const customerView = qs("#customerView");
  const customerTabs = qs("#customerTabs");
  const logoutBtn = qs("#logoutBtn");
  const topActions = qs("#topActions");

  if (!state.currentUser) {
    openAuthView("login", "Please login to continue.");
    customerTabs?.classList.add("hidden");
    logoutBtn?.classList.add("hidden");
    topActions?.classList.add("hidden");
    setGuestTabAccess();
    return false;
  }

  authView?.classList.add("hidden");
  customerView?.classList.remove("hidden");
  customerTabs?.classList.remove("hidden");
  logoutBtn?.classList.remove("hidden");
  topActions?.classList.remove("hidden");
  setGuestTabAccess();
  return true;
}

async function loadProducts() {
  let products = [...seededProducts];
  let categories = [...seededCategories];
  let variants = [];

  try {
    const productsRes = await client
      .from("products")
      .select("id, product_name, category_id, description, price, stock, image_url, created_at")
      .order("created_at", { ascending: false });
    if (Array.isArray(productsRes.data) && productsRes.data.length) {
      products = productsRes.data;
    }
  } catch {}

  try {
    const categoriesRes = await client
      .from("categories")
      .select("id, category_name")
      .order("category_name", { ascending: true });
    if (Array.isArray(categoriesRes.data) && categoriesRes.data.length) {
      categories = categoriesRes.data;
    }
  } catch {}

  try {
    const variantsRes = await client
      .from("product_variants")
      .select("id, product_id, size, color, stock");
    if (Array.isArray(variantsRes.data)) {
      variants = variantsRes.data;
    }
  } catch {}

  state.products = products;
  state.rawCategories = categories;
  state.productVariants = variants;

  state.categories = state.rawCategories
    .map(canonicalCategory)
    .filter((category, index, list) => category && category.id && list.findIndex((item) => item.id === category.id) === index);
  state.filters.category = "";
}

async function loadCheckoutSettings() {
  try {
    const { data, error } = await client
      .from("settings")
      .select("key, value")
      .eq("key", "delivery_fee")
      .maybeSingle();
    if (error) return;
    const value = Number(data?.value || 0);
    if (Number.isFinite(value) && value >= 0) {
      state.shippingFeePerItem = value;
    }
  } catch {
    // Keep default shipping fee if settings table read fails.
  }
}

async function loadRemoteOrdersAndPayments() {
  if (!state.currentUser?.id || !isUuid(state.currentUser.id)) return;
  try {
    let ordersRes = await client
      .from("orders")
      .select("id, user_id, total_amount, status, address, address_id, delivery_full_name, delivery_contact_number, delivery_landmark, delivery_notes, order_items, created_at, stock_deducted_at")
      .eq("user_id", state.currentUser.id)
      .order("created_at", { ascending: false });

    if (ordersRes.error && (
      isColumnMissing(ordersRes.error, "address_id")
      || isColumnMissing(ordersRes.error, "delivery_full_name")
      || isColumnMissing(ordersRes.error, "delivery_contact_number")
      || isColumnMissing(ordersRes.error, "delivery_landmark")
      || isColumnMissing(ordersRes.error, "delivery_notes")
    )) {
      ordersRes = await client
        .from("orders")
        .select("id, user_id, total_amount, status, address, order_items, created_at, stock_deducted_at")
        .eq("user_id", state.currentUser.id)
        .order("created_at", { ascending: false });
    }

    if (ordersRes.error && isColumnMissing(ordersRes.error, "order_items")) {
      ordersRes = await client
        .from("orders")
        .select("id, user_id, total_amount, status, address, created_at, stock_deducted_at")
        .eq("user_id", state.currentUser.id)
        .order("created_at", { ascending: false });
    }

    if (ordersRes.error && isColumnMissing(ordersRes.error, "stock_deducted_at")) {
      ordersRes = await client
        .from("orders")
        .select("id, user_id, total_amount, status, address, order_items, created_at")
        .eq("user_id", state.currentUser.id)
        .order("created_at", { ascending: false });
    }

    if (ordersRes.error && isColumnMissing(ordersRes.error, "order_items")) {
      ordersRes = await client
        .from("orders")
        .select("id, user_id, total_amount, status, address, created_at")
        .eq("user_id", state.currentUser.id)
        .order("created_at", { ascending: false });
    }

    if (ordersRes.error || !Array.isArray(ordersRes.data)) return;

    state.orders = ordersRes.data.map((o) => ({
      ...o,
      order_items: Array.isArray(o.order_items) ? o.order_items : [],
      driver_name: "To be assigned"
    })).filter((order) => !isDeletedOrderId(order?.id));

    const orderIds = state.orders.map((o) => o.id).filter(Boolean);
    if (!orderIds.length) {
      state.payments = [];
      return;
    }

    // Backfill relational order_items (schema-first source) when orders.order_items is empty.
    // This is needed so delivered items can appear in Reviews and Order Details reliably.
    try {
      const hasMissingItems = state.orders.some((o) => !Array.isArray(o.order_items) || o.order_items.length === 0);
      if (hasMissingItems) {
        const orderItemsRes = await client
          .from("order_items")
          .select("order_id, product_variant_id, quantity, price")
          .in("order_id", orderIds);

        if (!orderItemsRes.error && Array.isArray(orderItemsRes.data) && orderItemsRes.data.length) {
          const variantIds = [...new Set(
            orderItemsRes.data
              .map((row) => String(row?.product_variant_id || "").trim())
              .filter(Boolean)
          )];

          let variantMap = new Map();
          if (variantIds.length) {
            const variantsRes = await client
              .from("product_variants")
              .select("id, product_id, size, color")
              .in("id", variantIds);
            if (!variantsRes.error && Array.isArray(variantsRes.data)) {
              variantMap = new Map(
                variantsRes.data.map((v) => [String(v.id), v])
              );
            }
          }

          const productMap = new Map(state.products.map((p) => [String(p.id), p]));
          const grouped = new Map();

          orderItemsRes.data.forEach((row) => {
            const orderId = String(row?.order_id || "");
            if (!orderId) return;
            const variantId = String(row?.product_variant_id || "");
            const variant = variantMap.get(variantId) || null;
            const productId = String(variant?.product_id || "");
            const product = productMap.get(productId) || null;

            const item = {
              product_variant_id: variantId || "",
              product_id: productId || "",
              product: product?.product_name || "Item",
              product_name: product?.product_name || "Item",
              size: variant?.size || "",
              color: variant?.color || "",
              qty: Number(row?.quantity || 0),
              quantity: Number(row?.quantity || 0),
              price: Number(row?.price || product?.price || 0),
              subtotal: Number(row?.price || product?.price || 0) * Number(row?.quantity || 0),
              image_url: product?.image_url || ""
            };

            if (!grouped.has(orderId)) grouped.set(orderId, []);
            grouped.get(orderId).push(item);
          });

          state.orders = state.orders.map((order) => {
            const oid = String(order?.id || "");
            const relationalItems = grouped.get(oid) || [];
            if (Array.isArray(order.order_items) && order.order_items.length) {
              // Preserve existing payload but enrich product ids where missing.
              const enriched = order.order_items.map((item) => {
                if (String(item?.product_id || "").trim()) return item;
                const same = relationalItems.find((ri) => {
                  const itemName = normalize(item?.product || item?.product_name || "");
                  return itemName && itemName === normalize(ri?.product || ri?.product_name || "");
                });
                return same ? { ...same, ...item, product_id: same.product_id || item.product_id } : item;
              });
              return { ...order, order_items: enriched };
            }
            return { ...order, order_items: relationalItems };
          });
        }
      }
    } catch {
      // Keep existing order_items payload if relational backfill fails.
    }

    let paymentsRes = await client
      .from("payments")
      .select("id, order_id, amount, payment_method, payment_status, proof_name, created_at")
      .in("order_id", orderIds)
      .order("created_at", { ascending: false });

    if (paymentsRes.error && isColumnMissing(paymentsRes.error, "proof_name")) {
      paymentsRes = await client
        .from("payments")
        .select("id, order_id, amount, payment_method, payment_status, created_at")
        .in("order_id", orderIds)
        .order("created_at", { ascending: false });
    }

    if (!paymentsRes.error && Array.isArray(paymentsRes.data)) {
      state.payments = paymentsRes.data.map((p) => ({
        ...p,
        payment_status: paymentDbStatus(p.payment_status),
        proof_name: p.proof_name || ""
      }));
    }

    let deliveriesRes = await client
      .from("deliveries")
      .select("order_id, delivery_status, customer_confirmed_at, customer_proof_name, delivery_proof_name, delivery_proof_url")
      .in("order_id", orderIds);

    if (deliveriesRes.error && (
      isColumnMissing(deliveriesRes.error, "customer_confirmed_at")
      || isColumnMissing(deliveriesRes.error, "customer_proof_name")
      || isColumnMissing(deliveriesRes.error, "delivery_proof_name")
      || isColumnMissing(deliveriesRes.error, "delivery_proof_url")
    )) {
      deliveriesRes = await client
        .from("deliveries")
        .select("order_id, delivery_status")
        .in("order_id", orderIds);
    }

    if (!deliveriesRes.error && Array.isArray(deliveriesRes.data)) {
      deliveriesRes.data.forEach((d) => {
        const orderId = String(d.order_id || "");
        if (!orderId) return;
        const remoteConfirmedAt = d.customer_confirmed_at || "";
        const remoteProofName = d.customer_proof_name || "";
        const driverProofName = d.delivery_proof_name || "";
        const driverProofUrl = d.delivery_proof_url || "";
        if (remoteConfirmedAt || remoteProofName) {
          state.deliveryConfirmations[orderId] = {
            proof_name: remoteProofName || state.deliveryConfirmations[orderId]?.proof_name || "",
            confirmed_at: remoteConfirmedAt || state.deliveryConfirmations[orderId]?.confirmed_at || "",
            sync_mode: "remote"
          };
        }
        if (driverProofName || driverProofUrl) {
          state.deliveryProofs[orderId] = {
            name: driverProofName || "Delivery proof",
            url: driverProofUrl || ""
          };
        }
      });
    }

    hydrateDeliveryProofsFromStaffShipments();
    if (!state.liveOrderRefreshInFlight) {
      rememberLiveOrderSnapshot();
    }
  } catch {
    // Keep local fallback data if remote read fails.
    hydrateDeliveryProofsFromStaffShipments();
  }
}

async function savePaymentProof(orderId, file, statusEl = null) {
  const id = String(orderId || "").trim();
  if (!id) {
    if (statusEl) showStatus(statusEl, "Order ID is required.", "error");
    else showToast("Order ID is required.", "error");
    return false;
  }

  const payment = state.payments.find((p) => String(p.order_id) === id);
  if (!payment) {
    if (statusEl) showStatus(statusEl, "Order/payment not found.", "error");
    else showToast("Order/payment not found.", "error");
    return false;
  }

  if (normalize(payment.payment_method) === "cod") {
    if (statusEl) showStatus(statusEl, "COD orders do not require proof upload.", "warn");
    else showToast("COD orders do not require proof upload.", "warn");
    return false;
  }

  const status = paymentUiStatus(payment);
  if (["failed", "paid", "completed"].includes(status)) {
    if (statusEl) showStatus(statusEl, "This payment can no longer accept proof upload.", "warn");
    else showToast("This payment can no longer accept proof upload.", "warn");
    return false;
  }

  const proofName = file?.name || payment.proof_name || "proof-uploaded";
  payment.proof_name = proofName;
  payment.payment_status = paymentDbStatus(payment.payment_status);
  persistCustomerData();

  const dbStatus = paymentDbStatus(payment.payment_status);
  let updateResult = await client
    .from("payments")
    .update({ payment_status: dbStatus, proof_name: proofName })
    .eq("order_id", id)
    .select("id, order_id");

  if (updateResult.error && isColumnMissing(updateResult.error, "proof_name")) {
    updateResult = await client
      .from("payments")
      .update({ payment_status: dbStatus })
      .eq("order_id", id)
      .select("id, order_id");
  }

  if (!updateResult.error && Array.isArray(updateResult.data) && updateResult.data.length === 0) {
    updateResult = await client
      .from("payments")
      .update({ payment_status: dbStatus, proof_name: proofName })
      .eq("id", payment.id)
      .select("id, order_id");

    if (updateResult.error && isColumnMissing(updateResult.error, "proof_name")) {
      updateResult = await client
        .from("payments")
        .update({ payment_status: dbStatus })
        .eq("id", payment.id)
        .select("id, order_id");
    }
  }

  if (!updateResult.error && Array.isArray(updateResult.data) && updateResult.data.length > 0) {
    addNotification(`Proof submitted for ${id}.`);
    rememberLiveOrderSnapshot();
    if (statusEl) showStatus(statusEl, "Proof saved.", "ok");
    else showToast("Proof saved.", "ok");
    return true;
  }

  addNotification(`Proof submitted locally for ${id}.`);
  rememberLiveOrderSnapshot();
  if (statusEl) showStatus(statusEl, "Saved locally. Database sync was blocked.", "warn");
  else showToast("Saved locally. Database sync was blocked.", "warn");
  return false;
}

function filteredProducts() {
  const list = state.products.filter((p) => {
    const meta = parseProductMeta(p.description);
    const searchOk = !state.filters.search || normalize(p.product_name).includes(normalize(state.filters.search));
    const categoryOk = !state.filters.category || categoryFilterKeyForProduct(p) === state.filters.category;
    const sizeOk = !state.filters.size || normalize(meta.size) === normalize(state.filters.size);
    const colorOk = !state.filters.color || normalize(meta.color).includes(normalize(state.filters.color));
    const priceOk = !state.filters.maxPrice || Number(p.price || 0) <= Number(state.filters.maxPrice || 0);
    return searchOk && categoryOk && sizeOk && colorOk && priceOk;
  });

  return list.sort((a, b) => randomOrderValue(a) - randomOrderValue(b));
}

function paginateBrowseProducts(list) {
  const totalPages = Math.max(1, Math.ceil(list.length / state.browseItemsPerPage));
  state.browseCurrentPage = Math.min(state.browseCurrentPage, totalPages);
  const start = (state.browseCurrentPage - 1) * state.browseItemsPerPage;
  const end = start + state.browseItemsPerPage;

  return {
    items: list.slice(start, end),
    totalPages,
    start,
    end
  };
}

function renderBrowsePagination(totalItems, totalPages) {
  const container = qs("#browsePagination");
  if (!container) return;

  if (totalItems <= state.browseItemsPerPage) {
    container.innerHTML = `
      <button class="page-btn active" type="button" disabled>1</button>
    `;
    return;
  }

  const pages = Array.from({ length: totalPages }, (_, index) => index + 1);
  container.innerHTML = `
    <button class="page-btn" data-browse-nav="prev" ${state.browseCurrentPage === 1 ? "disabled" : ""}>Prev</button>
    ${pages.map((page) => `<button class="page-btn ${page === state.browseCurrentPage ? "active" : ""}" data-browse-page="${page}">${page}</button>`).join("")}
    <button class="page-btn" data-browse-nav="next" ${state.browseCurrentPage === totalPages ? "disabled" : ""}>Next</button>
  `;

  qsa("[data-browse-page]").forEach((button) => {
    button.addEventListener("click", () => {
      state.browseCurrentPage = Number(button.dataset.browsePage);
      renderBrowse();
    });
  });

  qsa("[data-browse-nav]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.browseNav === "prev" && state.browseCurrentPage > 1) state.browseCurrentPage -= 1;
      if (button.dataset.browseNav === "next" && state.browseCurrentPage < totalPages) state.browseCurrentPage += 1;
      renderBrowse();
    });
  });
}


function getVariantOptions(product) {
  const exactVariants = state.productVariants.filter((v) => String(v.product_id || "") === String(product?.id || ""));
  const sameNameVariants = state.productVariants.filter((v) => {
    const owner = state.products.find((p) => String(p.id || "") === String(v.product_id || ""));
    return normalizeName(owner?.product_name) === normalizeName(product?.product_name);
  });
  const sourceVariants = exactVariants.length ? exactVariants : sameNameVariants;

  if (sourceVariants.length) {
    const sizes = [...new Set(sourceVariants.map((v) => String(v.size || "").trim()).filter(Boolean))];
    const colors = [...new Set(sourceVariants.map((v) => String(v.color || "").trim()).filter(Boolean))];
    return {
      sizes: sizes.length ? sizes : ["S", "M", "L", "XL"],
      colors: colors.length ? colors : ["Black", "White", "Red", "Blue"]
    };
  }

  const sameName = state.products.filter((p) => normalize(p.product_name) === normalize(product.product_name));
  const sizes = [...new Set(sameName.map((p) => parseProductMeta(p.description).size).filter(Boolean))];
  const colors = [...new Set(sameName.map((p) => parseProductMeta(p.description).color).filter(Boolean))];

  return {
    sizes: sizes.length ? sizes : ["S", "M", "L", "XL"],
    colors: colors.length ? colors : ["Black", "White", "Red", "Blue"]
  };
}

function variantOwnerName(variant, productNameById = null) {
  const productId = String(variant?.product_id || "");
  if (productNameById instanceof Map && productNameById.has(productId)) {
    return String(productNameById.get(productId) || "");
  }
  const product = state.products.find((p) => String(p.id || "") === productId);
  return product?.product_name || "";
}

function resolveVariantForItem({ productId = "", productName = "", size = "", color = "", variantId = "", productNameById = null } = {}) {
  const normalizedProductId = String(productId || "").trim();
  const normalizedVariantId = String(variantId || "").trim();
  const normalizedSize = normalize(size);
  const normalizedColor = normalize(color);
  const normalizedName = normalizeName(productName);
  const globalVariants = Array.isArray(state.productVariants) ? state.productVariants : [];

  if (normalizedVariantId) {
    const direct = globalVariants.find((v) => String(v.id || "").trim() === normalizedVariantId);
    if (direct) return direct;
  }

  const exactProductVariants = globalVariants.filter((v) => String(v.product_id || "").trim() === normalizedProductId);
  const sameNameVariants = globalVariants.filter((v) => normalizeName(variantOwnerName(v, productNameById)) === normalizedName);
  const partialNameVariants = normalizedName
    ? globalVariants.filter((v) => {
        const ownerName = normalizeName(variantOwnerName(v, productNameById));
        return ownerName && (ownerName.includes(normalizedName) || normalizedName.includes(ownerName));
      })
    : [];

  const exactKeyMatch = (variants) => variants.find((v) =>
    normalize(v.size) === normalizedSize && normalize(v.color) === normalizedColor
  );
  const sizeOnlyMatch = (variants) => variants.find((v) => normalize(v.size) === normalizedSize);
  const colorOnlyMatch = (variants) => variants.find((v) => normalize(v.color) === normalizedColor);

  return (
    exactKeyMatch(exactProductVariants) ||
    exactKeyMatch(sameNameVariants) ||
    exactKeyMatch(partialNameVariants) ||
    sizeOnlyMatch(exactProductVariants) ||
    colorOnlyMatch(exactProductVariants) ||
    exactProductVariants[0] ||
    sizeOnlyMatch(sameNameVariants) ||
    colorOnlyMatch(sameNameVariants) ||
    sameNameVariants[0] ||
    sizeOnlyMatch(partialNameVariants) ||
    colorOnlyMatch(partialNameVariants) ||
    partialNameVariants[0] ||
    exactKeyMatch(globalVariants) ||
    sizeOnlyMatch(globalVariants) ||
    colorOnlyMatch(globalVariants) ||
    globalVariants[0] ||
    null
  );
}

function updateLocalStock(productId = "", variantId = "", delta = 0) {
  const product = state.products.find((p) => String(p.id || "") === String(productId || ""));
  if (product) product.stock = Math.max(0, Number(product.stock || 0) + Number(delta || 0));

  const variant = state.productVariants.find((v) => String(v.id || "") === String(variantId || ""));
  if (variant) variant.stock = Math.max(0, Number(variant.stock || 0) + Number(delta || 0));
}

async function readStockRows(productId = "", variantId = "") {
  const productKey = String(productId || "").trim();
  const variantKey = String(variantId || "").trim();

  const [productRes, variantRes] = await Promise.all([
    productKey
      ? client.from("products").select("id, product_name, stock").eq("id", productKey).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    variantKey
      ? client.from("product_variants").select("id, product_id, stock").eq("id", variantKey).maybeSingle()
      : Promise.resolve({ data: null, error: null })
  ]);

  if (productRes.error) return { error: productRes.error };
  if (variantRes.error) return { error: variantRes.error };
  if (productKey && !productRes.data) return { error: { message: "Product stock row was not found." } };
  if (variantKey && !variantRes.data) return { error: { message: "Selected size/color stock row was not found." } };

  return { product: productRes.data || null, variant: variantRes.data || null, error: null };
}

async function reserveCartItemStock(item, qty = 1) {
  const quantity = Math.max(1, Number(qty || 1));
  const productId = String(item?.product_id || "").trim();
  const variantId = String(item?.product_variant_id || "").trim();
  if (!productId) return { ok: false, message: "Product is missing." };

  const stockRows = await readStockRows(productId, variantId);
  if (stockRows.error) return { ok: false, message: stockRows.error.message || "Unable to read stock." };

  const productStock = Number(stockRows.product?.stock || 0);
  const variantStock = stockRows.variant ? Number(stockRows.variant.stock || 0) : Infinity;
  if (productStock < quantity || variantStock < quantity) {
    return { ok: false, message: `Only ${Math.min(productStock, variantStock)} item(s) left for this selection.` };
  }

  if (stockRows.variant) {
    const variantUpdate = await client
      .from("product_variants")
      .update({ stock: variantStock - quantity })
      .eq("id", variantId);
    if (variantUpdate.error) return { ok: false, message: variantUpdate.error.message || "Unable to update variant stock." };
  }

  const productUpdate = await client
    .from("products")
    .update({ stock: productStock - quantity })
    .eq("id", productId);

  if (productUpdate.error) {
    if (stockRows.variant) {
      await client.from("product_variants").update({ stock: variantStock }).eq("id", variantId);
    }
    return { ok: false, message: productUpdate.error.message || "Unable to update product stock." };
  }

  updateLocalStock(productId, variantId, -quantity);
  return { ok: true };
}

async function restoreCartItemStock(item, qty = 1) {
  const quantity = Math.max(1, Number(qty || 1));
  const productId = String(item?.product_id || "").trim();
  const variantId = String(item?.product_variant_id || "").trim();
  if (!productId) return { ok: false, message: "Product is missing." };

  const stockRows = await readStockRows(productId, variantId);
  if (stockRows.error) return { ok: false, message: stockRows.error.message || "Unable to read stock." };

  if (stockRows.variant) {
    const variantStock = Number(stockRows.variant.stock || 0);
    const variantUpdate = await client
      .from("product_variants")
      .update({ stock: variantStock + quantity })
      .eq("id", variantId);
    if (variantUpdate.error) return { ok: false, message: variantUpdate.error.message || "Unable to restore variant stock." };
  }

  const productStock = Number(stockRows.product?.stock || 0);
  const productUpdate = await client
    .from("products")
    .update({ stock: productStock + quantity })
    .eq("id", productId);

  if (productUpdate.error) return { ok: false, message: productUpdate.error.message || "Unable to restore product stock." };

  updateLocalStock(productId, variantId, quantity);
  return { ok: true };
}

async function restoreStockForOrder(order) {
  const items = Array.isArray(order?.order_items) ? order.order_items : [];
  for (const item of items) {
    const result = await restoreCartItemStock({
      product_id: item?.product_id,
      product_variant_id: item?.product_variant_id,
      product_name: item?.product || item?.product_name || ""
    }, Number(item?.qty || item?.quantity || 1));
    if (!result.ok) return result;
  }
  return { ok: true };
}

function markLocalOrderStockDeducted(orderId, timestamp = new Date().toISOString()) {
  const id = String(orderId || "").trim();
  if (!id) return;
  const shipmentMap = getStorage(STORE_KEYS.staffShipments, {});
  shipmentMap[id] = {
    ...(shipmentMap[id] || {}),
    stock_deducted_at_delivery: timestamp
  };
  setStorage(STORE_KEYS.staffShipments, shipmentMap);
}

function clearLocalOrderStockDeducted(orderId) {
  const id = String(orderId || "").trim();
  if (!id) return;
  const shipmentMap = getStorage(STORE_KEYS.staffShipments, {});
  if (shipmentMap[id]) {
    delete shipmentMap[id].stock_deducted_at_delivery;
    setStorage(STORE_KEYS.staffShipments, shipmentMap);
  }
}

function damageItemRowsFromOrder(order, reason = "Customer reported damaged item") {
  const receipt = state.receipts.find((row) => String(row?.order_id || "") === String(order?.id || ""));
  const items = Array.isArray(order?.order_items) && order.order_items.length
    ? order.order_items
    : (Array.isArray(receipt?.items) ? receipt.items : []);
  return items.map((item) => ({
    id: uid("damage"),
    order_id: String(order?.id || ""),
    product_id: String(item?.product_id || ""),
    product_variant_id: String(item?.product_variant_id || ""),
    product_name: String(item?.product || item?.product_name || "Damaged item"),
    size: String(item?.size || "-"),
    color: String(item?.color || "-"),
    qty: Math.max(1, Number(item?.qty || item?.quantity || 1)),
    reason: String(reason || "Customer reported damaged item"),
    source: "customer",
    status: "reported",
    customer_email: state.currentUser?.email || "",
    customer_name: state.currentUser?.full_name || "Customer",
    created_at: new Date().toISOString()
  }));
}

function recordDamagedItemsForOrder(order, reason = "Customer reported damaged item") {
  const rows = damageItemRowsFromOrder(order, reason);
  if (!rows.length) return 0;
  const damagedItems = getStorage(STORE_KEYS.damagedItems, []);
  setStorage(STORE_KEYS.damagedItems, [...rows, ...damagedItems]);
  return rows.length;
}

async function fetchAllProductVariantContext() {
  const [productsRes, variantsRes] = await Promise.all([
    client.from("products").select("id, product_name"),
    client.from("product_variants").select("id, product_id, size, color")
  ]);

  if (productsRes.error) throw productsRes.error;
  if (variantsRes.error) throw variantsRes.error;

  const products = Array.isArray(productsRes.data) ? productsRes.data : [];
  const variants = Array.isArray(variantsRes.data) ? variantsRes.data : [];
  const productNameById = new Map(products.map((p) => [String(p.id || "").trim(), String(p.product_name || "")]));

  return { products, variants, productNameById };
}

function getProductStatsMap() {
  const statsMap = new Map();

  const ensureStats = (productId) => {
    const id = String(productId || "").trim();
    if (!id) return null;
    if (!statsMap.has(id)) {
      statsMap.set(id, { sold: 0, ratingTotal: 0, ratingCount: 0 });
    }
    return statsMap.get(id);
  };

  const orderItemKeys = new Set();
  const addSoldItem = (item, orderId = "") => {
    const productId = String(item?.product_id || "").trim();
    if (!productId) return;
    const itemKey = `${String(orderId || "").trim()}::${productId}::${item?.size || ""}::${item?.color || ""}`;
    if (orderItemKeys.has(itemKey)) return;
    orderItemKeys.add(itemKey);
    const stats = ensureStats(productId);
    if (!stats) return;
    stats.sold += Number(item?.qty || 0);
  };

  state.orders.forEach((order) => {
    (order.order_items || []).forEach((item) => addSoldItem(item, order?.id));
  });

  state.receipts.forEach((receipt) => {
    (receipt.items || []).forEach((item) => addSoldItem(item, receipt?.order_id));
  });

  getAllReviews().forEach((review) => {
    const stats = ensureStats(review?.product_id);
    if (!stats) return;
    stats.ratingTotal += Number(review?.rating || 0);
    stats.ratingCount += 1;
  });

  return statsMap;
}

function getTopSellingProducts(limit = 5) {
  const statsMap = getProductStatsMap();

  return [...state.products]
    .map((product) => {
      const stats = statsMap.get(String(product.id)) || { sold: 0, ratingTotal: 0, ratingCount: 0 };
      return {
        ...product,
        sold: Number(stats.sold || 0),
        ratingCount: Number(stats.ratingCount || 0),
        averageRating: stats.ratingCount ? (stats.ratingTotal / stats.ratingCount) : 0
      };
    })
    .filter((product) => product.sold > 0)
    .sort((a, b) => {
      if (b.sold !== a.sold) return b.sold - a.sold;
      if (b.averageRating !== a.averageRating) return b.averageRating - a.averageRating;
      return String(a.product_name || "").localeCompare(String(b.product_name || ""));
    })
    .slice(0, limit);
}

function renderStarRating(rating) {
  const rounded = Math.round(Number(rating || 0));
  if (rounded <= 0) return "0/5 stars";
  return `${rounded}/5 stars`;
}

function getAllReviews() {
  const reviewMap = getStorage(STORE_KEYS.reviews, {});
  const publicReviews = getStorage(STORE_KEYS.publicReviews, []);
  const merged = new Map();

  (Array.isArray(publicReviews) ? publicReviews : []).forEach((review) => {
    if (review?.id) merged.set(String(review.id), review);
  });

  Object.values(reviewMap)
    .flatMap((items) => Array.isArray(items) ? items : [])
    .filter(Boolean)
    .forEach((review) => {
      if (review?.id) merged.set(String(review.id), review);
    });

  return [...merged.values()];
}

function getProductReviews(productId) {
  return getAllReviews()
    .filter((review) => String(review.product_id) === String(productId))
    .sort((a, b) => new Date(b.updated_at || b.created_at || 0).getTime() - new Date(a.updated_at || a.created_at || 0).getTime());
}

function truncateCommentPreview(text, maxChars = 20) {
  const value = String(text || "").trim();
  if (!value) return "No written comment.";
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars).trimEnd()}... see more`;
}

function isOrderCompleted(order) {
  const orderId = String(order?.id || "");
  const status = normalize(order?.status || "pending");
  // Review eligibility should include delivered items immediately.
  // "completed" is kept for backward compatibility with old/local records.
  return status === "completed" || status === "delivered" || Boolean(state.deliveryConfirmations?.[orderId]);
}

function hasCompletedPurchasedProduct(productId) {
  const targetId = String(productId || "");
  if (!targetId) return false;
  const targetProduct = state.products.find((p) => String(p.id) === targetId) || null;
  const targetName = normalize(targetProduct?.product_name || "");

  const completedOrderIds = new Set(
    state.orders
      .filter((order) => isOrderCompleted(order))
      .map((order) => String(order?.id || ""))
      .filter(Boolean)
  );

  const completedItems = [
    ...state.orders
      .filter((order) => completedOrderIds.has(String(order?.id || "")))
      .flatMap((order) => order.order_items || []),
    ...state.receipts
      .filter((receipt) => completedOrderIds.has(String(receipt?.order_id || "")))
      .flatMap((receipt) => receipt.items || [])
  ];

  return completedItems.some((item) => {
    const itemProductId = String(item?.product_id || "");
    if (itemProductId && itemProductId === targetId) return true;
    if (!targetName) return false;
    return normalize(item?.product || item?.product_name || "") === targetName;
  });
}

function findCurrentUserReview(productId) {
  return state.reviews.find((review) => String(review.product_id) === String(productId)) || null;
}

function renderProductReviews(productId) {
  const reviewHint = qs("#modalReviewHint");
  const reviewList = qs("#modalReviewList");
  if (!reviewHint || !reviewList) return;

  const allReviews = getProductReviews(productId);
  const averageRating = allReviews.length
    ? (allReviews.reduce((sum, review) => sum + Number(review.rating || 0), 0) / allReviews.length)
    : 0;
  reviewHint.textContent = allReviews.length
    ? `${averageRating.toFixed(1)} ${renderStarRating(averageRating)} • ${allReviews.length} review${allReviews.length === 1 ? "" : "s"}`
    : "No ratings and reviews yet.";

  reviewList.innerHTML = allReviews.length
    ? allReviews.map((review) => {
      const label = review.customer_name || "Customer";
      return `<div class="product-review-card"><strong>${escapeHtml(label)}</strong><small>${escapeHtml(renderStarRating(review.rating))} • ${escapeHtml(formatDate(review.created_at))}</small><p>${escapeHtml(review.review || "No written comment.")}</p></div>`;
    }).join("")
    : `<p class="small">No reviews for this product yet.</p>`;
}

function closeProductModal() {
  qs("#productModal")?.classList.add("hidden");
  qs("#modalStatus").textContent = "";
}

function openProductModal(productId) {
  const product = state.products.find((p) => p.id === productId);
  if (!product) return;

  state.activeProductId = product.id;
  const meta = parseProductMeta(product.description);
  const variants = getVariantOptions(product);

  qs("#modalImage").src = product.image_url || "https://via.placeholder.com/700x700?text=No+Image";
  qs("#modalName").textContent = product.product_name || "Product";
  qs("#modalCategory").textContent = categoryNameById(product.category_id);
  qs("#modalDescription").textContent = meta.summary || "No description available.";
  qs("#modalPrice").textContent = formatCurrency(product.price);
  qs("#modalStock").textContent = `Stock: ${Number(product.stock || 0)}`;

  qs("#modalSize").innerHTML = variants.sizes.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
  qs("#modalColor").innerHTML = variants.colors.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");

  qs("#modalSize").value = meta.size && variants.sizes.includes(meta.size) ? meta.size : variants.sizes[0];
  qs("#modalColor").value = meta.color && variants.colors.includes(meta.color) ? meta.color : variants.colors[0];
  qs("#modalQty").value = 1;
  const selectedAddress = defaultCustomerAddress();
  renderAddressSelect("modalAddressSelect", selectedAddress?.id || "");
  qs("#modalAddress").value = selectedAddress ? formatCustomerAddress(selectedAddress) : (state.lastDeliveryAddress || state.currentUser?.address || "");
  syncModalWishlistButton();
  renderProductReviews(product.id);
  qs("#productModal").classList.remove("hidden");
}

function syncModalWishlistButton() {
  const button = qs("#modalWishlist");
  if (!button) return;
  const isSaved = state.wishlist.includes(state.activeProductId);
  button.textContent = isSaved ? "Remove Wishlist" : "Add Wishlist";
}

function toggleWishlist(productId) {
  if (!state.currentUser) {
    promptLogin("Please login first to use wishlist.");
    return false;
  }

  const id = String(productId || "");
  if (!id) return false;

  if (state.wishlist.includes(id)) {
    state.wishlist = state.wishlist.filter((x) => x !== id);
    showToast("Removed from wishlist.", "warn");
  } else {
    state.wishlist.push(id);
    showToast("Added to wishlist.", "ok");
  }

  persistCustomerData();
  renderBrowse();
  renderWishlist();
  syncModalWishlistButton();
  return true;
}

function renderBrowse() {
  const categoryFilter = qs("#filterCategory");
  const colorFilter = qs("#filterColor");
  const sizeFilter = qs("#filterSize");

  if (categoryFilter) {
    const nextCategoryOptions = `<option value="">All categories</option>${state.categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.category_name)}</option>`).join("")}`;
    if (categoryFilter.innerHTML !== nextCategoryOptions) categoryFilter.innerHTML = nextCategoryOptions;
    categoryFilter.value = state.filters.category;
  }

  if (colorFilter) {
    const colors = [...new Set(state.products.map((p) => parseProductMeta(p.description).color).filter(Boolean))];
    const nextColorOptions = `<option value="">All colors</option>${colors.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("")}`;
    if (colorFilter.innerHTML !== nextColorOptions) colorFilter.innerHTML = nextColorOptions;
    colorFilter.value = state.filters.color;
  }

  if (sizeFilter) sizeFilter.value = state.filters.size;

  const list = filteredProducts();
  const { items, totalPages } = paginateBrowseProducts(list);
  const statsMap = getProductStatsMap();
  const topSelling = getTopSellingProducts(5);
  const firstItemIndex = list.length ? ((state.browseCurrentPage - 1) * state.browseItemsPerPage) + 1 : 0;
  const lastItemIndex = list.length ? Math.min(state.browseCurrentPage * state.browseItemsPerPage, list.length) : 0;
  const browseTitle = qs("#browseResultsTitle");
  if (browseTitle) {
    browseTitle.textContent = list.length
      ? `Showing ${firstItemIndex}-${lastItemIndex} of ${list.length} Products`
      : "Showing 0 Products";
  }
  const topSalesMarkup = topSelling.length ? `
    <div class="top-sales-strip">
      ${topSelling.map((product, index) => `
        <article class="top-sales-card" data-open-product="${product.id}">
          <div class="top-sales-card-media">
            <img src="${escapeHtml(product.image_url || "https://via.placeholder.com/700x700?text=No+Image")}" alt="${escapeHtml(product.product_name || "Product")}">
            <span class="top-sales-card-rank">#${index + 1}</span>
          </div>
          <div class="top-sales-card-copy">
            <strong>${escapeHtml(product.product_name || "Unnamed item")}</strong>
            <p>${escapeHtml(String(product.sold))} sold</p>
          </div>
        </article>
      `).join("")}
    </div>
  ` : `<div class="top-sales-empty small">No top sales data yet.</div>`;

  const topSalesHost = qs("#topSalesList");
  if (topSalesHost) topSalesHost.innerHTML = topSalesMarkup;

  qs("#productList").innerHTML = list.length ? items.map((p) => {
    const meta = parseProductMeta(p.description);
    const wishText = state.wishlist.includes(p.id) ? "Remove Wishlist" : "Add Wishlist";
    const stats = statsMap.get(String(p.id)) || { sold: 0, ratingTotal: 0, ratingCount: 0 };
    const averageRating = stats.ratingCount ? (stats.ratingTotal / stats.ratingCount) : 0;
    const ratingLabel = stats.ratingCount
      ? `${averageRating.toFixed(1)} ${renderStarRating(averageRating)}`
      : "No ratings yet";
    const reviewLabel = stats.ratingCount === 1 ? "1 review" : `${stats.ratingCount} reviews`;
    const soldLabel = stats.sold === 1 ? "1 sold" : `${stats.sold} sold`;
    const comments = getProductReviews(p.id);
    const latestComment = comments[0] || null;
    return `
      <article class="product-item" data-open-product="${p.id}">
        <img src="${escapeHtml(p.image_url || "https://via.placeholder.com/700x700?text=No+Image")}" alt="${escapeHtml(p.product_name)}">
        <div class="product-body">
          <h3>${escapeHtml(p.product_name)}</h3>
          <p class="small">${escapeHtml(categoryNameById(p.category_id))} | Size: ${escapeHtml(meta.size || "-")} | Color: ${escapeHtml(meta.color || "-")}</p>
          <div class="product-stats">
            <p class="rating-line">${escapeHtml(ratingLabel)}</p>
            <p class="small">${escapeHtml(reviewLabel)} | ${escapeHtml(soldLabel)}</p>
          </div>
          <p>${formatCurrency(p.price)}</p>
          <div class="actions">
            <button class="btn" data-open-product="${p.id}" type="button">View Item</button>
            <button class="btn btn-outline" data-wish="${p.id}" type="button">${wishText}</button>
          </div>
          <div class="product-comment-preview">
            <h4>Customer Comments</h4>
            ${latestComment
              ? `<div class="product-comment-meta small">1 of ${comments.length} comment${comments.length === 1 ? "" : "s"}</div>
                 <div class="product-comment-item">
                   <strong>${escapeHtml(latestComment.customer_name || "Customer")}</strong><br>
                   <span class="small">${escapeHtml(renderStarRating(latestComment.rating))}</span><br>
                   <span class="small">${escapeHtml(truncateCommentPreview(latestComment.review))}</span>
                 </div>`
              : `<div class="product-comment-meta small">0 comments</div>
                 <div class="product-comment-item"><span class="small">No comments yet.</span></div>`}
          </div>
        </div>
      </article>
    `;
  }).join("") : `<div class="card panel">No products found.</div>`;

  renderBrowsePagination(list.length, totalPages);

  qsa("[data-open-product]").forEach((el) => {
    el.addEventListener("click", (e) => {
      const target = e.target;
      if (target.closest("button[data-wish]")) return;
      const id = el.dataset.openProduct;
      if (id) openProductModal(id);
    });
  });

  qsa("button[data-wish]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleWishlist(btn.dataset.wish);
    });
  });
}

function cartRows() {
  return state.cart.map((item, index) => {
    const product = state.products.find((p) => p.id === item.product_id);
    const variantProduct = !product && item?.product_variant_id
      ? state.products.find((p) =>
          state.productVariants.some((v) =>
            String(v.id || "") === String(item.product_variant_id || "") &&
            String(v.product_id || "") === String(p.id || "")
          )
        )
      : null;
    const source = product || variantProduct;

    return {
      ...item,
      index,
      cart_key: cartItemKey(item, index),
      name: source?.product_name || item?.product_name || "Unknown",
      image_url: source?.image_url || item?.image_url || "",
      price: Number(source?.price || item?.unit_price || 0),
      subtotal: Number(source?.price || item?.unit_price || 0) * Number(item.qty || 0)
    };
  });
}

function renderCart() {
  syncSelectedCartKeys();
  const rows = cartRows();
  const checkedRows = selectedCartRows();
  const amounts = computeCartAmounts(checkedRows);
  renderCartNavBadge();
  qs("#cartSubtotal").textContent = formatCurrency(amounts.subtotal);
  qs("#cartShippingFee").textContent = formatCurrency(amounts.shippingFee);
  qs("#cartTotal").textContent = formatCurrency(amounts.grandTotal);

  const latestAddress = rows.find((r) => String(r.delivery_address || "").trim())?.delivery_address || state.currentUser?.address || "";
  state.lastDeliveryAddress = latestAddress;
  const checkoutDefault = defaultCustomerAddress();
  renderAddressSelect("shipAddressSelect", checkoutDefault?.id || "");
  if (qs("#shipAddress") && !qs("#shipAddress").value) {
    qs("#shipAddress").value = checkoutDefault ? formatCustomerAddress(checkoutDefault) : latestAddress;
  }
  if (qs("#shipDeliveryNotes") && checkoutDefault && !qs("#shipDeliveryNotes").value) {
    qs("#shipDeliveryNotes").value = checkoutDefault.delivery_notes || "";
  }

  qs("#cartTable").innerHTML = rows.length ? `
    <p class="cart-summary-note">${checkedRows.length} of ${rows.length} item${rows.length === 1 ? "" : "s"} selected for checkout.</p>
    <div class="table-wrap">
      <table>
        <thead><tr><th><label class="cart-select-all"><input class="cart-check" id="selectAllCart" type="checkbox" ${rows.length && checkedRows.length === rows.length ? "checked" : ""}><span>Select All</span></label></th><th>Product</th><th>Size</th><th>Color</th><th>Delivery Address</th><th>Price</th><th>Qty</th><th>Subtotal</th><th>Action</th></tr></thead>
        <tbody>
          ${rows.map((r) => `<tr><td><input class="cart-check" data-cart-check="${escapeHtml(r.cart_key)}" type="checkbox" ${state.selectedCartKeys.includes(r.cart_key) ? "checked" : ""}></td><td><img class="table-thumb" src="${escapeHtml(r.image_url || "https://via.placeholder.com/56x56?text=No+Image")}" alt="${escapeHtml(r.name || "Product")}"><br><span class="small">${escapeHtml(r.name)}</span></td><td>${escapeHtml(r.size || "-")}</td><td>${escapeHtml(r.color || "-")}</td><td>${escapeHtml(r.delivery_address || "-")}</td><td>${formatCurrency(r.price)}</td><td><input data-qty-index="${r.index}" type="number" min="1" value="${r.qty}" style="width:80px"></td><td>${formatCurrency(r.subtotal)}</td><td><button class="btn btn-outline" data-remove-index="${r.index}" type="button">Remove</button></td></tr>`).join("")}
        </tbody>
      </table>
    </div>
  ` : `<p>Your cart is empty.</p>`;

  qs("#selectAllCart")?.addEventListener("change", (event) => {
    state.selectedCartKeys = event.target.checked ? rows.map((row) => row.cart_key) : [];
    renderCart();
  });

  qsa("input[data-cart-check]").forEach((input) => {
    input.addEventListener("change", () => {
      const key = String(input.dataset.cartCheck || "");
      if (!key) return;
      if (input.checked) {
        if (!state.selectedCartKeys.includes(key)) state.selectedCartKeys.push(key);
      } else {
        state.selectedCartKeys = state.selectedCartKeys.filter((itemKey) => itemKey !== key);
      }
      renderCart();
    });
  });

  qsa("input[data-qty-index]").forEach((input) => {
    input.addEventListener("change", async () => {
      const idx = Number(input.dataset.qtyIndex);
      if (!Number.isInteger(idx) || !state.cart[idx]) return;
      const previousQty = Math.max(1, Number(state.cart[idx].qty || 1));
      const nextQty = Math.max(1, Number(input.value || 1));
      const delta = nextQty - previousQty;
      const previousReservedQty = state.cart[idx].stock_reserved
        ? Math.max(0, Number(state.cart[idx].reserved_qty || previousQty))
        : 0;
      let nextReservedQty = previousReservedQty;

      if (delta > 0) {
        const reserved = await reserveCartItemStock(state.cart[idx], delta);
        if (!reserved.ok) {
          input.value = String(previousQty);
          showToast(reserved.message || "Not enough stock for that quantity.", "warn");
          return;
        }
        nextReservedQty += delta;
      } else if (delta < 0) {
        const restoreQty = Math.min(Math.abs(delta), previousReservedQty);
        if (restoreQty > 0) {
          const restored = await restoreCartItemStock(state.cart[idx], restoreQty);
          if (!restored.ok) {
            input.value = String(previousQty);
            showToast(restored.message || "Unable to restore stock.", "warn");
            return;
          }
          nextReservedQty -= restoreQty;
        }
      }

      state.cart[idx].qty = nextQty;
      state.cart[idx].stock_reserved = nextReservedQty > 0;
      state.cart[idx].reserved_qty = nextReservedQty;
      persistCustomerData();
      renderCart();
      renderBrowse();
    });
  });

  qsa("button[data-remove-index]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.removeIndex);
      if (!Number.isInteger(idx) || !state.cart[idx]) return;
      const item = state.cart[idx];
      if (item.stock_reserved) {
        const restored = await restoreCartItemStock(item, Number(item.reserved_qty || item.qty || 1));
        if (!restored.ok) {
          showToast(restored.message || "Unable to restore stock.", "warn");
          return;
        }
      }
      state.cart.splice(idx, 1);
      syncSelectedCartKeys();
      persistCustomerData();
      renderCart();
      renderBrowse();
    });
  });

  const toggleCheckoutBtn = qs("#toggleCheckoutBtn");
  const checkoutForm = qs("#checkoutForm");
  if (toggleCheckoutBtn && checkoutForm) {
    const hasSelectedItems = checkedRows.length > 0;
    toggleCheckoutBtn.disabled = !hasSelectedItems;
    toggleCheckoutBtn.textContent = checkoutForm.classList.contains("hidden") ? "Open Checkout" : "Hide Checkout";
  }
}

function renderLatestReceipt(openModal = false) {
  const modal = qs("#receiptModal");
  const panel = qs("#receiptContent");
  if (!panel || !modal) return;
  if (state.receiptModalState.kind === "live_order") return;
  const latest = state.receipts[0];

  if (!latest) {
    panel.classList.add("hidden");
    panel.innerHTML = "";
    closeReceiptModal();
    return;
  }

  panel.classList.remove("hidden");
  const placeholder = "https://via.placeholder.com/80x80?text=No+Image";
  panel.innerHTML = `
    <h3>Order Receipt</h3>
    <p><strong>Order ID:</strong> ${escapeHtml(latest.order_id)}</p>
    <p><strong>Date:</strong> ${escapeHtml(formatDate(latest.created_at))}</p>
    <p><strong>Name:</strong> ${escapeHtml(latest.customer_name || "-")}</p>
    <p><strong>Address:</strong> ${escapeHtml(latest.address || "-")}</p>
    <p><strong>Payment:</strong> ${escapeHtml((latest.payment_method || "").toUpperCase())}</p>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Image</th><th>Item</th><th>Size</th><th>Color</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead>
        <tbody>
          ${(latest.items || []).map((item) => `<tr><td><img class="receipt-thumb" src="${escapeHtml(item.image_url || placeholder)}" alt="${escapeHtml(item.product || "Item")}"></td><td>${escapeHtml(item.product)}</td><td>${escapeHtml(item.size || "-")}</td><td>${escapeHtml(item.color || "-")}</td><td>${escapeHtml(String(item.qty || 0))}</td><td>${formatCurrency(item.price || 0)}</td><td>${formatCurrency(item.subtotal || 0)}</td></tr>`).join("")}
        </tbody>
      </table>
    </div>
    <p class="total-line">Items Subtotal: <strong>${formatCurrency(latest.subtotal || 0)}</strong></p>
    <p class="total-line">Shipping Fee: <strong>${formatCurrency(latest.shipping_fee || 0)}</strong></p>
    <p class="total">Grand Total: <strong>${formatCurrency(latest.total_amount || 0)}</strong></p>
  `;

  if (openModal) {
    openReceiptModalWithHtml(panel.innerHTML);
  }
}

function openOrderDetails(orderId, options = {}) {
  const order = state.orders.find((o) => String(o.id) === String(orderId));
  if (!order) {
    showToast("Order not found.", "warn");
    return;
  }

  const receipt = state.receipts.find((r) => String(r.order_id) === String(orderId));
  const payment = state.payments.find((p) => String(p.order_id) === String(orderId));
  const delivery = state.deliveryConfirmations?.[String(orderId)];
  const driverProof = state.deliveryProofs?.[String(orderId)];
  const driverProofLabel = driverProof?.status === "submitted"
    ? "Driver photo proof uploaded (waiting for staff confirmation)"
    : "Driver delivery proof";
  const liveLocation = readLiveLocation(orderId);
  const items = receipt?.items || order.order_items || [];
  const placeholder = "https://via.placeholder.com/80x80?text=No+Image";
  const subtotal = Number(receipt?.subtotal || 0);
  const shippingFee = Number(receipt?.shipping_fee || order.shipping_fee || 0);
  const hasLiveCoords = Number.isFinite(Number(liveLocation?.latitude)) && Number.isFinite(Number(liveLocation?.longitude));
  const liveMapUrl = hasLiveCoords ? buildLiveMapEmbedUrl(liveLocation.latitude, liveLocation.longitude) : "";
  const liveMode = Boolean(options.liveMode);
  state.receiptModalState = {
    kind: liveMode ? "live_order" : "order_details",
    orderId: String(orderId || ""),
    liveMode
  };

  const html = `
    <div class="${liveMode ? "live-detail-layout" : ""}">
      <div class="${liveMode ? "live-detail-main" : ""}">
        <div class="${liveMode ? "live-detail-header" : ""}">
          <div>
            <h3>${liveMode ? "Track Live" : "Order Details"}</h3>
            ${liveMode ? `<p class="small">Use the X button, click outside the panel, or press Esc to close this live view.</p>` : ""}
          </div>
        </div>
        ${liveMode ? "" : `
          <p><strong>Order ID:</strong> ${escapeHtml(String(order.id || ""))}</p>
          <p><strong>Date:</strong> ${escapeHtml(formatDate(order.created_at))}</p>
          <p><strong>Status:</strong> ${escapeHtml(orderDisplayStatus(order).text)}</p>
          <p><strong>Purchase Stage:</strong> ${escapeHtml(orderStageLabel(order))}</p>
          <p><strong>Address:</strong> ${escapeHtml(order.address || "-")}</p>
          <p><strong>Payment Method:</strong> ${escapeHtml((payment?.payment_method || "-").toUpperCase())}</p>
          <p><strong>Payment Status:</strong> ${escapeHtml(paymentStatusLabel(payment))}</p>
          <p><strong>Delivery Confirmation:</strong> ${escapeHtml(delivery?.confirmed_at ? formatDate(delivery.confirmed_at) : "Not confirmed")}</p>
          <p><strong>Delivery Proof:</strong> ${escapeHtml(delivery?.proof_name || "-")}</p>
          <p><strong>${escapeHtml(driverProofLabel)}:</strong> ${driverProof?.url ? `<a href="${escapeHtml(driverProof.url)}" target="_blank" rel="noreferrer">View attached photo</a>` : escapeHtml(driverProof?.name || "No proof attached yet")}</p>
        `}
        <div class="live-track-panel ${liveMode ? "live-track-panel-expanded" : ""}">
          <div class="live-track-head">
            <strong>Live Driver Tracking</strong>
            <span class="live-track-pill ${hasLiveCoords && liveLocation?.is_live !== false ? "active" : ""}">${escapeHtml(liveLocationSummary(liveLocation))}</span>
          </div>
          ${hasLiveCoords
            ? `<iframe class="live-track-frame ${liveMode ? "live-track-frame-expanded" : ""}" src="${escapeHtml(liveMapUrl)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Driver live map for order ${escapeHtml(String(order.id || ""))}"></iframe>
               <div class="order-live-links">
                 <a class="btn btn-outline" href="https://www.google.com/maps?q=${escapeHtml(String(liveLocation.latitude))},${escapeHtml(String(liveLocation.longitude))}" target="_blank" rel="noreferrer">Open Live Pin</a>
                 <span class="small">Accuracy: ${escapeHtml(String(Math.round(Number(liveLocation?.accuracy || 0))))}m</span>
               </div>`
            : `<div class="live-track-empty">The driver has not shared a live location for this order yet. Once they start, the map will appear here automatically.</div>`}
        </div>
      </div>
      ${liveMode ? `
        <aside class="live-detail-side note-item">
          <h4>Order Summary</h4>
          <p><strong>Order ID:</strong> ${escapeHtml(String(order.id || ""))}</p>
          <p><strong>Date:</strong> ${escapeHtml(formatDate(order.created_at))}</p>
          <p><strong>Status:</strong> ${escapeHtml(orderDisplayStatus(order).text)}</p>
          <p><strong>Purchase Stage:</strong> ${escapeHtml(orderStageLabel(order))}</p>
          <p><strong>Address:</strong> ${escapeHtml(order.address || "-")}</p>
          <p><strong>Payment Method:</strong> ${escapeHtml((payment?.payment_method || "-").toUpperCase())}</p>
          <p><strong>Payment Status:</strong> ${escapeHtml(paymentStatusLabel(payment))}</p>
          <p><strong>Delivery Confirmation:</strong> ${escapeHtml(delivery?.confirmed_at ? formatDate(delivery.confirmed_at) : "Not confirmed")}</p>
          <p><strong>Delivery Proof:</strong> ${escapeHtml(delivery?.proof_name || "-")}</p>
          <p><strong>${escapeHtml(driverProofLabel)}:</strong> ${driverProof?.url ? `<a href="${escapeHtml(driverProof.url)}" target="_blank" rel="noreferrer">View attached photo</a>` : escapeHtml(driverProof?.name || "No proof attached yet")}</p>
        </aside>
      ` : ""}
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Image</th><th>Item</th><th>Qty</th><th>Size</th><th>Color</th><th>Price</th><th>Subtotal</th></tr></thead>
        <tbody>
          ${items.length ? items.map((item) => `<tr><td><img class="receipt-thumb" src="${escapeHtml(item.image_url || placeholder)}" alt="${escapeHtml(item.product || "Item")}"></td><td>${escapeHtml(item.product || "-")}</td><td>${escapeHtml(String(item.qty || 0))}</td><td>${escapeHtml(item.size || "-")}</td><td>${escapeHtml(item.color || "-")}</td><td>${formatCurrency(item.price || 0)}</td><td>${formatCurrency(item.subtotal || 0)}</td></tr>`).join("") : "<tr><td colspan=\"7\">No item details available.</td></tr>"}
        </tbody>
      </table>
    </div>
    <p class="total-line">Items Subtotal: <strong>${formatCurrency(subtotal)}</strong></p>
    <p class="total-line">Shipping Fee: <strong>${formatCurrency(shippingFee)}</strong></p>
    <p class="total">Grand Total: <strong>${formatCurrency(order.total_amount || 0)}</strong></p>
  `;

  openReceiptModalWithHtml(html, { liveMode });
}

function bindReceiptModal() {
  qs("#receiptClose")?.addEventListener("click", closeReceiptModal);
  qs("#receiptBackdrop")?.addEventListener("click", closeReceiptModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeReceiptModal();
  });
}

function renderOrders() {
  const filterOptions = [
    { id: "all", label: "All" },
    { id: "pending", label: "Pending" },
    { id: "confirmed", label: "Confirmed" },
    { id: "packed", label: "To Ship" },
    { id: "to_receive", label: "To Receive" },
    { id: "delivered", label: "Delivered" },
    { id: "completed", label: "Completed" }
    ,{ id: "cancelled", label: "Cancelled" }
  ];
  const confirmedByOrder = state.deliveryConfirmations || {};
  const receiptByOrder = Object.fromEntries(state.receipts.map((r) => [String(r.order_id), r]));
  const placeholder = "https://via.placeholder.com/56x56?text=No+Image";
  const filtersNode = qs("#orderFilters");
  if (filtersNode) {
    filtersNode.innerHTML = filterOptions.map((option) => {
      const count = option.id === "all"
        ? state.orders.length
        : state.orders.filter((order) => orderFilterKey(order) === option.id).length;
      return `<button class="purchase-filter-btn ${state.orderFilter === option.id ? "active" : ""}" data-order-filter="${option.id}" type="button">${option.label} (${count})</button>`;
    }).join("");
    qsa("button[data-order-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.orderFilter = btn.dataset.orderFilter || "all";
        renderOrders();
      });
    });
  }

  const visibleOrders = filteredOrders();
  syncSelectedOrderIds(visibleOrders);
  const allVisibleSelected = visibleOrders.length > 0 && visibleOrders.every((order) => state.selectedOrderIds.includes(String(order.id || "")));
  qs("#orderTable").innerHTML = visibleOrders.length ? `
    <div class="purchase-bulk-bar">
      <p class="small">${state.selectedOrderIds.length} selected</p>
      <div class="purchase-bulk-actions">
        <button id="selectAllVisibleOrdersBtn" class="btn btn-outline" type="button">${allVisibleSelected ? "Clear Selection" : "Select All"}</button>
        <button id="deleteSelectedOrdersBtn" class="btn btn-outline" type="button" ${state.selectedOrderIds.length ? "" : "disabled"}>Delete Selected</button>
        <button id="deleteAllVisibleOrdersBtn" class="btn btn-outline" type="button" ${visibleOrders.length ? "" : "disabled"}>Delete All In View</button>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th><input id="selectAllVisibleOrdersCheckbox" type="checkbox" ${allVisibleSelected ? "checked" : ""} aria-label="Select all visible orders"></th><th>Order ID</th><th>Item</th><th>Total</th><th>Status</th><th>Address</th><th>Driver</th><th>Date</th><th>Proof</th><th>Delivery Confirmation</th><th>Action</th></tr></thead>
        <tbody>
          ${visibleOrders.map((o) => {
            const orderId = String(o.id || "");
            const delivered = normalize(o.status) === "delivered";
            const returnable = ["delivered", "completed"].includes(normalize(o.status || ""));
            const cancellable = ["pending", "confirmed", "packed"].includes(normalize(o.status || "pending"));
            const confirmed = confirmedByOrder[orderId];
            const driverProof = state.deliveryProofs?.[orderId];
            const liveLocation = readLiveLocation(orderId);
            const hasLiveCoords = Number.isFinite(Number(liveLocation?.latitude)) && Number.isFinite(Number(liveLocation?.longitude));
            const displayStatus = orderDisplayStatus(o);
            const receipt = receiptByOrder[orderId];
            const firstItem = receipt?.items?.[0];
            const previewSrc = firstItem?.image_url || placeholder;
            const previewAlt = firstItem?.product || "Item";
            const proofLabel = confirmed?.proof_name ? escapeHtml(confirmed.proof_name) : "Awaiting confirmation";
            const confirmedLabel = confirmed?.confirmed_at ? escapeHtml(formatDate(confirmed.confirmed_at)) : "Not confirmed";
            const syncLabel = confirmed?.sync_mode === "remote" ? "Synced" : (confirmed ? "Saved locally" : "-");

            return `<tr>
              <td><input data-select-order="${escapeHtml(orderId)}" type="checkbox" ${state.selectedOrderIds.includes(orderId) ? "checked" : ""} aria-label="Select order ${escapeHtml(orderId)}"></td>
              <td><button class="btn btn-outline" data-view-order="${escapeHtml(orderId)}" type="button">${escapeHtml(orderId)}</button></td>
              <td>${firstItem ? `<img class="table-thumb" src="${escapeHtml(previewSrc)}" alt="${escapeHtml(previewAlt)}"><br><span class="small">${escapeHtml(previewAlt)}</span>` : "-"}</td>
              <td>${formatCurrency(o.total_amount)}</td>
              <td><span class="badge ${escapeHtml(displayStatus.css)}">${escapeHtml(displayStatus.text)}</span><br><span class="small">${escapeHtml(orderStageLabel(o))}</span></td>
              <td>${escapeHtml(o.address || "-")}</td>
              <td>${escapeHtml(o.driver_name || "Not assigned")}</td>
              <td>${escapeHtml(formatDate(o.created_at))}</td>
              <td>${driverProof?.url ? `<a class="btn btn-outline" href="${escapeHtml(driverProof.url)}" target="_blank" rel="noreferrer">View Proof</a><br><span class="small">${escapeHtml(driverProof.status === "submitted" ? "Pending staff confirmation" : "Confirmed by staff")}</span>` : `<span class="small">No proof yet</span>`}</td>
              <td>${confirmedLabel}<br><span class="small">${syncLabel}</span><br><span class="small">${escapeHtml(liveLocationSummary(liveLocation))}</span></td>
              <td>
                <div class="order-action-stack">
                  <button class="btn btn-outline" data-view-order="${escapeHtml(orderId)}" type="button">View</button>
                  <button class="btn btn-outline" data-view-live-order="${escapeHtml(orderId)}" type="button" ${hasLiveCoords ? "" : "disabled"}>${hasLiveCoords ? "Track Live" : "Waiting Map"}</button>
                  ${delivered ? `<button class="btn" data-confirm-delivery="${escapeHtml(orderId)}" type="button">${confirmed ? "Mark Complete" : "Mark Received"}</button>` : ""}
                  ${delivered ? `<span class="small order-action-note">${proofLabel}</span>` : ""}
                  ${returnable ? `<button class="btn btn-outline" data-return-damaged="${escapeHtml(orderId)}" type="button">Return Damaged</button>` : ""}
                  ${cancellable ? `<button class="btn btn-outline" data-cancel-order="${escapeHtml(orderId)}" type="button">Cancel</button>` : (delivered ? "" : `<span class="small order-action-note">-</span>`)}
                  <button class="btn btn-outline" data-delete-order="${escapeHtml(orderId)}" type="button">Delete</button>
                </div>
              </td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>
  ` : `<p>No purchases found in this view yet.</p>`;

  qsa("button[data-view-order]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openOrderDetails(btn.dataset.viewOrder);
    });
  });

  qsa("button[data-view-live-order]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openOrderDetails(btn.dataset.viewLiveOrder, { liveMode: true });
    });
  });

  qs("#selectAllVisibleOrdersBtn")?.addEventListener("click", () => {
    state.selectedOrderIds = allVisibleSelected ? [] : visibleOrders.map((order) => String(order.id || ""));
    renderOrders();
  });

  qs("#selectAllVisibleOrdersCheckbox")?.addEventListener("change", (event) => {
    state.selectedOrderIds = event.target.checked ? visibleOrders.map((order) => String(order.id || "")) : [];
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

  qsa("button[data-confirm-delivery]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.confirmDelivery || "");
      if (!orderId) return;

      const order = state.orders.find((o) => String(o.id) === orderId);
      if (!order || normalize(order.status) !== "delivered") {
        showToast("Delivery can only be confirmed after order is delivered.", "warn");
        return;
      }

      const existingProof = state.deliveryConfirmations?.[orderId]?.proof_name || "";
      const proofName = existingProof || "Received by customer";

      const confirmedAt = new Date().toISOString();
      state.deliveryConfirmations[orderId] = {
        proof_name: proofName,
        confirmed_at: confirmedAt,
        sync_mode: "local"
      };
      persistCustomerData();
      renderOrders();
      renderReviews();

      let updateResult = await client
        .from("deliveries")
        .update({ customer_confirmed_at: confirmedAt, customer_proof_name: proofName })
        .eq("order_id", orderId)
        .select("id, order_id");

      if (updateResult.error && (isColumnMissing(updateResult.error, "customer_confirmed_at") || isColumnMissing(updateResult.error, "customer_proof_name"))) {
        updateResult = await client
          .from("deliveries")
          .update({ delivery_status: "delivered" })
          .eq("order_id", orderId)
          .select("id, order_id");
      }

      if (!updateResult.error && Array.isArray(updateResult.data) && updateResult.data.length === 0) {
        let insertResult = await client
          .from("deliveries")
          .insert({ order_id: orderId, driver_id: null, delivery_status: "delivered", customer_confirmed_at: confirmedAt, customer_proof_name: proofName })
          .select("id, order_id");

        if (insertResult.error && (isColumnMissing(insertResult.error, "customer_confirmed_at") || isColumnMissing(insertResult.error, "customer_proof_name"))) {
          insertResult = await client
            .from("deliveries")
            .insert({ order_id: orderId, driver_id: null, delivery_status: "delivered" })
            .select("id, order_id");
        }

        if (!insertResult.error) updateResult = insertResult;
      }

      if (!updateResult.error && Array.isArray(updateResult.data) && updateResult.data.length > 0) {
        state.deliveryConfirmations[orderId].sync_mode = "remote";
        persistCustomerData();
        addNotification(`Delivery confirmed for order ${orderId}.`);
        rememberLiveOrderSnapshot();
        showToast("Delivery confirmation saved.", "ok");
        renderOrders();
        renderReviews();
        return;
      }

      addNotification(`Delivery confirmation saved locally for order ${orderId}.`);
      rememberLiveOrderSnapshot();
      showToast("Saved locally. Database sync was blocked.", "warn");
      renderOrders();
      renderReviews();
    });
  });

  qsa("button[data-cancel-order]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.cancelOrder || "");
      if (!orderId) return;

      const order = state.orders.find((o) => String(o.id) === orderId);
      if (!order) return;

      const currentStatus = normalize(order.status || "pending");
      if (!["pending", "confirmed", "packed"].includes(currentStatus)) {
        showToast("Only pending, confirmed, or packed orders can be cancelled.", "warn");
        return;
      }

      const cancelReason = window.prompt(
        `Cancel order ${orderId}? Enter reason. Type "damaged" if this is a damaged item/return.`,
        "Customer cancelled"
      );
      if (cancelReason === null) return;
      const isDamagedCancel = normalize(cancelReason).includes("damage");

      const localStockMarker = getStorage(STORE_KEYS.staffShipments, {})[orderId]?.stock_deducted_at_delivery || "";
      if (isDamagedCancel) {
        const count = recordDamagedItemsForOrder(order, cancelReason || "Customer reported damaged item");
        if (count) showToast(`${count} damaged item record${count === 1 ? "" : "s"} sent to staff.`, "warn");
      } else if (order.stock_deducted_at || localStockMarker) {
        const restored = await restoreStockForOrder(order);
        if (!restored.ok) {
          showToast(restored.message || "Unable to restore stock for this order.", "error");
          return;
        }
        order.stock_deducted_at = "";
        clearLocalOrderStockDeducted(orderId);
      }

      order.status = "cancelled";
      const payment = state.payments.find((p) => String(p.order_id) === orderId);
      if (payment && ["pending", "proof_submitted"].includes(paymentUiStatus(payment))) {
        payment.payment_status = "failed";
      }
      persistCustomerData();
      renderOrders();
      renderReviews();

      let synced = false;
      const cancelPayload = isDamagedCancel
        ? { status: "cancelled" }
        : { status: "cancelled", stock_deducted_at: null };
      let remoteUpdate = await client
        .from("orders")
        .update(cancelPayload)
        .eq("id", orderId)
        .eq("user_id", state.currentUser?.id)
        .select("id, status");

      if (remoteUpdate.error && isColumnMissing(remoteUpdate.error, "stock_deducted_at")) {
        remoteUpdate = await client
          .from("orders")
          .update({ status: "cancelled" })
          .eq("id", orderId)
          .eq("user_id", state.currentUser?.id)
          .select("id, status");
      }

      if (!remoteUpdate.error && Array.isArray(remoteUpdate.data) && remoteUpdate.data.length > 0) {
        synced = true;
      } else if (!remoteUpdate.error) {
        let fallbackUpdate = await client
          .from("orders")
          .update(cancelPayload)
          .eq("id", orderId)
          .select("id, status");
        if (fallbackUpdate.error && isColumnMissing(fallbackUpdate.error, "stock_deducted_at")) {
          fallbackUpdate = await client
            .from("orders")
            .update({ status: "cancelled" })
            .eq("id", orderId)
            .select("id, status");
        }
        if (!fallbackUpdate.error && Array.isArray(fallbackUpdate.data) && fallbackUpdate.data.length > 0) {
          synced = true;
        }
      }

      addNotification(`Order ${orderId} cancelled.`);
      rememberLiveOrderSnapshot();
      if (synced) {
        showToast("Order cancelled.", "ok");
      } else {
        showToast("Order cancelled locally. Database sync was blocked.", "warn");
      }
    });
  });

  qsa("button[data-return-damaged]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.returnDamaged || "");
      if (!orderId) return;

      const order = state.orders.find((o) => String(o.id) === orderId);
      if (!order) return;

      const reason = window.prompt(
        `Return damaged item(s) for order ${orderId}. Please describe the damage:`,
        "Customer reported damaged item"
      );
      if (reason === null) return;

      const count = recordDamagedItemsForOrder(order, reason || "Customer reported damaged item");
      if (!count) {
        showToast("No order items were available to mark damaged.", "warn");
        return;
      }

      order.status = "returned_damaged";
      persistCustomerData();

      let remoteUpdate = await client
        .from("orders")
        .update({ status: "returned_damaged" })
        .eq("id", orderId)
        .eq("user_id", state.currentUser?.id)
        .select("id, status");

      if (!remoteUpdate.error && Array.isArray(remoteUpdate.data) && remoteUpdate.data.length === 0) {
        remoteUpdate = await client
          .from("orders")
          .update({ status: "returned_damaged" })
          .eq("id", orderId)
          .select("id, status");
      }

      addNotification(`Damaged return reported for order ${orderId}.`);
      showToast(`Damaged return sent to staff (${count} item${count === 1 ? "" : "s"}).`, "warn");
      renderOrders();
      renderReviews();
    });
  });

  const removeOrdersFromLocalState = (orderIds = []) => {
    const normalizedIds = normalizeOrderIds(orderIds);
    const ids = new Set(normalizedIds);
    if (!ids.size) return;

    rememberDeletedOrderIds(normalizedIds);
    state.orders = state.orders.filter((order) => !ids.has(String(order?.id || "")));
    state.payments = state.payments.filter((payment) => !ids.has(String(payment?.order_id || "")));
    state.receipts = state.receipts.filter((receipt) => !ids.has(String(receipt?.order_id || "")));
    Object.keys(state.deliveryConfirmations || {}).forEach((id) => {
      if (ids.has(String(id || ""))) delete state.deliveryConfirmations[id];
    });
    Object.keys(state.deliveryProofs || {}).forEach((id) => {
      if (ids.has(String(id || ""))) delete state.deliveryProofs[id];
    });
    state.selectedOrderIds = state.selectedOrderIds.filter((id) => !ids.has(String(id || "")));

    const orderItemMap = getStorage(STORE_KEYS.orderItemsByOrder, {});
    ids.forEach((id) => {
      delete orderItemMap[id];
    });
    setStorage(STORE_KEYS.orderItemsByOrder, orderItemMap);
  };

  const deleteOrdersFlow = async (orderIds = [], label = "selected orders") => {
    const ids = normalizeOrderIds(orderIds);
    if (!ids.length) return;

    removeOrdersFromLocalState(ids);
    persistCustomerData();
    addNotification(`Removed ${label} from your purchase history.`);
    renderOrders();
    renderLatestReceipt();
    renderReviews();
    renderProfileDetails();
    showToast(`Removed ${ids.length} order${ids.length === 1 ? "" : "s"} from your history.`, "warn");
  };

  qs("#deleteSelectedOrdersBtn")?.addEventListener("click", async () => {
    if (!state.selectedOrderIds.length) return;
    if (!window.confirm(`Delete ${state.selectedOrderIds.length} selected order(s)?`)) return;
    await deleteOrdersFlow(state.selectedOrderIds, "selected orders");
  });

  qs("#deleteAllVisibleOrdersBtn")?.addEventListener("click", async () => {
    if (!visibleOrders.length) return;
    if (!window.confirm(`Delete all ${visibleOrders.length} order(s) in this view?`)) return;
    await deleteOrdersFlow(visibleOrders.map((order) => String(order.id || "")), "all visible orders");
  });

  qsa("button[data-delete-order]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const orderId = String(btn.dataset.deleteOrder || "");
      if (!orderId) return;
      if (!window.confirm(`Delete order ${orderId}?`)) return;
      await deleteOrdersFlow([orderId], `order ${orderId}`);
    });
  });
  renderProfileDetails();
}

function renderSupport() {
  const section = qs("#customerSupportContent");
  if (!section) return;

  const tickets = [...(state.supportTickets || [])];
  const openItems = tickets.filter((item) => normalize(item?.status || "open") !== "resolved");
  const resolvedItems = tickets.filter((item) => normalize(item?.status || "open") === "resolved");

  section.innerHTML = `
    <div class="support-layout">
      <form id="customerSupportForm" class="inner-panel">
        <h2>Customer Assistance</h2>
        <p class="small">Send your concern here. Staff will receive it in their assistance queue.</p>
        <div class="field"><label>Name</label><input id="customerSupportName" value="${escapeHtml(state.currentUser?.full_name || "")}" readonly></div>
        <div class="field"><label>Email</label><input id="customerSupportEmail" value="${escapeHtml(state.currentUser?.email || "")}" readonly></div>
        <div class="field"><label>Issue</label><textarea id="customerSupportIssue" required placeholder="Describe your concern, order problem, or question.">${escapeHtml(state.supportDraftIssue || "")}</textarea></div>
        <button class="btn" type="submit">Send Assistance Request</button>
        <p id="customerSupportStatus" class="status"></p>
      </form>

      <section class="inner-panel">
        <h2>My Requests</h2>
        <p class="small">${openItems.length} open issue${openItems.length === 1 ? "" : "s"} &middot; ${resolvedItems.length} resolved</p>
        <div class="note-list">
          ${tickets.map((item) => `
            <article class="note-item">
              <div class="support-ticket-head">
                <strong>${escapeHtml(item.issue || "Untitled issue")}</strong>
                <span class="badge ${normalize(item.status || "open") === "resolved" ? "completed" : "pending"}">${escapeHtml(normalize(item.status || "open") === "resolved" ? "Resolved" : "Open")}</span>
              </div>
              <div class="support-ticket-meta">Submitted: ${escapeHtml(formatDate(item.created_at))}</div>
              <p>${escapeHtml(item.issue || "")}</p>
              <div class="support-ticket-meta">Resolution: ${escapeHtml(item.resolution || "Pending")}</div>
              ${item.resolved_at ? `<div class="support-ticket-meta">Resolved: ${escapeHtml(formatDate(item.resolved_at))}</div>` : ""}
            </article>
          `).join("") || `<p class="small">No assistance requests yet.</p>`}
        </div>
      </section>
    </div>
  `;

  qs("#customerSupportIssue")?.addEventListener("input", (e) => {
    state.supportDraftIssue = e.target.value;
  });

  qs("#customerSupportForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const status = qs("#customerSupportStatus");
    const issue = qs("#customerSupportIssue")?.value.trim() || "";
    if (!issue) return showStatus(status, "Please enter your issue first.", "error");

    const supportItems = getStorage(STORE_KEYS.support, []);
    supportItems.unshift({
      id: uid("issue"),
      customer: state.currentUser?.full_name || "Customer",
      customer_email: normalize(state.currentUser?.email || ""),
      issue,
      resolution: "",
      status: "open",
      created_by: "customer",
      created_at: new Date().toISOString(),
      resolved_at: ""
    });
    setStorage(STORE_KEYS.support, supportItems);
    state.supportTickets = supportItems
      .filter((item) => normalize(item?.customer_email || "") === normalize(state.currentUser?.email || ""))
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    state.supportDraftIssue = "";
    showToast("Support request sent.", "ok");
    renderSupport();
    renderSupportStatus("Assistance request sent.", "ok");
  });
}

function renderSupportStatus(message = "", tone = "") {
  const status = qs("#customerSupportStatus");
  if (!status) return;
  showStatus(status, message, tone);
}

function renderProfile() {
  if (!state.currentUser) return;
  syncDefaultAddressToUser();
  qs("#profileName").value = state.currentUser.full_name || "";
  qs("#profileEmail").value = state.currentUser.email || "";
  qs("#profilePhone").value = state.currentUser.phone || "";
  qs("#profileAddress").value = state.currentUser.address || "";
  qs("#profileAddressExtra").value = (state.currentUser.addresses || [])[1] || "";
  qs("#profileContactMethod").value = state.preferences.contact_method || "email";
  qs("#profileOrderUpdates").checked = Boolean(state.preferences.order_updates);
  qs("#profileMarketing").checked = Boolean(state.preferences.marketing);
  const shipAddressInput = qs("#shipAddress");
  if (shipAddressInput && !shipAddressInput.value.trim()) {
    shipAddressInput.value = state.lastDeliveryAddress || state.currentUser.address || "";
  }
  const list = qs("#savedAddressList");
  if (list) {
    list.innerHTML = state.addresses.length ? state.addresses.map((address) => `
      <article class="address-card ${address.is_default ? "default" : ""}">
        <div>
          <div class="address-card-head">
            <strong>${escapeHtml(address.label || "Address")}</strong>
            ${address.is_default ? `<span class="address-pill">Default</span>` : ""}
            <span class="address-pill ${normalize(address.status) === "inactive" ? "inactive" : ""}">${escapeHtml(address.status || "active")}</span>
          </div>
          <p>${escapeHtml(formatCustomerAddress(address) || "-")}</p>
          <p class="small">${escapeHtml(address.full_name || "-")} | ${escapeHtml(address.contact_number || "-")}</p>
          ${address.landmark ? `<p class="small">Landmark: ${escapeHtml(address.landmark)}</p>` : ""}
          ${address.delivery_notes ? `<p class="small">Notes: ${escapeHtml(address.delivery_notes)}</p>` : ""}
        </div>
        <div class="address-card-actions">
          <button class="btn btn-outline" data-edit-address="${escapeHtml(String(address.id || ""))}" type="button">Edit</button>
          ${!address.is_default ? `<button class="btn btn-outline" data-default-address="${escapeHtml(String(address.id || ""))}" type="button">Default</button>` : ""}
          <button class="btn btn-outline" data-delete-address="${escapeHtml(String(address.id || ""))}" type="button">Delete</button>
        </div>
      </article>
    `).join("") : `<p class="small">No saved addresses yet. Add one below.</p>`;
  }
  if (!qs("#addressEditId")?.value) fillAddressForm();
  qs("#profilePhotoPreview").src = profilePhotoSrc();
  qs("#profileAvatarPreview").src = profilePhotoSrc();
  qs("#profileHeadlineName").textContent = state.currentUser.full_name || "Customer";
  qs("#profileHeadlineEmail").textContent = state.currentUser.email || "No email yet";
  qs("#profilePrimaryContact").textContent = `Contact: ${String(state.preferences.contact_method || "email").toUpperCase()}`;
  qs("#profileOrderUpdateTag").textContent = state.preferences.order_updates ? "Order updates on" : "Order updates off";
  renderAddressSelect("shipAddressSelect", defaultCustomerAddress()?.id || "");
  renderAddressSelect("modalAddressSelect", defaultCustomerAddress()?.id || "");
  renderProfileChrome();
  renderProfileDetails();

  qsa("button[data-edit-address]").forEach((btn) => {
    btn.addEventListener("click", () => fillAddressForm(addressById(btn.dataset.editAddress)));
  });

  qsa("button[data-default-address]").forEach((btn) => {
    btn.addEventListener("click", () => setDefaultAddress(btn.dataset.defaultAddress));
  });

  qsa("button[data-delete-address]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = String(btn.dataset.deleteAddress || "");
      if (!id || !window.confirm("Delete this saved address?")) return;
      state.addresses = state.addresses.filter((address) => String(address.id || "") !== id);
      if (state.addresses.length && !state.addresses.some((address) => address.is_default)) {
        state.addresses[0].is_default = true;
      }
      persistAddressesLocal();
      syncDefaultAddressToUser();
      try {
        await client.from("customer_addresses").delete().eq("id", id);
        showToast("Address deleted.", "warn");
      } catch {
        showToast("Address removed locally.", "warn");
      }
      renderProfile();
      renderCart();
    });
  });
}

function renderProfileChrome() {
  const name = state.currentUser?.full_name || "Guest Shopper";
  const meta = state.currentUser ? (state.currentUser.email || "Manage your account") : "Manage your account";
  const photo = profilePhotoSrc();

  if (qs("#sidebarAvatar")) qs("#sidebarAvatar").src = photo;
  if (qs("#sidebarProfileName")) qs("#sidebarProfileName").textContent = name;
  if (qs("#sidebarProfileMeta")) qs("#sidebarProfileMeta").textContent = meta;
}

function renderProfileDetails() {
  if (!state.currentUser) return;
  const extraAddress = (state.currentUser.addresses || [])[1] || "-";

  qs("#detailProfileAvatar").src = profilePhotoSrc();
  qs("#detailProfileName").textContent = state.currentUser.full_name || "Customer";
  qs("#detailProfileEmail").textContent = state.currentUser.email || "-";
  qs("#detailContactMethod").textContent = `Contact: ${String(state.preferences.contact_method || "email").toUpperCase()}`;
  qs("#detailMarketingStatus").textContent = state.preferences.marketing ? "Promos on" : "Promos off";
  qs("#detailProfilePhone").textContent = state.currentUser.phone || "-";
  qs("#detailProfileAddress").textContent = state.currentUser.address || "-";
  qs("#detailProfileAddressExtra").textContent = extraAddress;
  qs("#detailOrderUpdates").textContent = state.preferences.order_updates ? "Enabled" : "Disabled";
  qs("#detailMarketing").textContent = state.preferences.marketing ? "Enabled" : "Disabled";
  qs("#detailNotificationCount").textContent = String(state.notifications.length);
  qs("#detailOrderCount").textContent = String(state.orders.length);
  qs("#detailWishlistCount").textContent = String(state.wishlist.length);
  qs("#detailReviewCount").textContent = String(state.reviews.length);
}

function renderWishlist() {
  const products = state.products.filter((p) => state.wishlist.includes(p.id));
  const placeholder = "https://via.placeholder.com/56x56?text=No+Image";
  qs("#wishlistList").innerHTML = products.length ? `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Image</th><th>Product</th><th>Price</th><th>Action</th></tr></thead>
        <tbody>
          ${products.map((p) => `<tr><td><img class="table-thumb" src="${escapeHtml(p.image_url || placeholder)}" alt="${escapeHtml(p.product_name || "Wishlist item")}"></td><td>${escapeHtml(p.product_name)}</td><td>${formatCurrency(p.price)}</td><td><div class="wishlist-actions"><button class="btn" data-open-wish="${p.id}" type="button">View Item</button><button class="btn btn-outline" data-remove-wish="${p.id}" type="button">Remove</button></div></td></tr>`).join("")}
        </tbody>
      </table>
    </div>
  ` : `<p>No wishlist items yet.</p>`;

  qsa("button[data-open-wish]").forEach((btn) => {
    btn.addEventListener("click", () => openProductModal(btn.dataset.openWish));
  });

  qsa("button[data-remove-wish]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.wishlist = state.wishlist.filter((x) => x !== btn.dataset.removeWish);
      persistCustomerData();
      renderWishlist();
      renderBrowse();
    });
  });
  renderProfileDetails();
}

function getCompletedReviewableProducts() {
  const productIds = new Set();
  const completedOrderIds = new Set(
    state.orders
      .filter((order) => isOrderCompleted(order))
      .map((order) => String(order?.id || ""))
      .filter(Boolean)
  );

  const addByProductName = (value) => {
    const name = normalize(value);
    if (!name) return;
    state.products.forEach((product) => {
      if (normalize(product.product_name) === name) productIds.add(String(product.id));
    });
  };

  state.orders
    .filter((order) => completedOrderIds.has(String(order?.id || "")))
    .forEach((order) => {
      (order.order_items || []).forEach((item) => {
        const productId = String(item?.product_id || "").trim();
        if (productId) {
          productIds.add(productId);
          return;
        }
        addByProductName(item?.product || item?.product_name || "");
      });
    });

  state.receipts
    .filter((receipt) => completedOrderIds.has(String(receipt?.order_id || "")))
    .forEach((receipt) => {
      (receipt.items || []).forEach((item) => {
        const productId = String(item?.product_id || "").trim();
        if (productId) {
          productIds.add(productId);
          return;
        }
        addByProductName(item?.product || item?.product_name || "");
      });
    });

  return state.products.filter((product) => productIds.has(String(product.id)));
}

function renderReviews() {
  const reviewableProducts = getCompletedReviewableProducts();
  const reviewProductSelect = qs("#reviewProduct");
  const reviewSubmitButton = qs('#reviewForm button[type="submit"]');
  const reviewText = qs("#reviewText");
  const previewImage = qs("#reviewPreviewImage");
  const previewName = qs("#reviewPreviewName");
  if (!reviewProductSelect || !reviewSubmitButton || !reviewText) return;

  reviewProductSelect.innerHTML = reviewableProducts.length
    ? reviewableProducts.map((product) => `<option value="${escapeHtml(product.id)}">${escapeHtml(product.product_name)}</option>`).join("")
    : `<option value="">No delivered products yet</option>`;

  const canReview = reviewableProducts.length > 0;
  reviewProductSelect.disabled = !canReview;
  reviewSubmitButton.disabled = !canReview;
  reviewText.disabled = !canReview;
  if (!canReview) reviewText.value = "";

  const applyPreview = () => {
    if (!previewImage || !previewName) return;
    const selectedId = String(reviewProductSelect.value || "");
    const selected = reviewableProducts.find((p) => String(p.id) === selectedId) || null;
    const placeholder = "https://via.placeholder.com/56x56?text=No+Image";
    previewImage.src = selected?.image_url || placeholder;
    previewImage.alt = selected?.product_name || "Review product preview";
    previewName.textContent = selected?.product_name || "No product selected";
  };

  reviewProductSelect.onchange = applyPreview;
  applyPreview();

  qs("#reviewList").innerHTML = state.reviews.length ? `
    <div class="note-list">
      ${state.reviews.map((review) => {
        const product = state.products.find((item) => String(item.id) === String(review.product_id));
        return `<div class="note-item"><strong>${escapeHtml(product?.product_name || review.product_id)}</strong> - Rating: ${escapeHtml(String(review.rating || 5))}/5<br>${escapeHtml(review.review || "")}</div>`;
      }).join("")}
    </div>
  ` : `<p>No reviews yet.</p>`;
  renderProfileDetails();
}

function renderNotifications() {
  const listNode = qs("#notificationList");
  const toggleBtn = qs("#toggleAllNotificationsBtn");
  const selectAllBtn = qs("#selectAllNotificationsBtn");
  const deleteBtn = qs("#deleteSelectedNotificationsBtn");
  if (!listNode) return;

  const weekAgo = new Date();
  weekAgo.setDate(weekAgo.getDate() - 7);
  const filteredNotifications = state.showAllNotifications
    ? state.notifications
    : state.notifications.filter((item) => new Date(item.created_at || 0) >= weekAgo);
  const visibleIds = filteredNotifications.map((item) => String(item.id || ""));
  state.selectedNotificationIds = state.selectedNotificationIds.filter((id) => visibleIds.includes(id));

  listNode.innerHTML = filteredNotifications.length ? `
    <div class="note-list">
      ${filteredNotifications.map((n) => `<label class="note-item notification-item"><input class="cart-check" data-notification-check="${escapeHtml(String(n.id || ""))}" type="checkbox" ${state.selectedNotificationIds.includes(String(n.id || "")) ? "checked" : ""}><span>${escapeHtml(n.message)}<br><span class="small">${escapeHtml(formatDate(n.created_at))}</span></span></label>`).join("")}
    </div>
  ` : `<p>${state.showAllNotifications ? "No notifications yet." : "No notifications from this week."}</p>`;

  if (toggleBtn) {
    toggleBtn.textContent = state.showAllNotifications ? "This Week" : "Show All";
  }
  if (selectAllBtn) {
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => state.selectedNotificationIds.includes(id));
    selectAllBtn.textContent = allSelected ? "Unselect All" : "Select All";
    selectAllBtn.disabled = visibleIds.length === 0;
  }
  if (deleteBtn) {
    deleteBtn.disabled = state.selectedNotificationIds.length === 0;
  }

  qsa("input[data-notification-check]").forEach((input) => {
    input.addEventListener("change", () => {
      const id = String(input.dataset.notificationCheck || "");
      if (!id) return;
      if (input.checked) {
        if (!state.selectedNotificationIds.includes(id)) state.selectedNotificationIds.push(id);
      } else {
        state.selectedNotificationIds = state.selectedNotificationIds.filter((itemId) => itemId !== id);
      }
      renderNotifications();
    });
  });

  renderNotificationBadge();
  renderProfileDetails();
}

function renderNotificationBadge() {
  const badge = qs("#notificationBadge");
  if (!badge) return;
  const count = Number(state.unreadNotificationCount || 0);
  badge.textContent = String(count);
  badge.classList.toggle("hidden", count === 0);
}

function renderCartNavBadge() {
  const badge = qs("#cartNavBadge");
  if (!badge) return;
  const totalQty = state.cart.reduce((sum, item) => sum + Number(item?.qty || 0), 0);
  badge.textContent = totalQty > 99 ? "99+" : String(totalQty);
  badge.classList.toggle("hidden", totalQty <= 0);
}

function addNotification(message) {
  state.notifications.unshift({ id: uid("notif"), message, created_at: new Date().toISOString() });
  state.unreadNotificationCount = Number(state.unreadNotificationCount || 0) + 1;
  persistCustomerData();
  renderNotifications();
}

function markNotificationsAsRead() {
  if (!state.currentUser) return;
  state.unreadNotificationCount = 0;
  persistCustomerData();
  renderNotificationBadge();
  renderProfileDetails();
}

function persistCustomerData() {
  if (!state.currentUser) return;
  const emailKey = normalize(state.currentUser.email);
  const cartMap = getStorage(STORE_KEYS.cart, {});
  const orderMap = getStorage(STORE_KEYS.orders, {});
  const deletedOrderMap = getStorage(STORE_KEYS.deletedOrders, {});
  const paymentMap = getStorage(STORE_KEYS.payments, {});
  const receiptMap = getStorage(STORE_KEYS.receipts, {});
  const deliveryMap = getStorage(STORE_KEYS.deliveryConfirmations, {});
  const reviewMap = getStorage(STORE_KEYS.reviews, {});
  const wishMap = getStorage(STORE_KEYS.wishlist, {});
  const notifMap = getStorage(STORE_KEYS.notifications, {});
  const notifUnreadMap = getStorage(STORE_KEYS.notificationUnread, {});
  const prefMap = getStorage(STORE_KEYS.preferences, {});
  const addressMap = getStorage(STORE_KEYS.addresses, {});
  const publicReviewMap = new Map(
    (getStorage(STORE_KEYS.publicReviews, []) || [])
      .filter(Boolean)
      .map((review) => [String(review.id || ""), review])
  );

  cartMap[emailKey] = state.cart;
  filterDeletedOrderData();

  orderMap[emailKey] = state.orders;
  deletedOrderMap[emailKey] = normalizeOrderIds(state.deletedOrderIds);
  paymentMap[emailKey] = state.payments;
  receiptMap[emailKey] = state.receipts;
  deliveryMap[emailKey] = state.deliveryConfirmations;
  reviewMap[emailKey] = state.reviews;
  state.reviews.forEach((review) => {
    if (review?.id) publicReviewMap.set(String(review.id), review);
  });
  wishMap[emailKey] = state.wishlist;
  notifMap[emailKey] = state.notifications;
  notifUnreadMap[emailKey] = Number(state.unreadNotificationCount || 0);
  prefMap[emailKey] = state.preferences;
  addressMap[emailKey] = state.addresses;

  setStorage(STORE_KEYS.cart, cartMap);
  setStorage(STORE_KEYS.orders, orderMap);
  setStorage(STORE_KEYS.deletedOrders, deletedOrderMap);
  setStorage(STORE_KEYS.payments, paymentMap);
  setStorage(STORE_KEYS.receipts, receiptMap);
  setStorage(STORE_KEYS.deliveryConfirmations, deliveryMap);
  setStorage(STORE_KEYS.reviews, reviewMap);
  setStorage(STORE_KEYS.publicReviews, [...publicReviewMap.values()]);
  setStorage(STORE_KEYS.wishlist, wishMap);
  setStorage(STORE_KEYS.notifications, notifMap);
  setStorage(STORE_KEYS.notificationUnread, notifUnreadMap);
  setStorage(STORE_KEYS.preferences, prefMap);
  setStorage(STORE_KEYS.addresses, addressMap);
}

function loadCustomerData() {
  if (!state.currentUser) return;
  const emailKey = normalize(state.currentUser.email);
  state.deletedOrderIds = normalizeOrderIds(getStorage(STORE_KEYS.deletedOrders, {})[emailKey] || []);
  state.cart = getStorage(STORE_KEYS.cart, {})[emailKey] || [];
  state.orders = getStorage(STORE_KEYS.orders, {})[emailKey] || [];
  state.payments = getStorage(STORE_KEYS.payments, {})[emailKey] || [];
  state.receipts = getStorage(STORE_KEYS.receipts, {})[emailKey] || [];
  state.addresses = getStorage(STORE_KEYS.addresses, {})[emailKey] || [];
  state.deliveryConfirmations = getStorage(STORE_KEYS.deliveryConfirmations, {})[emailKey] || {};
  state.reviews = getStorage(STORE_KEYS.reviews, {})[emailKey] || [];
  state.wishlist = getStorage(STORE_KEYS.wishlist, {})[emailKey] || [];
  state.notifications = getStorage(STORE_KEYS.notifications, {})[emailKey] || [];
  state.unreadNotificationCount = Number(getStorage(STORE_KEYS.notificationUnread, {})[emailKey] || 0);
  state.supportTickets = getStorage(STORE_KEYS.support, [])
    .filter((item) => {
      const itemEmail = normalize(item?.customer_email || "");
      const itemName = normalize(item?.customer || "");
      return itemEmail === emailKey || itemName === normalize(state.currentUser?.full_name || "");
    })
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
  state.deliveryProofs = {};
  state.liveLocations = getStorage(STORE_KEYS.liveLocations, {});
  state.preferences = {
    contact_method: "email",
    order_updates: true,
    marketing: false,
    ...(getStorage(STORE_KEYS.preferences, {})[emailKey] || {})
  };
  filterDeletedOrderData();
  hydrateDeliveryProofsFromStaffShipments();
  state.selectedCartKeys = state.cart.map((item, index) => cartItemKey(item, index));
  state.selectedOrderIds = [];
  state.cartSelectionInitialized = true;
  state.orderFilter = "all";
  syncDefaultAddressToUser();
}

function bindFilters() {
  const renderBrowseDebounced = debounce(() => {
    state.browseCurrentPage = 1;
    renderBrowse();
  }, 90);

  qs("#searchProduct").addEventListener("input", (e) => {
    state.filters.search = e.target.value;
    renderBrowseDebounced();
  });
  qs("#filterCategory").addEventListener("change", (e) => { state.filters.category = e.target.value; state.browseCurrentPage = 1; renderBrowse(); });
  qs("#filterSize").addEventListener("change", (e) => { state.filters.size = e.target.value; state.browseCurrentPage = 1; renderBrowse(); });
  qs("#filterColor").addEventListener("change", (e) => { state.filters.color = e.target.value; state.browseCurrentPage = 1; renderBrowse(); });
  qs("#filterMaxPrice").addEventListener("input", (e) => {
    state.filters.maxPrice = e.target.value;
    renderBrowseDebounced();
  });
}

function switchTab(tabId) {
  qsa(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabId));
  qsa(".tab-section").forEach((s) => s.classList.toggle("active", s.id === tabId));
}

function bindTabs() {
  qsa(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.classList.contains("disabled")) {
        promptLogin("Please login first to access cart, orders, and checkout.");
        return;
      }
      switchTab(btn.dataset.tab);
    });
  });
}

function bindTopAuthButtons() {
  qs("#showLoginBtn")?.addEventListener("click", () => openAuthView("login", "Please login to continue."));
  qs("#showSignupBtn")?.addEventListener("click", () => openAuthView("signup", "Create an account to continue."));
  qs("#showResetBtn")?.addEventListener("click", () => {
    qs("#resetEmail").value = qs("#loginEmail")?.value || "";
    openAuthView("reset", "Reset your customer password here.");
  });
  qs("#backToLoginBtn")?.addEventListener("click", () => openAuthView("login", "Please login to continue."));
  qs("#backToLoginFromVerifyBtn")?.addEventListener("click", () => {
    state.pendingVerification = null;
    qs("#verifyForm")?.reset();
    openAuthView("login", "Please login to continue.");
  });
  qs("#scrollTopBtn")?.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  window.addEventListener("scroll", updateScrollTopButton, { passive: true });
  updateScrollTopButton();
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAuthView();
      closeDetailModal("notificationModal");
      closeDetailModal("profileDetailsModal");
    }
  });

  qsa("[data-password-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = qs(`#${btn.dataset.passwordToggle}`);
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.textContent = showing ? "Show" : "Hide";
    });
  });
}

function bindDetailPanels() {
  qs("#notificationToggleBtn")?.addEventListener("click", () => {
    openDetailModal("notificationModal");
    markNotificationsAsRead();
  });
  qs("#toggleAllNotificationsBtn")?.addEventListener("click", () => {
    state.showAllNotifications = !state.showAllNotifications;
    renderNotifications();
  });
  qs("#selectAllNotificationsBtn")?.addEventListener("click", () => {
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const visibleNotifications = state.showAllNotifications
      ? state.notifications
      : state.notifications.filter((item) => new Date(item.created_at || 0) >= weekAgo);
    const visibleIds = visibleNotifications.map((item) => String(item.id || ""));
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => state.selectedNotificationIds.includes(id));
    state.selectedNotificationIds = allSelected ? [] : visibleIds;
    renderNotifications();
  });
  qs("#deleteSelectedNotificationsBtn")?.addEventListener("click", () => {
    if (!state.selectedNotificationIds.length) return;
    const selected = new Set(state.selectedNotificationIds);
    state.notifications = state.notifications.filter((item) => !selected.has(String(item.id || "")));
    state.unreadNotificationCount = Math.min(state.unreadNotificationCount, state.notifications.length);
    state.selectedNotificationIds = [];
    persistCustomerData();
    renderNotifications();
  });
  qs("#openProfileDetailsBtn")?.addEventListener("click", () => openDetailModal("profileDetailsModal"));
  qs("#profileQuickViewBtn")?.addEventListener("click", () => openDetailModal("profileDetailsModal"));
  qs("#profileAvatarButton")?.addEventListener("click", () => openDetailModal("profileDetailsModal"));
  qsa("[data-close-detail]").forEach((node) => {
    node.addEventListener("click", () => closeDetailModal(node.dataset.closeDetail));
  });
}

function bindAuth() {
  qs("#registerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#registerStatus");
    showStatus(status, "Creating account...", "warn");
    const password = qs("#regPassword").value;
    const confirmPassword = qs("#regPasswordConfirm").value;

    if (password !== confirmPassword) {
      return showStatus(status, "Passwords do not match.", "error");
    }
    if (password.length < 6) {
      return showStatus(status, "Password must be at least 6 characters.", "error");
    }

    const newUser = {
      id: uid("cust"),
      full_name: qs("#regName").value.trim(),
      email: normalize(qs("#regEmail").value),
      phone: qs("#regPhone").value.trim(),
      address: qs("#regAddress").value.trim(),
      addresses: [qs("#regAddress").value.trim()],
      role: "customer",
      password_hash: await sha256(password)
    };

    if (!newUser.full_name || !newUser.email) return showStatus(status, "Name and email are required.", "error");

    const existingRemote = await findSupabaseUserByEmail(newUser.email);
    if (existingRemote) return showStatus(status, "Email already exists in Supabase.", "error");

    const insert = await createSupabaseCustomer(newUser);
    if (!insert.ok) {
      return showStatus(status, `Supabase save failed: ${insert.error?.message || "unknown error"}`, "error");
    }

    const savedUser = insert.data?.id ? { ...newUser, id: insert.data.id } : newUser;
    if (isUuid(savedUser.id) && savedUser.address) {
      await persistAddressRemote({
        user_id: savedUser.id,
        label: "Home",
        full_name: savedUser.full_name,
        contact_number: savedUser.phone || "Not set",
        house_street: savedUser.address,
        barangay: "Not set",
        city: "Not set",
        province: "Not set",
        zip_code: "0000",
        landmark: "",
        delivery_notes: "",
        is_default: true,
        status: "active"
      });
    }
    syncLocalUser(savedUser);
    showStatus(status, "Account created in Supabase. You can now login.", "ok");
    qs("#registerForm").reset();
  });

  qs("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#loginStatus");
    showStatus(status, "Signing in...", "warn");

    const email = normalize(qs("#loginEmail").value);
    const password = qs("#loginPassword").value;
    const passHash = await sha256(password);

    const remoteUser = await findSupabaseUserByEmail(email);
    if (remoteUser) {
      if (!(await passwordMatches(password, remoteUser.password_hash))) {
        return showStatus(status, "Invalid login credentials.", "error");
      }

      const sessionUser = {
        id: remoteUser.id || uid("cust"),
        full_name: remoteUser.full_name || "Customer",
        email: normalize(remoteUser.email),
        phone: remoteUser.phone || "",
        address: remoteUser.address || "",
        addresses: [remoteUser.address || ""].filter(Boolean),
        role: remoteUser.role || "customer",
        password_hash: remoteUser.password_hash || passHash
      };
      const verificationCode = createVerificationCode();
      state.pendingVerification = { user: sessionUser, code: verificationCode, tone: "ok" };
      qs("#verifyForm")?.reset();
      openAuthView("verify", `Demo verification code: ${verificationCode}`);
      return;
    }

    const users = getStorage(STORE_KEYS.users, []);
    let localUser = null;
    for (const user of users) {
      if (normalize(user.email) !== email) continue;
      if (await passwordMatches(password, user.password_hash)) {
        localUser = user;
        break;
      }
    }
    if (!localUser) return showStatus(status, "Invalid login credentials.", "error");

    const verificationCode = createVerificationCode();
    state.pendingVerification = { user: localUser, code: verificationCode, tone: "warn" };
    qs("#verifyForm")?.reset();
    openAuthView("verify", `Demo verification code: ${verificationCode}`);
  });

  qs("#resetForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#resetStatus");
    const email = normalize(qs("#resetEmail")?.value);
    const newPassword = qs("#resetPassword")?.value || "";
    const confirmPassword = qs("#resetPasswordConfirm")?.value || "";

    if (!email || !newPassword || !confirmPassword) {
      return showStatus(status, "Email and both password fields are required.", "error");
    }
    if (newPassword !== confirmPassword) {
      return showStatus(status, "Passwords do not match.", "error");
    }
    if (newPassword.length < 6) {
      return showStatus(status, "Password must be at least 6 characters.", "error");
    }

    showStatus(status, "Resetting password...", "warn");
    const newHash = await sha256(newPassword);

    const remoteUser = await findSupabaseUserByEmail(email);
    if (remoteUser?.id) {
      const { error } = await client.from("users").update({ password_hash: newHash }).eq("id", remoteUser.id);
      if (error) return showStatus(status, `Reset failed: ${error.message}`, "error");
      syncLocalUser({ ...remoteUser, password_hash: newHash });
    } else {
      const localUser = getLocalUserByEmail(email);
      if (!localUser) return showStatus(status, "Customer account not found.", "error");
      syncLocalUser({ ...localUser, password_hash: newHash });
    }

    qs("#resetForm")?.reset();
    qs("#loginEmail").value = email;
    showStatus(status, "Password reset successful. You can now login.", "ok");
    openAuthView("login", "Password reset successful. Please login.");
  });

  qs("#verifyForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#verifyStatus");
    const enteredCode = String(qs("#verifyCode")?.value || "").trim();
    const pending = state.pendingVerification;

    if (!pending?.user || !pending?.code) {
      return showStatus(status, "Verification session expired. Please login again.", "error");
    }
    if (enteredCode !== pending.code) {
      return showStatus(status, "Invalid verification code.", "error");
    }

    showStatus(status, "Verification successful. Logging you in...", "ok");
    await completeCustomerLogin(
      pending.user,
      pending.tone || "ok",
      pending.tone === "warn" ? "Logged in successfully (verified local fallback)." : "Logged in successfully."
    );
  });

  qs("#logoutBtn").addEventListener("click", () => {
    stopLiveOrderNotifications();
    localStorage.removeItem(STORE_KEYS.session);
    localStorage.setItem(STORE_KEYS.logoutAt, String(Date.now()));
    localStorage.setItem(STORE_KEYS.reauthRequired, "1");
    state.currentUser = null;
    state.activeProductId = null;
    state.lastDeliveryAddress = "";
    state.filters = { search: "", category: "", size: "", color: "", maxPrice: "" };
    state.browseCurrentPage = 1;
    state.cart = [];
    state.orders = [];
    state.deletedOrderIds = [];
    state.payments = [];
    state.receipts = [];
    state.addresses = [];
    state.deliveryConfirmations = {};
    state.reviews = [];
    state.wishlist = [];
    state.notifications = [];
    state.unreadNotificationCount = 0;
    state.selectedCartKeys = [];
    state.selectedOrderIds = [];
    state.cartSelectionInitialized = false;
    state.orderFilter = "all";
    state.preferences = {
      contact_method: "email",
      order_updates: true,
      marketing: false
    };
    state.liveOrderSnapshot = {};
    state.pendingVerification = null;
    qs("#loginForm")?.reset();
    qs("#registerForm")?.reset();
    qs("#resetForm")?.reset();
    qs("#verifyForm")?.reset();
    qs("#checkoutForm")?.reset();
    closeProductModal();
    closeAuthView();
    closeDetailModal("notificationModal");
    closeDetailModal("profileDetailsModal");
    switchTab("browse");
    ensureAuth();
    renderAll();
    showToast("Logged out successfully.", "warn");
    window.location.replace("index.html?login=1");
  });
}


function bindProductModal() {
  qs("#modalClose")?.addEventListener("click", closeProductModal);
  qs("#modalBackdrop")?.addEventListener("click", closeProductModal);
  qs("#modalWishlist")?.addEventListener("click", () => {
    toggleWishlist(state.activeProductId);
  });

  const addSelectedItemToCart = async () => {
    const status = qs("#modalStatus");
    const product = state.products.find((p) => p.id === state.activeProductId);
    if (!product) {
      showStatus(status, "Product not found.", "error");
      return false;
    }
    if (!state.currentUser) {
      showStatus(status, "Please login first to add item to cart.", "warn");
      promptLogin("Login or sign up first, then add to cart.");
      return false;
    }

    const qty = Math.max(1, Number(qs("#modalQty").value || 1));
    const size = qs("#modalSize").value;
    const color = qs("#modalColor").value;
    const selectedAddress = addressById(qs("#modalAddressSelect")?.value || "") || defaultCustomerAddress();
    const deliveryAddress = qs("#modalAddress").value.trim() || (selectedAddress ? formatCustomerAddress(selectedAddress) : "");
    const variant = resolveVariantForItem({
      productId: product.id,
      productName: product.product_name,
      size,
      color
    });

    if (!deliveryAddress) {
      showStatus(status, "Delivery address is required.", "error");
      return false;
    }

    const existing = state.cart.find((x) =>
      x.product_id === product.id &&
      String(x.product_variant_id || "") === String(variant?.id || "") &&
      x.size === size &&
      x.color === color &&
      x.delivery_address === deliveryAddress
    );

    const cartItem = {
      product_id: product.id,
      product_variant_id: variant?.id || null,
      product_name: product.product_name || "",
      unit_price: Number(product.price || 0),
      image_url: product.image_url || "",
      qty,
      size,
      color,
      delivery_address: deliveryAddress,
      address_id: selectedAddress?.id || "",
      delivery_notes: selectedAddress?.delivery_notes || ""
    };

    showStatus(status, "Reserving stock...", "warn");
    const reserved = await reserveCartItemStock(cartItem, qty);
    if (!reserved.ok) {
      showStatus(status, reserved.message || "Unable to reserve stock.", "error");
      showToast(reserved.message || "Unable to reserve stock.", "warn");
      return false;
    }

    if (existing) {
      existing.qty += qty;
      existing.stock_reserved = true;
      existing.reserved_qty = Number(existing.reserved_qty || 0) + qty;
    } else {
      state.cart.push({
        ...cartItem,
        stock_reserved: true,
        reserved_qty: qty
      });
    }
    state.selectedCartKeys = state.cart.map((item, index) => cartItemKey(item, index));
    state.cartSelectionInitialized = true;

    state.lastDeliveryAddress = deliveryAddress;
    persistCustomerData();
    addNotification(`Added ${product.product_name} (${size}, ${color}) to cart.`);
    renderCart();
    renderBrowse();
    showStatus(status, "Added to cart.", "ok");
    showToast("Item added to cart.", "ok");
    return true;
  };

  qs("#modalAddCart")?.addEventListener("click", async () => {
    const added = await addSelectedItemToCart();
    if (added) closeProductModal();
  });

  qs("#modalPurchaseNow")?.addEventListener("click", async () => {
    const added = await addSelectedItemToCart();
    if (!added) return;

    switchTab("cart");
    closeProductModal();
  });
}
function bindCustomerActions() {
  qs("#toggleCheckoutBtn")?.addEventListener("click", () => {
    const checkoutForm = qs("#checkoutForm");
    if (!checkoutForm) return;
    if (!selectedCartRows().length) {
      showStatus(qs("#checkoutStatus"), "Select at least one cart item to checkout.", "warn");
      return;
    }
    checkoutForm.classList.toggle("hidden");
    renderCart();
  });

  qs("#closeCheckoutBtn")?.addEventListener("click", () => {
    qs("#checkoutForm")?.classList.add("hidden");
    renderCart();
  });

  qs("#shipAddressSelect")?.addEventListener("change", (e) => {
    const address = addressById(e.target.value);
    if (!address) return;
    qs("#shipAddress").value = formatCustomerAddress(address);
    qs("#shipDeliveryNotes").value = address.delivery_notes || "";
    state.lastDeliveryAddress = formatCustomerAddress(address);
  });

  qs("#modalAddressSelect")?.addEventListener("change", (e) => {
    const address = addressById(e.target.value);
    if (!address) return;
    qs("#modalAddress").value = formatCustomerAddress(address);
    state.lastDeliveryAddress = formatCustomerAddress(address);
  });

  qs("#clearAddressFormBtn")?.addEventListener("click", () => fillAddressForm());

  qs("#saveAddressBtn")?.addEventListener("click", async () => {
    const status = qs("#profileStatus");
    if (!state.currentUser) return;

    const payload = readAddressForm();
    const validation = validateAddressPayload(payload);
    if (validation) {
      showStatus(status, validation, "error");
      return;
    }

    if (!state.addresses.length) payload.is_default = true;
    if (payload.is_default) {
      state.addresses = state.addresses.map((address) => ({ ...address, is_default: false }));
    }

    let finalId = payload.id || "";
    let remoteOk = false;
    let remoteMessage = "";
    try {
      const result = await persistAddressRemote(payload);
      if (!result?.error) {
        finalId = result?.data?.id || payload.id || createOrderId();
        remoteOk = true;
      } else {
        remoteMessage = result.error.message || "Supabase rejected the address save.";
      }
    } catch (error) {
      remoteMessage = error?.message || "Supabase address save failed.";
      remoteOk = false;
    }
    if (!finalId) finalId = createOrderId();

    const row = {
      ...payload,
      id: finalId,
      created_at: addressById(payload.id)?.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    const index = state.addresses.findIndex((address) => String(address.id || "") === String(payload.id || finalId));
    if (index >= 0) state.addresses[index] = row;
    else state.addresses.unshift(row);
    if (!state.addresses.some((address) => address.is_default)) state.addresses[0].is_default = true;

    persistAddressesLocal();
    syncDefaultAddressToUser();
    persistCustomerData();
    fillAddressForm();
    renderProfile();
    renderCart();
    showStatus(status, remoteOk ? "Address saved to Supabase." : `Address saved locally only: ${remoteMessage}`, remoteOk ? "ok" : "warn");
  });

  qs("#profilePhoto")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.currentUser) return;
    try {
      const photo = await readFileAsDataUrl(file);
      const updated = { ...state.currentUser, profile_photo: photo };
      syncLocalUser(updated);
      state.currentUser = updated;
      persistCustomerData();
      renderProfile();
      showToast("Profile photo updated.", "ok");
    } catch {
      showToast("Unable to attach that photo.", "error");
    }
  });

  qs("#checkoutForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#checkoutStatus");
    const rows = selectedCartRows();
    if (!state.cart.length) return showStatus(status, "Cart is empty.", "error");
    if (!rows.length) return showStatus(status, "Select at least one cart item to checkout.", "error");
    if (!state.currentUser?.id || !isUuid(state.currentUser.id)) {
      promptLogin("Please login to place your order.");
      return showStatus(status, "Login with your Supabase customer account first.", "error");
    }

    const amounts = computeCartAmounts(rows);
    const orderId = createOrderId();
    const paymentMethod = qs("#paymentMethod").value;
    const qtyByProduct = rows.reduce((acc, row) => {
      const reservedQty = row.stock_reserved ? Math.max(0, Number(row.reserved_qty || 0)) : 0;
      const unreservedQty = Math.max(0, Number(row.qty || 1) - reservedQty);
      if (!unreservedQty) return acc;
      const key = String(row.product_id || "");
      if (!key) return acc;
      acc[key] = Number(acc[key] || 0) + unreservedQty;
      return acc;
    }, {});
    const productIds = Object.keys(qtyByProduct);

    if (productIds.length) {
      showStatus(status, "Checking item availability...", "warn");
      const { data: stockRows, error: stockReadError } = await client
        .from("products")
        .select("id, product_name, stock")
        .in("id", productIds);

      if (stockReadError) {
        return showStatus(status, `Unable to verify stock: ${stockReadError.message}`, "error");
      }

      const stockMap = new Map((stockRows || []).map((item) => [String(item.id), item]));
      const missingProducts = productIds.filter((id) => !stockMap.has(id));
      if (missingProducts.length) {
        return showStatus(status, "Some cart items no longer exist. Please refresh your cart.", "error");
      }

      const insufficient = productIds
        .map((id) => {
          const row = stockMap.get(id);
          const remaining = Number(row?.stock || 0);
          const requested = Number(qtyByProduct[id] || 0);
          return requested > remaining ? `${row?.product_name || id} (left ${remaining}, requested ${requested})` : "";
        })
        .filter(Boolean);

      if (insufficient.length) {
        return showStatus(status, `Insufficient stock: ${insufficient.join("; ")}`, "error");
      }
    }

    const reservedDuringCheckout = [];
    for (const row of rows) {
      const reservedQty = row.stock_reserved ? Math.max(0, Number(row.reserved_qty || 0)) : 0;
      const reserveQty = Math.max(0, Number(row.qty || 1) - reservedQty);
      if (!reserveQty) continue;
      showStatus(status, `Reserving ${row.name || "item"} stock...`, "warn");
      const reserved = await reserveCartItemStock(row, reserveQty);
      if (!reserved.ok) {
        for (const reservedRow of reservedDuringCheckout) {
          await restoreCartItemStock(reservedRow, Number(reservedRow._reserved_now || reservedRow.qty || 1));
        }
        return showStatus(status, reserved.message || "Unable to reserve stock for checkout.", "error");
      }
      reservedDuringCheckout.push({ ...row, _reserved_now: reserveQty });
      const cartItem = state.cart[row.index];
      if (cartItem) {
        cartItem.stock_reserved = true;
        cartItem.reserved_qty = reservedQty + reserveQty;
      }
    }
    if (reservedDuringCheckout.length) persistCustomerData();

    const selectedAddress = addressById(qs("#shipAddressSelect")?.value || "") || defaultCustomerAddress();
    const shipAddress = qs("#shipAddress").value.trim() || (selectedAddress ? formatCustomerAddress(selectedAddress) : "") || state.lastDeliveryAddress || state.currentUser.address || "";
    const deliveryNotes = qs("#shipDeliveryNotes")?.value.trim() || selectedAddress?.delivery_notes || "";
    showStatus(status, "Placing order in Supabase...", "warn");

    const orderItemsPayload = rows.map((r) => ({
      product_id: r.product_id,
      product_variant_id: r.product_variant_id || null,
      product: r.name,
      qty: Number(r.qty || 1),
      size: r.size || "-",
      color: r.color || "-",
      delivery_address: r.delivery_address || shipAddress,
      price: Number(r.price || 0),
      subtotal: Number(r.subtotal || 0)
    }));

    const stockDeductedAt = new Date().toISOString();
    const orderPayload = {
      id: orderId,
      user_id: state.currentUser.id,
      total_amount: amounts.grandTotal,
      status: "pending",
      address: shipAddress,
      address_id: selectedAddress?.id || null,
      delivery_full_name: selectedAddress?.full_name || state.currentUser.full_name || "",
      delivery_contact_number: selectedAddress?.contact_number || state.currentUser.phone || "",
      delivery_landmark: selectedAddress?.landmark || "",
      delivery_notes: deliveryNotes,
      order_items: orderItemsPayload,
      stock_deducted_at: stockDeductedAt
    };
    let orderInsert = await client.from("orders").insert(orderPayload);
    if (orderInsert.error && ["order_items", "stock_deducted_at", "address_id", "delivery_full_name", "delivery_contact_number", "delivery_landmark", "delivery_notes"].some((column) => isColumnMissing(orderInsert.error, column))) {
      const fallbackOrderPayload = { ...orderPayload };
      const optionalOrderColumns = ["order_items", "stock_deducted_at", "address_id", "delivery_full_name", "delivery_contact_number", "delivery_landmark", "delivery_notes"];
      for (const column of optionalOrderColumns) {
        if (!orderInsert.error) break;
        if (!isColumnMissing(orderInsert.error, column)) continue;
        delete fallbackOrderPayload[column];
        orderInsert = await client.from("orders").insert(fallbackOrderPayload);
      }
    }
    if (orderInsert.error) {
      return showStatus(status, `Supabase order save failed: ${orderInsert.error.message}`, "error");
    }
    markLocalOrderStockDeducted(orderId, stockDeductedAt);

    // Build and insert relational order_items (required for stock deduction)
    let variantContext;
    try {
      variantContext = await fetchAllProductVariantContext();
    } catch (variantLookupError) {
      await client.from("orders").delete().eq("id", orderId);
      return showStatus(status, `Order variants lookup failed: ${variantLookupError.message}`, "error");
    }

    const availableVariants = variantContext.variants;
    const productNameById = variantContext.productNameById;

    const buildOrderItemRows = (variantSource, productNameMap) => {
      const previous = state.productVariants;
      state.productVariants = variantSource;
      const builtRows = [];
      const resolvedVariantIds = [];

      rows.forEach((r, index) => {
        const productId = String(r.product_id || "");
        const size = String(r.size || "-");
        const color = String(r.color || "-");
        const variant = resolveVariantForItem({
          productId,
          productName: r.name,
          size,
          color,
          variantId: r.product_variant_id,
          productNameById: productNameMap
        });
        resolvedVariantIds[index] = variant?.id || null;
        if (!variant?.id) {
          return;
        }
        builtRows.push({
          order_id: orderId,
          product_variant_id: variant.id,
          quantity: Math.max(1, Number(r.qty || 1)),
          price: Number(r.price || 0)
        });
      });

      state.productVariants = previous.length ? previous : variantSource;
      return { builtRows, resolvedVariantIds };
    };

    let { builtRows: orderItemRows, resolvedVariantIds } = buildOrderItemRows(availableVariants, productNameById);

    if (orderItemRows.length) {
      const orderItemsInsert = await client.from("order_items").insert(orderItemRows);
      if (orderItemsInsert.error) {
        showStatus(status, `Order placed, but variant rows were skipped: ${orderItemsInsert.error.message}`, "warn");
      }
    }

    const paymentPayload = {
      order_id: orderId,
      amount: amounts.grandTotal,
      payment_method: paymentMethod,
      payment_status: "pending"
    };
    const paymentInsert = await client.from("payments").insert(paymentPayload);
    if (paymentInsert.error) {
      return showStatus(status, `Order saved, but payment save failed: ${paymentInsert.error.message}`, "warn");
    }

    state.orders.unshift({
      ...orderPayload,
      driver_name: paymentMethod === "cod" ? "To be assigned" : "-",
      order_items: orderItemsPayload,
      shipping_fee: amounts.shippingFee,
      created_at: new Date().toISOString()
    });

    state.payments.unshift({
      id: uid("pay"),
      ...paymentPayload,
      proof_name: "",
      created_at: new Date().toISOString()
    });

    state.receipts.unshift({
      order_id: orderId,
      created_at: new Date().toISOString(),
      customer_name: state.currentUser.full_name || "",
      address: shipAddress,
      address_id: selectedAddress?.id || "",
      delivery_full_name: selectedAddress?.full_name || state.currentUser.full_name || "",
      delivery_contact_number: selectedAddress?.contact_number || state.currentUser.phone || "",
      delivery_landmark: selectedAddress?.landmark || "",
      delivery_notes: deliveryNotes,
      payment_method: paymentMethod,
      items: rows.map((r) => ({ product_id: r.product_id, product: r.name, image_url: r.image_url || "", qty: r.qty, size: r.size || "-", color: r.color || "-", price: r.price, subtotal: r.subtotal })),
      subtotal: amounts.subtotal,
      shipping_fee: amounts.shippingFee,
      total_amount: amounts.grandTotal
    });

    const orderItemMap = getStorage(STORE_KEYS.orderItemsByOrder, {});
    orderItemMap[String(orderId)] = rows.map((r, index) => ({
      product_id: r.product_id,
      product_variant_id: resolvedVariantIds[index] || null,
      product: r.name,
      image_url: r.image_url || "",
      qty: Number(r.qty || 1),
      size: r.size || "-",
      color: r.color || "-",
      price: Number(r.price || 0),
      subtotal: Number(r.subtotal || 0)
    }));
    setStorage(STORE_KEYS.orderItemsByOrder, orderItemMap);

    const selectedKeys = new Set(rows.map((row) => row.cart_key));
    state.cart = state.cart.filter((item, index) => !selectedKeys.has(cartItemKey(item, index)));
    state.selectedCartKeys = state.cart.map((item, index) => cartItemKey(item, index));
    state.cartSelectionInitialized = true;
    persistCustomerData();
    addNotification(`Order ${orderId} placed successfully.`);
    rememberLiveOrderSnapshot();
    qs("#checkoutForm")?.classList.add("hidden");
    renderCart();
    renderOrders();
    renderLatestReceipt(true);
    showStatus(status, `Order placed: ${orderId}`, "ok");
  });

  qs("#profileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#profileStatus");

    const updated = {
      ...state.currentUser,
      full_name: qs("#profileName").value.trim(),
      email: normalize(qs("#profileEmail").value),
      phone: qs("#profilePhone").value.trim(),
      address: qs("#profileAddress").value.trim(),
      addresses: [qs("#profileAddress").value.trim(), qs("#profileAddressExtra").value.trim()].filter(Boolean)
    };
    state.preferences = {
      contact_method: qs("#profileContactMethod").value,
      order_updates: qs("#profileOrderUpdates").checked,
      marketing: qs("#profileMarketing").checked
    };

    const { error } = await client
      .from("users")
      .update({
        full_name: updated.full_name,
        email: updated.email,
        phone: updated.phone,
        address: updated.address
      })
      .eq("id", state.currentUser.id);

    if (error) {
      showStatus(status, `Supabase update failed: ${error.message}`, "error");
      return;
    }

    syncLocalUser(updated);
    state.currentUser = updated;
    setStorage(STORE_KEYS.session, { email: updated.email, loginAt: Date.now() });
    persistCustomerData();
    renderProfile();
    showStatus(status, "Settings updated.", "ok");
  });

  qs("#passwordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#passwordStatus");
    const oldHash = await sha256(qs("#oldPassword").value);

    const remote = await findSupabaseUserByEmail(state.currentUser.email);
    if (!remote || String(remote.password_hash || "") !== oldHash) {
      showStatus(status, "Current password is incorrect.", "error");
      return;
    }

    const newHash = await sha256(qs("#newPassword").value);
    const { error } = await client.from("users").update({ password_hash: newHash }).eq("id", remote.id);
    if (error) {
      showStatus(status, `Password update failed: ${error.message}`, "error");
      return;
    }

    const updated = { ...state.currentUser, password_hash: newHash };
    syncLocalUser(updated);
    state.currentUser = updated;
    showStatus(status, "Password updated.", "ok");
    qs("#passwordForm").reset();
  });

  qs("#reviewForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const productId = String(qs("#reviewProduct")?.value || "");
    if (!productId || !hasCompletedPurchasedProduct(productId)) {
      showToast("Only delivered products can be reviewed.", "warn");
      return;
    }

    const payload = {
      id: uid("review"),
      product_id: productId,
      customer_name: state.currentUser?.full_name || "Customer",
      rating: Number(qs("#reviewRating").value),
      review: qs("#reviewText").value.trim(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    state.reviews.unshift(payload);

    persistCustomerData();
    addNotification("Thank you for your review.");
    qs("#reviewForm")?.reset();
    renderReviews();
    renderBrowse();
    renderProfileDetails();
    showToast("Review submitted.", "ok");
  });
}

function renderAll() {
  renderBrowse();
  renderCart();
  renderOrders();
  renderLatestReceipt();
  renderSupport();
  renderProfile();
  renderWishlist();
  renderReviews();
  renderNotifications();
  renderProfileChrome();
  renderNotificationBadge();
  if (state.receiptModalState.kind === "live_order" && state.receiptModalState.orderId) {
    openOrderDetails(state.receiptModalState.orderId, { liveMode: true });
  }
}

async function restoreSession() {
  if (localStorage.getItem(STORE_KEYS.reauthRequired) === "1") {
    localStorage.removeItem(STORE_KEYS.session);
    return;
  }

  const session = getStorage(STORE_KEYS.session, null);
  if (!session?.email) return;
  const logoutAt = Number(localStorage.getItem(STORE_KEYS.logoutAt) || 0);
  const loginAt = Number(session?.loginAt || 0);
  if (logoutAt && (!loginAt || loginAt <= logoutAt)) {
    localStorage.removeItem(STORE_KEYS.session);
    return;
  }

  const remote = await findSupabaseUserByEmail(session.email);
  if (remote) {
    const hydrated = {
      id: remote.id,
      full_name: remote.full_name || "Customer",
      email: normalize(remote.email),
      phone: remote.phone || "",
      address: remote.address || "",
      addresses: [remote.address || ""].filter(Boolean),
      role: remote.role || "customer",
      password_hash: remote.password_hash || ""
    };
    syncLocalUser(hydrated);
    state.currentUser = hydrateUserWithLocalProfile(hydrated);
    return;
  }

  const users = getStorage(STORE_KEYS.users, []);
  const found = users.find((u) => normalize(u.email) === normalize(session.email));
  if (found) state.currentUser = hydrateUserWithLocalProfile(found);
}

async function init() {
  const authIntent = consumeAuthIntent();
  if (authIntent) {
    localStorage.removeItem(STORE_KEYS.session);
    state.currentUser = null;
  }

  await loadProducts();
  await loadCheckoutSettings();
  bindTabs();
  bindTopAuthButtons();
  bindDetailPanels();
  bindAuth();
  bindCustomerActions();
  bindProductModal();
  bindReceiptModal();
  bindFilters();
  if (authIntent === "login") {
    window.location.replace("index.html?login=1");
    return;
  }
  if (!authIntent) await restoreSession();
  if (!authIntent && !state.currentUser) {
    window.location.replace("index.html?login=1");
    return;
  }
  ensureAuth();
  if (authIntent) {
    openAuthView(
      authIntent,
      authIntent === "signup"
        ? "Create an account to continue."
        : authIntent === "reset"
          ? "Reset your customer password here."
          : authIntent === "verify"
            ? "Enter your verification code to finish logging in."
          : "Please login to continue."
    );
  }
  if (state.currentUser) {
    loadCustomerData();
    await loadRemoteCustomerAddresses();
    await loadRemoteOrdersAndPayments();
    startLiveOrderNotifications();
  }
  renderAll();
}

window.addEventListener("pageshow", async (event) => {
  if (!event.persisted || !state.currentUser) return;
  loadCustomerData();
  await loadRemoteCustomerAddresses();
  await loadRemoteOrdersAndPayments();
  startLiveOrderNotifications();
  renderAll();
});

window.addEventListener("storage", async (event) => {
  if (!state.currentUser) return;
  if (![STORE_KEYS.liveLocations, STORE_KEYS.staffShipments, STORE_KEYS.support].includes(event.key)) return;
  state.liveLocations = getStorage(STORE_KEYS.liveLocations, {});
  if (event.key === STORE_KEYS.staffShipments) {
    hydrateDeliveryProofsFromStaffShipments();
  }
  if (event.key === STORE_KEYS.support) {
    loadCustomerData();
  }
  renderAll();
});

init();





















