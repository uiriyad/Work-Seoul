# Wok & Seoul restaurant website

Bilingual (English / বাংলা) website and QR table-ordering menu for a Korean & Chinese restaurant.

- `index.html` – the whole site. Edit `CONFIG` (name, WhatsApp number, site URL, VAT, delivery fee) and `MENU` / `DET` (dishes, prices, ingredients) near the top of the script.
- Table QR codes: open `/#qr` on the live site, set the address and table range, download a card per table. Each code opens `/#table-N`.
- Menu QR (no table): shown in the Visit section and the QR tab on phones; links to `/#menu`.
- App features: `manifest.webmanifest` + `icons/` (installable), `sw.js` (offline and fast repeat visits).
- Orders are sent to the restaurant's WhatsApp with table number, items, add-ons and total.
- Static site, no build step. Deploys on Vercel as-is.

## Admin portal (`/admin`)

Staff log in at `/admin` (also linked as "Staff login" in the footer). It has:

- **Orders**: live orders from the website and QR tables, with a sound for new ones. Move each order through Accept, Cooking, Ready and Complete; mark paid; print an invoice or a kitchen slip; message the customer on WhatsApp.
- **New order**: type in walk-in or phone orders so they count in sales.
- **Sales**: today, 7 days, 30 days or a custom range, by order type, by payment, top dishes, and a CSV download.
- **Customers**: everyone who ordered with a mobile number, with their order count and spend. CSV download.
- **Offers**: SMS offers to customers who ticked "Send me offers by SMS". Sends automatically when an SMS gateway is connected; otherwise copy the numbers or open the phone's SMS app.
- **Menu**: change prices and mark dishes sold out. The website picks it up within a minute.
- **Settings**: invoice details (name, address, phone, BIN), VAT, delivery fee.

### One-time setup in Vercel

1. **Database**: Vercel project → Storage → Create → Upstash Redis (free plan, pick the Mumbai region, next to the functions in bom1) → connect it to this project. This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
2. **Password**: Vercel project → Settings → Environment Variables → add `ADMIN_PASSWORD` (mark it Sensitive).
3. **SMS (optional)**: open an account at bulksmsbd.net and add `SMS_API_KEY` and `SMS_SENDER_ID`.
4. Redeploy.

Until the database is connected, website orders fall back to WhatsApp as before.

The API lives in `api/` (`order.js`, `menu.js`, `admin.js`, shared code in `_lib.js`). Menu prices are read from `index.html`, so there is only one menu to edit.
