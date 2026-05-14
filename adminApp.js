import { getCurrentAdmin, loginAdmin, logoutAdmin } from "./auth.js";
import {
  addActivityLog,
  assignDriver,
  fetchDashboardData,
  listActivityLogs,
  listCategories,
  listDeliveries,
  listDrivers,
  listOrders,
  listPayments,
  listProducts,
  listSettings,
  listUsers,
  removeProduct,
  removeCategory,
  removeUser,
  saveCategory,
  saveUser,
  saveProduct,
  upsertSetting,
  uploadProductImage
} from "./services.js";
import { escapeHtml, formatCurrency, formatDate, qs, qsa, showStatus } from "./utils.js";

const STORE_KEYS = {
  shipments: "shopmate_staff_shipments",
  customerOrders: "shopmate_customer_orders",
  damagedItems: "shopmate_damaged_items",
  logUnread: "shopmate_admin_log_unread",
  tabSeenCounts: "shopmate_admin_tab_seen_counts"
};

const LOW_STOCK_THRESHOLD = 30;

const state = {
  admin: null,
  dashboard: null,
  editProductId: null,
  editCategoryId: null,
  editUserId: null,
  products: [],
  categories: [],
  users: [],
  shipments: {},
  damagedItems: [],
  selectedDamagedItemId: null,
  productSearchTerm: "",
  userRoleFilter: "all",
  seededUsers: [
    {
      id: "32ddd252-b046-44c5-b70d-32b95ff2db30",
      full_name: "John Admin",
      email: "admin@shop.com",
      phone: "09123456789",
      role: "admin",
      created_at: "2026-03-30 13:17:08.894531"
    },
    {
      id: "b4398175-6a7a-4553-9c70-fde4af24d25e",
      full_name: "Maria Customer",
      email: "maria@gmail.com",
      phone: "09987654321",
      role: "customer",
      created_at: "2026-03-30 13:17:08.894531"
    },
    {
      id: "d42215c8-e997-4254-8a90-aab03bed4b2c",
      full_name: "Pedro Driver",
      email: "pedro@gmail.com",
      phone: "09112223333",
      role: "driver",
      created_at: "2026-03-30 13:17:08.894531"
    }
  ],
  orders: [],
  seededOrders: [
    {
      id: "d036eae5-be17-4dbb-8a27-21e33b7f7c24",
      user_id: "b4398175-6a7a-4553-9c70-fde4af24d25e",
      total_amount: "598.00",
      status: "pending",
      address: "Manila",
      created_at: "2026-03-30 13:17:08.894531"
    }
  ],
  deliveries: [],
  drivers: [],
  payments: [],
  tableControls: {
    categories: { search: "", sort: "name-asc" },
    users: { search: "", sort: "name-asc" },
    orders: { search: "", sort: "date-desc" },
    delivery: { search: "", sort: "date-desc" },
    payments: { search: "", sort: "date-desc" },
    inventory: { search: "", sort: "stock-asc" },
    logs: { search: "", sort: "time-desc" }
  },
  seededPayments: [
    {
      id: "pay-d036eae5",
      order_id: "d036eae5-be17-4dbb-8a27-21e33b7f7c24",
      amount: "598.00",
      payment_method: "cash",
      payment_status: "pending",
      created_at: "2026-03-30 13:17:08.894531"
    }
  ],
  logs: [],
  unreadLogCount: 0,
  knownLogIds: [],
  seededLogs: [
    {
      id: "log-001",
      user_id: "32ddd252-b046-44c5-b70d-32b95ff2db30",
      action: "Admin login",
      created_at: "2026-03-30 13:17:08.894531"
    },
    {
      id: "log-002",
      user_id: "b4398175-6a7a-4553-9c70-fde4af24d25e",
      action: "Placed order d036eae5-be17-4dbb-8a27-21e33b7f7c24",
      created_at: "2026-03-30 13:17:08.894531"
    }
  ],
  settings: [],
  chart: null,
  reportPeriod: "daily",
  activeTab: "dashboard",
  refreshTimer: null,
  tabSeenCounts: {}
};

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

function uid(prefix = "id") {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function saveDamagedItems() {
  setStorage(STORE_KEYS.damagedItems, state.damagedItems);
}

function productNameById(productId) {
  const product = state.products.find((row) => String(row.id) === String(productId));
  return product?.product_name || "";
}

function orderStatusLabel(status) {
  const value = String(status || "pending").trim().toLowerCase();
  if (value === "returned_damaged") return "Returned Damaged";
  return value ? value.replaceAll("_", " ") : "pending";
}

function formatRelativeTime(value) {
  const ts = new Date(value || "").getTime();
  if (!Number.isFinite(ts) || ts <= 0) return "Waiting for update";

  const diffMs = Date.now() - ts;
  const diffMinutes = Math.max(0, Math.round(diffMs / 60000));
  if (diffMinutes < 1) return "Updated just now";
  if (diffMinutes === 1) return "Updated 1 minute ago";
  if (diffMinutes < 60) return `Updated ${diffMinutes} minutes ago`;

  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours === 1) return "Updated 1 hour ago";
  if (diffHours < 24) return `Updated ${diffHours} hours ago`;

  const diffDays = Math.round(diffHours / 24);
  if (diffDays === 1) return "Updated 1 day ago";
  return `Updated ${diffDays} days ago`;
}

function deliveryStatusTone(status) {
  const value = String(status || "pending").trim().toLowerCase();
  if (value === "delivered") return "done";
  if (value === "cancelled") return "stopped";
  if (value === "out_for_delivery") return "moving";
  if (value === "accepted") return "ready";
  return "queued";
}

async function addDamagedItemRecord(payload, actor = "admin") {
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
  await addActivityLog(`Recorded damaged item ${row.product_name} x${qty}.`, state.admin?.email || "admin");
  return row;
}

