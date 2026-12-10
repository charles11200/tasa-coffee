/* Tasa Coffee POS — app logic.
   Screens: Sign in → Order → Payment → Barista queue, plus Sales and Manage.
   All data lives in Supabase and is reached through the pos_* database functions (see supabase/). */
(() => {
'use strict';

// ======================================================================
// Setup and helpers
// ======================================================================
const CFG = window.TASA_CONFIG;
const TZ = CFG.TIME_ZONE || 'Asia/Manila';
const VAT_RATE = 0.12;
const LATE_AFTER_MIN = 5;
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_KEY, { auth: { persistSession: false } });

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const peso = (n) => '₱' + Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pesoShort = (n) => '₱' + Math.round(Number(n || 0)).toLocaleString('en-PH');
const round2 = (n) => Math.round(n * 100) / 100;
const vatOf = (total) => round2(total * VAT_RATE / (1 + VAT_RATE));
const ROLE_LABEL = { manager: 'Admin', cashier: 'Cashier', barista: 'Barista' };
const METHOD_LABEL = { cash: 'Cash', ewallet: 'E-wallet QR', card: 'Card' };
const STATUS_LABEL = { new: 'New', preparing: 'Preparing', ready: 'Ready', served: 'Served', void: 'Void' };
const SWATCHES = ['#A8501C', '#2F6B4F', '#5A3920', '#7A3A0E', '#2F5242', '#231A14', '#8F4217', '#5C5047'];

const fmt = {
  date: new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' }),
  time: new Intl.DateTimeFormat('en-PH', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }),
  dateTime: new Intl.DateTimeFormat('en-PH', { timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
  hour: new Intl.DateTimeFormat('en-PH', { timeZone: TZ, hour: 'numeric', hour12: false }),
};
const dateLabel = (d = new Date()) => fmt.date.format(d).replace(',', ',');
const timeLabel = (d = new Date()) => fmt.time.format(d);

const ART = {
  hot: '<svg width="64" height="64" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 26h32v12a14 14 0 0 1-14 14h-4a14 14 0 0 1-14-14z"/><path d="M44 30h3a6 6 0 0 1 0 12h-3"/><path d="M22 8c-3 4 3 6 0 10M32 8c-3 4 3 6 0 10"/></svg>',
  iced: '<svg width="64" height="64" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 16h30l-4 36a3 3 0 0 1-3 3H24a3 3 0 0 1-3-3z"/><path d="M19.5 26h25"/><path d="M36 16l7-9"/><rect x="25" y="32" width="8" height="8" rx="1.5"/><rect x="34" y="40" width="7" height="7" rx="1.5"/></svg>',
  pastry: '<svg width="64" height="64" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 42c0-12 10-20 24-20s24 8 24 20c0 4-4 6-8 6H16c-4 0-8-2-8-6z"/><path d="M22 27l-2 21M32 24v24M42 27l2 21"/></svg>',
};
// Photo with the line-art icon underneath: if the photo fails to load the icon shows instead.
const artHtml = (p) => `${ART[p.kind] || ART.hot}${p.image_url ? `<img src="${esc(p.image_url)}" alt="" loading="lazy" onerror="this.remove()">` : ''}`;

function toast(msg, type) {
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' error' : '');
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

function confirmBox(title, text, okLabel = 'OK') {
  return new Promise((resolve) => {
    const dlg = $('confirmDlg');
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmOk').textContent = okLabel;
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.showModal();
  });
}

// Calls a pos_* database function. Signs the user out if their session ran out.
// Calls that change money or wipe data are never retried automatically, so a payment can't be saved twice.
const NO_RETRY = new Set(['pos_place_order', 'pos_reset_sales']);
const isNetErr = (error) => /Failed to fetch|NetworkError|network|Load failed/i.test(error?.message || '');
async function rpc(fn, args = {}, { quiet = false } = {}) {
  let { data, error } = await sb.rpc(fn, args);
  for (let i = 0; error && isNetErr(error) && !NO_RETRY.has(fn) && i < 2; i++) {
    await new Promise((r) => setTimeout(r, 600 * (i + 1)));
    ({ data, error } = await sb.rpc(fn, args));
  }
  if (error) {
    const msg = error.message || 'Something went wrong.';
    if (msg.includes('SESSION_EXPIRED')) {
      if (session) { toast('Your session ended. Please sign in again.', 'error'); signOut(false); }
      throw new Error('Session expired');
    }
    if (!quiet) console.error(fn, error);
    const nice = isNetErr(error)
      ? (fn === 'pos_place_order'
        ? 'Lost connection while saving. Check Sales → Recent orders before charging again.'
        : 'No connection to the server. Check the internet and try again.')
      : msg;
    throw new Error(nice);
  }
  return data;
}

// ======================================================================
// State
// ======================================================================
let session = JSON.parse(localStorage.getItem('tasa.session') || 'null'); // { token, staff }
let settings = {};
let categories = [];
let products = [];
let byId = {};
let nextNumber = null;

const order = Object.assign({ cat: null, type: 'dine', cup: '', cart: {}, search: '' },
  JSON.parse(sessionStorage.getItem('tasa.order') || '{}'));
const saveOrder = () => sessionStorage.setItem('tasa.order', JSON.stringify({ cat: order.cat, type: order.type, cup: order.cup, cart: order.cart }));

// ======================================================================
// Live updates between devices (Supabase Realtime broadcast) + polling fallback
// ======================================================================
let channel = null;
let liveOk = false;
function connectLive() {
  if (channel) return;
  channel = sb.channel('tasa-pos', { config: { broadcast: { self: false } } })
    .on('broadcast', { event: 'orders' }, () => { refreshQueue(); if (current === 'sales') loadSales(true); if (current === 'order') refreshNextNumber(); })
    .on('broadcast', { event: 'menu' }, () => loadBootstrap(true))
    .subscribe((status) => { liveOk = status === 'SUBSCRIBED'; renderLive(); });
}
function announce(event) {
  if (channel && liveOk) channel.send({ type: 'broadcast', event, payload: { at: Date.now() } });
}
function renderLive() {
  const b = $('liveBadge');
  b.classList.toggle('off', !liveOk);
  b.querySelector('span').textContent = liveOk ? 'Live' : 'Reconnecting…';
}

// ======================================================================
// Router
// ======================================================================
const VIEWS = ['order', 'payment', 'queue', 'sales', 'manage'];
// What each role may open. The database enforces the same limits; this only keeps the screens tidy.
//   Admin: everything. Cashier: orders, payments, queue (no Sales). Barista: queue + sold-out list ("order" in stock mode).
const ROLE_VIEWS = {
  manager: ['order', 'payment', 'queue', 'sales', 'manage'],
  cashier: ['order', 'payment', 'queue'],
  barista: ['queue', 'order'],
};
const isBarista = () => session?.staff.role === 'barista';
const homeView = () => (isBarista() ? 'queue' : 'order');
let current = null;

function route() {
  if (!session) { showLogin(); return; }
  let view = (location.hash.replace(/^#\/?/, '') || '').split('?')[0];
  if (!VIEWS.includes(view) || !ROLE_VIEWS[session.staff.role]?.includes(view)) view = homeView();
  if (view === 'payment' && cartCount() === 0) view = 'order';
  if (location.hash !== '#/' + view) history.replaceState(null, '', '#/' + view);

  $('screen-login').hidden = true;
  $('screen-app').hidden = false;
  current = view;
  VIEWS.forEach((v) => { $('view-' + v).hidden = v !== view; });
  const navKey = view === 'payment' ? 'order' : view; // Payment is part of the Order flow
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === navKey) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.title = `${settings.shop_name || 'Tasa'} POS · ${{ order: isBarista() ? 'Menu stock' : 'New order', payment: 'Payment', queue: 'Barista queue', sales: 'Sales', manage: 'Manage' }[view]}`;
  window.scrollTo(0, 0);

  if (view === 'order') enterOrder();
  if (view === 'payment') enterPayment();
  if (view === 'queue') enterQueue();
  if (view === 'sales') loadSales();
  if (view === 'manage') enterManage();
}
window.addEventListener('hashchange', route);

// ======================================================================
// Sign in
// ======================================================================
// Staff sign in by role, then PIN. The PIN tells the database which person it is.
const ROLE_ICON = {
  manager: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>',
  cashier: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/></svg>',
  barista: '<svg width="20" height="20" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 26h32v12a14 14 0 0 1-14 14h-4a14 14 0 0 1-14-14z"/><path d="M44 30h3a6 6 0 0 1 0 12h-3"/></svg>',
};
const ROLE_COLOR = { manager: '#5A3920', cashier: '#A8501C', barista: '#2F6B4F' };
let roles = [];
let selectedRole = null;
let pin = '';
let signingIn = false;

async function showLogin() {
  current = null;
  $('screen-app').hidden = true;
  $('screen-login').hidden = false;
  document.title = `${settings.shop_name || 'Tasa'} POS · Sign in`;
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  pin = ''; renderDots(); $('pinMsg').textContent = '';
  tickClock();
  try {
    const data = await rpc('pos_roles');
    roles = data.roles;
    if (data.shop_name) setShopName(data.shop_name);
    const last = localStorage.getItem('tasa.lastRole');
    if (!roles.includes(selectedRole)) selectedRole = roles.includes(last) ? last : roles.includes('cashier') ? 'cashier' : roles[0];
    renderRoles();
  } catch (e) {
    $('pinMsg').textContent = e.message;
  }
}

function renderRoles() {
  $('staffList').innerHTML = roles.map((r) => `
    <button type="button" data-role="${r}" aria-pressed="${r === selectedRole}">
      <span class="avatar" style="background:${ROLE_COLOR[r]}">${ROLE_ICON[r]}</span>${ROLE_LABEL[r]}
    </button>`).join('');
}
function renderDots() {
  $('dots').innerHTML = [0, 1, 2, 3].map((i) => `<span class="dot${i < pin.length ? ' filled' : ''}"></span>`).join('')
    + `<span class="sr-only">${pin.length} of 4 digits entered</span>`;
}
function pressDigit(d) {
  if (signingIn || pin.length >= 4) return;
  pin += d; $('pinMsg').textContent = ''; renderDots();
  if (pin.length === 4) setTimeout(signIn, 150);
}
function backspace() { if (!signingIn) { pin = pin.slice(0, -1); renderDots(); } }

async function signIn() {
  if (signingIn) return;
  if (!selectedRole) { $('pinMsg').textContent = 'Pick your role first.'; return; }
  if (pin.length !== 4) { $('pinMsg').textContent = 'Enter all 4 digits of your PIN.'; shake(); return; }
  signingIn = true;
  $('signinBtn').setAttribute('aria-disabled', 'true');
  $('signinBtn').textContent = 'Signing in…';
  try {
    const res = await rpc('pos_sign_in_role', { p_role: selectedRole, p_pin: pin });
    if (!res.ok) { $('pinMsg').textContent = res.error; pin = ''; renderDots(); shake(); return; }
    session = { token: res.token, staff: res.staff };
    localStorage.setItem('tasa.session', JSON.stringify(session));
    localStorage.setItem('tasa.lastRole', selectedRole);
    pin = ''; renderDots();
    await startApp();
    location.hash = res.staff.role === 'barista' ? '#/queue' : '#/order';
    route();
    toast(`Welcome, ${res.staff.name.split(' ')[0]}! Signed in as ${ROLE_LABEL[res.staff.role]}.`);
  } catch (e) {
    $('pinMsg').textContent = e.message; pin = ''; renderDots(); shake();
  } finally {
    signingIn = false;
    $('signinBtn').removeAttribute('aria-disabled');
    $('signinBtn').textContent = 'Sign in and open register';
  }
}
function shake() { const d = $('dots'); d.classList.remove('shake'); void d.offsetWidth; d.classList.add('shake'); }

async function signOut(callServer = true) {
  const token = session?.token;
  session = null;
  localStorage.removeItem('tasa.session');
  stopQueuePolling();
  if (callServer && token) rpc('pos_sign_out', { p_token: token }, { quiet: true }).catch(() => {});
  showLogin();
}

$('staffList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-role]');
  if (!b) return;
  selectedRole = b.dataset.role; pin = ''; $('pinMsg').textContent = '';
  renderRoles(); renderDots();
});
$('keypad').addEventListener('click', (e) => {
  const k = e.target.closest('.key');
  if (!k) return;
  if ('del' in k.dataset) backspace();
  else if ('clear' in k.dataset) { pin = ''; renderDots(); }
  else pressDigit(k.textContent.trim());
});
$('signinForm').addEventListener('submit', (e) => { e.preventDefault(); signIn(); });
document.addEventListener('keydown', (e) => {
  if ($('screen-login').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^\d$/.test(e.key)) { e.preventDefault(); pressDigit(e.key); }
  else if (e.key === 'Backspace') { e.preventDefault(); backspace(); }
});
$('lockBtn').addEventListener('click', () => signOut(true));

function tickClock() {
  const now = new Date();
  const h = Number(fmt.hour.format(now)) % 24;
  $('greeting').textContent = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  $('heroClock').innerHTML = `${timeLabel(now)}<small>${dateLabel(now)}</small>`;
  if (current === 'order') $('orderSubtitle').textContent = `${dateLabel(now)} · ${timeLabel(now)} · ${ROLE_LABEL[session.staff.role]} ${session.staff.name}`;
}
setInterval(tickClock, 15000);

function setShopName(name) {
  document.querySelectorAll('[data-shop-name]').forEach((el) => { el.textContent = name; });
}

// ======================================================================
// Start-up: menu, settings, next order number
// ======================================================================
async function loadBootstrap(silent) {
  const data = await rpc('pos_bootstrap', { p_token: session.token });
  session.staff = data.staff;
  localStorage.setItem('tasa.session', JSON.stringify(session));
  settings = data.settings || {};
  categories = data.categories;
  products = data.products.map((p) => ({ ...p, price: Number(p.price) }));
  byId = Object.fromEntries(products.map((p) => [p.id, p]));
  nextNumber = data.next_number;
  // Drop cart lines for items that were removed from the menu.
  Object.keys(order.cart).forEach((id) => { if (!byId[id]) delete order.cart[id]; });
  if (!order.cat || !categories.some((c) => c.id === order.cat)) order.cat = categories[0]?.id;
  saveOrder();
  applySettings();
  $('navManage').hidden = session.staff.role !== 'manager';
  $('navSales').hidden = session.staff.role !== 'manager';
  $('navOrderLabel').textContent = isBarista() ? 'Stock' : 'Order';
  const u = $('railUser');
  u.textContent = session.staff.initials; u.style.background = session.staff.color;
  u.title = `${session.staff.name} · ${ROLE_LABEL[session.staff.role]}`;
  if (silent) {
    if (current === 'order') { renderCats(); renderProducts(false); renderTicket(); }
    if (current === 'payment') renderPayment();
    if (current === 'manage') renderManage();
  }
}
function applySettings() {
  setShopName(settings.shop_name || 'Tasa Coffee');
  $('ewalletName').textContent = settings.ewallet_name || 'E-wallet';
  const qr = settings.ewallet_qr || 'img/sample-qr.svg';
  $('qrImg').src = qr; $('sQrPreview').src = qr;
}
async function refreshNextNumber() {
  try { const d = await rpc('pos_bootstrap', { p_token: session.token }, { quiet: true }); nextNumber = d.next_number; $('orderNo').textContent = '#' + nextNumber; } catch { /* ignore */ }
}

async function startApp() {
  await loadBootstrap(false);
  connectLive();
  startQueuePolling();
}

// ======================================================================
// Order screen
// ======================================================================
let shownLineIds = new Set(Object.keys(order.cart));
let availMode = false;

function cartCount() { return Object.values(order.cart).reduce((a, b) => a + b, 0); }
function cartTotal() { return Object.entries(order.cart).reduce((t, [id, q]) => t + (byId[id] ? byId[id].price * q : 0), 0); }

function enterOrder() {
  // Baristas get the menu as a sold-out list only: no ticket, no charging.
  const stock = isBarista();
  $('view-order').classList.toggle('stock-only', stock);
  $('orderTitle').textContent = stock ? 'Menu stock' : 'New order';
  $('availToggle').hidden = stock;
  $('availDone').hidden = stock;
  availMode = stock;
  $('availToggle').setAttribute('aria-pressed', stock);
  $('availBar').hidden = !stock;
  tickClock();
  $('orderNo').textContent = '#' + (nextNumber ?? '—');
  $('cup').value = order.cup;
  $('orderType').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x.dataset.type === order.type));
  renderCats();
  renderProducts(true);
  renderTicket();
}

