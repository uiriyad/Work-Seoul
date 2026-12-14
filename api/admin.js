// Staff only (except login): everything the admin portal needs, chosen by ?a=action.
import {
  wrap, send, body, R, R1, J, ip, limit, httpErr, day, days, isDay, phone, STATUSES,
  dbReady, smsReady, pwReady, checkPassword, makeSession, cookie, isAdmin,
  menuWithOverrides, settings, buildOrder, saveOrder, sendSms, statCmds, site, SITE_DEFAULT, DISH_FIELDS, baseMenu
} from "./_lib.js";
import { randomBytes } from "node:crypto";

const A = {};

A.status = async req => ({ authed: isAdmin(req), db: dbReady(), sms: smsReady(), password: pwReady() });

A.login = async (req, res) => {
  if (req.method !== "POST") throw httpErr(405, "POST only");
  if (!pwReady()) throw httpErr(503, "Admin password is not set yet. Add ADMIN_PASSWORD in Vercel settings.");
  if (dbReady()) await limit("rl:l:" + ip(req), 8, 900);
  const { password } = await body(req);
  if (!checkPassword(password)) throw httpErr(401, "Wrong password");
  res.setHeader("Set-Cookie", cookie(makeSession(), 12 * 3600));
  return { ok: true };
};
A.logout = async (req, res) => { res.setHeader("Set-Cookie", cookie("", 0)); return { ok: true } };

// cheap check the portal makes every few seconds
A.ver = async () => ({ ver: +(await R1(["GET", "ord:ver"])) || 0 });

A.orders = async req => {
  const u = new URL(req.url, "http://x"); const d = isDay(u.searchParams.get("day")) ? u.searchParams.get("day") : day();
  const [ids, act, ver] = await R([["ZRANGE", "day:" + d, 0, -1], ["SMEMBERS", "active"], ["GET", "ord:ver"]]);
  const all = [...new Set([...(ids || []), ...(act || [])])];
  const raw = all.length ? await R1(["MGET", ...all.map(n => "ord:" + n)]) : [];
  const orders = raw.map(J).filter(Boolean).filter(o => o.day === d || !["done", "cancelled"].includes(o.status)).sort((a, b) => b.ts - a.ts);
  return { day: d, ver: +ver || 0, orders };
};

A.update = async req => {
  const b = await body(req); const n = parseInt(b.n);
  const o = J(await R1(["GET", "ord:" + n])); if (!o) throw httpErr(404, "Order not found");
  const cmds = [];
  if (b.status && STATUSES.includes(b.status) && b.status !== o.status) {
    const wasCancelled = o.status === "cancelled", nowCancelled = b.status === "cancelled";
    if (wasCancelled !== nowCancelled) { // keep daily totals honest
      const s = nowCancelled ? -1 : 1, k = "sum:" + o.day;
      cmds.push(["HINCRBY", k, "orders", s], ["HINCRBY", k, "gross", s * o.total], ["HINCRBY", k, "t_" + o.type, s * o.total], ["HINCRBY", k, "p_" + o.pay, s * o.total], ["HINCRBY", k, "cancelled", -s], ...statCmds(o, s));
      if (o.returning !== undefined && o.phone) cmds.push(["HINCRBY", k, o.returning ? "c_ret" : "c_new", s]);
    }
    o.status = b.status; (o.log = o.log || []).push([b.status, Date.now()]);
    cmds.push(["done", "cancelled"].includes(o.status) ? ["SREM", "active", n] : ["SADD", "active", n]);
  }
  if (typeof b.paid === "boolean") o.paid = b.paid;
  if (b.pay && ["cash", "bkash", "card"].includes(b.pay) && b.pay !== o.pay) {
    const k = "sum:" + o.day;
    if (o.status !== "cancelled") cmds.push(["HINCRBY", k, "p_" + o.pay, -o.total], ["HINCRBY", k, "p_" + b.pay, o.total]);
    o.pay = b.pay;
  }
  if (b.eta !== undefined) o.eta = String(b.eta).slice(0, 20);
  cmds.push(["SET", "ord:" + n, JSON.stringify(o)], ["INCR", "ord:ver"]);
  await R(cmds);
  return { order: o };
};

