// Public: dish changes, new dishes and website controls set by staff in the admin portal.
import { wrap, R, J, dbReady, site } from "./_lib.js";

export default wrap(async (req, res) => {
  let out = { ovr: {}, extra: [], site: null, live: false };
  if (dbReady()) {
    const [o, x] = await R([["GET", "menu:ovr"], ["GET", "menu:new"]]);
    out = { ovr: J(o) || {}, extra: J(x) || [], site: await site(), live: true };
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=15, stale-while-revalidate=60");
  res.end(JSON.stringify(out));
});
