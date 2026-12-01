import { get, put } from "@vercel/blob";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";

const PATH = "shop/db.json";
const isObj = x => x && typeof x === "object" && !Array.isArray(x);
const clone = x => JSON.parse(JSON.stringify(x));

function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
function roleOf(pass) {
  const w = process.env.APP_PASSWORD, v = process.env.APP_VIEW_PASSWORD;
  if (!w) return "unconfigured";
  if (pass && same(pass, w)) return "write";
  if (v && pass && same(pass, v)) return "read";
  return null;
}
function merge(a, b) {
  const o = Object.assign({}, a);
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (isObj(v) && v.__delete__ === true) delete o[k];
    else o[k] = isObj(v) && isObj(o[k]) ? merge(o[k], v) : isObj(v) ? merge({}, v) : v;
  }
  return o;
}
function seedDb() {
  let c = {};
  try { c = JSON.parse(readFileSync(new URL("../seed.json", import.meta.url), "utf8")).c || {}; } catch (e) { try { c = JSON.parse(readFileSync(process.cwd() + "/seed.json", "utf8")).c || {}; } catch (e2) {} }
  return { v: 1, c };
}
async function load() {
  const r = await get(PATH, { access: "private", useCache: false });
  if (r && r.statusCode === 200) {
    const text = await new Response(r.stream).text();
    return { db: JSON.parse(text), etag: r.blob.etag };
  }
  const db = seedDb();
  try {
    await put(PATH, JSON.stringify(db), { access: "private", allowOverwrite: false, contentType: "application/json" });
  } catch (e) { /* someone else created it first */ }
  const r2 = await get(PATH, { access: "private", useCache: false });
  const text = await new Response(r2.stream).text();
  return { db: JSON.parse(text), etag: r2.blob.etag };
}
function apply(db, ops) {
  const c = db.c;
  for (const o of ops) {
    const parts = String(o.path || "").split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) { const e = new Error("bad path"); e.code = "invalid_argument"; throw e; }
    const [col, id] = parts;
    c[col] = c[col] || {};
    if (o.op === "set") c[col][id] = clone(o.data || {});
    else if (o.op === "update") {
      if (!(id in c[col])) { const e = new Error("not found"); e.code = "not_found"; throw e; }
      c[col][id] = merge(c[col][id], o.data || {});
    } else if (o.op === "delete") delete c[col][id];
    else { const e = new Error("bad op"); e.code = "invalid_argument"; throw e; }
  }
  db.v = (db.v || 0) + 1;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") { res.status(405).json({ error: "method" }); return; }
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const role = roleOf(body.pass);
  if (role === "unconfigured") { res.status(500).json({ error: "ยังไม่ได้ตั้งรหัสผ่านร้าน (APP_PASSWORD)", code: "unavailable" }); return; }
  if (!role) { res.status(401).json({ error: "auth", code: "permission_denied" }); return; }
  try {
    if (body.action === "check") { res.status(200).json({ role }); return; }
    if (body.action === "read") {
      const { db } = await load();
      if (Number(body.v) === db.v) { res.status(200).json({ role, v: db.v, same: true }); return; }
      res.status(200).json({ role, v: db.v, c: db.c });
      return;
    }
    if (body.action === "write") {
      if (role !== "write") { res.status(403).json({ error: "อ่านได้อย่างเดียว", code: "permission_denied" }); return; }
      const ops = Array.isArray(body.ops) ? body.ops : [];
      let lastErr = null;
      for (let i = 0; i < 8; i++) {
        const { db, etag } = await load();
        try { apply(db, ops); } catch (e) { res.status(e.code === "not_found" ? 404 : 400).json({ error: e.message, code: e.code }); return; }
        try {
          await put(PATH, JSON.stringify(db), { access: "private", allowOverwrite: true, ifMatch: etag, contentType: "application/json" });
          res.status(200).json({ role, v: db.v, c: db.c });
          return;
        } catch (e) {
          lastErr = e;
          const msg = String((e && (e.name || "")) + " " + (e && e.message || "")).toLowerCase();
          if (msg.indexOf("precondition") < 0 && msg.indexOf("etag") < 0 && msg.indexOf("match") < 0) throw e;
          await new Promise(r => setTimeout(r, 40 + Math.random() * 120));
        }
      }
      throw lastErr || new Error("conflict");
    }
    res.status(400).json({ error: "action" });
  } catch (e) {
    console.error("db error", e && e.stack || e);
    res.status(500).json({ error: String(e && e.message || e), code: "unavailable" });
  }
}
