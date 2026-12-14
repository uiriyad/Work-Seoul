# Wok & Seoul restaurant website

Bilingual (English / বাংলা) website and QR table-ordering menu for a Korean & Chinese restaurant.

- `index.html` – the whole site. Edit `CONFIG` (name, WhatsApp number, site URL, VAT, delivery fee) and `MENU` / `DET` (dishes, prices, ingredients) near the top of the script.
- Table QR codes: open `/#qr` on the live site, set the address and table range, download a card per table. Each code opens `/#table-N`.
- Menu QR (no table): shown in the Visit section and the QR tab on phones; links to `/#menu`.
- App features: `manifest.webmanifest` + `icons/` (installable), `sw.js` (offline and fast repeat visits).
- Orders are sent to the restaurant's WhatsApp with table number, items, add-ons and total.
- Static site, no build step. Deploys on Vercel as-is.
