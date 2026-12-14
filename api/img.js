// Public: dish photos uploaded in the admin portal.
import { wrap, R1, J, httpErr } from "./_lib.js";

export default wrap(async (req, res) => {
  const k = new URL(req.url, "http://x").searchParams.get("k") || "";
  if (!/^[a-f0-9]{16}$/.test(k)) throw httpErr(404, "Not found");
  const v = J(await R1(["GET", "img:" + k]));
  if (!v) throw httpErr(404, "Not found");
  res.statusCode = 200;
  res.setHeader("Content-Type", v.t);
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.end(Buffer.from(v.b, "base64"));
});