function fallbackOrdersFromCustomerStore() {
  const map = getStorage(STORE_KEYS.customerOrders, {});
  const rows = Object.values(map)
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter(Boolean)
    .map((o) => ({
      id: String(o.id || ""),
      user_id: o.user_id || null,
      total_amount: Number(o.total_amount || 0),
      status: String(o.status || "pending").trim().toLowerCase(),
      address: String(o.address || "").trim() || null,
      created_at: o.created_at || new Date().toISOString()
    }))
    .filter((o) => o.id);

  const seen = new Set();
  return rows.filter((o) => {
    if (seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
}

function syncDashboardTotalsFromState() {
  const orders = Array.isArray(state.orders) ? state.orders : [];
  const products = Array.isArray(state.products) ? state.products : [];
  const nonCancelled = orders.filter((o) => String(o.status || "").trim().toLowerCase() !== "cancelled");
  const totalSales = nonCancelled.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);

  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const todaySales = nonCancelled
    .filter((o) => new Date(o.created_at || 0) >= start)
    .reduce((sum, o) => sum + Number(o.total_amount || 0), 0);

  const lowStock = products.filter((p) => Number(p.stock || 0) <= LOW_STOCK_THRESHOLD).length;

  state.dashboard = state.dashboard || { totals: {}, recentOrders: [] };
  state.dashboard.totals = {
    ...(state.dashboard.totals || {}),
    products: products.length,
    orders: orders.length,
    lowStock,
    totalSales,
    todaySales
  };
  state.dashboard.recentOrders = [...orders]
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
    .slice(0, 10);
}


function syncOrderStatusesFromShipments() {
  const deliveredOrderIds = new Set(
    Object.entries(state.shipments || {})
      .filter(([, shipment]) => String(shipment?.delivery_status || "").trim().toLowerCase() === "delivered")
      .map(([orderId]) => String(orderId || ""))
      .filter(Boolean)
  );

  state.orders.forEach((order) => {
    if (deliveredOrderIds.has(String(order.id || ""))) {
      order.status = "delivered";
    }
  });
}

function adminButtonKey(tab, userRole = "") {
  return `${String(tab || "").trim()}::${String(userRole || "all").trim() || "all"}`;
}

function adminUsersByRoleCount(role = "all") {
  if (role === "all") return state.users.length;
  const normalizedRole = role === "rider" ? "driver" : role;
  return state.users.filter((user) => {
    const currentRole = String(user?.role || "").trim().toLowerCase();
    if (role === "staff") return currentRole === "staff" || currentRole === "admin";
    return currentRole === normalizedRole;
  }).length;
}

function adminDeliveryCount() {
  const shipmentIds = new Set(Object.keys(state.shipments || {}).filter(Boolean));
  const deliveryIds = new Set((state.deliveries || []).map((delivery) => String(delivery?.order_id || "")).filter(Boolean));
  return new Set([...shipmentIds, ...deliveryIds]).size;
}

function adminRawTabCount(tab, userRole = "") {
  if (tab === "dashboard") return state.orders.length;
  if (tab === "products") return state.products.length;
  if (tab === "categories") return state.categories.length;
  if (tab === "users") return adminUsersByRoleCount(userRole || state.userRoleFilter || "all");
  if (tab === "orders") return state.orders.length;
  if (tab === "delivery") return adminDeliveryCount();
  if (tab === "payments") return state.payments.length;
  if (tab === "reports") return state.orders.length;
  if (tab === "inventory") return state.products.filter((product) => Number(product?.stock || 0) <= LOW_STOCK_THRESHOLD).length;
  if (tab === "damaged") return state.damagedItems.length;
  if (tab === "logs") return state.logs.length;
  if (tab === "settings") return state.settings.length;
  return 0;
}

function adminTabBadgeCount(tab, userRole = "") {
  const raw = adminRawTabCount(tab, userRole);
  const seen = Number(state.tabSeenCounts?.[adminButtonKey(tab, userRole)] || 0);
  return Math.max(0, raw - seen);
}

function markAdminTabAsViewed(tab, userRole = "") {
  if (!tab) return;
  state.tabSeenCounts = {
    ...(state.tabSeenCounts || {}),
    [adminButtonKey(tab, userRole)]: adminRawTabCount(tab, userRole)
  };
  setStorage(STORE_KEYS.tabSeenCounts, state.tabSeenCounts);
}

function setTab(tab, userRole = "") {
  state.activeTab = tab;
  qsa(".tab-btn").forEach((btn) => {
    const role = btn.dataset.userRole;
    const matchesTab = btn.dataset.tab === tab;
    const matchesRole = tab !== "users" || !role || role === state.userRoleFilter;
    btn.classList.toggle("active", matchesTab && matchesRole);
  });
  qsa(".tab-section").forEach((section) => section.classList.toggle("active", section.id === tab));
  qs("#tabTitle").textContent = tab === "damaged" ? "Return Policy" : tab.charAt(0).toUpperCase() + tab.slice(1);
  markAdminTabAsViewed(tab, userRole);
  updateAdminTabCounts();
}

function updateAdminTabCounts() {
  qsa("#sideNav .tab-btn").forEach((btn) => {
    const tab = btn.dataset.tab || "";
    const userRole = btn.dataset.userRole || "";
    const count = adminTabBadgeCount(tab, userRole);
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

function makeRows(items, render, colspan, emptyText) {
  if (!items.length) return `<tr><td colspan="${colspan}">${emptyText}</td></tr>`;
  return items.map(render).join("");
}

function getUserRoleKind(role) {
  const value = String(role || "").trim().toLowerCase();
  if (value === "driver" || value === "rider") return "rider";
  if (value === "admin" || value === "staff") return "staff";
  return "customer";
}

function getUserRoleLabel(role) {
  const kind = getUserRoleKind(role);
  return kind === "rider" ? "Rider" : kind === "staff" ? "Staff" : "Customer";
}

function roleIconSvg(kind) {
  const icons = {
    customer: '<svg viewBox="0 0 24 24"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
    staff: '<svg viewBox="0 0 24 24"><path d="M8 7h8"/><path d="M9 4h6l1 3H8z"/><path d="M6 7h12v13H6z"/><path d="M9 12h6M9 16h4"/></svg>',
    rider: '<svg viewBox="0 0 24 24"><path d="M5 17a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 17a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M8 14h5l2-5h3"/><path d="M10 9h3l2 5"/></svg>',
    all: '<svg viewBox="0 0 24 24"><path d="M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M3 20a5 5 0 0 1 10 0M13 20a4 4 0 0 1 8 0"/></svg>'
  };
  return icons[kind] || icons.customer;
}

function renderRoleBadge(role) {
  const kind = getUserRoleKind(role);
  return `<span class="role-badge role-badge-${kind}"><span class="role-icon" aria-hidden="true">${roleIconSvg(kind)}</span>${getUserRoleLabel(role)}</span>`;
}

function renderRoleFilterButton(kind, label, count) {
  const active = state.userRoleFilter === kind ? " active" : "";
  return `<button class="role-filter${active}" type="button" data-role-filter="${kind}"><span class="role-icon" aria-hidden="true">${roleIconSvg(kind)}</span><span>${label}</span><strong>${count}</strong></button>`;
}

function metricIconSvg(kind) {
  const icons = {
    products: '<svg viewBox="0 0 24 24"><path d="M9 4h6l2 3 3 1-2 5-2-1v7H8v-7l-2 1-2-5 3-1z"/></svg>',
    orders: '<svg viewBox="0 0 24 24"><path d="M7 4h10v16l-2-1-2 1-2-1-2 1-2-1z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
    today: '<svg viewBox="0 0 24 24"><path d="M4 5h16v15H4z"/><path d="M8 3v4M16 3v4M4 10h16"/><path d="M9 15h6"/></svg>',
    sales: '<svg viewBox="0 0 24 24"><path d="M5 19V5"/><path d="M9 19v-6M13 19v-9M17 19V8M4 19h17"/></svg>',
    stock: '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3z"/><path d="M12 9v5M12 17h.01"/></svg>'
  };
  return icons[kind] || icons.products;
}

function renderMetricCard(kind, label, value, targetTab) {
  const actionAttrs = targetTab
    ? ` role="button" tabindex="0" data-metric-target="${targetTab}" aria-label="Open ${label}"`
    : "";
  return `
    <article class="card metric metric-${kind}"${actionAttrs}>
      <span class="metric-icon" aria-hidden="true">${metricIconSvg(kind)}</span>
      <div class="metric-copy">
        <h3>${label}</h3>
        <p>${value}</p>
      </div>
    </article>
  `;
}

function bindDashboardMetrics() {
  qsa("#dashboard [data-metric-target]").forEach((card) => {
    const openTarget = () => {
      const target = card.dataset.metricTarget;
      if (!target) return;
      if (target === "inventory") {
        setTableControl("inventory", { sort: "stock-asc" });
        renderInventory();
      }
      setTab(target);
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

function splitProductDescription(description) {
  const text = String(description || "");
  const parts = text.split(" | ").map((x) => x.trim()).filter(Boolean);
  const details = { description: text, size: "S", color: "" };
  const core = [];

  for (const part of parts) {
    if (part.toLowerCase().startsWith("size:")) {
      details.size = part.slice(5).trim() || "S";
      continue;
    }
    if (part.toLowerCase().startsWith("color:")) {
      details.color = part.slice(6).trim();
      continue;
    }
    core.push(part);
  }

  details.description = core.join(" | ");
  return details;
}

function getTableControl(tab, fallback = {}) {
  const current = state.tableControls[tab] || {};
  return {
    search: current.search || "",
    sort: current.sort || fallback.sort || "",
    ...fallback,
    ...current
  };
}

function setTableControl(tab, patch) {
  state.tableControls[tab] = {
    ...(state.tableControls[tab] || {}),
    ...patch
  };
}

function matchesSearch(value, search) {
  const needle = String(search || "").trim().toLowerCase();
  if (!needle) return true;
  return String(value || "").toLowerCase().includes(needle);
}

function createTableToolbar(tab, config = {}) {
  const control = getTableControl(tab, { sort: config.defaultSort || "" });
  const sortOptions = config.sortOptions || [];
  return `
    <div class="table-toolbar">
      <div class="field search-field">
        <label>Search</label>
        <input data-table-search="${tab}" placeholder="${escapeHtml(config.searchPlaceholder || "Search...")}" value="${escapeHtml(control.search || "")}">
      </div>
      ${sortOptions.length ? `
        <div class="field sort-field">
          <label>Sort</label>
          <select data-table-sort="${tab}">
            ${sortOptions.map((option) => `<option value="${escapeHtml(option.value)}" ${option.value === control.sort ? "selected" : ""}>${escapeHtml(option.label)}</option>`).join("")}
          </select>
        </div>
      ` : ""}
    </div>
  `;
}

function bindTableToolbar(tab, rerender) {
  const searchInput = qs(`[data-table-search="${tab}"]`);
  const sortSelect = qs(`[data-table-sort="${tab}"]`);

  searchInput?.addEventListener("input", () => {
    setTableControl(tab, { search: searchInput.value });
    rerender();
  });

  sortSelect?.addEventListener("change", () => {
    setTableControl(tab, { sort: sortSelect.value });
    rerender();
  });
}

function topSellingItems(limit = 5) {
  const sold = new Map();
  const validOrders = (state.orders || []).filter((order) => String(order.status || "").trim().toLowerCase() !== "cancelled");

  validOrders.forEach((order) => {
    const items = Array.isArray(order.order_items) ? order.order_items : [];
    items.forEach((item) => {
      const productId = String(item?.product_id || "").trim();
      const fallbackName = item?.product || item?.product_name || productNameById(productId) || "Unnamed item";
      const key = productId || String(fallbackName).trim().toLowerCase();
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

function renderDashboard() {
  const products = state.products || [];
  const orders = [...(state.orders || [])].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  const lowStock = products.filter((item) => Number(item.stock || 0) <= LOW_STOCK_THRESHOLD).length;
  const totalSales = orders.reduce((sum, item) => sum + Number(item.total_amount || 0), 0);

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todaySales = orders
    .filter((item) => {
      const ts = new Date(item.created_at || 0).getTime();
      const isCancelled = String(item.status || "").trim().toLowerCase() === "cancelled";
      return Number.isFinite(ts) && ts >= todayStart.getTime() && !isCancelled;
    })
    .reduce((sum, item) => sum + Number(item.total_amount || 0), 0);

  const recentOrders = orders.slice(0, 10);
  const topItems = topSellingItems(5);

  qs("#dashboard").innerHTML = `
    <div class="metrics">
      ${renderMetricCard("products", "Total products", products.length, "products")}
      ${renderMetricCard("orders", "Total orders", orders.length, "orders")}
      ${renderMetricCard("today", "Sales today", formatCurrency(todaySales), "reports")}
      ${renderMetricCard("sales", "Overall sales", formatCurrency(totalSales), "reports")}
      ${renderMetricCard("stock", "Low stock alerts", lowStock, "inventory")}
    </div>
    <section class="card panel" style="margin-top:12px;">
      <h3>Recent orders</h3>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Name</th><th>Status</th><th>Total</th><th>Date</th></tr></thead>
          <tbody>${makeRows(recentOrders, (o) => `<tr><td>${escapeHtml(state.users.find((u) => u.id === o.user_id)?.full_name || "Unknown User")}</td><td>${escapeHtml(o.status || "pending")}</td><td>${formatCurrency(o.total_amount)}</td><td>${escapeHtml(formatDate(o.created_at))}</td></tr>`, 4, "No orders yet.")}</tbody>
        </table>
      </div>
    </section>
    <section class="card panel">
      <div class="panel-head">
        <div>
          <h3>Top Selling Items</h3>
          <p class="small">Best-performing products based on sold quantity from non-cancelled orders.</p>
        </div>
      </div>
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
    </section>
  `;
  bindDashboardMetrics();
}

function renderProducts() {
  const categoryNameById = (id) => {
    const found = state.categories.find((c) => c.id === id);
    return found?.category_name || "Uncategorized";
  };

  const categoryOptions = [
    `<option value="">Select category</option>`,
    ...state.categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.category_name || "Category")}</option>`)
  ].join("");

  const colorOptions = ["Black", "White", "Red", "Blue", "Green", "Yellow", "Gray", "Navy", "Pink", "Orange"];
  const colorSelectOptions = [
    `<option value="">Select color</option>`,
    ...colorOptions.map((color) => `<option value="${escapeHtml(color)}">${escapeHtml(color)}</option>`)
  ].join("");

  const searchTerm = String(state.productSearchTerm || "").toLowerCase();
  const filteredProducts = state.products.filter((p) => {
    if (!searchTerm) return true;
    const parsed = splitProductDescription(p.description);
    const name = String(p.product_name || "").toLowerCase();
    const category = String(categoryNameById(p.category_id) || "").toLowerCase();
    const size = String(parsed.size || "").toLowerCase();
    const color = String(parsed.color || "").toLowerCase();
    return name.includes(searchTerm) || category.includes(searchTerm) || size.includes(searchTerm) || color.includes(searchTerm);
  });

  qs("#products").innerHTML = `
    <div class="layout-2 layout-2-products">
      <section class="card panel product-form-panel">
        <div class="panel-head">
          <div>
            <h3>${state.editProductId ? "Edit Product" : "New Product"}</h3>
            <p class="small">Maintain your catalog with a compact and organized form.</p>
          </div>
        </div>
        <form id="pForm" class="product-form">
          <div class="form-cluster">
            <h4>Basic Information</h4>
            <div class="field"><label>Product Name</label><input id="pName" required></div>
            <div class="field"><label>Category</label><select id="pCategory">${categoryOptions}</select></div>
            <div class="grid-2 compact-grid">
              <div class="field"><label>Price</label><input id="pPrice" type="number" step="0.01" required></div>
              <div class="field"><label>Stock</label><input id="pStock" type="number" value="0"></div>
            </div>
          </div>

          <div class="form-cluster">
            <h4>Variants</h4>
            <div class="grid-2 compact-grid">
              <div class="field"><label>Size</label><select id="pSize"><option>S</option><option>M</option><option>L</option><option>XL</option></select></div>
              <div class="field"><label>Color</label><select id="pColor">${colorSelectOptions}</select></div>
            </div>
          </div>

          <div class="form-cluster">
            <h4>Presentation</h4>
            <div class="field"><label>Description</label><textarea id="pDesc"></textarea></div>
            <div class="field"><label>Image URL</label><input id="pImageUrl"></div>
            <div class="field"><label>Upload Image</label><input id="pImageFile" type="file" accept="image/*"></div>
          </div>

          <div class="actions product-form-actions">
            <button class="btn" type="submit">${state.editProductId ? "Update product" : "Save product"}</button>
            <button class="btn btn-outline" type="button" id="pCancelEdit" ${state.editProductId ? "" : "style='display:none;'"}>Cancel edit</button>
          </div>
          <p id="pStatus" class="status"></p>
        </form>
      </section>

      <section class="card panel product-table-panel">
        <div class="panel-head panel-head-spread">
          <div>
            <h3>Product Management</h3>
            <p class="small">Review, search, and update catalog entries from one place.</p>
          </div>
          <div class="panel-tools">
            <div class="field search-field">
              <label>Search</label>
              <input id="pSearch" placeholder="Search products...">
            </div>
          </div>
        </div>
        <div class="table-scroll">
          <table class="product-admin-table">
            <thead><tr><th>Product</th><th>Category</th><th>Variant</th><th>Price</th><th>Stock</th><th>Action</th></tr></thead>
            <tbody>
              ${makeRows(filteredProducts, (p) => {
                const parsed = splitProductDescription(p.description);
                const img = p.image_url || "https://via.placeholder.com/80x80?text=No+Image";
                return `
                  <tr data-edit-row="${p.id}" class="product-row">
                    <td>
                      <div class="product-cell">
                        <img class="thumb" src="${escapeHtml(img)}" alt="${escapeHtml(p.product_name || "Product")}">
                        <div>
                          <strong>${escapeHtml(p.product_name)}</strong>
                        </div>
                      </div>
                    </td>
                    <td>${escapeHtml(categoryNameById(p.category_id))}</td>
                    <td>${escapeHtml(parsed.size || "-")} / ${escapeHtml(parsed.color || "-")}</td>
                    <td>${formatCurrency(p.price)}</td>
                    <td>${escapeHtml(p.stock)}</td>
                    <td class="actions table-actions"><button class="btn btn-outline" data-edit="${p.id}" type="button">Edit</button><button class="btn btn-outline" data-del="${p.id}" type="button">Delete</button></td>
                  </tr>
                `;
              }, 6, "No products found.")}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  const loadProductToForm = (product) => {
    const parsed = splitProductDescription(product.description);
    qs("#pName").value = product.product_name || "";
    qs("#pCategory").value = product.category_id || "";
    qs("#pPrice").value = Number(product.price || 0);
    qs("#pStock").value = Number(product.stock || 0);
    qs("#pDesc").value = parsed.description || "";
    qs("#pSize").value = parsed.size || "S";
    const selectedColors = String(parsed.color || "").split(",").map((x) => x.trim()).filter(Boolean);
    Array.from(qs("#pColor").options).forEach((opt) => {
      opt.selected = selectedColors.includes(opt.value);
    });
    qs("#pImageUrl").value = product.image_url || "";
  };

  if (state.editProductId) {
    const existing = state.products.find((p) => p.id === state.editProductId);
    if (existing) loadProductToForm(existing);
  }

  qs("#pForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#pStatus");
    const existingProduct = state.products.find((p) => p.id === state.editProductId);
    let imageUrl = qs("#pImageUrl").value.trim();
    const file = qs("#pImageFile").files?.[0];

    if (file) {
      const upload = await uploadProductImage(file);
      if (upload.error) return showStatus(status, upload.error.message, "error");
      imageUrl = upload.url || imageUrl;
      if (upload.warning) showStatus(status, upload.warning, "warn");
    }

    const payload = {
      product_name: qs("#pName").value.trim(),
      category_id: qs("#pCategory").value || null,
      price: qs("#pPrice").value,
      stock: qs("#pStock").value,
      description: [
        qs("#pDesc").value.trim(),
        `Size:${qs("#pSize").value}`,
        `Color:${qs("#pColor").value}`
      ].filter(Boolean).join(" | ")
    };

    if (!state.editProductId || file || imageUrl !== String(existingProduct?.image_url || "")) {
      payload.image_url = imageUrl || null;
    }

    if (!payload.product_name) return showStatus(status, "Product name is required.", "error");
    const { error } = await saveProduct(payload, state.editProductId);
    if (error) return showStatus(status, `Save failed: ${error.message}`, "error");

    await addActivityLog(`${state.editProductId ? "Updated" : "Added"} product ${payload.product_name}`, state.admin?.email || "admin");
    state.editProductId = null;
    await loadData();
    renderAll();
  });

  const searchInput = qs("#pSearch");
  if (searchInput) {
    searchInput.value = state.productSearchTerm || "";
    searchInput.addEventListener("input", () => {
      state.productSearchTerm = searchInput.value;
      renderProducts();
    });
  }

  const cancelBtn = qs("#pCancelEdit");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      state.editProductId = null;
      renderProducts();
    });
  }

  const rowArea = qs("#products tbody");
  if (rowArea) {
    rowArea.addEventListener("click", async (event) => {
      const target = event.target;
      const button = target.closest("button");

      if (button?.dataset.del) {
        if (!confirm("Delete this product?")) return;
        const { error } = await removeProduct(button.dataset.del);
        if (error) return alert(error.message);
        await addActivityLog(`Deleted product ${button.dataset.del}`, state.admin?.email || "admin");
        if (state.editProductId === button.dataset.del) state.editProductId = null;
        await loadData();
        renderAll();
        return;
      }

      const editId = button?.dataset.edit || target.closest("tr[data-edit-row]")?.dataset.editRow;
      if (!editId) return;
      state.editProductId = editId;
      renderProducts();
    });
  }
}

function renderSimpleTable(tab, title, data, columns, emptyText) {
  const control = getTableControl(tab);
  const sortOptionsByTab = {
    orders: [
      { value: "date-desc", label: "Newest first" },
      { value: "date-asc", label: "Oldest first" },
      { value: "total-desc", label: "Highest total" },
      { value: "total-asc", label: "Lowest total" }
    ],
    payments: [
      { value: "date-desc", label: "Newest first" },
      { value: "date-asc", label: "Oldest first" },
      { value: "amount-desc", label: "Highest amount" },
      { value: "amount-asc", label: "Lowest amount" }
    ],
    inventory: [
      { value: "stock-asc", label: "Lowest stock" },
      { value: "stock-desc", label: "Highest stock" },
      { value: "name-asc", label: "Name A-Z" },
      { value: "name-desc", label: "Name Z-A" }
    ],
    logs: [
      { value: "time-desc", label: "Newest first" },
      { value: "time-asc", label: "Oldest first" }
  ]
};

  let rows = [...data];
  if (control.search) {
    rows = rows.filter((row) => columns.some((column) => matchesSearch(column.value(row), control.search)));
  }

  const sortValue = control.sort || sortOptionsByTab[tab]?.[0]?.value || "";
  if (tab === "orders") {
    rows.sort((a, b) => sortValue === "date-asc"
      ? new Date(a.created_at || 0) - new Date(b.created_at || 0)
      : sortValue === "total-desc"
        ? Number(b.total_amount || 0) - Number(a.total_amount || 0)
        : sortValue === "total-asc"
          ? Number(a.total_amount || 0) - Number(b.total_amount || 0)
          : new Date(b.created_at || 0) - new Date(a.created_at || 0));
  } else if (tab === "payments") {
    rows.sort((a, b) => sortValue === "date-asc"
      ? new Date(a.created_at || 0) - new Date(b.created_at || 0)
      : sortValue === "amount-desc"
        ? Number(b.amount || 0) - Number(a.amount || 0)
        : sortValue === "amount-asc"
          ? Number(a.amount || 0) - Number(b.amount || 0)
          : new Date(b.created_at || 0) - new Date(a.created_at || 0));
  } else if (tab === "inventory") {
    rows.sort((a, b) => sortValue === "stock-desc"
      ? Number(b.stock || 0) - Number(a.stock || 0)
      : sortValue === "name-asc"
        ? String(a.product_name || "").localeCompare(String(b.product_name || ""))
        : sortValue === "name-desc"
          ? String(b.product_name || "").localeCompare(String(a.product_name || ""))
          : Number(a.stock || 0) - Number(b.stock || 0));
  } else if (tab === "logs") {
    rows.sort((a, b) => sortValue === "time-asc"
      ? new Date(a.created_at || 0) - new Date(b.created_at || 0)
      : new Date(b.created_at || 0) - new Date(a.created_at || 0));
  }

  const header = columns.map((c) => `<th>${c.label}</th>`).join("");
  const body = makeRows(rows, (r) => `<tr>${columns.map((c) => `<td>${escapeHtml(c.value(r))}</td>`).join("")}</tr>`, columns.length, emptyText);
  qs(`#${tab}`).innerHTML = `<section class="card panel"><div class="panel-head panel-head-spread"><div><h3>${title}</h3></div></div>${createTableToolbar(tab, { searchPlaceholder: `Search ${title.toLowerCase()}...`, sortOptions: sortOptionsByTab[tab] || [], defaultSort: sortOptionsByTab[tab]?.[0]?.value || "" })}<div class="table-scroll"><table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div></section>`;
  bindTableToolbar(tab, () => renderSimpleTable(tab, title, data, columns, emptyText));
}

function renderCategories() {
  const editing = state.categories.find((c) => c.id === state.editCategoryId);
  const control = getTableControl("categories", { sort: "name-asc" });
  let categoryRows = [...state.categories];

  if (control.search) {
    categoryRows = categoryRows.filter((row) => matchesSearch(`${row.category_name || ""} ${formatDate(row.created_at)}`, control.search));
  }

  categoryRows.sort((a, b) => control.sort === "created-desc"
    ? new Date(b.created_at || 0) - new Date(a.created_at || 0)
    : control.sort === "created-asc"
      ? new Date(a.created_at || 0) - new Date(b.created_at || 0)
      : control.sort === "name-desc"
        ? String(b.category_name || "").localeCompare(String(a.category_name || ""))
        : String(a.category_name || "").localeCompare(String(b.category_name || "")));

  qs("#categories").innerHTML = `
    <div class="layout-2">
      <section class="card panel">
        <h3>${state.editCategoryId ? "Edit Category" : "Add Category"}</h3>
        <form id="catForm">
          <div class="field"><label>Category Name</label><input id="catName" placeholder="Men, Women, Kids, Unisex" required value="${escapeHtml(editing?.category_name || "")}"></div>
          <div class="actions">
            <button class="btn" type="submit">${state.editCategoryId ? "Update category" : "Save category"}</button>
            <button class="btn btn-outline" type="button" id="catCancelEdit" ${state.editCategoryId ? "" : "style='display:none;'"}>Cancel edit</button>
            <button class="btn btn-outline" type="button" id="catSeedBtn">Add defaults</button>
          </div>
          <p id="catStatus" class="status"></p>
        </form>
      </section>
      <section class="card panel">
        <div class="panel-head panel-head-spread">
          <div><h3>Category Management</h3></div>
        </div>
        ${createTableToolbar("categories", {
          searchPlaceholder: "Search categories...",
          defaultSort: "name-asc",
          sortOptions: [
            { value: "name-asc", label: "Name A-Z" },
            { value: "name-desc", label: "Name Z-A" },
            { value: "created-desc", label: "Newest first" },
            { value: "created-asc", label: "Oldest first" }
          ]
        })}
        <div class="table-scroll">
          <table>
            <thead><tr><th>Category</th><th>Created</th><th>Action</th></tr></thead>
            <tbody>
              ${makeRows(
                categoryRows,
                (r) => `<tr><td>${escapeHtml(r.category_name || "-")}</td><td>${escapeHtml(formatDate(r.created_at))}</td><td class="actions"><button class="btn btn-outline" type="button" data-edit-cat="${r.id}">Edit</button><button class="btn btn-outline" type="button" data-del-cat="${r.id}">Delete</button></td></tr>`,
                3,
                "No categories yet. Add one or click 'Add defaults'."
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  qs("#catForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = qs("#catStatus");
    const name = qs("#catName").value.trim();
    const { error } = await saveCategory(name, state.editCategoryId);
    if (error) return showStatus(status, error.message, "error");

    await addActivityLog(`${state.editCategoryId ? "Updated" : "Added"} category ${name}`, state.admin?.email || "admin");
    showStatus(status, `${state.editCategoryId ? "Category updated." : "Category saved."}`, "ok");
    state.editCategoryId = null;
    await loadData();
    renderCategories();
  });

  const cancelBtn = qs("#catCancelEdit");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      state.editCategoryId = null;
      renderCategories();
    });
  }

  qs("#catSeedBtn").addEventListener("click", async () => {
    const status = qs("#catStatus");
    const defaults = ["Men", "Women", "Kids", "Unisex"];
    for (const item of defaults) {
      const exists = state.categories.some((c) => String(c.category_name || "").toLowerCase() === item.toLowerCase());
      if (!exists) {
        const { error } = await saveCategory(item);
        if (error) {
          showStatus(status, error.message, "error");
          return;
        }
      }
    }
    showStatus(status, "Default categories added.", "ok");
    await loadData();
    renderCategories();
  });

  bindTableToolbar("categories", renderCategories);

  qsa("button[data-edit-cat]").forEach((button) => {
    button.addEventListener("click", () => {
      state.editCategoryId = button.dataset.editCat;
      renderCategories();
    });
  });

  qsa("button[data-del-cat]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("Delete this category?")) return;
      const { error } = await removeCategory(button.dataset.delCat);
      if (error) return alert(error.message);
      await addActivityLog(`Deleted category ${button.dataset.delCat}`, state.admin?.email || "admin");
      if (state.editCategoryId === button.dataset.delCat) {
        state.editCategoryId = null;
      }
      await loadData();
      renderCategories();
    });
  });
}
function renderUsers() {
  const editing = state.users.find((u) => u.id === state.editUserId);
  const control = getTableControl("users", { sort: "name-asc" });
  let userRows = [...state.users];
  const roleCounts = state.users.reduce(
    (counts, user) => {
      const kind = getUserRoleKind(user.role);
      counts.all += 1;
      counts[kind] += 1;
      return counts;
    },
    { all: 0, customer: 0, staff: 0, rider: 0 }
  );

  if (!["all", "customer", "staff", "rider"].includes(state.userRoleFilter)) {
    state.userRoleFilter = "all";
  }

  if (state.userRoleFilter !== "all") {
    userRows = userRows.filter((row) => getUserRoleKind(row.role) === state.userRoleFilter);
  }

  if (control.search) {
    userRows = userRows.filter((row) => matchesSearch(`${row.full_name || ""} ${row.email || ""} ${row.role || ""} ${row.phone || ""}`, control.search));
  }

  userRows.sort((a, b) => control.sort === "role-asc"
    ? String(a.role || "").localeCompare(String(b.role || ""))
    : control.sort === "role-desc"
      ? String(b.role || "").localeCompare(String(a.role || ""))
      : control.sort === "email-asc"
        ? String(a.email || "").localeCompare(String(b.email || ""))
        : control.sort === "email-desc"
          ? String(b.email || "").localeCompare(String(a.email || ""))
          : control.sort === "name-desc"
            ? String(b.full_name || "").localeCompare(String(a.full_name || ""))
            : String(a.full_name || "").localeCompare(String(b.full_name || "")));

  qs("#users").innerHTML = `
    <div class="layout-2">
      <section class="card panel">
        <h3>${state.editUserId ? "Edit User" : "Add User"}</h3>
        <form id="userForm">
          <div class="field"><label>Full Name</label><input id="uName" required value="${escapeHtml(editing?.full_name || "")}"></div>
          <div class="field"><label>Email</label><input id="uEmail" type="email" required value="${escapeHtml(editing?.email || "")}"></div>
          <div class="grid-2">
            <div class="field"><label>Role</label><select id="uRole"><option value="admin" ${String(editing?.role || "admin").toLowerCase()==="admin" ? "selected" : ""}>Staff</option><option value="driver" ${String(editing?.role || "").toLowerCase()==="driver" ? "selected" : ""}>Rider</option></select></div>
            <div class="field"><label>Phone</label><input id="uPhone" value="${escapeHtml(editing?.phone || "")}"></div>
          </div>
          <div class="actions">
            <button class="btn" type="submit">${state.editUserId ? "Update user" : "Save user"}</button>
            <button class="btn btn-outline" type="button" id="uCancelEdit" ${state.editUserId ? "" : "style='display:none;'"}>Cancel edit</button>
          </div>
          <p id="uStatus" class="status"></p>
        </form>
      </section>
      <section class="card panel">
        <div class="panel-head panel-head-spread">
          <div><h3>User Management</h3></div>
        </div>
        <div class="role-filter-bar">
          ${renderRoleFilterButton("all", "All Users", roleCounts.all)}
          ${renderRoleFilterButton("customer", "Customers", roleCounts.customer)}
          ${renderRoleFilterButton("staff", "Staffs", roleCounts.staff)}
          ${renderRoleFilterButton("rider", "Riders", roleCounts.rider)}
        </div>
        ${createTableToolbar("users", {
          searchPlaceholder: "Search users...",
          defaultSort: "name-asc",
          sortOptions: [
            { value: "name-asc", label: "Name A-Z" },
            { value: "name-desc", label: "Name Z-A" },
            { value: "email-asc", label: "Email A-Z" },
            { value: "email-desc", label: "Email Z-A" },
            { value: "role-asc", label: "Role A-Z" },
            { value: "role-desc", label: "Role Z-A" }
          ]
        })}
        <div class="table-scroll">
          <table>
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Phone</th><th>Action</th></tr></thead>
            <tbody>
              ${makeRows(
                userRows,
                (r) => `<tr><td>${escapeHtml(r.full_name || "-")}</td><td>${escapeHtml(r.email || "-")}</td><td>${renderRoleBadge(r.role)}</td><td>${escapeHtml(r.phone || "-")}</td><td class="actions"><button class="btn btn-outline" type="button" data-edit-user="${r.id}">Edit</button><button class="btn btn-outline" type="button" data-del-user="${r.id}">Delete</button></td></tr>`,
                5,
                "No users table/data."
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  qs("#userForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = qs("#uStatus");
    const payload = {
      full_name: qs("#uName").value.trim(),
      email: qs("#uEmail").value.trim(),
      role: qs("#uRole").value,
      phone: qs("#uPhone").value.trim() || null
    };

    const { error } = await saveUser(payload, state.editUserId);
    if (error) return showStatus(status, error.message, "error");

    await addActivityLog(`${state.editUserId ? "Updated" : "Added"} user ${payload.email}`, state.admin?.email || "admin");
    showStatus(status, `${state.editUserId ? "User updated." : "User saved."}`, "ok");
    state.editUserId = null;
    await loadData();
    renderUsers();
  });

  bindTableToolbar("users", renderUsers);

  qsa("button[data-role-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.userRoleFilter = button.dataset.roleFilter;
      renderUsers();
    });
  });

  const cancelBtn = qs("#uCancelEdit");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      state.editUserId = null;
      renderUsers();
    });
  }

  qsa("button[data-edit-user]").forEach((button) => {
    button.addEventListener("click", () => {
      state.editUserId = button.dataset.editUser;
      renderUsers();
    });
  });

  qsa("button[data-del-user]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("Delete this user?")) return;
      const { error } = await removeUser(button.dataset.delUser);
      if (error) return alert(error.message);
      await addActivityLog(`Deleted user ${button.dataset.delUser}`, state.admin?.email || "admin");
      if (state.editUserId === button.dataset.delUser) state.editUserId = null;
      await loadData();
      renderUsers();
    });
  });
}