function renderCats() {
  $('cats').innerHTML = categories.map((c) =>
    `<button type="button" class="pill" data-cat="${c.id}" aria-pressed="${!order.search && c.id === order.cat}">${esc(c.name)}</button>`).join('');
}

// Rebuilding the grid replays the staggered "rise" entrance (on load and on category change).
function renderProducts(animate) {
  const q = order.search.trim().toLowerCase();
  const list = q ? products.filter((p) => p.name.toLowerCase().includes(q)) : products.filter((p) => p.category_id === order.cat);
  $('products').classList.toggle('editing', availMode);
  $('products').innerHTML = list.length ? list.map((p, i) => {
    const out = !p.is_available;
    const label = availMode ? `${out ? 'Mark back in stock' : 'Mark sold out'}: ${p.name}` : out ? `${p.name}, sold out` : `Add ${p.name}, ${peso(p.price)}`;
    return `
    <button type="button" class="tile${out ? ' soldout' : ''}" data-id="${p.id}" aria-label="${esc(label)}" ${out && !availMode ? 'aria-disabled="true"' : ''}
      style="${animate ? `animation-delay:${i * 35}ms` : 'animation:none'}">
      <div class="tile-art ${p.kind}">${artHtml(p)}</div>
      <div class="tile-body"><span class="tile-name">${esc(p.name)}</span><span class="tile-price num">${peso(p.price)}</span></div>
      ${out ? '<span class="soldout-tag">Sold out</span>' : ''}
      <span class="badge-slot"></span>
    </button>`;
  }).join('') : `<p class="no-results">No items match “${esc(order.search)}”.</p>`;
  renderBadges();
}

