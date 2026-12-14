// Public: place an order (POST) and check its status (GET ?n=12&k=token).
import { wrap, send, body, R1, J, ip, limit, buildOrder, saveOrder, httpErr } from "./_lib.js";

export default wrap(async (req, res) => {
  if (req.method === "POST") {
    await limit("rl:o:" + ip(req), 12, 900);
    const o = await saveOrder(await buildOrder(await body(req), "web"));
    return send(res, 201, { n: o.n, code: o.code, k: o.k, total: o.total, sub: o.sub, vat: o.vat, fee: o.fee, lines: o.lines, status: o.status });
  }
  if (req.method === "GET") {
    const u = new URL(req.url, "http://x");
    const n = parseInt(u.searchParams.get("n")), k = u.searchParams.get("k") || "";
    const o = J(await R1(["GET", "ord:" + n]));
    if (!o || o.k !== k) throw httpErr(404, "Order not found");
    return send(res, 200, { n: o.n, code: o.code, status: o.status, paid: o.paid, eta: o.eta || null });
  }
  throw httpErr(405, "Method not allowed");
});
