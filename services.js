import { client, STORAGE_BUCKET } from "./supabaseClient.js";
import { fileToDataUrl } from "./utils.js";

function tableMissing(error) {
  const msg = String(error?.message || "").toLowerCase();
  return msg.includes("does not exist") || msg.includes("schema cache") || msg.includes("not found");
}

async function safeSelect(table, queryBuilder) {
  const query = queryBuilder(client.from(table));
  const { data, error } = await query;
  if (error) {
    if (tableMissing(error)) return { data: [], error: null, missing: true };
    return { data: [], error, missing: false };
  }
  return { data: data || [], error: null, missing: false };
}

export async function fetchDashboardData() {
  const [productsRes, ordersRes, todayRes] = await Promise.all([
    safeSelect("products", (q) => q.select("id, stock")),
    safeSelect("orders", (q) => q.select("id, total_amount, status, created_at").order("created_at", { ascending: false }).limit(10)),
    safeSelect("orders", (q) => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return q.select("total_amount, status").gte("created_at", start.toISOString());
    })
  ]);

  const products = productsRes.data;
  const orders = ordersRes.data;
  const lowStock = products.filter((item) => Number(item.stock || 0) <= 10).length;
  const totalSales = orders.reduce((sum, item) => sum + Number(item.total_amount || 0), 0);
  const todaySales = todayRes.data
    .filter((item) => String(item.status || "").trim().toLowerCase() !== "cancelled")
    .reduce((sum, item) => sum + Number(item.total_amount || 0), 0);

  return {
    totals: {
      products: products.length,
      orders: orders.length,
      lowStock,
      totalSales,
      todaySales
    },
    recentOrders: orders,
    missing: {
      products: productsRes.missing,
      orders: ordersRes.missing
    }
  };
}

export async function listProducts() {
  const { data, error } = await client
    .from("products")
    .select("id, product_name, description, price, stock, image_url, category_id, created_at")
    .order("created_at", { ascending: false });

  if (error) return { data: [], error };
  return { data: data || [], error: null };
}

