# Tasa Coffee POS

A working point-of-sale website for a coffee shop, built from the `tasa-pos-design` package.
Plain HTML/CSS/JS (no build step) with **Supabase** as the database.

## Screens

| Screen | What works |
|---|---|
| **Sign in** | Pick your role (Admin, Cashier or Barista), then enter your 4-digit PIN (tap or type). The PIN tells the database which staff member it is, so PINs must be unique within a role. PINs are stored as bcrypt hashes. 5 wrong PINs in a row lock that role's sign-in for 2 minutes. |
| **Order** | Menu by category with photos, search, tap to add, − / + steppers, Dine in / Take out, name on cup, VAT-inclusive totals (`VAT = total × 12 / 112`), Clear, Charge. "Sold-out items" mode lets staff mark items sold out (baristas get this as their **Stock** screen, without the order ticket). The cart survives a page refresh. |
| **Payment** | Cash (quick amounts, change, "Still short" blocks completion), E-wallet QR (shows the shop's QR, reference number required), Card (optional approval code). Prices are re-checked by the server. Saves order + payment in one transaction, prints an 80 mm receipt, sends the order to the bar. |
| **Barista queue** | New → Preparing → Ready → Served, oldest first, "Over 5 min" badge, live updates across devices (Supabase Realtime, with 10-second polling as backup), chime on new orders. |
| **Sales** (admin only) | Today / 7 days / 30 days: sales, orders, average, change vs the previous period, sales by hour or by day, top sellers, payment mix, recent orders with receipt reprint and void, CSV export. |
| **Manage** (admin only) | Menu: add / edit / delete items, upload photos, price, category, availability. Staff: add people, roles, badge color, reset PINs, disable sign-in. Store: name, address, TIN and receipt message, e-wallet QR upload, reload sample sales or clear all sales to go live. |

## What each role can do

| | Admin | Cashier | Barista |
|---|:-:|:-:|:-:|
| Opens on | Order | Order | Queue |
| Take orders, payments, print receipts | ✓ | ✓ | – |
| Move orders through the queue | ✓ | ✓ | ✓ |
| Mark items sold out / back in stock | ✓ | ✓ | ✓ (the **Stock** screen) |
| Sales screen, CSV export, receipt reprint, void | ✓ | – | – |
| Manage (menu, staff, store) | ✓ | – | – |

The database checks the role on every call, so hiding a screen is not the only thing keeping people out.

## Starting staff

| Role to pick | PIN | Signs in as |
|---|---|---|
| Admin | 2468 | Ana P. |
| Cashier | 1234 | Mika R. |
| Barista | 5678 | Joel S. |

Change these in **Manage → Staff** before the shop uses it for real.

## Run it

Any static web server works. From this folder:

```powershell
python -m http.server 5173
```

Then open http://localhost:5173. To put it online, upload the folder to any static host
(Netlify, Vercel, GitHub Pages, cPanel…). Opening `index.html` directly from disk also works.

## Supabase

- Project: `tasa-pos` (`https://vzkqoumkhugefsfkfjnv.supabase.co`), region Singapore.
- Connection settings: `js/config.js` (the publishable key is meant to be public).
- Database: `supabase/migrations/*.sql` (schema, functions, seed data). Run them in order on a new project to rebuild it.
- Photo upload: Edge Function `supabase/functions/upload-menu-photo` → public Storage bucket `menu-photos`.

**Security model.** Every table has row-level security on and no policies, so the public key cannot read or
write any table. The browser can only call the `pos_*` database functions; each one checks the staff
session token and checks the role (see the table above). Supabase's advisor lists these functions as
"callable by anon": that is intended, because each one does its own session check.

## Before going live

1. **Manage → Store**: enter the real store name, address and VAT Reg. TIN; upload the shop's GCash / Maya QR.
2. **Manage → Staff**: add the real staff and change every PIN.
3. **Manage → Menu**: set the real menu, prices and photos.
4. **Manage → Store → Clear all sales and go live** to remove the sample orders.
5. The printed slip is a sales receipt, not a BIR-registered Official Receipt / Sales Invoice. Registering a
   POS with the BIR (permit to use, serial numbers, Z-reading) is a separate process.

Menu photos are from Wikimedia Commons (see `img/CREDITS.txt`); replace them with the shop's own photos any time.