function renderOrders() {
  const userLabel = (userId) => {
    const user = state.users.find((u) => u.id === userId);
    if (!user) return userId || "-";
    return user.full_name || "Unknown User";
  };

  renderSimpleTable("orders", "Order Management", state.orders, [
    { label: "User", value: (r) => userLabel(r.user_id) },
    { label: "Total", value: (r) => formatCurrency(r.total_amount) },
    { label: "Status", value: (r) => orderStatusLabel(r.status) },
    { label: "Address", value: (r) => r.address || "-" },
    { label: "Date", value: (r) => formatDate(r.created_at) }
  ], "No orders table/data.");
}

function renderDelivery() {
  const control = getTableControl("delivery", { sort: "date-desc" });
  const deliveryMap = new Map((state.deliveries || []).map((row) => [String(row.order_id || ""), row]));
  Object.entries(state.shipments || {}).forEach(([orderId, shipment]) => {
    const existing = deliveryMap.get(String(orderId)) || {};
    deliveryMap.set(String(orderId), {
      ...existing,
      order_id: orderId,
      driver_id: shipment.driver_id || existing.driver_id || null,
      delivery_status: shipment.delivery_status || existing.delivery_status || "pending",
      delivery_date: shipment.updated_at || existing.delivery_date || "",
      tracking_no: shipment.tracking_no || existing.tracking_no || "-"
    });
  });
  let deliveryRows = [...deliveryMap.values()];
  const currentOrderIds = new Set((state.orders || []).map((order) => String(order.id || "")).filter(Boolean));
  deliveryRows = deliveryRows.filter((row) => currentOrderIds.has(String(row.order_id || "")));
  const activeDeliveryRows = [...deliveryRows]
    .filter((row) => !["delivered", "cancelled", "completed"].includes(String(row.delivery_status || "").trim().toLowerCase()))
    .sort((a, b) => new Date(b.delivery_date || 0) - new Date(a.delivery_date || 0));

  if (control.search) {
    deliveryRows = deliveryRows.filter((row) => {
      const driver = state.drivers.find((x) => x.id === row.driver_id);
      return matchesSearch(`${row.order_id || ""} ${driver?.full_name || row.driver_id || ""} ${row.delivery_status || ""} ${formatDate(row.delivery_date)}`, control.search);
    });
  }

  deliveryRows.sort((a, b) => control.sort === "date-asc"
    ? new Date(a.delivery_date || 0) - new Date(b.delivery_date || 0)
    : control.sort === "status-asc"
      ? String(a.delivery_status || "").localeCompare(String(b.delivery_status || ""))
      : control.sort === "status-desc"
        ? String(b.delivery_status || "").localeCompare(String(a.delivery_status || ""))
        : new Date(b.delivery_date || 0) - new Date(a.delivery_date || 0));

  qs("#delivery").innerHTML = `
    <div class="delivery-layout">
      <section class="card panel delivery-live-panel">
        <div class="panel-head panel-head-spread">
          <div>
            <h3>Live Delivery Tracking</h3>
            <p class="small">Updates automatically from staff and driver activity.</p>
          </div>
          <span class="live-pill"><span class="live-dot" aria-hidden="true"></span>Live</span>
        </div>
        <div class="delivery-live-list">
          ${activeDeliveryRows.map((row) => {
            const driver = state.drivers.find((x) => x.id === row.driver_id);
            const order = state.orders.find((item) => String(item.id || "") === String(row.order_id || "")) || {};
            const statusTone = deliveryStatusTone(row.delivery_status);
            const trackingNo = row.tracking_no || state.shipments?.[String(row.order_id || "")]?.tracking_no || "-";
            return `
              <article class="delivery-live-card delivery-live-${statusTone}">
                <div class="delivery-live-head">
                  <div>
                    <strong>Order ${escapeHtml(row.order_id || "-")}</strong>
                    <p>${escapeHtml(order.address || "-")}</p>
                  </div>
                  <span class="delivery-status-chip delivery-status-${statusTone}">${escapeHtml(orderStatusLabel(row.delivery_status || "pending"))}</span>
                </div>
                <div class="delivery-live-meta">
                  <span><strong>Driver:</strong> ${escapeHtml(driver?.full_name || row.driver_id || "Unassigned")}</span>
                  <span><strong>Tracking:</strong> ${escapeHtml(trackingNo)}</span>
                </div>
                <div class="delivery-live-foot">
                  <span>${escapeHtml(formatRelativeTime(row.delivery_date))}</span>
                  <span>${escapeHtml(formatDate(row.delivery_date))}</span>
                </div>
              </article>
            `;
          }).join("") || `<div class="delivery-live-empty">No active deliveries are being tracked right now.</div>`}
        </div>
      </section>

      <section class="card panel">
        <div class="panel-head panel-head-spread">
          <div><h3>Delivery Management</h3></div>
        </div>
        ${createTableToolbar("delivery", {
          searchPlaceholder: "Search deliveries...",
          defaultSort: "date-desc",
          sortOptions: [
            { value: "date-desc", label: "Newest first" },
            { value: "date-asc", label: "Oldest first" },
            { value: "status-asc", label: "Status A-Z" },
            { value: "status-desc", label: "Status Z-A" }
          ]
        })}
        <div class="table-scroll">
          <table>
            <thead><tr><th>Order ID</th><th>Driver</th><th>Status</th><th>Tracking</th><th>Date</th><th>Assign Driver</th></tr></thead>
            <tbody>
              ${makeRows(deliveryRows, (d) => {
                const driver = state.drivers.find((x) => x.id === d.driver_id);
                return `<tr>
                  <td>${escapeHtml(d.order_id || "-")}</td>
                  <td>${escapeHtml(driver?.full_name || d.driver_id || "-")}</td>
                  <td>${escapeHtml(orderStatusLabel(d.delivery_status || "-"))}</td>
                  <td>${escapeHtml(d.tracking_no || state.shipments?.[String(d.order_id || "")]?.tracking_no || "-")}</td>
                  <td>${escapeHtml(formatDate(d.delivery_date))}<br><span class="small">${escapeHtml(formatRelativeTime(d.delivery_date))}</span></td>
                  <td>
                    <select data-order-id="${d.order_id}">
                      <option value="">Unassigned</option>
                      ${state.drivers.map((dr) => `<option value="${dr.id}" ${dr.id === d.driver_id ? "selected" : ""}>${escapeHtml(dr.full_name || dr.id)}</option>`).join("")}
                    </select>
                  </td>
                </tr>`;
              }, 6, "No deliveries table/data.")}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  bindTableToolbar("delivery", renderDelivery);

  qsa("select[data-order-id]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      const orderId = sel.dataset.orderId;
      const { error } = await assignDriver(orderId, sel.value || null);
      if (error) return alert(error.message);
      state.shipments[String(orderId)] = {
        ...(state.shipments[String(orderId)] || {}),
        driver_id: sel.value || null,
        updated_at: new Date().toISOString()
      };
      setStorage(STORE_KEYS.shipments, state.shipments);
      await addActivityLog(`Assigned driver for order ${orderId}`, state.admin?.email || "admin");
      await loadData();
      renderDelivery();
    });
  });
}

function renderPayments() {
  renderSimpleTable("payments", "Payment Management", state.payments, [
    { label: "ID", value: (r) => r.id || "-" },
    { label: "Order", value: (r) => r.order_id || "-" },
    { label: "Amount", value: (r) => formatCurrency(r.amount) },
    { label: "Method", value: (r) => r.payment_method || "-" },
    { label: "Status", value: (r) => r.payment_status || "-" }
  ], "No payments table/data.");
}

function renderReports() {
  const period = state.reportPeriod || "daily";
  const buckets = {};

  const weekKey = (date) => {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
  };

  const bucketKey = (value) => {
    const dt = new Date(value || 0);
    if (Number.isNaN(dt.getTime())) return "unknown";
    if (period === "daily") return dt.toISOString().slice(0, 10);
    if (period === "weekly") return weekKey(dt);
    if (period === "monthly") return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
    return String(dt.getFullYear());
  };

  state.orders.forEach((o) => {
    const key = bucketKey(o.created_at);
    buckets[key] = (buckets[key] || 0) + Number(o.total_amount || 0);
  });

  const labels = Object.keys(buckets).sort();
  const values = labels.map((d) => buckets[d]);
  const total = values.reduce((sum, v) => sum + Number(v || 0), 0);

  qs("#reports").innerHTML = `
    <div class="reports-layout">
      <section class="card panel report-summary-panel">
        <h3>Reports & Analytics</h3>
        <p>Sales report, inventory report, export ready.</p>
        <div class="field">
          <label>Report Period</label>
          <select id="reportPeriod">
            <option value="daily" ${period === "daily" ? "selected" : ""}>Daily</option>
            <option value="weekly" ${period === "weekly" ? "selected" : ""}>Weekly</option>
            <option value="monthly" ${period === "monthly" ? "selected" : ""}>Monthly</option>
            <option value="yearly" ${period === "yearly" ? "selected" : ""}>Yearly</option>
          </select>
        </div>
        <p><strong>Total Sales (${escapeHtml(period)}):</strong> ${formatCurrency(total)}</p>
        <button id="exportCsv" class="btn btn-outline">Export CSV</button>
      </section>
      <section class="card panel report-chart-panel">
        <div class="chart-shell">
          <canvas id="salesChart"></canvas>
        </div>
      </section>
    </div>
  `;

  if (state.chart) state.chart.destroy();

  if (window.Chart) {
    state.chart = new window.Chart(qs("#salesChart"), {
      type: "line",
      data: {
        labels,
        datasets: [{ label: `Sales (${period})`, data: values, borderColor: "#c81e1e", backgroundColor: "rgba(200,30,30,0.15)", fill: true }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false
      }
    });
  }

  qs("#reportPeriod").addEventListener("change", (e) => {
    state.reportPeriod = e.target.value;
    renderReports();
  });

  qs("#exportCsv").addEventListener("click", () => {
    const csv = [`period,total_sales`, ...labels.map((d, i) => `${d},${values[i]}`)].join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `sales-report-${period}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  });
}