export async function saveProduct(payload, id = null) {
  const clean = {
    product_name: String(payload.product_name || "").trim(),
    description: String(payload.description || "").trim(),
    price: Number(payload.price || 0),
    stock: Number(payload.stock || 0),
    category_id: String(payload.category_id || "").trim() || null
  };

  if (!id || Object.prototype.hasOwnProperty.call(payload, "image_url")) {
    clean.image_url = String(payload.image_url || "").trim() || null;
  }

  if (id) {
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
  return client.from("products").insert(clean);
}

export async function removeProduct(id) {
  return client.from("products").delete().eq("id", id);
}

export async function uploadProductImage(file) {
  const name = (file.name || "image.jpg").replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = `products/${Date.now()}-${name}`;

  const { error } = await client.storage.from(STORAGE_BUCKET).upload(path, file, { upsert: false });
  if (error) {
    const lower = String(error.message || "").toLowerCase();
    if (lower.includes("bucket") && lower.includes("not")) {
      const dataUrl = await fileToDataUrl(file);
      return {
        url: dataUrl,
        warning: `Bucket '${STORAGE_BUCKET}' is missing. Saved as embedded image.`
      };
    }
    return { url: null, error };
  }

  const { data } = client.storage.from(STORAGE_BUCKET).getPublicUrl(path);
  return { url: data?.publicUrl || null, warning: "" };
}

export async function listCategories() {
  return safeSelect("categories", (q) => q.select("id, category_name, created_at").order("created_at", { ascending: false }));
}

export async function saveCategory(name, id = null) {
  const value = String(name || "").trim();
  if (!value) return { error: { message: "Category name is required." } };

  if (id) return client.from("categories").update({ category_name: value }).eq("id", id);
  return client.from("categories").insert({ category_name: value });
}

export async function removeCategory(id) {
  return client.from("categories").delete().eq("id", id);
}

export async function listUsers() {
  return safeSelect("users", (q) => q.select("id, full_name, email, phone, role, created_at").order("created_at", { ascending: false }));
}

export async function saveUser(user, id = null) {
  const payload = {
    full_name: String(user.full_name || "").trim(),
    email: String(user.email || "").trim().toLowerCase(),
    phone: String(user.phone || "").trim() || null,
    role: String(user.role || "customer").trim().toLowerCase()
  };

  if (!payload.full_name || !payload.email) return { error: { message: "Name and email are required." } };

  if (id) return client.from("users").update(payload).eq("id", id);
  return client.from("users").insert(payload);
}

export async function removeUser(id) {
  return client.from("users").delete().eq("id", id);
}

export async function listOrders() {
  let result = await safeSelect("orders", (q) => q.select("id, user_id, total_amount, status, address, order_items, created_at, stock_deducted_at").order("created_at", { ascending: false }));
  if (!result.error) return result;

  const msg = String(result.error?.message || "").toLowerCase();
  if (msg.includes("order_items")) {
    result = await safeSelect("orders", (q) => q.select("id, user_id, total_amount, status, address, created_at, stock_deducted_at").order("created_at", { ascending: false }));
    if (!result.error) return result;
  }

  const fallbackMsg = String(result.error?.message || "").toLowerCase();
  if (fallbackMsg.includes("stock_deducted_at") || fallbackMsg.includes("column")) {
    result = await safeSelect("orders", (q) => q.select("id, user_id, total_amount, status, address, created_at").order("created_at", { ascending: false }));
  }
  return result;
}

export async function saveOrder(order, id = null) {
  const payload = {
    user_id: String(order.user_id || "").trim() || null,
    total_amount: Number(order.total_amount || 0),
    status: String(order.status || "pending").trim().toLowerCase(),
    address: String(order.address || "").trim() || null,
    order_items: Array.isArray(order.order_items) ? order.order_items : []
  };

  if (!payload.user_id) return { error: { message: "User ID is required." } };

  if (id) {
    let updateRes = await client.from("orders").update(payload).eq("id", id);
    if (!updateRes.error) return updateRes;
    const msg = String(updateRes.error?.message || "").toLowerCase();
    if (msg.includes("order_items") || msg.includes("column")) {
      const fallback = { ...payload };
      delete fallback.order_items;
      updateRes = await client.from("orders").update(fallback).eq("id", id);
    }
    return updateRes;
  }

  let insertRes = await client.from("orders").insert(payload);
  if (!insertRes.error) return insertRes;
  const msg = String(insertRes.error?.message || "").toLowerCase();
  if (msg.includes("order_items") || msg.includes("column")) {
    const fallback = { ...payload };
    delete fallback.order_items;
    insertRes = await client.from("orders").insert(fallback);
  }
  return insertRes;
}

export async function removeOrder(id) {
  return removeOrders([id]);
}

export async function removeOrders(ids = []) {
  const orderIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!orderIds.length) return { data: [], error: null };

  const deleteIfPresent = async (table, builder) => {
    const result = await builder(client.from(table));
    if (!result.error || tableMissing(result.error)) {
      return { data: result.data || [], error: null };
    }
    return result;
  };

  const orderItemsResult = await deleteIfPresent("order_items", (table) => table.delete().in("order_id", orderIds));
  if (orderItemsResult.error) return orderItemsResult;

  const paymentsResult = await deleteIfPresent("payments", (table) => table.delete().in("order_id", orderIds));
  if (paymentsResult.error) return paymentsResult;

  const deliveriesResult = await deleteIfPresent("deliveries", (table) => table.delete().in("order_id", orderIds));
  if (deliveriesResult.error) return deliveriesResult;

  return client.from("orders").delete().in("id", orderIds);
}