// Updates quantity badges in place, so adding an item does not replay the grid animation.
function renderBadges() {
  document.querySelectorAll('#products .tile').forEach((tile) => {
    const qty = order.cart[tile.dataset.id] || 0;
    const slot = tile.querySelector('.badge-slot');
    const badge = slot.querySelector('.badge');
    if (!qty) { slot.innerHTML = ''; return; }
    if (badge) badge.textContent = qty;
    else slot.innerHTML = `<span class="badge num">${qty}</span>`;
  });
}

function renderTicket() {
  const ids = Object.keys(order.cart);
  let total = 0, count = 0;
  $('lines').innerHTML = ids.length ? ids.map((id) => {
    const m = byId[id], q = order.cart[id];
    total += m.price * q; count += q;
    const isNew = !shownLineIds.has(id);
    return `
      <div class="line${isNew ? ' new' : ''}">
        <div class="row"><span class="line-name">${esc(m.name)}${m.is_available ? '' : ' <span class="status-tag s-void">Sold out</span>'}</span><span class="num" style="font-weight:600;font-size:15px">${peso(m.price * q)}</span></div>
        <div class="row">
          <span class="line-unit num">${peso(m.price)} each</span>
          <div class="stepper">
            <button type="button" data-dec="${id}" aria-label="Remove one ${esc(m.name)}">−</button>
            <span class="qty num">${q}</span>
            <button type="button" data-inc="${id}" aria-label="Add one ${esc(m.name)}">+</button>
          </div>
        </div>
      </div>`;
  }).join('') : '<p class="empty">No items yet. Tap a drink to add it.</p>';
  shownLineIds = new Set(ids);

  // Prices are VAT-inclusive: VAT = total × 12 / 112.
  const vat = vatOf(total);
  $('itemCount').textContent = count + (count === 1 ? ' item' : ' items');
  $('net').textContent = peso(total - vat);
  $('vat').textContent = peso(vat);
  $('total').textContent = peso(total);
  $('chargeTotal').textContent = peso(total);
  $('chargeBtn').setAttribute('aria-disabled', count === 0);
  $('clear').disabled = count === 0;
  $('cartJump').hidden = count === 0;
  $('cartJumpCount').textContent = `View order · ${count} item${count === 1 ? '' : 's'}`;
  $('cartJumpTotal').textContent = peso(total);
}
$('cartJump').addEventListener('click', () => $('ticketPanel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
// Netlify's free plan adds a "Powered by Netlify" badge (an iframe) in the bottom-right corner.
// When it shows up, add a class so the Charge button, "View order" bar and toasts move above it.
(function watchHostBadge() {
  const check = () => document.body.classList.toggle('has-badge', !!document.getElementById('nl-badge-frame'));
  check();
  new MutationObserver(check).observe(document.body, { childList: true });
})();
// On phones the ticket sits below the menu; hide the "View order" shortcut once the ticket is visible.
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([e]) => document.body.classList.toggle('ticket-in-view', e.isIntersecting), { threshold: 0.15 })
    .observe($('ticketPanel'));
}

function changeQty(id, delta) {
  const next = (order.cart[id] || 0) + delta;
  if (next <= 0) delete order.cart[id]; else order.cart[id] = Math.min(next, 99);
  saveOrder(); renderBadges(); renderTicket();
}

$('cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (!b || (b.dataset.cat === order.cat && !order.search)) return;
  order.cat = b.dataset.cat; order.search = ''; $('menuSearch').value = '';
  saveOrder(); renderCats(); renderProducts(true);
});
$('menuSearch').addEventListener('input', (e) => { order.search = e.target.value; renderCats(); renderProducts(true); });
$('products').addEventListener('click', async (e) => {
  const t = e.target.closest('.tile');
  if (!t) return;
  const p = byId[t.dataset.id];
  if (availMode) {
    const next = !p.is_available;
    try {
      await rpc('pos_set_available', { p_token: session.token, p_product: p.id, p_available: next });
      p.is_available = next;
      renderProducts(false); renderTicket();
      toast(`${p.name} ${next ? 'is back in stock' : 'marked sold out'}`);
      announce('menu');
    } catch (err) { toast(err.message, 'error'); }
    return;
  }
  if (!p.is_available) { toast(`${p.name} is sold out`, 'error'); return; }
  changeQty(p.id, 1);
});
$('lines').addEventListener('click', (e) => {
  const dec = e.target.closest('[data-dec]'), inc = e.target.closest('[data-inc]');
  if (dec) changeQty(dec.dataset.dec, -1);
  if (inc) changeQty(inc.dataset.inc, 1);
});
$('orderType').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]');
  if (!b) return;
  order.type = b.dataset.type; saveOrder();
  $('orderType').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
});
$('cup').addEventListener('input', (e) => { order.cup = e.target.value; saveOrder(); });
$('clear').addEventListener('click', () => { order.cart = {}; order.cup = ''; $('cup').value = ''; saveOrder(); renderBadges(); renderTicket(); });
$('chargeBtn').addEventListener('click', (e) => { if (cartCount() === 0) e.preventDefault(); });
function setAvailMode(on) {
  availMode = on;
  $('availToggle').setAttribute('aria-pressed', on);
  $('availBar').hidden = !on;
  renderProducts(false);
}
$('availToggle').addEventListener('click', () => setAvailMode(!availMode));
$('availDone').addEventListener('click', () => setAvailMode(false));