function renderInventory() {
  const control = getTableControl("inventory", { sort: "stock-asc" });
  let allProducts = [...(state.products || [])];

  if (control.search) {
    allProducts = allProducts.filter((product) => matchesSearch([
      product.product_name,
      product.price,
      product.stock
    ].join(" "), control.search));
  }

  allProducts.sort((a, b) => control.sort === "stock-desc"
    ? Number(b.stock || 0) - Number(a.stock || 0)
    : control.sort === "name-asc"
      ? String(a.product_name || "").localeCompare(String(b.product_name || ""))
      : control.sort === "name-desc"
        ? String(b.product_name || "").localeCompare(String(a.product_name || ""))
        : Number(a.stock || 0) - Number(b.stock || 0));

  qs("#inventory").innerHTML = `
    <article class="card panel">
      <div class="panel-head panel-head-spread">
        <div><h3>Inventory Management</h3></div>
      </div>
      ${createTableToolbar("inventory", {
        searchPlaceholder: "Search inventory...",
        sortOptions: [
          { value: "stock-asc", label: "Lowest stock" },
          { value: "stock-desc", label: "Highest stock" },
          { value: "name-asc", label: "Name A-Z" },
          { value: "name-desc", label: "Name Z-A" }
        ],
        defaultSort: "stock-asc"
      })}
      <div class="table-scroll">
        <table>
          <thead><tr><th>Product</th><th>Price</th><th>Stock</th><th>Alert</th><th>Update Qty</th><th>Action</th></tr></thead>
          <tbody>
            ${makeRows(allProducts, (product) => {
              const stock = Number(product.stock || 0);
              const isLow = stock <= LOW_STOCK_THRESHOLD;
              const alertLabel = stock === 0 ? "OUT OF STOCK" : isLow ? "LOW STOCK" : "OK";
              const alertClass = stock === 0 ? "out" : isLow ? "low" : "ok";
              return `
                <tr class="${isLow ? "inventory-row-low" : ""}">
                  <td>${escapeHtml(product.product_name || "Unnamed")}</td>
                  <td>${formatCurrency(product.price)}</td>
                  <td>${escapeHtml(String(product.stock ?? 0))}</td>
                  <td><span class="stock-badge stock-badge-${alertClass}">${alertLabel}</span></td>
                  <td><input class="stock-input" type="number" min="0" value="${escapeHtml(String(product.stock ?? 0))}" data-admin-stock-input="${escapeHtml(product.id)}"></td>
                  <td><button class="btn" data-admin-stock-save="${escapeHtml(product.id)}" type="button">Save</button></td>
                </tr>
              `;
            }, 6, "No inventory items.")}
          </tbody>
        </table>
      </div>
      <p id="adminInventoryStatus" class="status"></p>
    </article>
  `;

  bindTableToolbar("inventory", renderInventory);

  qsa("button[data-admin-stock-save]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.adminStockSave;
      const input = qs(`input[data-admin-stock-input="${id}"]`);
      const stock = Number(input?.value ?? 0);
      const product = state.products.find((item) => item.id === id);
      const status = qs("#adminInventoryStatus");

      if (!product) return showStatus(status, "Product was not found.", "error");
      if (!Number.isFinite(stock) || stock < 0) return showStatus(status, "Enter a valid stock quantity.", "error");

      button.disabled = true;
      showStatus(status, "Updating stock...");

      const { error } = await saveProduct({ ...product, stock }, id);
      button.disabled = false;

      if (error) return showStatus(status, `Stock update failed: ${error.message}`, "error");

      product.stock = stock;
      syncDashboardTotalsFromState();
      await addActivityLog(`Updated stock for ${product.product_name} to ${stock}.`, state.admin?.email || "admin");
      renderInventory();
      renderDashboard();
      renderProducts();
    });
  });
}