export async function updateOrderStatus(id, status) {
  return client
    .from("orders")
    .update({ status: String(status || "pending").trim().toLowerCase() })
    .eq("id", id)
    .select("id, status, stock_deducted_at")
    .maybeSingle();
}

export async function listDeliveries() {
  return safeSelect("deliveries", (q) => q.select("id, order_id, driver_id, delivery_status, delivery_date").order("delivery_date", { ascending: false }));
}

export async function removeDelivery(orderId) {
  return client.from("deliveries").delete().eq("order_id", orderId);
}

export async function listDrivers() {
  let driverRows = [];
  let driverError = null;

  let result = await safeSelect("drivers", (q) => q.select("id, full_name, email, phone, status, password_hash, password").order("full_name", { ascending: true }));
  if (!result.error) {
    driverRows = result.data || [];
  } else {
    let msg = String(result.error?.message || "").toLowerCase();
    if (msg.includes("password_hash") || msg.includes("password")) {
      result = await safeSelect("drivers", (q) => q.select("id, full_name, email, phone, status").order("full_name", { ascending: true }));
      if (!result.error) {
        driverRows = result.data || [];
      } else {
        msg = String(result.error?.message || "").toLowerCase();
      }
    }

    if (!driverRows.length && msg.includes("email")) {
      result = await safeSelect("drivers", (q) => q.select("id, full_name, phone, status").order("full_name", { ascending: true }));
      if (!result.error) {
        driverRows = result.data || [];
      }
    }

    driverError = result.error || null;
  }

  const userDriversRes = await safeSelect("users", (q) => q.select("id, full_name, email, phone, role, created_at").order("created_at", { ascending: false }));
  const userDrivers = (userDriversRes.data || [])
    .filter((row) => String(row.role || "").trim().toLowerCase() === "driver")
    .map((row) => ({
      id: row.id,
      full_name: row.full_name,
      email: row.email || "",
      phone: row.phone || "",
      status: "active",
      source: "users"
    }));

  const merged = new Map();

  driverRows.forEach((row) => {
    const key = String(row.email || row.id || "").trim().toLowerCase() || String(row.id || "");
    if (!key) return;
    merged.set(key, {
      ...row,
      email: row.email || "",
      phone: row.phone || "",
      status: row.status || "active",
      source: "drivers"
    });
  });

  userDrivers.forEach((row) => {
    const key = String(row.email || row.id || "").trim().toLowerCase() || String(row.id || "");
    if (!key) return;
    if (merged.has(key)) {
      merged.set(key, {
        ...merged.get(key),
        id: row.id || merged.get(key).id,
        email: row.email || merged.get(key).email || "",
        full_name: row.full_name || merged.get(key).full_name || "",
        phone: row.phone || merged.get(key).phone || ""
      });
      return;
    }
    merged.set(key, row);
  });

  return {
    data: [...merged.values()].sort((a, b) => String(a.full_name || "").localeCompare(String(b.full_name || ""))),
    error: driverError && !(userDriversRes.data || []).length ? driverError : null,
    missing: false
  };
}

async function ensureDriverRow(driverId) {
  const id = String(driverId || "").trim();
  if (!id) return { id: null, error: null };

  const existing = await client
    .from("drivers")
    .select("id, full_name, phone, status")
    .eq("id", id)
    .maybeSingle();

  if (!existing.error && existing.data?.id) {
    return { id: existing.data.id, error: null };
  }

  const userRes = await client
    .from("users")
    .select("id, full_name, email, phone, role")
    .eq("id", id)
    .maybeSingle();

  if (userRes.error) return { id: null, error: userRes.error };
  if (!userRes.data?.id || String(userRes.data.role || "").trim().toLowerCase() !== "driver") {
    return { id: null, error: { message: "Selected driver account has no matching drivers-table record." } };
  }

  const basePayload = {
    id: userRes.data.id,
    full_name: userRes.data.full_name || "Driver",
    phone: userRes.data.phone || null,
    status: "active"
  };

  let insertResult = await client
    .from("drivers")
    .insert({ ...basePayload, email: userRes.data.email || null })
    .select("id")
    .maybeSingle();

  if (insertResult.error) {
    const msg = String(insertResult.error.message || "").toLowerCase();
    if (msg.includes("email")) {
      insertResult = await client
        .from("drivers")
        .insert(basePayload)
        .select("id")
        .maybeSingle();
    }
  }

  if (insertResult.error) {
    const msg = String(insertResult.error.message || "").toLowerCase();
    if (msg.includes("duplicate key") || msg.includes("already exists") || msg.includes("violates unique constraint")) {
      return { id, error: null };
    }
    return { id: null, error: insertResult.error };
  }

  return { id: insertResult.data?.id || id, error: null };
}