// ======================================================================
// Payment screen
// ======================================================================
const pay = { method: 'cash', busy: false };

function enterPayment() {
  pay.method = 'cash';
  $('cash').value = ''; $('ewRef').value = ''; $('cardRef').value = '';
  $('payError').hidden = true;
  $('methods').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x.dataset.method === 'cash'));
  showMethod();
  renderPayment();
  setTimeout(() => $('cash').focus({ preventScroll: true }), 300);
}

function quickAmounts(due) {
  const c = [due, Math.ceil(due / 10) * 10, Math.ceil(due / 50) * 50, Math.ceil(due / 100) * 100, Math.ceil(due / 500) * 500, Math.ceil(due / 1000) * 1000];
  if (due < 1000) c.push(1000);
  return [...new Set(c)].filter((v) => v >= due).sort((a, b) => a - b).slice(0, 5);
}

function renderPayment() {
  const total = cartTotal();
  const vat = vatOf(total);
  $('paySubtitle').textContent = `Order #${nextNumber ?? '—'} · ${order.type === 'dine' ? 'Dine in' : 'Take out'}${order.cup.trim() ? ' · Name on cup: ' + order.cup.trim() : ''}`;
  $('sumLines').innerHTML = Object.entries(order.cart).map(([id, q]) => `
    <div class="sum-line"><span><b>${esc(byId[id].name)}</b> <span style="color: var(--muted);">× ${q}</span></span><span class="num">${peso(byId[id].price * q)}</span></div>`).join('');
  $('payNet').textContent = peso(total - vat);
  $('payVat').textContent = peso(vat);
  $('payTotal').textContent = peso(total);
  $('dueAmount').textContent = peso(total);
  renderCash();
}

function receivedAmount() { return parseFloat($('cash').value.replace(/[^0-9.]/g, '')) || 0; }

function renderCash() {
  const due = cartTotal();
  const received = receivedAmount();
  $('quick').innerHTML = quickAmounts(due).map((v) =>
    `<button type="button" class="pill" data-v="${v}" aria-pressed="${$('cash').value !== '' && v === received}">${v === due ? 'Exact ' : ''}${pesoShort(v)}</button>`).join('');
  const diff = round2(received - due);
  $('changeBox').classList.toggle('short', diff < 0);
  $('changeLabel').textContent = diff < 0 ? 'Still short' : 'Change due';
  $('changeAmount').textContent = peso(Math.abs(diff));
  updateCompleteState();
}

// Completion is blocked while cash received is less than the amount due,
// or while an e-wallet payment has no reference number.
function updateCompleteState() {
  let blocked = false;
  if (pay.method === 'cash') blocked = receivedAmount() < cartTotal();
  if (pay.method === 'ewallet') blocked = $('ewRef').value.replace(/\s/g, '').length < 6;
  $('complete').setAttribute('aria-disabled', blocked || pay.busy);
}

function showMethod() {
  const m = pay.method;
  $('cashPanel').style.display = m === 'cash' ? 'flex' : 'none';
  $('ewalletPanel').hidden = m !== 'ewallet';
  $('cardPanel').hidden = m !== 'card';
  $('payError').hidden = true;
  updateCompleteState();
}

$('quick').addEventListener('click', (e) => {
  const b = e.target.closest('[data-v]');
  if (!b) return;
  $('cash').value = Number(b.dataset.v).toFixed(2);
  renderCash();
});
$('cash').addEventListener('input', renderCash);
$('ewRef').addEventListener('input', updateCompleteState);
$('methods').addEventListener('click', (e) => {
  const b = e.target.closest('[data-method]');
  if (!b) return;
  $('methods').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
  pay.method = b.dataset.method;
  showMethod();
  if (pay.method === 'ewallet') setTimeout(() => $('ewRef').focus({ preventScroll: true }), 50);
});

$('payForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('complete').getAttribute('aria-disabled') === 'true' || pay.busy) return;
  pay.busy = true;
  $('complete').setAttribute('aria-disabled', 'true');
  $('complete').textContent = 'Saving payment…';
  $('payError').hidden = true;
  try {
    const receipt = await rpc('pos_place_order', {
      p_token: session.token,
      p_type: order.type,
      p_cup_name: order.cup,
      p_items: Object.entries(order.cart).map(([id, qty]) => ({ id, qty })),
      p_method: pay.method,
      p_received: pay.method === 'cash' ? receivedAmount() : null,
      p_reference: pay.method === 'ewallet' ? $('ewRef').value.replace(/\s/g, '') : pay.method === 'card' ? $('cardRef').value.trim() : null,
    });
    order.cart = {}; order.cup = ''; order.type = 'dine'; saveOrder();
    shownLineIds = new Set();
    nextNumber = receipt.number + 1;
    announce('orders');
    refreshQueue();
    showReceipt(receipt, true);
  } catch (err) {
    $('payError').textContent = err.message;
    $('payError').hidden = false;
    if (/sold out|no longer on the menu/i.test(err.message)) loadBootstrap(true).catch(() => {});
  } finally {
    pay.busy = false;
    $('complete').textContent = 'Complete payment and print receipt';
    updateCompleteState();
  }
});

// ======================================================================
// Receipt (shown after payment, and reprinted from Sales)
// ======================================================================
function receiptHtml(r) {
  const s = r.settings || settings;
  const p = r.payment || {};
  const vat = Number(r.vat);
  const total = Number(r.total);
  const line = (a, b, cls = '') => `<div class="r ${cls}"><span>${a}</span><span>${b}</span></div>`;
  return `
    <div class="c b big">${esc(s.shop_name || 'Tasa Coffee')}</div>
    ${s.shop_address ? `<div class="c">${esc(s.shop_address)}</div>` : ''}
    ${s.shop_tin ? `<div class="c">VAT Reg. TIN ${esc(s.shop_tin)}</div>` : ''}
    <hr>
    ${line('Order', '#' + r.number, 'b')}
    ${line('Date', esc(fmt.dateTime.format(new Date(r.created_at))))}
    ${line('Cashier', esc(r.cashier || '—'))}
    ${line('Type', r.type === 'dine' ? 'Dine in' : 'Take out')}
    ${r.cup_name ? line('Name', esc(r.cup_name)) : ''}
    <hr>
    ${(r.items || []).map((i) => `<div>${esc(i.name)}</div>${line(`&nbsp;&nbsp;${i.qty} x ${peso(i.unit_price)}`, peso(i.qty * i.unit_price))}`).join('')}
    <hr>
    ${line('VATable sales', peso(total - vat))}
    ${line('VAT 12%', peso(vat))}
    ${line('TOTAL', peso(total), 'b big')}
    <hr>
    ${line(METHOD_LABEL[p.method] || 'Payment', peso(p.amount_received))}
    ${p.method === 'cash' ? line('Change', peso(p.change)) : ''}
    ${p.reference ? line(p.method === 'card' ? 'Approval code' : 'Reference no.', esc(p.reference)) : ''}
    ${r.status === 'void' ? '<hr><div class="c b big">*** VOID ***</div>' : ''}
    <hr>
    <div class="c">${esc(s.receipt_footer || 'Thank you!')}</div>`;
}