// a walk-in or phone order typed in by staff
A.create = async req => ({ order: await saveOrder(await buildOrder(await body(req), "counter")) });

async function period(list) {
  const kinds = ["sum", "items", "itemrev", "hours", "tables"];
  const res = await R(list.flatMap(d => kinds.map(k => ["HGETALL", k + ":" + d])));
  const obj = a => { const o = {}; if (Array.isArray(a)) for (let i = 0; i < a.length; i += 2) o[a[i]] = +a[i + 1]; else if (a) for (const k in a) o[k] = +a[k]; return o };
  const add = (t, o) => { for (const k in o) t[k] = (t[k] || 0) + o[k] };
  const out = { daily: [], items: {}, itemrev: {}, hours: {}, tables: {} };
  list.forEach((d, i) => { const g = j => obj(res[i * kinds.length + j]); out.daily.push({ day: d, ...g(0) }); add(out.items, g(1)); add(out.itemrev, g(2)); add(out.hours, g(3)); add(out.tables, g(4)) });
  return out;
}
A.sales = async req => {
  const u = new URL(req.url, "http://x");
  const to = isDay(u.searchParams.get("to")) ? u.searchParams.get("to") : day();
  const from = isDay(u.searchParams.get("from")) ? u.searchParams.get("from") : days(day(Date.now() - 6 * 864e5), to)[0];
  const list = days(from, to);
  const n = list.length;
  const addD = (d, k) => new Date(Date.parse(d + "T00:00:00Z") + k * 864e5).toISOString().slice(0, 10);
  const pto = addD(from, -1), pfrom = addD(from, -n);
  const [cur, prev, st, menu, today] = await Promise.all([period(list), period(days(pfrom, pto)), settings(), menuWithOverrides(), period([day()])]);
  const sumUp = p => p.daily.reduce((t, d) => { for (const k in d) if (k !== "day") t[k] = (t[k] || 0) + d[k]; return t }, {});
  return { from, to, ...cur, total: sumUp(cur), prev: { from: pfrom, to: pto, total: sumUp(prev), daily: prev.daily }, goal: +st.goal || 0, today: sumUp(today),
    dishes: menu.items.filter(i => !i.hide).map(i => ({ id: i.id, en: i.en, cat: i.cat, p: i.p, off: i.off, pop: i.pop })) };
};

A.customers = async () => {
  const ph = await R1(["ZREVRANGE", "custs", 0, 999]);
  const raw = ph && ph.length ? await R1(["MGET", ...ph.map(p => "cust:" + p)]) : [];
  return { customers: raw.map(J).filter(Boolean) };
};
A.customer = async req => { // edit opt-in (e.g. a customer asks to stop offers)
  const b = await body(req); const p = phone(b.phone);
  const c = J(await R1(["GET", "cust:" + p])); if (!c) throw httpErr(404, "Customer not found");
  if (typeof b.optIn === "boolean") c.optIn = b.optIn;
  await R1(["SET", "cust:" + p, JSON.stringify(c)]);
  return { customer: c };
};

function audience(customers, who) {
  const now = Date.now();
  return customers.filter(c => c.optIn && (who === "recent" ? now - c.last < 30 * 864e5 : who === "regular" ? c.orders >= 3 : who === "lapsed" ? now - c.last > 30 * 864e5 : true));
}
A.offer = async req => {
  const b = await body(req); const msg = String(b.message || "").trim().slice(0, 480);
  if (!msg) throw httpErr(400, "Write a message first");
  const { customers } = await A.customers();
  const nums = audience(customers, b.audience).map(c => c.phone);
  if (b.preview) return { count: nums.length, numbers: nums };
  if (!nums.length) throw httpErr(400, "No customers in this group have agreed to get offers yet");
  const r = await sendSms(nums, msg);
  const rec = { ts: Date.now(), message: msg, audience: b.audience || "all", count: nums.length, sent: r.sent, errors: r.errors.slice(0, 3) };
  await R([["LPUSH", "offers", JSON.stringify(rec)], ["LTRIM", "offers", 0, 99]]);
  return rec;
};
A.offers = async () => ({ offers: ((await R1(["LRANGE", "offers", 0, 49])) || []).map(J) });
A.logoffer = async req => { // offer sent by hand from the phone's SMS app
  const b = await body(req);
  const rec = { ts: Date.now(), message: String(b.message || "").slice(0, 480), audience: b.audience || "all", count: +b.count || 0, sent: 0, manual: true, errors: [] };
  await R([["LPUSH", "offers", JSON.stringify(rec)], ["LTRIM", "offers", 0, 99]]);
  return rec;
};