function renderDamagedItems() {
  const rows = state.damagedItems || [];
  const totalQty = rows.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  const selectedItem = rows.find((item) => String(item.id) === String(state.selectedDamagedItemId)) || rows[0] || null;
  const productImageById = (productId) => state.products.find((product) => String(product.id) === String(productId))?.image_url || "";
  if (selectedItem) state.selectedDamagedItemId = selectedItem.id;
  qs("#damaged").innerHTML = `
    <div class="return-policy-layout">
      <form id="adminDamagedItemForm" class="card panel return-policy-form">
        <div class="panel-head return-policy-head">
          <div>
            <h3>Record Return Policy</h3>
            <p class="small">Return policy records are tracked separately and should not be counted as sellable stock.</p>
          </div>
        </div>
        <div class="field"><label>Product</label><select id="adminDamagedProduct" required><option value="">Select product</option>${state.products.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.product_name || p.id)}</option>`).join("")}</select></div>
        <div class="grid-2">
          <div class="field"><label>Qty</label><input id="adminDamagedQty" type="number" min="1" value="1" required></div>
          <div class="field"><label>Order ID</label><input id="adminDamagedOrderId" placeholder="Optional"></div>
        </div>
        <div class="field"><label>Reason</label><textarea id="adminDamagedReason" placeholder="Example: Customer returned the item because it was damaged" required></textarea></div>
        <button class="btn" type="submit">Save Return Policy</button>
        <p id="adminDamagedStatus" class="status"></p>
      </form>

      <section class="card panel return-policy-list-panel">
        <div class="panel-head return-policy-head">
          <div>
            <h3>Return Policy Records</h3>
            <p class="small">${rows.length} record${rows.length === 1 ? "" : "s"} | ${totalQty} total item${totalQty === 1 ? "" : "s"}</p>
          </div>
        </div>
        <div class="return-policy-list">
          ${rows.map((item) => `
            <article class="return-policy-item ${String(item.id) === String(state.selectedDamagedItemId) ? "is-active" : ""}">
              <button class="return-policy-card" type="button" data-admin-damage-select="${escapeHtml(item.id)}">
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
              <button class="btn btn-outline return-policy-delete" data-admin-damage-delete="${escapeHtml(item.id)}" type="button">Delete</button>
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
            <p><strong>Source:</strong> ${escapeHtml(selectedItem.source || "-")}</p>
            <p><strong>Reason:</strong> ${escapeHtml(selectedItem.reason || "-")}</p>
          </section>
        ` : ""}
      </section>
    </div>
  `;

  qs("#adminDamagedItemForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = qs("#adminDamagedStatus");
    const productId = qs("#adminDamagedProduct")?.value || "";
    const reason = qs("#adminDamagedReason")?.value.trim() || "";
    if (!productId || !reason) return showStatus(status, "Product and reason are required.", "error");
    await addDamagedItemRecord({
      product_id: productId,
      qty: qs("#adminDamagedQty")?.value || 1,
      order_id: qs("#adminDamagedOrderId")?.value || "",
      reason
    }, "admin");
    showStatus(status, "Return policy saved.", "ok");
    state.selectedDamagedItemId = state.damagedItems[0]?.id || null;
    renderDamagedItems();
  });

  qsa("button[data-admin-damage-select]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDamagedItemId = String(btn.dataset.adminDamageSelect || "");
      renderDamagedItems();
    });
  });

  qsa("button[data-admin-damage-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = String(btn.dataset.adminDamageDelete || "");
      const item = state.damagedItems.find((row) => String(row.id) === id);
      if (!item) return;
      if (!confirm(`Delete damaged record for ${item.product_name || "item"}?`)) return;
      state.damagedItems = state.damagedItems.filter((row) => String(row.id) !== id);
      if (String(state.selectedDamagedItemId) === id) {
        state.selectedDamagedItemId = state.damagedItems[0]?.id || null;
      }
      saveDamagedItems();
      await addActivityLog(`Deleted damaged item record ${id}.`, state.admin?.email || "admin");
      renderDamagedItems();
    });
  });
}

function renderLogs() {
  renderSimpleTable("logs", "Activity Logs", state.logs, [
    { label: "User ID", value: (r) => r.user_id || "-" },
    { label: "Action", value: (r) => r.action || "-" },
    { label: "Time", value: (r) => formatDate(r.created_at) }
  ], "No logs table/data.");
}

function renderSettings() {
  const get = (key, fallback = "") => state.settings.find((s) => s.key === key)?.value || fallback;
  qs("#settings").innerHTML = `
    <section class="card panel">
      <h3>System Settings</h3>
      <form id="settingsForm" class="grid-2">
        <div class="field"><label>Website Name</label><input id="setName" value="${escapeHtml(get("website_name", "ShopMate"))}"></div>
        <div class="field"><label>Logo URL</label><input id="setLogo" value="${escapeHtml(get("logo_url"))}"></div>
        <div class="field"><label>Delivery Fee</label><input id="setFee" type="number" step="0.01" value="${escapeHtml(get("delivery_fee", "0"))}"></div>
        <div class="field"><label>Shop Info</label><input id="setInfo" value="${escapeHtml(get("shop_info"))}"></div>
        <button class="btn" type="submit">Save settings</button>
        <p id="setStatus" class="status"></p>
      </form>
    </section>
  `;

  qs("#settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#setStatus");
    const pairs = [
      ["website_name", qs("#setName").value],
      ["logo_url", qs("#setLogo").value],
      ["delivery_fee", qs("#setFee").value],
      ["shop_info", qs("#setInfo").value]
    ];

    for (const [key, value] of pairs) {
      const { error } = await upsertSetting(key, value);
      if (error) return showStatus(status, error.message, "error");
    }

    showStatus(status, "Settings saved.", "ok");
  });
}

function renderAll() {
  updateAdminTabCounts();
  renderDashboard();
  renderProducts();
  renderCategories();
  renderUsers();
  renderOrders();
  renderDelivery();
  renderPayments();
  renderReports();
  renderInventory();
  renderDamagedItems();
  renderLogs();
  renderSettings();
}

function startAdminAutoRefresh() {
  if (state.refreshTimer) return;
  state.refreshTimer = window.setInterval(async () => {
    if (!state.admin) return;
    await loadData();
    renderAll();
  }, 8000);
}

async function loadData() {
  state.users = [...state.seededUsers];
  state.orders = [];
  state.payments = [...state.seededPayments];
  state.logs = [...state.seededLogs];
  state.shipments = getStorage(STORE_KEYS.shipments, {});
  state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);

  try {
    const [dashboard, products, categories, users, orders, deliveries, drivers, payments, logs, settings] = await Promise.all([
      fetchDashboardData(),
      listProducts(),
      listCategories(),
      listUsers(),
      listOrders(),
      listDeliveries(),
      listDrivers(),
      listPayments(),
      listActivityLogs(),
      listSettings()
    ]);

    state.dashboard = dashboard;
    state.products = products.data || [];
    state.categories = categories.data || [];
    state.users = (users.data && users.data.length) ? users.data : [...state.seededUsers];
    const dbOrders = Array.isArray(orders.data) ? orders.data : [];
    state.orders = (orders.error || orders.missing)
      ? fallbackOrdersFromCustomerStore()
      : dbOrders;
    state.deliveries = deliveries.data || [];
    state.drivers = drivers.data || [];
    state.payments = (payments.data && payments.data.length) ? payments.data : [...state.seededPayments];
    state.logs = (logs.data && logs.data.length) ? logs.data : [...state.seededLogs];
    state.settings = settings.data || [];
    state.shipments = getStorage(STORE_KEYS.shipments, {});
    state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
    syncOrderStatusesFromShipments();
    syncDashboardTotalsFromState();
    state.knownLogIds = (state.logs || []).map((row) => String(row.id || "")).filter(Boolean);
  } catch {
    state.dashboard = state.dashboard || { totals: { products: 0, orders: 0, lowStock: 0, todaySales: 0, totalSales: 0 }, recentOrders: [] };
    state.products = state.products || [];
    state.categories = state.categories || [];
    state.deliveries = state.deliveries || [];
    state.drivers = state.drivers || [];
    state.payments = state.payments || [];
    state.logs = state.logs || [];
    state.settings = state.settings || [];
    state.shipments = getStorage(STORE_KEYS.shipments, {});
    state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
    syncOrderStatusesFromShipments();
    syncDashboardTotalsFromState();
    state.knownLogIds = (state.logs || []).map((row) => String(row.id || "")).filter(Boolean);
  }
}
function bindUI() {
  qs("#sidebarBrand")?.addEventListener("click", () => setTab("dashboard"));

  qs("#sideNav").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    if (btn.dataset.userRole) state.userRoleFilter = btn.dataset.userRole;
    setTab(btn.dataset.tab, btn.dataset.userRole || "");
    if (btn.dataset.tab === "users") renderUsers();
  });

  qs("#logoutBtn").addEventListener("click", async () => {
    await logoutAdmin();
    window.location.replace("index.html?login=1");
  });

  qs("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = qs("#loginStatus");
    showStatus(status, "Signing in...", "warn");

    const result = await loginAdmin(qs("#identifier").value, qs("#password").value);
    if (!result.ok) return showStatus(status, result.message, "error");

    state.admin = result.user;
    qs("#adminIdentity").textContent = `Signed in: ${result.user.email}`;
    qs("#loginView").classList.add("hidden");
    qs("#adminView").classList.remove("hidden");

    await addActivityLog("Admin login", result.user.email);
    await loadData();
    renderAll();
    setTab("dashboard");
    startAdminAutoRefresh();
  });
}

async function init() {
  bindUI();
  state.unreadLogCount = Number(getStorage(STORE_KEYS.logUnread, 0) || 0);
  state.tabSeenCounts = getStorage(STORE_KEYS.tabSeenCounts, {});
  window.addEventListener("storage", async (event) => {
    if (![STORE_KEYS.shipments, STORE_KEYS.damagedItems].includes(event.key) || !state.admin) return;
    state.shipments = getStorage(STORE_KEYS.shipments, {});
    state.damagedItems = getStorage(STORE_KEYS.damagedItems, []);
    await loadData();
    renderAll();
  });
  const admin = await getCurrentAdmin();
  if (!admin) return;

  state.admin = admin;
  qs("#adminIdentity").textContent = `Signed in: ${admin.email}`;
  qs("#loginView").classList.add("hidden");
  qs("#adminView").classList.remove("hidden");

  await loadData();
  renderAll();
  setTab("dashboard");
  startAdminAutoRefresh();
}

init();





