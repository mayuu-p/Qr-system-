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

async function getStaff(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, keys());
    const id = String(payload.sub || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = await sql().query(
      "SELECT user_id::text,role,is_active,display_name,title FROM public.staff_members WHERE user_id=$1::uuid AND restaurant_id=$2::uuid AND is_active=true AND role IN ('waiter','kitchen') LIMIT 1",
      [id, RESTAURANT_ID]
    );
    return rows[0] || null;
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
    const staff = await getStaff(req);
    if (!staff) return json(res, 401, { error: "Staff session invalid or expired. Sign in again." }, origin);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "");
    const id = String(body.id || "");

    if (action === "verify") return json(res, 200, { ok: true, staff }, origin);

    if (action === "list_menu_items") {
      const items = await sql().query("SELECT id::text,name,price,category,image_path,is_available FROM public.menu_items WHERE restaurant_id=$1::uuid ORDER BY category,name", [RESTAURANT_ID]);
      return json(res, 200, { ok: true, items }, origin);
    }

    if (action === "list_orders") {
      const orders = await sql().query("SELECT o.id::text,o.order_code,o.table_id::text,o.customer_name,o.customer_phone,o.status,o.total,o.created_at,o.accepted_at,o.edit_count,o.payment_method,o.payment_status,t.table_number FROM public.orders o LEFT JOIN public.restaurant_tables t ON t.id=o.table_id WHERE o.restaurant_id=$1::uuid AND o.status NOT IN ('served','cancelled') ORDER BY o.created_at DESC LIMIT 100", [RESTAURANT_ID]);
      const ids = orders.map(order => order.id);
      const items = ids.length
        ? await sql().query("SELECT order_id::text,item_name,quantity,unit_price FROM public.order_items WHERE order_id=ANY($1::uuid[]) ORDER BY id", [ids])
        : [];
      const tables = await sql().query("SELECT id::text,table_number FROM public.restaurant_tables WHERE restaurant_id=$1::uuid ORDER BY table_number", [RESTAURANT_ID]);
      return json(res, 200, { ok: true, orders, items, tables }, origin);
    }

    if (action === "list_edit_requests") {
      const requests = await sql().query("SELECT r.id::text,r.order_id::text,r.table_id::text,r.restaurant_id::text,r.requested_at,r.status,o.customer_name,o.order_code,o.total,t.table_number FROM public.order_edit_requests r JOIN public.orders o ON o.id=r.order_id LEFT JOIN public.restaurant_tables t ON t.id=r.table_id WHERE r.restaurant_id=$1::uuid AND r.status='pending' ORDER BY r.requested_at ASC", [RESTAURANT_ID]);
      return json(res, 200, { ok: true, requests }, origin);
    }

    if (!/^[0-9a-f-]{36}$/i.test(id)) return json(res, 400, { error: "Invalid record ID." }, origin);

    if (action === "accept_order") {
      const rows = await sql().query(
        "UPDATE public.orders o SET status='accepted',accepted_at=COALESCE(o.accepted_at,now()),accepted_by_name=COALESCE(NULLIF($1,''),$2),accepted_by_title=$3 FROM public.staff_members s WHERE o.id=$4::uuid AND o.restaurant_id=$5::uuid AND o.status='new' AND s.user_id=$6::uuid AND s.restaurant_id=o.restaurant_id AND s.is_active=true AND s.role IN ('waiter','kitchen') RETURNING o.id::text,o.status,o.accepted_at,o.accepted_by_name,o.accepted_by_title",
        [staff.display_name || "", staff.display_name || "Staff", staff.title || null, id, RESTAURANT_ID, staff.user_id]
      );
      if (!rows.length) return json(res, 404, { error: "Order not found or staff access was revoked." }, origin);
      return json(res, 200, { ok: true, order: rows[0] }, origin);
    }

    if (action === "update_order_status" || action === "mark_served") {
      const status = action === "mark_served" ? "served" : String(body.status || "");
      if (!["accepted","preparing","ready","served","cancelled"].includes(status)) return json(res, 400, { error: "Invalid order status." }, origin);
      const rows = await sql().query(
        "UPDATE public.orders o SET status=$1,accepted_at=CASE WHEN $1='accepted' THEN COALESCE(o.accepted_at,now()) ELSE o.accepted_at END FROM public.staff_members s WHERE o.id=$2::uuid AND o.restaurant_id=$3::uuid AND (o.status = ANY($5::text[]) OR o.status=$1) AND s.user_id=$4::uuid AND s.restaurant_id=o.restaurant_id AND s.is_active=true AND s.role IN ('waiter','kitchen') RETURNING o.id::text,o.status,o.accepted_at",
        [status, id, RESTAURANT_ID, staff.user_id, ({accepted:["new"],preparing:["accepted"],ready:["preparing"],served:["ready"],cancelled:["new","accepted","preparing","ready"]})[status]]
      );
      if (!rows.length) return json(res, 409, { error: "Order not found, staff access was revoked, or this status transition is not allowed. Refresh and try again." }, origin);
      return json(res, 200, { ok: true, order: rows[0] }, origin);
    }

    if (action === "respond_edit_request") {
      if (typeof body.allow !== "boolean") return json(res, 400, { error: "Edit decision must be true or false." }, origin);
      const rows = await sql().query(
        "UPDATE public.order_edit_requests r SET status=CASE WHEN $1 THEN 'approved' ELSE 'rejected' END,responded_at=now(),approved_at=CASE WHEN $1 THEN now() ELSE NULL END,approved_until=CASE WHEN $1 THEN now()+interval '2 minutes' ELSE NULL END,responded_by=$2::uuid FROM public.staff_members s WHERE r.id=$3::uuid AND r.restaurant_id=$4::uuid AND r.status='pending' AND s.user_id=$2::uuid AND s.restaurant_id=r.restaurant_id AND s.is_active=true AND s.role IN ('waiter','kitchen') RETURNING r.id::text,r.status,r.approved_until",
        [body.allow, staff.user_id, id, RESTAURANT_ID]
      );
      if (!rows.length) return json(res, 404, { error: "Edit request not found or already handled." }, origin);
      return json(res, 200, { ok: true, request: rows[0] }, origin);
    }

    return json(res, 400, { error: "Unknown staff action." }, origin);
  } catch (error) {
    console.error("Staff order manager error", error);
    return json(res, 500, { error: "Staff request failed. Please retry." }, origin);
  }
}