let lastReceipt = null;
function showReceipt(r, fresh) {
  lastReceipt = r;
  $('receiptTitle').textContent = fresh ? 'Payment complete' : `Receipt #${r.number}`;
  const p = r.payment || {};
  $('receiptSub').textContent = fresh
    ? (p.method === 'cash' && Number(p.change) > 0 ? `Give change: ${peso(p.change)} · Order #${r.number} sent to the bar` : `Order #${r.number} sent to the bar`)
    : `${fmt.dateTime.format(new Date(r.created_at))} · ${peso(r.total)}`;
  $('receiptBody').innerHTML = receiptHtml(r);
  $('receiptDone').textContent = fresh ? 'New order' : 'Close';
  $('receiptDlg').dataset.fresh = fresh ? '1' : '';
  $('receiptDlg').showModal();
  if (fresh) setTimeout(printReceipt, 450);
}
function printReceipt() {
  if (!lastReceipt) return;
  $('printArea').innerHTML = `<div class="receipt">${receiptHtml(lastReceipt)}</div>`;
  window.print();
}
$('printAgain').addEventListener('click', printReceipt);
$('receiptDone').addEventListener('click', () => $('receiptDlg').close());
$('receiptDlg').addEventListener('close', () => {
  if ($('receiptDlg').dataset.fresh) { location.hash = '#/order'; route(); }
});

// ======================================================================
// Barista queue
// ======================================================================
const COLUMNS = [
  { status: 'new', title: 'New', action: 'Start', btn: 'btn-primary' },
  { status: 'preparing', title: 'Preparing', action: 'Mark ready', btn: 'btn-dark' },
  { status: 'ready', title: 'Ready', action: 'Served', btn: 'btn-outline' },
];
let queue = [];
let queueLoaded = false;
let serverOffset = 0; // server clock minus local clock, so ages match the database
let knownIds = new Set();
const moved = new Set();
let queueTimer = null, ageTimer = null;
let queueFirstRender = true;

async function refreshQueue() {
  if (!session) return;
  try {
    const data = await rpc('pos_queue', { p_token: session.token }, { quiet: true });
    serverOffset = new Date(data.now).getTime() - Date.now();
    const incoming = data.orders;
    const fresh = queueLoaded ? incoming.filter((o) => !knownIds.has(o.id) && o.status === 'new') : [];
    incoming.forEach((o) => { const old = queue.find((x) => x.id === o.id); if (old && old.status !== o.status) moved.add(o.id); });
    fresh.forEach((o) => moved.add(o.id));
    queue = incoming;
    knownIds = new Set(queue.map((o) => o.id));
    queueLoaded = true;
    updateQueueDot();
    if (current === 'queue') {
      renderQueue();
      if (fresh.length) { chime(); toast(fresh.length === 1 ? `New order #${fresh[0].number}` : `${fresh.length} new orders`); }
    }
  } catch { /* keep the last board; polling retries */ }
}
function startQueuePolling() {
  stopQueuePolling();
  refreshQueue();
  queueTimer = setInterval(refreshQueue, 10000); // fallback if the realtime connection drops
  ageTimer = setInterval(() => { if (current === 'queue') renderQueue(); }, 20000);
}
function stopQueuePolling() { clearInterval(queueTimer); clearInterval(ageTimer); queueLoaded = false; queue = []; knownIds = new Set(); }
function updateQueueDot() {
  const n = queue.filter((o) => o.status === 'new').length;
  $('queueDot').hidden = n === 0;
  $('queueDot').textContent = n;
}

function minsSince(ts) { return ts ? Math.max(0, Math.floor((Date.now() + serverOffset - new Date(ts).getTime()) / 60000)) : 0; }
function ageText(o) {
  if (o.status === 'ready') { const m = minsSince(o.ready_at); return m === 0 ? 'Ready just now' : `${m} min waiting`; }
  const m = minsSince(o.created_at);
  return m === 0 ? 'Just now' : `${m} min`;
}

function enterQueue() { queueFirstRender = true; renderLive(); renderQueue(); refreshQueue(); }

function renderQueue() {
  if (!queueLoaded) { $('board').innerHTML = ''; return; }
  const first = queueFirstRender; queueFirstRender = false;
  $('queueSummary').textContent = `${queue.length} open order${queue.length === 1 ? '' : 's'} · oldest first`;
  $('board').innerHTML = COLUMNS.map((col, c) => {
    const list = queue.filter((o) => o.status === col.status).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const cards = list.map((o, i) => {
      const animate = first || moved.has(o.id);
      const delay = first ? (c + 1) * 100 + i * 80 : 0;
      const late = col.status === 'preparing' && minsSince(o.created_at) > LATE_AFTER_MIN;
      const who = [o.type === 'dine' ? 'Dine in' : 'Take out', o.cup_name].filter(Boolean).map(esc).join(' · ');
      return `
        <article class="ticket-card" style="${animate ? `animation-delay:${delay}ms` : 'animation:none'}" aria-label="Order ${o.number}">
          <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px">
            <span class="ticket-no num">#${o.number}</span><span class="ticket-age">${ageText(o)}</span>
          </div>
          <p class="ticket-who">${who}</p>
          <ul class="ticket-items">${(o.items || []).map((it) => `<li>${it.qty}× ${esc(it.name)}</li>`).join('')}</ul>
          ${late ? `<p class="late">Over ${LATE_AFTER_MIN} min</p>` : ''}
          <button type="button" class="btn btn-sm ${col.btn}" data-id="${o.id}" data-from="${col.status}">${col.action}</button>
        </article>`;
    }).join('');
    return `
      <section class="column" aria-label="${col.title} orders">
        <h2 class="column-title">${col.title}<span class="count num">${list.length}</span></h2>
        ${cards || '<p class="empty-col">Nothing here.</p>'}
      </section>`;
  }).join('');
  moved.clear();
}

$('board').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-from]');
  if (!b) return;
  const o = queue.find((x) => x.id === b.dataset.id);
  if (!o) return;
  const prev = { ...o };
  const next = { new: 'preparing', preparing: 'ready', ready: 'served' }[b.dataset.from];
  // Update the board right away; the database call confirms it.
  o.status = next;
  if (next === 'ready') o.ready_at = new Date(Date.now() + serverOffset).toISOString();
  if (next === 'served') queue = queue.filter((x) => x.id !== o.id);
  moved.add(o.id);
  updateQueueDot(); renderQueue();
  try {
    await rpc('pos_advance_order', { p_token: session.token, p_order: o.id, p_from: b.dataset.from });
    announce('orders');
    if (next === 'served') toast(`Order #${o.number} served`);
  } catch (err) {
    toast(err.message, 'error');
    Object.assign(o, prev);
    refreshQueue();
  }
});

let audioCtx = null;
function chime() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t = audioCtx.currentTime;
    [880, 1320].forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.16);
      g.gain.exponentialRampToValueAtTime(0.2, t + i * 0.16 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.16 + 0.35);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + i * 0.16); o.stop(t + i * 0.16 + 0.4);
    });
  } catch { /* sound is optional */ }
}

