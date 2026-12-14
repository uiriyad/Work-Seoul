// Public: today's prices and sold-out dishes, set by staff in the admin portal.
import { wrap, R1, J, dbReady } from "./_lib.js";

export default wrap(async (req, res) => {
  const ovr = dbReady() ? (J(await R1(["GET", "menu:ovr"])) || {}) : {};
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=20, stale-while-revalidate=60");
  res.end(JSON.stringify({ ovr, live: dbReady() }));
});
