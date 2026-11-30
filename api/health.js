import { neon } from "@neondatabase/serverless";

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!process.env.DATABASE_URL) return res.status(503).json({ ok: false, error: "Database is not configured" });
  try {
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`select current_database() as database, now() as server_time`;
    return res.status(200).json({ ok: true, provider: "neon", database: rows[0].database, serverTime: rows[0].server_time });
  } catch (error) {
    console.error("Neon health check failed", error);
    return res.status(503).json({ ok: false, provider: "neon", error: "Database connection failed" });
  }
}
