// Shared helpers for the order API and the admin portal.
// Storage: Upstash Redis over its REST API (added from Vercel > Storage > Upstash Redis).
// Admin login: the ADMIN_PASSWORD environment variable.
// SMS offers (optional): SMS_API_KEY and SMS_SENDER_ID from bulksmsbd.net.
import { readFileSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const env = process.env;
const RURL = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
const RTOK = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
export const dbReady = () => !!(RURL && RTOK) || !!globalThis.__memRedis;
export const smsReady = () => !!(env.SMS_API_KEY && env.SMS_SENDER_ID);
export const pwReady = () => !!env.ADMIN_PASSWORD;

/* ---------- redis ---------- */
// run many commands in one round trip; returns an array of results
export async function R(cmds) {
  if (globalThis.__memRedis) return cmds.map(c => globalThis.__memRedis(c));
  if (!dbReady()) throw httpErr(503, "Database not connected");
  const r = await fetch(RURL.replace(/\/$/, "") + "/pipeline", {
    method: "POST", headers: { Authorization: "Bearer " + RTOK, "Content-Type": "application/json" },
    body: JSON.stringify(cmds.map(c => c.map(String)))
  });
  if (!r.ok) throw httpErr(502, "Database error " + r.status);
  const out = await r.json();
  return out.map(x => { if (x.error) throw httpErr(502, "Database: " + x.error); return x.result; });
}
export const R1 = async c => (await R([c]))[0];
export const J = s => { try { return s ? JSON.parse(s) : null } catch { return null } };

/* ---------- http ---------- */
export function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e }
export function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}
export function wrap(fn) {
  return async (req, res) => {
    try { await fn(req, res) }
    catch (e) { send(res, e.status || 500, { error: e.status ? e.message : "Server error" }); if (!e.status) console.error(e) }
  };
}
export async function body(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return J(req.body) || {};
  let s = ""; for await (const ch of req) { s += ch; if (s.length > 100000) throw httpErr(413, "Too large") }
  return J(s) || {};
}
export const ip = req => String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "x").split(",")[0].trim();
export async function limit(key, max, sec) {
  const [n] = await R([["INCR", key], ["EXPIRE", key, sec, "NX"]]);
  if (n > max) throw httpErr(429, "Too many tries. Please wait a few minutes.");
}

/* ---------- time (Asia/Dhaka, UTC+6) ---------- */
export const day = (ts = Date.now()) => new Date(ts + 6 * 3600e3).toISOString().slice(0, 10);
export function days(from, to) {
  const out = []; let t = Date.parse(from + "T00:00:00Z"); const end = Date.parse(to + "T00:00:00Z");
  while (t <= end && out.length < 370) { out.push(new Date(t).toISOString().slice(0, 10)); t += 864e5 }
  return out;
}
export const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s || "");

/* ---------- phone ---------- */
export function phone(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("01")) d = "88" + d;
  if (d.length === 10 && d.startsWith("1")) d = "880" + d;
  return /^8801[3-9]\d{8}$/.test(d) ? d : "";
}

/* ---------- menu: read from index.html so there is one source of truth ---------- */
let MENU_CACHE = null;
export function baseMenu() {
  if (MENU_CACHE) return MENU_CACHE;
  const here = dirname(fileURLToPath(import.meta.url));
  let html = "";
  for (const p of [join(here, "..", "index.html"), join(process.cwd(), "index.html")]) { try { html = readFileSync(p, "utf8"); break } catch {} }
  const grab = name => { const m = html.match(new RegExp("const " + name + "=(\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\});\\n")); return m ? Function('"use strict";return (' + m[1] + ")")() : null };
  const MENU = grab("MENU") || [], ADD = grab("ADD") || {}, CONFIG = grab("CONFIG") || {};
  MENU_CACHE = { MENU, ADD, CONFIG };
  return MENU_CACHE;
}
export async function menuWithOverrides() {
  const { MENU, ADD } = baseMenu();
  const ovr = J(await R1(["GET", "menu:ovr"])) || {};
  return { items: MENU.map(m => ({ id: m.id, cat: m.cat, en: m.en, bn: m.bn, base: m.p, p: ovr[m.id]?.p ?? m.p, off: !!ovr[m.id]?.off })), ADD, ovr };
}

/* ---------- settings ---------- */
export async function settings() {
  const { CONFIG } = baseMenu();
  const s = J(await R1(["GET", "settings"])) || {};
  return {
    name: CONFIG.name || "Wok & Seoul", address: "", phone: CONFIG.phoneShown || "", bin: "", footer: "Thank you! Come back soon.",
    vatRate: CONFIG.vatRate || 0, deliveryFee: CONFIG.deliveryFee ?? 60, tables: 12, ...s
  };
}

