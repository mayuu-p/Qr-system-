import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

const DATABASE_URL = process.env.DATABASE_URL || "";
const JWKS_URL = process.env.NEON_AUTH_JWKS_URL || "";
const RESTAURANT_ID = "11111111-1111-4111-8111-111111111111";
let sqlClient, jwks;
const sql = () => sqlClient || (sqlClient = neon(DATABASE_URL));
const keys = () => jwks || (jwks = createRemoteJWKSet(new URL(JWKS_URL)));

function json(res, status, data, origin) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (origin === "https://mayuu-p.github.io") {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  return res.status(status).json(data);
}

async function getOwner(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\\s+/i, "");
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
  if (origin && origin !== "https://mayuu-p.github.io") return json(res, 403, { error: "Origin not allowed." }, origin);
  if (req.method === "OPTIONS") {
    if (origin === "https://mayuu-p.github.io") {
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
    const id = String(body.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json(res, 400, { error: "Invalid record ID." }, origin);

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
