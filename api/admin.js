// Staff only (except login): everything the admin portal needs, chosen by ?a=action.
import {
  wrap, send, body, R, R1, J, ip, limit, httpErr, day, days, isDay, phone, STATUSES,
  dbReady, smsReady, pwReady, checkPassword, makeSession, cookie, isAdmin,
  menuWithOverrides, settings, buildOrder, saveOrder, sendSms
} from "./_lib.js";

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
      cmds.push(["HINCRBY", k, "orders", s], ["HINCRBY", k, "gross", s * o.total], ["HINCRBY", k, "t_" + o.type, s * o.total], ["HINCRBY", k, "p_" + o.pay, s * o.total], ["HINCRBY", k, "cancelled", -s]);
      o.lines.forEach(l => cmds.push(["HINCRBY", "items:" + o.day, l.id, s * l.q]));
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

A.sales = async req => {
  const u = new URL(req.url, "http://x");
  const to = isDay(u.searchParams.get("to")) ? u.searchParams.get("to") : day();
  const from = isDay(u.searchParams.get("from")) ? u.searchParams.get("from") : days(day(Date.now() - 6 * 864e5), to)[0];
  const list = days(from, to);
  const res = await R(list.flatMap(d => [["HGETALL", "sum:" + d], ["HGETALL", "items:" + d]]));
  const obj = a => { const o = {}; if (Array.isArray(a)) for (let i = 0; i < a.length; i += 2) o[a[i]] = +a[i + 1]; else if (a) Object.assign(o, a); return o };
  const daily = list.map((d, i) => ({ day: d, ...obj(res[i * 2]) }));
  const items = {};
  list.forEach((d, i) => { const it = obj(res[i * 2 + 1]); for (const k in it) items[k] = (items[k] || 0) + it[k] });
  return { from, to, daily, items };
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
A.setmenu = async req => {
  const b = await body(req); const { items } = await menuWithOverrides();
  const ovr = J(await R1(["GET", "menu:ovr"])) || {};
  for (const ch of (Array.isArray(b.changes) ? b.changes : [])) {
    const m = items.find(x => x.id === ch.id); if (!m) continue;
    const o = ovr[ch.id] || {};
    if (ch.p !== undefined) { const p = parseInt(ch.p); if (p > 0 && p < 100000) { if (p === m.base) delete o.p; else o.p = p } }
    if (typeof ch.off === "boolean") { if (ch.off) o.off = true; else delete o.off }
    if (Object.keys(o).length) ovr[ch.id] = o; else delete ovr[ch.id];
  }
  await R1(["SET", "menu:ovr", JSON.stringify(ovr)]);
  return menuWithOverrides();
};

A.settings = async () => ({ settings: await settings() });
A.setsettings = async req => {
  const b = await body(req); const cur = await settings();
  const s = {
    name: String(b.name ?? cur.name).slice(0, 60), address: String(b.address ?? cur.address).slice(0, 200), phone: String(b.phone ?? cur.phone).slice(0, 40),
    bin: String(b.bin ?? cur.bin).slice(0, 40), footer: String(b.footer ?? cur.footer).slice(0, 120),
    vatRate: Math.max(0, Math.min(0.5, +(b.vatRate ?? cur.vatRate) || 0)), deliveryFee: Math.max(0, Math.min(5000, parseInt(b.deliveryFee ?? cur.deliveryFee) || 0)),
    tables: Math.max(1, Math.min(200, parseInt(b.tables ?? cur.tables) || 12))
  };
  await R1(["SET", "settings", JSON.stringify(s)]);
  return { settings: s };
};

const PUBLIC = new Set(["status", "login", "logout"]);
const WRITE = new Set(["login", "logout", "update", "create", "customer", "offer", "logoffer", "setmenu", "setsettings"]);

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