// ======================================================================
// Sales
// ======================================================================
let salesRange = 'today';
let sales = null;
const RANGE_NAME = { today: 'today', '7d': 'last 7 days', '30d': 'last 30 days' };
const PREV_NAME = { today: 'same time yesterday', '7d': 'previous 7 days', '30d': 'previous 30 days' };

async function loadSales(silent) {
  if (!silent) { $('kpis').innerHTML = ''; $('salesSubtitle').textContent = 'Loading…'; }
  try {
    sales = await rpc('pos_sales', { p_token: session.token, p_range: salesRange });
    if (current === 'sales') renderSales(!silent);
  } catch (e) { if (!silent) { $('salesSubtitle').textContent = e.message; } }
}

function niceMax(v) {
  if (v <= 0) return 1000;
  const step = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * step >= v * 1.08) return m * step;
  return 10 * step;
}
const hourLabel = (h) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`;
const dayDate = (d) => new Date(d + 'T12:00:00+08:00');

function renderSales(animate) {
  const s = sales;
  const k = s.kpis, prev = s.prev;
  $('salesTitle').textContent = salesRange === 'today' ? 'Sales today' : `Sales · ${RANGE_NAME[salesRange]}`;
  $('salesSubtitle').textContent = `${dateLabel()} · updated ${timeLabel(new Date(s.now))}`;
  $('sampleTag').hidden = !s.demo;

  const delta = (cur, before) => {
    if (!Number(before)) return `<p class="kpi-delta">No data for the ${PREV_NAME[salesRange]}</p>`;
    const pct = Math.round((cur - before) / before * 100);
    return `<p class="kpi-delta"><b class="${pct < 0 ? 'down' : ''}">${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}%</b> vs ${PREV_NAME[salesRange]}</p>`;
  };
  const KPIS = [
    ['Sales', peso(k.sales), delta(Number(k.sales), Number(prev.sales))],
    ['Orders', Number(k.orders).toLocaleString('en-PH'), delta(Number(k.orders), Number(prev.orders))],
    ['Average order', peso(k.avg), `<p class="kpi-delta">Prices include 12% VAT</p>`],
  ];
  $('kpis').innerHTML = KPIS.map(([label, value, sub], i) =>
    `<div class="kpi" style="${animate ? `animation-delay:${i * 70}ms` : 'animation:none'}"><p class="kpi-label">${label}</p><p class="kpi-value">${value}</p>${sub}</div>`).join('');

  // Bar chart
  const daily = salesRange !== 'today';
  const B = s.buckets.map((b) => ({ ...b, value: Number(b.value) }));
  const MAX = niceMax(Math.max(...B.map((b) => b.value)));
  const labelOf = (b) => daily ? (salesRange === '7d' ? fmt.date.format(dayDate(b.date)).split(',')[0] + ' ' + dayDate(b.date).getDate() : String(dayDate(b.date).getDate())) : hourLabel(b.hour);
  const tipOf = (b) => daily ? fmt.date.format(dayDate(b.date)) : hourLabel(b.hour);
  const peak = B.reduce((pi, b, i) => (b.value > B[pi].value ? i : pi), 0);
  const dense = B.length > 16;
  $('chartTitle').textContent = daily ? 'Sales by day' : 'Sales by hour';
  $('plot').innerHTML =
    [0, .25, .5, .75, 1].map((f) => `<div class="gridline" style="bottom:${f * 100}%"><span>${f ? pesoShort(MAX * f) : '0'}</span><span></span></div>`).join('') +
    `<div class="bars${dense ? ' dense' : ''}">${B.map((b, i) => `
      <div class="col">
        <span class="tip">${tipOf(b)}: ${peso(b.value)}</span>
        ${i === peak && b.value > 0 ? `<span class="peak">${pesoShort(b.value)}</span>` : ''}
        <div class="bar${b.current ? ' partial' : ''}" style="height:${b.value / MAX * 100}%;${animate ? `animation-delay:${200 + i * (dense ? 15 : 40)}ms` : 'animation:none'}"></div>
      </div>`).join('')}</div>`;
  $('hours').className = 'hours' + (dense ? ' dense' : '');
  $('hours').innerHTML = B.map((b, i) => `<span>${!dense || i % 5 === 0 || i === B.length - 1 ? labelOf(b) : ''}</span>`).join('');
  const cur = B.find((b) => b.current);
  $('chartNote').textContent = cur ? `Outlined bar: ${daily ? 'today' : hourLabel(cur.hour)}, still in progress.` : '';
  $('plot').setAttribute('aria-label', B[peak]?.value
    ? `Bar chart of sales by ${daily ? 'day' : 'hour'}. Peak is ${tipOf(B[peak])} at ${Math.round(B[peak].value)} pesos.`
    : 'Bar chart of sales. No sales yet.');

  // Top sellers and payment mix
  const top = s.top;
  $('top').innerHTML = top.length ? top.map((t, i) => `
    <div class="meter-row">
      <span style="font-weight:500">${esc(t.name)}</span>
      <span class="track"><span class="fill" style="width:${t.units / top[0].units * 100}%;background:var(--accent);${animate ? `animation-delay:${300 + i * 70}ms` : 'animation:none'}"></span></span>
      <span class="num" style="text-align:right;font-weight:600">${t.units}</span>
    </div>`).join('') : '<p class="empty-col">No sales yet.</p>';
  $('mix').innerHTML = s.mix.length ? s.mix.map((m, i) => `
    <div style="display:flex;flex-direction:column;gap:6px;font-size:14px">
      <div style="display:flex;justify-content:space-between;gap:12px" class="num">
        <span style="font-weight:500">${METHOD_LABEL[m.method]}</span>
        <span><b>${pesoShort(m.amount)}</b> <span style="color:var(--muted)">· ${m.pct}%</span></span>
      </div>
      <span class="track"><span class="fill" style="width:${m.pct}%;background:var(--espresso);${animate ? `animation-delay:${500 + i * 80}ms` : 'animation:none'}"></span></span>
    </div>`).join('') : '<p class="empty-col">No payments yet.</p>';

  // Recent orders
  const isMgr = session.staff.role === 'manager';
  $('recentNote').textContent = s.recent.length ? `Latest ${s.recent.length}` : '';
  $('recent').innerHTML = s.recent.length ? `
    <thead><tr><th>Order</th><th>Time</th><th>Name</th><th>Type</th><th class="num">Items</th><th>Payment</th><th>Cashier</th><th>Status</th><th class="num">Total</th><th><span class="sr-only">Actions</span></th></tr></thead>
    <tbody>${s.recent.map((o) => `
      <tr class="${o.status === 'void' ? 'void' : ''}">
        <td class="num" style="font-weight:600">#${o.number}</td>
        <td class="num">${salesRange === 'today' ? timeLabel(new Date(o.created_at)) : fmt.dateTime.format(new Date(o.created_at))}</td>
        <td>${esc(o.cup_name || '—')}</td>
        <td>${o.type === 'dine' ? 'Dine in' : 'Take out'}</td>
        <td class="num">${o.items}</td>
        <td>${METHOD_LABEL[o.method] || '—'}</td>
        <td>${esc(o.cashier || '—')}</td>
        <td><span class="status-tag s-${o.status}">${STATUS_LABEL[o.status]}</span></td>
        <td class="num" style="font-weight:600">${peso(o.total)}</td>
        <td style="text-align:right">
          <button type="button" class="link-btn" data-receipt="${o.id}">Receipt</button>
          ${isMgr && o.status !== 'void' ? `<button type="button" class="link-btn danger" data-void="${o.id}" data-no="${o.number}">Void</button>` : ''}
        </td>
      </tr>`).join('')}</tbody>` : '<tbody><tr><td class="muted" style="padding:16px 8px">No orders yet in this range.</td></tr></tbody>';
}

$('range').addEventListener('click', (e) => {
  const b = e.target.closest('[data-range]');
  if (!b || b.dataset.range === salesRange) return;
  $('range').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
  salesRange = b.dataset.range;
  loadSales();
});
$('recent').addEventListener('click', async (e) => {
  const r = e.target.closest('[data-receipt]'), v = e.target.closest('[data-void]');
  try {
    if (r) showReceipt(await rpc('pos_receipt', { p_token: session.token, p_order: r.dataset.receipt }), false);
    if (v) {
      const ok = await confirmBox(`Void order #${v.dataset.no}?`, 'The order stays in the history marked VOID and is taken out of the sales totals. Do this only after refunding the customer.', 'Void order');
      if (!ok) return;
      await rpc('pos_void_order', { p_token: session.token, p_order: v.dataset.void });
      toast(`Order #${v.dataset.no} voided`);
      announce('orders');
      loadSales(true);
    }
  } catch (err) { toast(err.message, 'error'); }
});
$('exportCsv').addEventListener('click', async () => {
  try {
    const rows = await rpc('pos_sales_export', { p_token: session.token, p_range: salesRange });
    const head = ['Order', 'Date/time', 'Type', 'Name on cup', 'Status', 'Cashier', 'Items', 'Total', 'VAT', 'Payment', 'Reference'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [head.map(cell).join(','), ...rows.map((o) => [o.number, o.created_at, o.type === 'dine' ? 'Dine in' : 'Take out', o.cup_name, o.status, o.cashier, o.items, o.total, o.vat, METHOD_LABEL[o.method], o.reference].map(cell).join(','))].join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `sales-${salesRange}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`Exported ${rows.length} orders`);
  } catch (err) { toast(err.message, 'error'); }
});

// ======================================================================
// Manage: menu, staff, store
// ======================================================================
let manageTab = 'menu';
let mCat = 'all';
let staffAdmin = [];

function enterManage() { renderManageTabs(); renderManage(); }
function renderManageTabs() {
  $('manageTabs').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tab === manageTab));
  ['menu', 'staff', 'store'].forEach((t) => { $('tab-' + t).hidden = t !== manageTab; });
}
function renderManage() {
  if (manageTab === 'menu') renderMenuAdmin();
  if (manageTab === 'staff') loadStaffAdmin();
  if (manageTab === 'store') fillStore();
}
$('manageTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  manageTab = b.dataset.tab; renderManageTabs(); renderManage();
});

// ---- Menu ----
function renderMenuAdmin() {
  const catName = Object.fromEntries(categories.map((c) => [c.id, c.name]));
  $('mCats').innerHTML = [{ id: 'all', name: 'All' }, ...categories].map((c) =>
    `<button type="button" class="pill" data-cat="${c.id}" aria-pressed="${c.id === mCat}">${esc(c.name)}</button>`).join('');
  const list = products.filter((p) => mCat === 'all' || p.category_id === mCat)
    .sort((a, b) => categories.findIndex((c) => c.id === a.category_id) - categories.findIndex((c) => c.id === b.category_id) || a.sort - b.sort);
  $('mProducts').innerHTML = list.map((p, i) => `
    <div class="m-row" style="animation-delay:${Math.min(i, 12) * 25}ms">
      <div class="m-thumb tile-art ${p.kind}">${artHtml(p)}</div>
      <div class="m-main"><span class="m-name">${esc(p.name)}</span><span class="m-sub">${esc(catName[p.category_id])} · <span class="num">${peso(p.price)}</span></span></div>
      <div class="m-actions">
        <button type="button" class="switch" role="switch" aria-checked="${p.is_available}" data-avail="${p.id}" aria-label="${esc(p.name)} available"><span class="knob"></span><span class="m-sub">${p.is_available ? 'Available' : 'Sold out'}</span></button>
        <button type="button" class="link-btn" data-edit="${p.id}">Edit</button>
        <button type="button" class="link-btn danger" data-del="${p.id}">Delete</button>
      </div>
    </div>`).join('') || '<p class="empty-col">No items in this category yet.</p>';
}
$('mCats').addEventListener('click', (e) => { const b = e.target.closest('[data-cat]'); if (b) { mCat = b.dataset.cat; renderMenuAdmin(); } });
$('mProducts').addEventListener('click', async (e) => {
  const av = e.target.closest('[data-avail]'), ed = e.target.closest('[data-edit]'), del = e.target.closest('[data-del]');
  try {
    if (av) {
      const p = byId[av.dataset.avail];
      await rpc('pos_set_available', { p_token: session.token, p_product: p.id, p_available: !p.is_available });
      p.is_available = !p.is_available; renderMenuAdmin(); announce('menu');
    }
    if (ed) openProduct(byId[ed.dataset.edit]);
    if (del) {
      const p = byId[del.dataset.del];
      if (!await confirmBox(`Delete ${p.name}?`, 'It disappears from the register. Past orders and receipts keep it.', 'Delete item')) return;
      await rpc('pos_delete_product', { p_token: session.token, p_product: p.id });
      delete order.cart[p.id]; saveOrder();
      await loadBootstrap(true);
      announce('menu');
      toast(`${p.name} deleted`);
    }
  } catch (err) { toast(err.message, 'error'); }
});

const draft = { id: null, image_url: '', kind: 'hot', is_available: true, uploading: false };
function openProduct(p) {
  Object.assign(draft, { id: p?.id || null, image_url: p?.image_url || '', kind: p?.kind || 'hot', is_available: p ? p.is_available : true, uploading: false });
  $('productTitle').textContent = p ? `Edit ${p.name}` : 'Add menu item';
  $('pName').value = p?.name || '';
  $('pPrice').value = p ? Number(p.price).toFixed(2) : '';
  $('pCat').innerHTML = categories.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('pCat').value = p?.category_id || (mCat !== 'all' ? mCat : categories[0].id);
  $('productError').hidden = true;
  $('pFile').value = '';
  renderDraft();
  $('productDlg').showModal();
}
function renderDraft() {
  $('pKind').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.kind === draft.kind));
  $('pAvail').setAttribute('aria-checked', draft.is_available);
  const t = $('pPhoto');
  t.className = 'm-thumb tile-art ' + draft.kind;
  t.innerHTML = draft.uploading ? '<div class="spinner"></div>' : artHtml({ kind: draft.kind, image_url: draft.image_url });
  $('pPhotoRemove').disabled = !draft.image_url;
}
$('pKind').addEventListener('click', (e) => { const b = e.target.closest('[data-kind]'); if (b) { draft.kind = b.dataset.kind; renderDraft(); } });
$('pAvail').addEventListener('click', () => { draft.is_available = !draft.is_available; renderDraft(); });
$('pPhotoRemove').addEventListener('click', () => { draft.image_url = ''; renderDraft(); });
$('pCat').addEventListener('change', () => {
  if (!draft.id) { draft.kind = $('pCat').value === 'pastry' ? 'pastry' : $('pCat').value === 'iced' ? 'iced' : draft.kind; renderDraft(); }
});
$('pFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  draft.uploading = true; renderDraft();
  try { draft.image_url = await uploadPhoto(file, 900); }
  catch (err) { $('productError').textContent = err.message; $('productError').hidden = false; }
  finally { draft.uploading = false; renderDraft(); }
});
$('productForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (draft.uploading) return;
  const price = parseFloat($('pPrice').value.replace(/[^0-9.]/g, ''));
  try {
    if (!$('pName').value.trim()) throw new Error('Enter a name.');
    if (!(price > 0)) throw new Error('Enter a price above zero.');
    await rpc('pos_save_product', { p_token: session.token, p: {
      id: draft.id, name: $('pName').value.trim(), price, category_id: $('pCat').value, kind: draft.kind,
      image_url: draft.image_url, is_available: draft.is_available } });
    $('productDlg').close();
    await loadBootstrap(true);
    announce('menu');
    toast(draft.id ? 'Item saved' : 'Item added to the menu');
  } catch (err) { $('productError').textContent = err.message; $('productError').hidden = false; }
});
$('addProduct').addEventListener('click', () => openProduct(null));
document.querySelectorAll('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// Shrinks the photo in the browser, then sends it to the upload Edge Function (manager only).
async function uploadPhoto(file, maxSide) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Use a JPG, PNG or WebP photo.');
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
  const resp = await fetch(`${CFG.SUPABASE_URL}/functions/v1/upload-menu-photo`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', apikey: CFG.SUPABASE_KEY, 'x-pos-token': session.token },
    body: blob,
  });
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(out.error || 'Upload failed. Try again.');
  return out.url;
}

// ---- Staff ----
async function loadStaffAdmin() {
  try { staffAdmin = await rpc('pos_staff_admin', { p_token: session.token }); renderStaffAdmin(); }
  catch (err) { toast(err.message, 'error'); }
}
function renderStaffAdmin() {
  $('mStaff').innerHTML = staffAdmin.map((s, i) => `
    <div class="m-row" style="animation-delay:${i * 30}ms">
      <span class="avatar" style="background:${esc(s.color)};width:44px;height:44px;flex-basis:44px;border-radius:22px;${s.is_active ? '' : 'opacity:.45'}">${esc(s.initials)}</span>
      <div class="m-main"><span class="m-name">${esc(s.name)}${s.id === session.staff.id ? ' <span class="m-sub">(you)</span>' : ''}</span>
        <span class="m-sub">${ROLE_LABEL[s.role]}${s.is_active ? '' : ' · Can\'t sign in'}</span></div>
      <div class="m-actions"><button type="button" class="link-btn" data-staff="${s.id}">Edit</button></div>
    </div>`).join('');
}
const sDraft = { id: null, role: 'cashier', color: SWATCHES[0], active: true };
function openStaff(s) {
  Object.assign(sDraft, { id: s?.id || null, role: s?.role || 'cashier', color: s?.color || SWATCHES[staffAdmin.length % SWATCHES.length], active: s ? s.is_active : true });
  $('staffTitle').textContent = s ? `Edit ${s.name}` : 'Add staff';
  $('stName').value = s?.name || ''; $('stInit').value = s?.initials || ''; $('stPin').value = '';
  $('stPinLabel').textContent = s ? 'New 4-digit PIN (leave blank to keep the current one)' : '4-digit PIN';
  $('staffError').hidden = true;
  renderStaffDraft();
  $('staffDlg').showModal();
}
function renderStaffDraft() {
  $('stRole').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.role === sDraft.role));
  $('stColor').innerHTML = SWATCHES.map((c) => `<button type="button" class="swatch" style="background:${c}" data-color="${c}" aria-label="Color ${c}" aria-pressed="${c === sDraft.color}"></button>`).join('');
  $('stActive').setAttribute('aria-checked', sDraft.active);
}
$('mStaff').addEventListener('click', (e) => { const b = e.target.closest('[data-staff]'); if (b) openStaff(staffAdmin.find((s) => s.id === b.dataset.staff)); });
$('addStaff').addEventListener('click', () => openStaff(null));
$('stRole').addEventListener('click', (e) => { const b = e.target.closest('[data-role]'); if (b) { sDraft.role = b.dataset.role; renderStaffDraft(); } });
$('stColor').addEventListener('click', (e) => { const b = e.target.closest('[data-color]'); if (b) { sDraft.color = b.dataset.color; renderStaffDraft(); } });
$('stActive').addEventListener('click', () => { sDraft.active = !sDraft.active; renderStaffDraft(); });
$('stName').addEventListener('input', () => {
  if (!sDraft.id) $('stInit').placeholder = $('stName').value.trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || 'MR';
});
$('staffForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pinVal = $('stPin').value.trim();
  try {
    if (pinVal && !/^\d{4}$/.test(pinVal)) throw new Error('The PIN must be exactly 4 digits.');
    const name = $('stName').value.trim();
    const initials = $('stInit').value.trim() || name.split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2);
    await rpc('pos_save_staff', { p_token: session.token, p: { id: sDraft.id, name, initials, role: sDraft.role, color: sDraft.color, pin: pinVal, is_active: sDraft.active } });
    $('staffDlg').close();
    toast(sDraft.id ? 'Staff saved' : 'Staff added');
    loadStaffAdmin();
  } catch (err) { $('staffError').textContent = err.message; $('staffError').hidden = false; }
});

// ---- Store ----
let qrDraft = '';
function fillStore() {
  $('sName').value = settings.shop_name || ''; $('sTin').value = settings.shop_tin || '';
  $('sAddr').value = settings.shop_address || ''; $('sFooter').value = settings.receipt_footer || '';
  $('sEw').value = settings.ewallet_name || '';
  qrDraft = settings.ewallet_qr || '';
  $('sQrPreview').src = qrDraft || 'img/sample-qr.svg';
}
$('sQrFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { qrDraft = await uploadPhoto(f, 800); $('sQrPreview').src = qrDraft; toast('QR uploaded. Save store details to use it.'); }
  catch (err) { toast(err.message, 'error'); }
  e.target.value = '';
});
$('sQrReset').addEventListener('click', () => { qrDraft = ''; $('sQrPreview').src = 'img/sample-qr.svg'; });
$('storeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    settings = await rpc('pos_save_settings', { p_token: session.token, p: {
      shop_name: $('sName').value.trim(), shop_tin: $('sTin').value.trim(), shop_address: $('sAddr').value.trim(),
      receipt_footer: $('sFooter').value.trim(), ewallet_name: $('sEw').value.trim(), ewallet_qr: qrDraft } });
    applySettings();
    announce('menu');
    toast('Store details saved');
  } catch (err) { toast(err.message, 'error'); }
});
async function resetSales(withSample) {
  const ok = withSample
    ? await confirmBox('Reload sample sales?', 'This deletes every order, including real ones, and makes a fresh 30 days of sample sales. It cannot be undone.', 'Reload sample')
    : await confirmBox('Clear all sales and go live?', 'This permanently deletes every order and payment so the shop starts from zero. Order numbers restart at #1001. It cannot be undone.', 'Delete all sales');
  if (!ok) return;
  const btn = withSample ? $('reseed') : $('wipe');
  btn.setAttribute('aria-disabled', 'true');
  try {
    const n = await rpc('pos_reset_sales', { p_token: session.token, p_with_sample: withSample });
    await loadBootstrap(true);
    announce('orders');
    refreshQueue();
    toast(withSample ? `Loaded ${n.toLocaleString()} sample orders` : 'All sales cleared. Ready to go live!');
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.removeAttribute('aria-disabled'); }
}
$('reseed').addEventListener('click', () => resetSales(true));
$('wipe').addEventListener('click', () => resetSales(false));

// ======================================================================
// Boot
// ======================================================================
async function boot() {
  try {
    if (session) {
      try { await startApp(); }
      catch (e) {
        if (e.message !== 'Session expired') throw e;
      }
    }
    $('boot').hidden = true;
    route();
  } catch (e) {
    $('bootMsg').textContent = e.message + ' Retrying…';
    setTimeout(boot, 4000);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && session) refreshQueue(); });
boot();
})();