export async function assignDriver(orderId, driverId) {
  const ensured = await ensureDriverRow(driverId);
  if (ensured.error) return { data: [], error: ensured.error };
  const finalDriverId = ensured.id || null;

  const updateExisting = await client
    .from("deliveries")
    .update({ driver_id: finalDriverId })
    .eq("order_id", orderId)
    .select("id, order_id, driver_id");

  if (updateExisting.error) return updateExisting;
  if ((updateExisting.data || []).length > 0) return updateExisting;

  const insertResult = await client
    .from("deliveries")
    .insert({ order_id: orderId, driver_id: finalDriverId })
    .select("id, order_id, driver_id");

  if (!insertResult.error) return insertResult;

  const msg = String(insertResult.error?.message || "").toLowerCase();
  if (msg.includes("duplicate key") || msg.includes("already exists") || msg.includes("violates unique constraint")) {
    return client
      .from("deliveries")
      .update({ driver_id: finalDriverId })
      .eq("order_id", orderId)
      .select("id, order_id, driver_id");
  }

  return insertResult;
}

export async function updateDeliveryStatus(orderId, status) {
  const value = String(status || "preparing").trim().toLowerCase();
  const updateExisting = await client
    .from("deliveries")
    .update({ delivery_status: value })
    .eq("order_id", orderId)
    .select("id, order_id, delivery_status");

  if (updateExisting.error) return updateExisting;
  if ((updateExisting.data || []).length > 0) return updateExisting;

  const insertResult = await client
    .from("deliveries")
    .insert({ order_id: orderId, delivery_status: value, driver_id: null })
    .select("id, order_id, delivery_status");

  if (!insertResult.error) return insertResult;

  const msg = String(insertResult.error?.message || "").toLowerCase();
  if (msg.includes("duplicate key") || msg.includes("already exists")) {
    return client
      .from("deliveries")
      .update({ delivery_status: value })
      .eq("order_id", orderId)
      .select("id, order_id, delivery_status");
  }
  return insertResult;
}

export async function listPayments() {
  return safeSelect("payments", (q) => q.select("id, order_id, amount, payment_method, payment_status, created_at").order("created_at", { ascending: false }));
}

export async function updatePaymentStatus(id, status) {
  return client.from("payments").update({ payment_status: status }).eq("id", id);
}

export async function listActivityLogs() {
  return safeSelect("logs", (q) => q.select("id, user_id, action, created_at").order("created_at", { ascending: false }).limit(100));
}

export async function addActivityLog(action, actor = "") {
  const actorEmail = String(actor || "").trim().toLowerCase();
  let userId = null;

  if (actorEmail) {
    const { data } = await client
      .from("users")
      .select("id")
      .eq("email", actorEmail)
      .maybeSingle();
    userId = data?.id || null;
  }

  return client.from("logs").insert({ user_id: userId, action });
}

export async function listSettings() {
  return safeSelect("settings", (q) => q.select("id, key, value").order("key", { ascending: true }));
}

export async function upsertSetting(key, value) {
  return client.from("settings").upsert({ key, value }, { onConflict: "key" });
}
