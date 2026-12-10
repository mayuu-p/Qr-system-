import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

const DATABASE_URL = process.env.DATABASE_URL || "";
const JWKS_URL = process.env.NEON_AUTH_JWKS_URL || "";
const RESTAURANT_ID = "11111111-1111-4111-8111-111111111111";
const ALLOWED_ORIGINS = new Set(["https://mayuu-p.github.io","https://qr-system-neon-api-git-beast-be9842-mayurpisal627-devs-projects.vercel.app"]);
let sqlClient, jwks;
const sql = () => sqlClient || (sqlClient = neon(DATABASE_URL));
const keys = () => jwks || (jwks = createRemoteJWKSet(new URL(JWKS_URL)));

function json(res, status, data, origin) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  return res.status(status).json(data);
}

async function getOwner(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, keys());
    const id = String(payload.sub || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = await sql().query(
      "SELECT s.user_id::text FROM public.staff_members s WHERE s.user_id=$1::uuid AND s.restaurant_id=$2::uuid AND s.role='owner' AND s.is_active=true LIMIT 1",
      [id, RESTAURANT_ID]
    );
    return rows[0] ? id : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  const origin = String(req.headers.origin || "");
  if (origin && !ALLOWED_ORIGINS.has(origin)) return json(res, 403, { error: "Origin not allowed." }, origin);
  if (req.method === "OPTIONS") {
    if (ALLOWED_ORIGINS.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
    return res.status(204).end();
  }
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." }, origin);
  if (!DATABASE_URL || !JWKS_URL) return json(res, 503, { error: "Neon is not configured." }, origin);

  try {
    const ownerId = await getOwner(req);
    if (!ownerId) return json(res, 401, { error: "Owner session invalid or expired. Sign in again." }, origin);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "");
    if (action === "list_menu_items") {
      const items = await sql().query("SELECT id::text,restaurant_id::text,name,price,category,image_path,is_available FROM public.menu_items WHERE restaurant_id=$1::uuid ORDER BY category,name", [RESTAURANT_ID]);
      return json(res, 200, { ok: true, items }, origin);
    }
    if (action === "list_tables") {
      const tables = await sql().query("SELECT id::text,restaurant_id::text,table_number,is_active FROM public.restaurant_tables WHERE restaurant_id=$1::uuid ORDER BY table_number", [RESTAURANT_ID]);
      return json(res, 200, { ok: true, tables }, origin);
    }
    if (action === "list_orders") {
      const listedOrders = await sql().query("SELECT id::text,order_code,table_id::text,customer_name,customer_phone,status,total,created_at,accepted_at,edit_count,payment_method,payment_status FROM public.orders WHERE restaurant_id=$1::uuid ORDER BY created_at DESC LIMIT 200", [RESTAURANT_ID]);
      const ids = listedOrders.map(order => order.id);
      const listedItems = ids.length
        ? await sql().query("SELECT order_id::text,menu_item_id::text,item_name,quantity,unit_price FROM public.order_items WHERE order_id=ANY($1::uuid[]) ORDER BY id", [ids])
        : [];
      return json(res, 200, { ok: true, orders: listedOrders, items: listedItems }, origin);
    }

    const id = String(body.id || "");

    if (action === "save_menu_item") {
      const itemId = id;
      const name = String(body.name || "").trim();
      const category = String(body.category || "").trim();
      const price = Number(body.price);
      const imagePath = body.image_path == null ? null : String(body.image_path).trim();
      const available = body.is_available !== false;
      if (itemId && !/^[0-9a-f-]{36}$/i.test(itemId)) return json(res, 400, { error: "Invalid menu item ID." }, origin);
      if (!name || name.length > 120 || !category || category.length > 80) return json(res, 400, { error: "Food name and category are required and must be within their length limits." }, origin);
      if (!Number.isFinite(price) || price <= 0 || price > 1000000) return json(res, 400, { error: "Enter a valid price greater than zero." }, origin);
      if (imagePath && imagePath.length > 1000) return json(res, 400, { error: "Image path is too long." }, origin);
      const rows = itemId
        ? await sql().query("UPDATE public.menu_items SET name=$1,price=$2,category=$3,image_path=$4,is_available=$5 WHERE id=$6::uuid AND restaurant_id=$7::uuid RETURNING id::text,restaurant_id::text,name,price,category,image_path,is_available", [name, price, category, imagePath, available, itemId, RESTAURANT_ID])
        : await sql().query("INSERT INTO public.menu_items(restaurant_id,name,price,category,image_path,is_available) VALUES($1::uuid,$2,$3,$4,$5,$6) RETURNING id::text,restaurant_id::text,name,price,category,image_path,is_available", [RESTAURANT_ID, name, price, category, imagePath, available]);
      if (!rows.length) return json(res, 404, { error: "Menu item not found." }, origin);
      return json(res, 200, { ok: true, item: rows[0] }, origin);
    }

    if (!/^[0-9a-f-]{36}$/i.test(id)) return json(res, 400, { error: "Invalid record ID." }, origin);

    if (action === "update_order_status") {
      const status = String(body.status || "");
      if (!["new","accepted","preparing","ready","served","cancelled"].includes(status)) return json(res, 400, { error: "Invalid order status." }, origin);
      const allowedFrom = {
        accepted: ["new"],
        preparing: ["accepted"],
        ready: ["preparing"],
        served: ["ready"],
        cancelled: ["new", "accepted", "preparing", "ready"]
      };
      const rows = await sql().query(
        "UPDATE public.orders SET status=$1,accepted_at=CASE WHEN $1='accepted' THEN COALESCE(accepted_at,now()) ELSE accepted_at END WHERE id=$2::uuid AND restaurant_id=$3::uuid AND (status = ANY($4::text[]) OR status=$1) RETURNING id::text,status,accepted_at",
        [status, id, RESTAURANT_ID, allowedFrom[status]]
      );
      if (!rows.length) return json(res, 409, { error: "Order not found or this status transition is not allowed. Refresh the order list and try again." }, origin);
      return json(res, 200, { ok: true, order: rows[0] }, origin);
    }
    if (action === "delete_menu_item") {
      const rows = await sql().query("DELETE FROM public.menu_items WHERE id=$1::uuid AND restaurant_id=$2::uuid RETURNING id::text", [id, RESTAURANT_ID]);
      if (!rows.length) return json(res, 404, { error: "Menu item not found." }, origin);
      return json(res, 200, { ok: true, deleted_id: rows[0].id }, origin);
    }
    if (action === "mark_payment_received") {
      const rows = await sql().query(
        "UPDATE public.orders SET payment_status='paid' WHERE id=$1::uuid AND restaurant_id=$2::uuid RETURNING id::text,payment_status",
        [id, RESTAURANT_ID]
      );
      if (!rows.length) return json(res, 404, { error: "Order not found." }, origin);
      return json(res, 200, { ok: true, order: rows[0] }, origin);
    }

    if (action === "set_menu_availability") {
      if (typeof body.available !== "boolean") return json(res, 400, { error: "Availability must be true or false." }, origin);
      const rows = await sql().query(
        "UPDATE public.menu_items SET is_available=$1 WHERE id=$2::uuid AND restaurant_id=$3::uuid RETURNING id::text,is_available",
        [body.available, id, RESTAURANT_ID]
      );
      if (!rows.length) return json(res, 404, { error: "Menu item not found." }, origin);
      return json(res, 200, { ok: true, item: rows[0] }, origin);
    }

    if (action === "set_table_active") {
      if (typeof body.active !== "boolean") return json(res, 400, { error: "Table status must be true or false." }, origin);
      const rows = await sql().query(
        "UPDATE public.restaurant_tables SET is_active=$1 WHERE id=$2::uuid AND restaurant_id=$3::uuid RETURNING id::text,is_active",
        [body.active, id, RESTAURANT_ID]
      );
      if (!rows.length) return json(res, 404, { error: "Restaurant table not found." }, origin);
      return json(res, 200, { ok: true, table: rows[0] }, origin);
    }

    return json(res, 400, { error: "Unknown catalog action." }, origin);
  } catch (error) {
    console.error("Neon catalog manager error", error);
    return json(res, 500, { error: "Could not update restaurant settings. Please retry." }, origin);
  }
}
