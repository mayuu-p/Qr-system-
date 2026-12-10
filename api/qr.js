import { neon } from "@neondatabase/serverless";

const RESTAURANT_ID = "11111111-1111-4111-8111-111111111111";
const ALLOWED_ORIGINS = new Set(["https://mayuu-p.github.io","https://qr-system-neon-api-git-beast-be9842-mayurpisal627-devs-projects.vercel.app"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function reply(res, status, body, origin) {
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).end();
    res.setHeader("Access-Control-Allow-Origin", origin || "https://mayuu-p.github.io");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
    return res.status(204).end();
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).json({ ok: false, error: "Origin not allowed" });
  if (!process.env.DATABASE_URL) return reply(res, 503, { ok: false, error: "Database is not configured" }, origin);

  try {
    const sql = neon(process.env.DATABASE_URL);
    if (req.method === "GET") {
      const action = String(req.query.action || "");
      if (action === "menu") {
        const tableId = String(req.query.table_id || "");
        if (!UUID.test(tableId)) return reply(res, 400, { ok: false, error: "Invalid table" }, origin);
        const tables = await sql`
          SELECT t.id AS table_id, t.table_number, t.restaurant_id,
                 r.name AS restaurant_name, r.is_active AS restaurant_active,
                 r.payment_methods, r.payment_upi_id, r.payment_payee_name, r.payment_url, r.payment_qr_url,
                 t.is_active AS table_active
          FROM restaurant_tables t
          JOIN restaurants r ON r.id = t.restaurant_id
          WHERE t.id = ${tableId}::uuid AND t.restaurant_id = ${RESTAURANT_ID}::uuid
          LIMIT 1
        `;
        if (!tables.length || !tables[0].table_active || !tables[0].restaurant_active) {
          return reply(res, 404, { ok: false, error: "Table is unavailable" }, origin);
        }
        const items = await sql`
          SELECT id, name, price, category, image_path, is_available
          FROM menu_items
          WHERE restaurant_id = ${RESTAURANT_ID}::uuid AND is_available = true
          ORDER BY category, name
        `;
        return reply(res, 200, { ok: true, table: tables[0], items }, origin);
      }
      if (action === "order") {
        const orderId = String(req.query.order_id || "");
        const tableId = String(req.query.table_id || "");
        if (!UUID.test(orderId) || !UUID.test(tableId)) return reply(res, 400, { ok: false, error: "Invalid order reference" }, origin);
        const orders = await sql`
          SELECT id, table_id, customer_name, status, total, created_at, order_code,
                 accepted_at, edit_count, edit_deadline_at, payment_method, payment_status,
                 accepted_by_name, accepted_by_title
          FROM orders
          WHERE id = ${orderId}::uuid AND table_id = ${tableId}::uuid
            AND restaurant_id = ${RESTAURANT_ID}::uuid
          LIMIT 1
        `;
        if (!orders.length) return reply(res, 404, { ok: false, error: "Order not found" }, origin);
        const items = await sql`
          SELECT item_name, quantity, unit_price
          FROM order_items WHERE order_id = ${orderId}::uuid ORDER BY id
        `;
        const summaries = await sql`
          SELECT public.get_table_order_edit_summary(${orderId}::uuid, ${tableId}::uuid) AS summary
        `;
        return reply(res, 200, { ok: true, order: orders[0], items, edit_summary: summaries[0].summary }, origin);
      }
      return reply(res, 400, { ok: false, error: "Unknown action" }, origin);
    }

    if (req.method === "POST") {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const action = String(body.action || "");
      const orderId = String(body.order_id || "");
      const tableId = String(body.table_id || "");
      if (action === "request_edit" || action === "pause_edit" || action === "resume_edit") {
        if (!UUID.test(orderId) || !UUID.test(tableId)) return reply(res, 400, { ok: false, error: "Invalid order reference" }, origin);
        if (action === "request_edit") {
          const rows = await sql`SELECT public.request_table_order_edit(${orderId}::uuid, ${tableId}::uuid) AS result`;
          return reply(res, 200, { ok: true, result: rows[0].result }, origin);
        }
        if (action === "pause_edit") {
          const paused = await sql`SELECT public.pause_table_order_edit(${orderId}::uuid, ${tableId}::uuid) AS result`;
          return reply(res, 200, { ok: true, result: paused[0].result }, origin);
        }
        if (action === "resume_edit") {
          const resumed = await sql`SELECT public.resume_table_order_edit(${orderId}::uuid, ${tableId}::uuid) AS result`;
          return reply(res, 200, { ok: true, result: resumed[0].result }, origin);
        }
      }
      if (action === "apply_edit") {
        if (!UUID.test(orderId) || !UUID.test(tableId) || !Array.isArray(body.changes) || body.changes.length < 1 || body.changes.length > 50) {
          return reply(res, 400, { ok: false, error: "Invalid order edit" }, origin);
        }
        const edited = await sql`SELECT public.apply_table_order_edit(${orderId}::uuid, ${tableId}::uuid, ${JSON.stringify(body.changes)}::jsonb) AS result`;
        return reply(res, 200, { ok: true, result: edited[0].result }, origin);
      }
      if (action !== "create_order") return reply(res, 400, { ok: false, error: "Unknown action" }, origin);
      const customerName = String(body.customer_name || "").trim();
      const customerPhone = String(body.customer_phone || "").trim();
      const items = body.items;
      if (!UUID.test(tableId)) return reply(res, 400, { ok: false, error: "Invalid table" }, origin);
      if (!customerName || customerName.length > 100) return reply(res, 400, { ok: false, error: "Enter customer name (maximum 100 characters)" }, origin);
      if (customerPhone.length > 30) return reply(res, 400, { ok: false, error: "Invalid phone number" }, origin);
      if (!Array.isArray(items) || items.length < 1 || items.length > 50) return reply(res, 400, { ok: false, error: "Invalid order items" }, origin);
      const paymentMethod = String(body.payment_method || "cash").toLowerCase();
      const requestId = String(body.request_id || "");
      if (!["cash", "upi", "qr"].includes(paymentMethod)) return reply(res, 400, { ok: false, error: "Invalid payment method" }, origin);
      if (!UUID.test(requestId)) return reply(res, 400, { ok: false, error: "Invalid order request ID" }, origin);
      const activeTable = await sql`
        SELECT t.id
        FROM restaurant_tables t
        JOIN restaurants r ON r.id = t.restaurant_id
        WHERE t.id = ${tableId}::uuid
          AND t.restaurant_id = ${RESTAURANT_ID}::uuid
          AND t.is_active = true
          AND r.is_active = true
        LIMIT 1
      `;
      if (!activeTable.length) {
        return reply(res, 409, { ok: false, error: "This table or restaurant is currently unavailable. Please ask staff for an active QR code." }, origin);
      }
      const orderRows = await sql`
        SELECT public.create_order_with_payment(
          ${RESTAURANT_ID}::uuid,
          ${tableId}::uuid,
          ${customerName},
          ${customerPhone},
          ${JSON.stringify(items)}::jsonb,
          ${paymentMethod},
          ${requestId}::uuid
        ) AS order_id
      `;
      return reply(res, 201, { ok: true, order_id: orderRows[0].order_id }, origin);
    }
    return reply(res, 405, { ok: false, error: "Method not allowed" }, origin);
  } catch (error) {
    console.error("QR Neon API error", error);
    return reply(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unexpected server error" }, origin);
  }
}