/* ---------- orders ---------- */
export const STATUSES = ["new", "accepted", "preparing", "ready", "done", "cancelled"];
// lines: [{id,q,sp,n,ad}] from the browser. Prices always come from the server menu.
export async function buildOrder(input, source) {
  const { items, ADD } = await menuWithOverrides();
  const st = await settings();
  const type = ["dine", "take", "deliv"].includes(input.type) ? input.type : "dine";
  const lines = [];
  for (const l of (Array.isArray(input.lines) ? input.lines : []).slice(0, 60)) {
    const m = items.find(x => x.id === l.id);
    if (!m) continue;
    if (m.off) throw httpErr(409, `${m.en} is sold out right now`);
    const q = Math.max(1, Math.min(50, parseInt(l.q) || 1));
    const ads = (Array.isArray(l.ad) ? l.ad : []).map(a => (ADD[m.cat] || []).find(x => x[0] === a)).filter(Boolean);
    const unit = m.p + ads.reduce((a, x) => a + x[3], 0);
    lines.push({ id: m.id, en: m.en, bn: m.bn, q, unit, amt: unit * q, sp: ["mild", "regular", "xhot"].includes(l.sp) ? l.sp : "", ad: ads.map(x => x[1]), n: String(l.n || "").slice(0, 140) });
  }
  if (!lines.length) throw httpErr(400, "Your cart is empty");
  const name = String(input.name || "").trim().slice(0, 60);
  const ph = phone(input.phone);
  const table = String(input.table || "").replace(/\D/g, "").slice(0, 3);
  const addr = String(input.addr || "").trim().slice(0, 300);
  if (source === "web") {
    if (!name) throw httpErr(400, "Please add your name");
    if (type === "dine" && !table) throw httpErr(400, "Please add your table number");
    if (type !== "dine" && !ph) throw httpErr(400, "Please add a valid Bangladeshi mobile number");
    if (type === "deliv" && !addr) throw httpErr(400, "Please add your delivery address");
  }
  const sub = lines.reduce((a, l) => a + l.amt, 0);
  const vat = Math.round(sub * (+st.vatRate || 0));
  const fee = type === "deliv" ? +st.deliveryFee || 0 : 0;
  const disc = Math.max(0, Math.min(sub, parseInt(input.disc) || 0));
  return {
    type, table, name, phone: ph, addr, pay: ["cash", "bkash", "card"].includes(input.pay) ? input.pay : "cash",
    optIn: !!(ph && input.optIn), lines, sub, vat, fee, disc, total: sub + vat + fee - disc, source, note: String(input.note || "").slice(0, 200)
  };
}
export async function saveOrder(o) {
  const n = await R1(["INCR", "ord:seq"]);
  const ts = Date.now(), d = day(ts);
  const order = { n, code: "WS-" + String(n).padStart(4, "0"), k: randomBytes(9).toString("base64url"), ts, day: d, status: o.source === "counter" ? "accepted" : "new", paid: false, ...o };
  const cmds = [
    ["SET", "ord:" + n, JSON.stringify(order)],
    ["ZADD", "day:" + d, ts, n],
    ["SADD", "active", n],
    ["INCR", "ord:ver"],
    ["HINCRBY", "sum:" + d, "orders", 1],
    ["HINCRBY", "sum:" + d, "gross", order.total],
    ["HINCRBY", "sum:" + d, "t_" + order.type, order.total],
    ["HINCRBY", "sum:" + d, "p_" + order.pay, order.total],
    ["HINCRBY", "sum:" + d, "s_" + order.source, 1],
    ...order.lines.map(l => ["HINCRBY", "items:" + d, l.id, l.q])
  ];
  if (order.phone) cmds.push(["GET", "cust:" + order.phone]);
  const res = await R(cmds);
  if (order.phone) {
    const c = J(res[res.length - 1]) || { phone: order.phone, first: ts, orders: 0, spent: 0, optIn: false };
    c.name = order.name || c.name; c.orders++; c.spent += order.total; c.last = ts;
    if (order.optIn) c.optIn = true;
    await R([["SET", "cust:" + order.phone, JSON.stringify(c)], ["ZADD", "custs", ts, order.phone]]);
  }
  return order;
}

/* ---------- admin session ---------- */
const key = () => createHash("sha256").update("ws-admin:" + (env.ADMIN_PASSWORD || "")).digest();
export function checkPassword(pw) {
  if (!pwReady()) return false;
  const a = createHash("sha256").update(String(pw || "")).digest(), b = createHash("sha256").update(env.ADMIN_PASSWORD).digest();
  return timingSafeEqual(a, b);
}
export function makeSession() {
  const p = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 3600e3 })).toString("base64url");
  return p + "." + createHmac("sha256", key()).update(p).digest("base64url");
}
export function cookie(token, maxAge) {
  return `wsa=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` + (env.VERCEL ? "; Secure" : "");
}
export function isAdmin(req) {
  if (!pwReady()) return false;
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)wsa=([^;]+)/);
  if (!m) return false;
  const [p, sig] = m[1].split(".");
  if (!p || !sig) return false;
  const good = createHmac("sha256", key()).update(p).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== good.length || !timingSafeEqual(got, good)) return false;
  const d = J(Buffer.from(p, "base64url").toString());
  return !!d && d.exp > Date.now();
}

/* ---------- SMS (bulksmsbd.net) ---------- */
export async function sendSms(numbers, message) {
  if (!smsReady()) throw httpErr(400, "SMS is not set up yet");
  let sent = 0; const errors = [];
  for (let i = 0; i < numbers.length; i += 100) {
    const batch = numbers.slice(i, i + 100);
    const form = new URLSearchParams({ api_key: env.SMS_API_KEY, senderid: env.SMS_SENDER_ID, number: batch.join(","), message });
    try {
      const r = await fetch(env.SMS_API_URL || "https://bulksmsbd.net/api/smsapi", { method: "POST", body: form });
      const t = await r.text(); const j = J(t);
      if (r.ok && (j?.response_code == 202 || /202/.test(t))) sent += batch.length;
      else errors.push((j && (j.error_message || j.response_code)) || t.slice(0, 120) || r.status);
    } catch (e) { errors.push(e.message) }
  }
  return { sent, errors };
}