A.menu = async () => menuWithOverrides();
A.setmenu = async req => { // quick price and sold-out changes from the list
  const b = await body(req); const { items, ovr, extra } = await menuWithOverrides();
  const { MENU } = baseMenu();
  for (const ch of (Array.isArray(b.changes) ? b.changes : [])) {
    const m = items.find(x => x.id === ch.id); if (!m) continue;
    const p = parseInt(ch.p);
    if (m.custom) { const e = extra.find(x => x.id === m.id); if (p > 0 && p < 100000) e.p = p; for (const k of ["off", "hide"]) if (typeof ch[k] === "boolean") e[k] = ch[k]; continue }
    const orig = MENU.find(x => x.id === m.id); const o = ovr[m.id] || {};
    if (p > 0 && p < 100000) { if (p === orig.p) delete o.p; else o.p = p }
    for (const k of ["off", "hide"]) if (typeof ch[k] === "boolean") { if (ch[k]) o[k] = true; else delete o[k] }
    if (Object.keys(o).length) ovr[m.id] = o; else delete ovr[m.id];
  }
  await R([["SET", "menu:ovr", JSON.stringify(ovr)], ["SET", "menu:new", JSON.stringify(extra)]]);
  return menuWithOverrides();
};

const clean = (v, n) => String(v ?? "").trim().slice(0, n);
A.savedish = async req => {
  const b = await body(req); const { items, CATS, ovr, extra } = await menuWithOverrides();
  const cats = CATS.map(c => c.id);
  const f = {
    en: clean(b.en, 60), bn: clean(b.bn, 60), de: clean(b.de, 240), db: clean(b.db, 240),
    cat: cats.includes(b.cat) ? b.cat : cats[0], p: Math.max(1, Math.min(99999, parseInt(b.p) || 0)),
    s: Math.max(0, Math.min(3, parseInt(b.s) || 0)), v: !!b.v, pop: !!b.pop, off: !!b.off, hide: !!b.hide
  };
  if (!f.en) throw httpErr(400, "Add the dish name in English");
  if (!f.bn) f.bn = f.en;
  const cmds = [];
  let cur = b.id ? items.find(i => i.id === b.id) : null;
  if (b.id && !cur) throw httpErr(404, "Dish not found");
  // photo: a small data URL made in the browser, or "" to remove it
  if (typeof b.photo === "string") {
    if (cur?.img?.startsWith("/api/img?k=")) cmds.push(["DEL", "img:" + cur.img.split("k=")[1]]);
    if (b.photo) {
      const m = b.photo.match(/^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
      if (!m || m[2].length > 400000) throw httpErr(400, "Photo must be a JPG, PNG or WebP under 300 KB");
      const k = randomBytes(8).toString("hex"); cmds.push(["SET", "img:" + k, JSON.stringify({ t: m[1], b: m[2] })]); f.img = "/api/img?k=" + k;
    } else f.img = "";
  }
  if (!cur || cur.custom) {
    const id = cur ? cur.id : "c" + Date.now().toString(36);
    const dish = { id, ...(cur ? extra.find(e => e.id === id) : {}), ...f };
    const list = cur ? extra.map(e => e.id === id ? dish : e) : [...extra, dish];
    cmds.push(["SET", "menu:new", JSON.stringify(list)]);
  } else {
    const { MENU } = baseMenu();
    const orig = MENU.find(m => m.id === cur.id); const o = {};
    const base = { p: orig.p, en: orig.en, bn: orig.bn, de: orig.de || "", db: orig.db || "", cat: orig.cat, s: orig.s || 0, v: !!orig.v, pop: !!orig.pop, off: false, hide: false, img: orig.img || "" };
    for (const k of DISH_FIELDS) { const v = f[k] !== undefined ? f[k] : (ovr[cur.id] || {})[k]; if (v !== undefined && v !== base[k]) o[k] = v }
    if (Object.keys(o).length) ovr[cur.id] = o; else delete ovr[cur.id];
    cmds.push(["SET", "menu:ovr", JSON.stringify(ovr)]);
  }
  await R(cmds);
  return menuWithOverrides();
};
A.deldish = async req => { // custom dishes are deleted; original dishes go back to how they were
  const b = await body(req); const { items, ovr, extra } = await menuWithOverrides();
  const cur = items.find(i => i.id === b.id); if (!cur) throw httpErr(404, "Dish not found");
  const cmds = [];
  if (cur.img?.startsWith("/api/img?k=")) cmds.push(["DEL", "img:" + cur.img.split("k=")[1]]);
  if (cur.custom) cmds.push(["SET", "menu:new", JSON.stringify(extra.filter(e => e.id !== cur.id))]);
  else { delete ovr[cur.id]; cmds.push(["SET", "menu:ovr", JSON.stringify(ovr)]) }
  await R(cmds);
  return menuWithOverrides();
};

A.site = async () => ({ site: await site() });
A.setsite = async req => {
  const b = await body(req); const cur = await site();
  const two = (x, d, n) => ({ en: clean(x?.en ?? d.en, n), bn: clean(x?.bn ?? d.bn, n) });
  const s = {
    ordering: b.ordering ?? cur.ordering, pauseMsg: two(b.pauseMsg, cur.pauseMsg, 160),
    types: { dine: !!(b.types?.dine ?? cur.types.dine), take: !!(b.types?.take ?? cur.types.take), deliv: !!(b.types?.deliv ?? cur.types.deliv) },
    banner: { on: !!(b.banner?.on ?? cur.banner.on), en: clean(b.banner?.en ?? cur.banner.en, 140), bn: clean(b.banner?.bn ?? cur.banner.bn, 140) },
    phone: clean(b.phone ?? cur.phone, 30), whatsapp: String(b.whatsapp ?? cur.whatsapp).replace(/\D/g, "").slice(0, 15),
    address: two(b.address, cur.address, 160), hours: two(b.hours, cur.hours, 80)
  };
  s.ordering = !!s.ordering;
  await R1(["SET", "site", JSON.stringify(s)]);
  return { site: s };
};

A.settings = async () => ({ settings: await settings() });
A.setsettings = async req => {
  const b = await body(req); const cur = await settings();
  const s = {
    name: String(b.name ?? cur.name).slice(0, 60), address: String(b.address ?? cur.address).slice(0, 200), phone: String(b.phone ?? cur.phone).slice(0, 40),
    bin: String(b.bin ?? cur.bin).slice(0, 40), footer: String(b.footer ?? cur.footer).slice(0, 120),
    vatRate: Math.max(0, Math.min(0.5, +(b.vatRate ?? cur.vatRate) || 0)), deliveryFee: Math.max(0, Math.min(5000, parseInt(b.deliveryFee ?? cur.deliveryFee) || 0)),
    tables: Math.max(1, Math.min(200, parseInt(b.tables ?? cur.tables) || 12)),
    goal: Math.max(0, Math.min(10000000, parseInt(b.goal ?? cur.goal) || 0))
  };
  await R1(["SET", "settings", JSON.stringify(s)]);
  return { settings: s };
};

const PUBLIC = new Set(["status", "login", "logout"]);
const WRITE = new Set(["login", "logout", "update", "create", "customer", "offer", "logoffer", "setmenu", "setsettings", "savedish", "deldish", "setsite"]);

export default wrap(async (req, res) => {
  const a = new URL(req.url, "http://x").searchParams.get("a") || "";
  const fn = Object.hasOwn(A, a) ? A[a] : null;
  if (!fn) throw httpErr(404, "Unknown action");
  if (WRITE.has(a) && req.method !== "POST") throw httpErr(405, "POST only");
  if (!PUBLIC.has(a)) {
    if (!isAdmin(req)) throw httpErr(401, "Please log in");
    if (!dbReady()) throw httpErr(503, "Database not connected");
  }
  send(res, 200, await fn(req, res));
});
