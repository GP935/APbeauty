import express from 'express';
import crypto from 'crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import Stripe from 'stripe';

const {
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  MP_ACCESS_TOKEN,
  MP_WEBHOOK_SECRET,
  PUBLIC_BASE_URL = 'https://apbeauty-lima.com',
  PORT = 3000,
  // ── Comprobante de pago por correo (Resend) ──
  // Al confirmarse un pago `approved` el backend manda 2 correos vía la API de
  // Resend: uno al cliente (comprobante) y otro interno (registro de venta).
  // El dominio remitente ya está verificado en Resend; el .env del VPS trae
  // RESEND_API_KEY. Vacío cualquiera de los 3 → no se envía ese correo (warn).
  RESEND_API_KEY,
  // Remitente de marca, formato `Nombre <buzon@dominio-verificado>`. [PENDIENTE-PAUL]
  RESEND_FROM,
  // Buzón interno donde cae el registro de cada venta. [PENDIENTE-PAUL]
  VENTAS_EMAIL_INTERNO,
  // WhatsApp de soporte que se muestra en el correo al cliente. [PENDIENTE-PAUL]
  SOPORTE_WHATSAPP,
  // n8n — LEGACY (superseded por Resend, 2026-09-09). Solo se usa como fallback
  // si NO hay RESEND_API_KEY y sí hay N8N_WEBHOOK_URL. n8n NO valida firma de MP,
  // eso vive aquí. Ver BLOQUE 2 del briefing 2026-09-06.
  N8N_WEBHOOK_URL,
  // Secreto compartido opcional: se manda como `Authorization: Bearer ...`
  // para que el webhook de n8n (Header Auth) rechace llamadas ajenas.
  N8N_WEBHOOK_TOKEN,
  // Interruptor único de pasarela (Paul, 2026-09-05). Valores:
  //   'none'        → no hay pago vivo; /api/create-checkout-session responde 503.
  //   'stripe'      → Stripe Checkout hosted (requiere Price IDs REALES en PEN).
  //   'mercadopago' → Card Payment Brick (requiere MP_ACCESS_TOKEN válido).
  // AP Beauty opera solo en Perú y en soles (PEN); no hay ruteo geográfico.
  CHECKOUT_GATEWAY = 'none',
  THREEDS_ENABLED = '0', // '1' → 3DS 2.0 (three_d_secure_mode optional) en process-payment
  // Rutas alternativas de logs/stock (solo para tests de integración; en prod
  // se usan los defaults `server/logs/` y `server/data/stock.json`).
  LOGS_DIR,
  STOCK_FILE,
} = process.env;

const GATEWAY = ['none', 'stripe', 'mercadopago'].includes(CHECKOUT_GATEWAY)
  ? CHECKOUT_GATEWAY
  : 'none';

if (!STRIPE_SECRET_KEY) {
  // Stripe está dormido por defecto (CHECKOUT_GATEWAY=none): no abortamos por
  // falta de clave, solo si se pide explícitamente usar Stripe sin configurarlo.
  if (GATEWAY === 'stripe') {
    console.error('CHECKOUT_GATEWAY=stripe pero falta STRIPE_SECRET_KEY. Abortando.');
    process.exit(1);
  }
  console.warn('AVISO: STRIPE_SECRET_KEY no configurado — Stripe dormido.');
}
if (!STRIPE_WEBHOOK_SECRET) {
  // No abortamos: el server puede crear sesiones, pero el webhook rechazará
  // todo hasta configurarlo. Avisamos fuerte en el arranque.
  console.warn('AVISO: STRIPE_WEBHOOK_SECRET no configurado — el webhook rechazará eventos.');
}
console.log(`Pasarela activa (CHECKOUT_GATEWAY): ${GATEWAY}`);
if (!MP_ACCESS_TOKEN) {
  console.warn('AVISO: MP_ACCESS_TOKEN no configurado — el checkout LatAm (Mercado Pago) devolverá error.');
}
if (!MP_WEBHOOK_SECRET) {
  console.warn('AVISO: MP_WEBHOOK_SECRET no configurado — el webhook de Mercado Pago rechazará notificaciones.');
}
const RESEND_LISTO = Boolean(RESEND_API_KEY && RESEND_FROM);
if (!RESEND_LISTO) {
  console.warn('AVISO: Resend incompleto (falta RESEND_API_KEY o RESEND_FROM) — no se enviarán comprobantes por correo.');
} else if (!VENTAS_EMAIL_INTERNO) {
  console.warn('AVISO: VENTAS_EMAIL_INTERNO no configurado — no se enviará el correo interno de registro de venta.');
}
if (!RESEND_LISTO && N8N_WEBHOOK_URL) {
  console.warn('AVISO: usando n8n (legacy) como fallback de comprobante — configura Resend para retirarlo.');
}

// `null` si Stripe está dormido y sin clave — las rutas Stripe lo comprueban.
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

// ─────────────────────────────────────────────────────────────
// CATÁLOGO — fuente de verdad server-side, MONEDA ÚNICA: PEN (Paul, 2026-09-05).
// `price` = céntimos de sol (S/ 35,00 → 3500), coincide 1:1 con el `data-price`
// del frontend (catalogo.html / index.html). La API de Mercado Pago usa la
// unidad mayor → se divide entre 100 al construir transaction_amount.
// `priceId` = Price de Stripe CREADO EN PEN. Stripe está DORMIDO: mientras el
// valor empiece por `TODO_` la ruta de checkout Stripe responde 503.
// Nunca se lee el precio del body del cliente: solo id/priceId + cantidad.
//
// SKUs = líneas de pestañas (único catálogo comprable hoy; AB-F22/AB-F30).
// La talla (S/M/L/única) es metadata y NO cambia el precio → 1 SKU por diseño.
// ─────────────────────────────────────────────────────────────
const CATALOGO = {
  // Línea Individuales — 5 diseños, S/ 25–40
  'individuales-esencial':  { title: 'Individuales · Esencial',  price: 2500, priceId: 'TODO_STRIPE_PRICE_ID_ESENCIAL' },
  'individuales-iconica':   { title: 'Individuales · Icónica',   price: 3500, priceId: 'TODO_STRIPE_PRICE_ID_ICONICA' },
  'individuales-despierta': { title: 'Individuales · Despierta', price: 3000, priceId: 'TODO_STRIPE_PRICE_ID_DESPIERTA' },
  'individuales-suspiro':   { title: 'Individuales · Suspiro',   price: 2500, priceId: 'TODO_STRIPE_PRICE_ID_SUSPIRO' },
  'individuales-anhelada':  { title: 'Individuales · Anhelada',  price: 4000, priceId: 'TODO_STRIPE_PRICE_ID_ANHELADA' },
  // Línea Tiras — 6 diseños, todas S/ 10, todas talla única
  'tiras-destellos': { title: 'Tiras · Destellos', price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_DESTELLOS' },
  'tiras-hechizo':   { title: 'Tiras · Hechizo',   price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_HECHIZO' },
  'tiras-velada':    { title: 'Tiras · Velada',    price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_VELADA' },
  'tiras-vertigo':   { title: 'Tiras · Vértigo',   price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_VERTIGO' },
  'tiras-hipnotica': { title: 'Tiras · Hipnótica', price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_HIPNOTICA' },
  'tiras-fascinacion': { title: 'Tiras · Fascinación', price: 1000, priceId: 'TODO_STRIPE_PRICE_ID_FASCINACION' },
};

const MONEDA = 'PEN';

// Intentos de pago por pedido (un rechazo permite reintentar con otra tarjeta).
const MAX_INTENTOS_PAGO = 3;

// Un priceId sigue sin configurar (placeholder del HTML) mientras empiece así.
const esPlaceholder = (priceId) => !priceId || String(priceId).startsWith('TODO_');

// El frontend manda el id de carrito con la talla al final
// (`individuales-iconica-M`, `tiras-destellos-unica`). El precio es por diseño,
// así que se recorta el sufijo de talla para resolver el SKU del catálogo.
const skuBase = (id) => String(id || '').replace(/-(S|M|L|unica)$/i, '');

// Índice inverso priceId → SKU, para validar lo que llega del cliente
// contra una allowlist (nunca confiamos en un priceId arbitrario).
const PRICE_ID_INDEX = new Map(
  Object.entries(CATALOGO).map(([id, p]) => [p.priceId, { id, ...p }]),
);

// ─────────────────────────────────────────────────────────────
// Almacén de pedidos — Map en memoria (idempotencia + verificación importe).
// DEUDA CONOCIDA: en memoria por proceso → con PM2 cluster (varias instancias)
// la idempotencia se rompe. Correr con `instances: 1` (fork) hasta migrar a
// DB/KV compartido (Redis, SQLite, Postgres). Toda la lógica de estado está
// aislada aquí para que ese cambio sea un solo punto.
// ─────────────────────────────────────────────────────────────
const pedidos = new Map();          // sessionId → { amountExpected, estado, items }
const eventosProcesados = new Set(); // event.id ya procesados

// Mismo patrón que `pedidos`/`eventosProcesados` para el flujo Mercado Pago.
// Misma deuda conocida (memoria por proceso, instances:1 hasta DB/KV).
const pedidosMP = new Map();          // orderId → { amountExpected, estado, items:[{id,cantidad,title,price}], paymentId, payerEmail, shipping }
const notificacionesMP = new Set();   // notification.id (webhook) ya procesadas

// Idempotencia del post-pago por `payment_id` (no por orderId ni por notif):
// process-payment y el webhook pueden ambos ver el mismo pago `approved`. Cada
// `payment_id` reserva stock + escribe en el log UNA vez; el correo se reintenta
// mientras no haya salido. Deuda conocida: en memoria (instances:1 hasta DB/KV).
const postPago = new Map();           // payment_id → { logged: bool, mailed: bool }

// Log de compras confirmadas — una línea JSON por pago aprobado.
// Ruta git-ignored (datos personales de clientes): server/logs/purchases.jsonl.
const LOG_DIR = LOGS_DIR ? pathToFileURL(resolve(LOGS_DIR) + sep) : new URL('./logs/', import.meta.url);
const PURCHASE_LOG = new URL('purchases.jsonl', LOG_DIR);
await mkdir(LOG_DIR, { recursive: true });

// Append de una línea JSON; recrea el directorio si alguien lo movió/borró.
async function appendJsonl(dest, obj) {
  const linea = `${JSON.stringify(obj)}\n`;
  try {
    await appendFile(dest, linea);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(dest, linea);
  }
}

// ─────────────────────────────────────────────────────────────
// STOCK EN VIVO — el LOG de compras es la fuente de lo vendido.
//   disponible = stock_inicial[sku] − Σ cantidades de purchases.jsonl con ts >= base
// `server/data/stock.json` (git-ignored) = { base, stock_inicial:{sku:n} }.
// Reponer / devolver = SUMAR a stock_inicial + `pm2 reload`; la base NO se mueve.
// Si falta el archivo se siembra desde `data/stock.example.json` y `base` = hora
// de ese primer arranque (hora del deploy). Se reconstruye al arrancar y se
// mantiene en memoria (se descuenta solo cuando el pago pasa a `approved`).
// Si el inventario no carga → `stock.ok=false` y NO se cobra nada (fail-closed).
// SKU sin entrada en stock.json = no controlado (se puede comprar; warn al arrancar).
// ─────────────────────────────────────────────────────────────
const DATA_DIR = new URL('./data/', import.meta.url);
const STOCK_URL = STOCK_FILE ? pathToFileURL(resolve(STOCK_FILE)) : new URL('stock.json', DATA_DIR);
const STOCK_EJEMPLO = new URL('stock.example.json', DATA_DIR);

const stock = { ok: false, base: null, inicial: new Map(), vendido: new Map() };

async function cargarStock() {
  try {
    let crudo;
    try {
      crudo = await readFile(STOCK_URL, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      crudo = await readFile(STOCK_EJEMPLO, 'utf8'); // primer arranque: sembrar
      console.warn('stock.json no existía — sembrado desde stock.example.json.');
    }
    const cfg = JSON.parse(crudo);
    const ini = cfg?.stock_inicial;
    if (!ini || typeof ini !== 'object') throw new Error('falta "stock_inicial"');

    stock.inicial = new Map();
    for (const [sku, n] of Object.entries(ini)) {
      if (!Number.isInteger(n) || n < 0) throw new Error(`stock_inicial.${sku} debe ser entero >= 0`);
      if (!CATALOGO[sku]) console.warn(`stock.json: "${sku}" no existe en CATALOGO — se ignora (¿falta darlo de alta?).`);
      else stock.inicial.set(sku, n);
    }
    for (const sku of Object.keys(CATALOGO)) {
      if (!stock.inicial.has(sku)) console.warn(`stock: "${sku}" sin entrada en stock.json — NO controlado.`);
    }

    let base = Date.parse(cfg.base);
    if (!Number.isFinite(base)) {
      base = Date.now();
      cfg.base = new Date(base).toISOString();
      await mkdir(new URL('./', STOCK_URL), { recursive: true });
      await writeFile(STOCK_URL, `${JSON.stringify(cfg, null, 2)}\n`);
      console.warn(`stock: base = hora del arranque (${cfg.base}), persistida en stock.json. Paul puede fijar la hora del conteo editando "base".`);
    }
    stock.base = base;

    // Reconstruir lo vendido desde el log (cada payment_id cuenta UNA vez).
    stock.vendido = new Map();
    let contadas = 0;
    let log = '';
    try { log = await readFile(PURCHASE_LOG, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    for (const linea of log.split('\n')) {
      if (!linea.trim()) continue;
      let c;
      try { c = JSON.parse(linea); } catch { console.warn('purchases.jsonl: línea ilegible, se omite.'); continue; }
      const pid = String(c.payment_id ?? '');
      if (!pid || postPago.has(pid)) continue; // duplicada → no cuenta dos veces
      // Idempotencia tras reload: un pago ya registrado no se vuelve a descontar/enviar.
      postPago.set(pid, { logged: true, mailCliente: true, mailInterno: true });
      if (!(Date.parse(c.ts) >= base)) continue; // compras de prueba anteriores a la base
      for (const it of c.items || []) {
        stock.vendido.set(it.sku, (stock.vendido.get(it.sku) || 0) + (Number(it.quantity) || 0));
      }
      contadas += 1;
    }
    stock.ok = true;
    console.log(`stock: ${stock.inicial.size} SKUs controlados, base ${new Date(base).toISOString()}, ${contadas} compras descontadas del log.`);
  } catch (err) {
    stock.ok = false;
    console.error(`stock: NO se pudo cargar el inventario (${err.message}). Checkout BLOQUEADO hasta corregirlo.`);
  }
}

const disponibleDe = (sku) => stock.inicial.get(sku) - (stock.vendido.get(sku) || 0);

// Cantidades pedidas por SKU base (varias tallas del mismo diseño suman).
function cantidadesPorSku(items) {
  const m = new Map();
  for (const i of items) m.set(skuBase(i.id), (m.get(skuBase(i.id)) || 0) + i.cantidad);
  return m;
}

// null si todo cabe; si no, `{ error, code, stock }` listo para el 409.
function problemaDeStock(items) {
  const faltas = [];
  for (const [sku, pedido] of cantidadesPorSku(items)) {
    if (!stock.inicial.has(sku)) continue;
    const disp = Math.max(0, disponibleDe(sku));
    if (pedido > disp) faltas.push({ sku, pedido, disponible: disp });
  }
  if (!faltas.length) return null;
  const msg = faltas.map((f) => {
    const t = CATALOGO[f.sku].title;
    return f.disponible === 0 ? `«${t}» está agotado.` : `De «${t}» solo quedan ${f.disponible} unidad${f.disponible === 1 ? '' : 'es'}.`;
  }).join(' ');
  return { error: `${msg} Ajusta tu carrito para continuar.`, code: 'sin_stock', stock: faltas };
}

// Descuenta lo vendido (solo tras registrar la compra en el log). Devuelve los
// SKUs que quedaron en negativo (sobreventa).
function descontarStock(items) {
  const sobreventa = [];
  for (const [sku, n] of cantidadesPorSku(items)) {
    stock.vendido.set(sku, (stock.vendido.get(sku) || 0) + n);
    if (stock.inicial.has(sku) && disponibleDe(sku) < 0) sobreventa.push({ sku, disponible: disponibleDe(sku) });
  }
  return sobreventa;
}

await cargarStock();

const app = express();
app.disable('x-powered-by');

// Detrás de Cloudflare → Nginx (loopback en el mismo host). Necesario para que
// req.ip sea la IP real (rate-limit) y para leer cf-ipcountry (Fase 2 geo).
app.set('trust proxy', 1);

// Cabeceras mínimas de API. Nginx/Cloudflare añaden el resto en el borde.
// `X-Robots-Tag: noindex` — el API nunca debe indexarse (refuerza el
// `Disallow: /api/` de robots.txt; BLOQUE 3 del briefing 2026-09-06).
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// ─────────────────────────────────────────────────────────────
// Webhook PRIMERO con body RAW: la verificación de firma de Stripe
// necesita el cuerpo sin parsear. Debe ir antes de express.json().
// ─────────────────────────────────────────────────────────────
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  // Invariante 2 — validar firma ANTES de tocar ningún dato del pedido.
  // stripe.webhooks.constructEvent hace HMAC-SHA256 + comparación en
  // tiempo constante internamente (equivalente a timingSafeEqual).
  if (!STRIPE_WEBHOOK_SECRET || !stripe) {
    console.error('Stripe no configurado (clave o webhook secret). Rechazando webhook.');
    return res.status(500).send('webhook no configurado');
  }

  let event;
  try {
    const firma = req.headers['stripe-signature'];
    event = stripe.webhooks.constructEvent(req.body, firma, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('Firma de webhook inválida:', err.message);
    return res.status(400).send('firma inválida');
  }

  // Invariante 3 — idempotencia: un event.id repetido no reprocesa.
  if (eventosProcesados.has(event.id)) {
    return res.status(200).json({ received: true, duplicate: true });
  }
  eventosProcesados.add(event.id);

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const pedido = pedidos.get(session.id);

    // Invariante 4 — el importe cobrado debe coincidir con el calculado
    // en servidor. amount_total viene en céntimos enteros (tolerancia 0).
    const esperado = pedido ? pedido.amountExpected : null;
    if (esperado !== null && session.amount_total !== esperado) {
      console.error(
        `IMPORTE NO COINCIDE session=${session.id} ` +
        `esperado=${esperado} cobrado=${session.amount_total}. Pedido NO confirmado.`,
      );
      return res.status(200).json({ received: true, mismatch: true });
    }

    // Invariante 5 — la confirmación del pedido ocurre SOLO aquí (webhook),
    // nunca desde la success_url / redirect.
    if (pedido) {
      pedido.estado = 'pagado';
      pedido.paidAt = new Date().toISOString();
      pedidos.set(session.id, pedido);
    }
    console.log(`Pedido confirmado (pagado): ${session.id}`);
  }

  // Ack rápido para que Stripe no reintente.
  return res.status(200).json({ received: true });
});

// A partir de aquí, JSON normal (con límite de tamaño anti-abuso) para el resto.
app.use(express.json({ limit: '10kb' }));

// ─────────────────────────────────────────────────────────────
// Rate limiter simple — ventana fija en memoria, sin dependencias.
// (Suficiente con instances:1. Cloudflare añade otra capa en el borde.)
// ─────────────────────────────────────────────────────────────
function rateLimit({ windowMs, max }) {
  const hits = new Map(); // ip → { count, reset }
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || 'desconocida';
    const e = hits.get(ip);
    if (!e || now > e.reset) {
      hits.set(ip, { count: 1, reset: now + windowMs });
      return next();
    }
    if (e.count >= max) {
      return res.status(429).json({ error: 'demasiadas peticiones, prueba en un momento' });
    }
    e.count += 1;
    return next();
  };
}
const checkoutLimiter = rateLimit({ windowMs: 60_000, max: 20 });

// ─────────────────────────────────────────────────────────────
// POST /api/create-checkout-session
// Body: { items: [{ price, quantity }] }   (price = priceId de Stripe)
// Respuesta: { url }  → el cliente hace window.location = url
// Stripe DORMIDO por defecto: 503 mientras CHECKOUT_GATEWAY !== 'stripe' o
// cualquier priceId siga siendo placeholder (TODO_...).
// ─────────────────────────────────────────────────────────────
app.post('/api/create-checkout-session', checkoutLimiter, async (req, res) => {
  try {
    if (GATEWAY !== 'stripe' || !stripe) {
      return res.status(503).json({ error: 'checkout no disponible todavía' });
    }

    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'carrito vacío o inválido' });
    }

    const lineItems = [];
    let amountExpected = 0;
    const resumen = [];

    for (const item of items) {
      const cantidad = Number.parseInt(item?.quantity, 10);
      if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 99) {
        return res.status(400).json({ error: `cantidad inválida para ${item?.price}` });
      }

      // Solo aceptamos priceIds que estén en nuestro CATÁLOGO (allowlist).
      const producto = PRICE_ID_INDEX.get(item?.price);
      if (!producto) {
        return res.status(400).json({ error: `producto no reconocido: ${item?.price}` });
      }

      // El SKU existe pero su Price de Stripe (PEN) aún no está creado.
      if (esPlaceholder(producto.priceId)) {
        console.warn(`checkout bloqueado: falta Price ID real de Stripe para ${producto.id}`);
        return res.status(503).json({ error: 'checkout no disponible todavía' });
      }

      // El precio efectivo lo resuelve Stripe desde el Price del dashboard;
      // aquí solo pasamos el priceId validado + la cantidad.
      lineItems.push({ price: producto.priceId, quantity: cantidad });
      amountExpected += producto.price * cantidad; // para verificar en el webhook
      resumen.push({ id: producto.id, cantidad });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      success_url: `${PUBLIC_BASE_URL}/confirmacion.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PUBLIC_BASE_URL}/carrito.html`,
    });

    pedidos.set(session.id, { amountExpected, estado: 'pendiente', items: resumen });

    return res.json({ url: session.url });
  } catch (err) {
    console.error('Error creando checkout session:', err.message);
    return res.status(500).json({ error: 'no se pudo iniciar el pago' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/market — fuente única de pasarela/moneda para el frontend
// (evita duplicar la lógica en JS de cliente).
// AP Beauty: moneda única PEN, sin ruteo geográfico. `gateway` sale del
// interruptor CHECKOUT_GATEWAY: 'none' (default) → el frontend deja
// #btn-checkout inerte / en "próximamente".
// Respuesta: { country, gateway, currency }
// ─────────────────────────────────────────────────────────────
app.get('/api/market', (req, res) => {
  const pais = req.headers['cf-ipcountry'] || 'XX';
  return res.json({ country: pais, gateway: GATEWAY, currency: MONEDA });
});

// MP_RATE_LIMIT solo lo sube el test de integración; en prod rige el default.
const mpLimiter = rateLimit({ windowMs: 60_000, max: Number(process.env.MP_RATE_LIMIT) || 20 });

// ═════════════════════════════════════════════════════════════
// POST-PAGO — al confirmarse un pago `approved` (por process-payment o por el
// webhook): (1) reservar stock, (2) escribir la compra en el log, (3) mandar
// el comprobante por correo (Resend). Idempotente por `payment_id` (ver
// `postPago`): reserva + log ocurren UNA vez; el correo se reintenta hasta
// que sale. Nada aquí bloquea ni tumba la respuesta del pago (fire-and-forget).
// ═════════════════════════════════════════════════════════════

const cap = (v, n) => String(v ?? '').trim().slice(0, n);

// Valida/sanea la dirección que manda el frontend (readShippingForm de main.js):
// { name, phone, address: { line, reference, district, province, department, zip, country } }
// Devuelve la forma normalizada o `null` si no hay datos mínimos utilizables.
// El formulario junta calle + número, pero muchos clientes ya escriben el número en
// la calle: "Amazonas 836 836". Se colapsa el número final repetido.
const dedupNumero = (l) => l.replace(/(^|\s)(N?[°º.]{0,2}\d{1,6}[A-Za-z]?)\s+\2$/i, '$1$2');

function sanearShipping(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw.address && typeof raw.address === 'object' ? raw.address : {};
  const envio = {
    name: cap(raw.name, 120),
    phone: cap(raw.phone, 20),
    line: dedupNumero(cap(a.line, 160)),
    reference: cap(a.reference, 160),
    district: cap(a.district, 60),
    province: cap(a.province, 60),
    department: cap(a.department, 60),
    zip: cap(a.zip, 12),
    country: /^[A-Za-z]{2}$/.test(String(a.country || '')) ? String(a.country).toUpperCase() : 'PE',
  };
  // Mínimo para poder enviar un paquete: destinatario + calle + distrito.
  if (!envio.name || !envio.line || !envio.district) return null;
  return envio;
}

// La dirección viaja a MP como `metadata` (claves planas) en el propio pago →
// se lee de vuelta desde el pago CONFIRMADO. MP baja las claves a minúsculas.
function shippingParaMetadata(envio) {
  if (!envio) return undefined;
  return {
    ship_name: envio.name,
    ship_phone: envio.phone,
    ship_line: envio.line,
    ship_reference: envio.reference,
    ship_district: envio.district,
    ship_province: envio.province,
    ship_department: envio.department,
    ship_zip: envio.zip,
    ship_country: envio.country,
  };
}

// ─────────────────────────────────────────────────────────────
// Datos para el antifraude de MP (cc_rejected_high_risk): MP puntúa el riesgo
// con items, comprador y destino. Todo lo textual del cliente pasa por `cap` /
// regex; items, precios y cantidades salen de `pedido` (CATALOGO), nunca del body.
// ─────────────────────────────────────────────────────────────
const DESCRIPTOR_TARJETA = 'APBEAUTY'; // statement_descriptor: aparece en el resumen de la tarjeta (máx. 22 car.)
const CATEGORIA_MP = 'fashion'; // MP no tiene "beauty"; fashion es la más cercana (accesorios de moda/belleza)
const EMAIL_RE = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,255}\.[A-Za-z]{2,24}$/;

function partirNombre(nombre) {
  const p = cap(nombre, 120).split(/\s+/).filter(Boolean);
  if (p.length <= 1) return { first_name: p[0] || '', last_name: '' };
  if (p.length === 2 || p.length === 3) return { first_name: p[0], last_name: p.slice(1).join(' ') };
  return { first_name: p.slice(0, 2).join(' '), last_name: p.slice(2).join(' ') }; // 4+: dos nombres + apellidos
}

// "Av. Pardo 123" → { street_name: "Av. Pardo", street_number: "123" }.
// El número es el ÚLTIMO token numérico de la parte principal (antes de coma o
// de Dpto/Int/Of/Piso), así "Calle 28 de Julio 150" → número 150 y no 28.
// Mz./Lt., "s/n" o sin número → solo street_name con la línea completa:
// nunca se inventa street_number.
function partirCalle(line) {
  const l = cap(line, 160);
  const principal = l.split(/,|\s(?=(?:dpto|depto|int|interior|of|oficina|piso)\b)/i)[0].trim();
  const m = principal.match(/^(.+?)\s+(?:N[°º.]{0,2}\s*)?(\d{1,6})[A-Za-z]?$/i);
  if (!m || /\b(?:mz|mza|manzana|lt|lote)\.?$/i.test(m[1])) return { street_name: l };
  return { street_name: m[1].trim(), street_number: m[2] };
}

function construirPayloadMP({ pedido, orderId, token, issuer_id, payment_method_id, payer, envio }) {
  const email = EMAIL_RE.test(cap(payer?.email, 254)) ? cap(payer.email, 254) : undefined;
  const nombre = envio ? partirNombre(envio.name) : { first_name: '', last_name: '' };
  const telefono = envio?.phone ? envio.phone.replace(/[^\d+]/g, '') : '';
  const ident = payer?.identification;
  const identification = ident?.number && /^[\w-]{5,20}$/.test(String(ident.number))
    ? {
        type: ['DNI', 'CE', 'RUC', 'PAS'].includes(String(ident.type).toUpperCase()) ? String(ident.type).toUpperCase() : 'DNI',
        number: String(ident.number),
      }
    : undefined;

  const items = pedido.items.map((i) => {
    const sku = skuBase(i.id);
    const talla = String(i.id).match(/-(S|M|L|unica)$/i)?.[1];
    return {
      id: sku,
      title: i.title,
      description: talla && talla.toLowerCase() !== 'unica' ? `${i.title} — talla ${talla.toUpperCase()}` : i.title,
      category_id: CATEGORIA_MP,
      quantity: i.cantidad,
      unit_price: i.price / 100,
    };
  });

  const ap = { items };
  if (nombre.first_name || telefono) {
    ap.payer = {
      ...(nombre.first_name ? { first_name: nombre.first_name } : {}),
      ...(nombre.last_name ? { last_name: nombre.last_name } : {}),
      ...(telefono ? { phone: { number: telefono } } : {}),
    };
  }
  if (envio?.line) {
    ap.shipments = {
      receiver_address: {
        ...partirCalle(envio.line),
        ...(envio.zip ? { zip_code: envio.zip } : {}),
        ...(envio.province ? { city_name: envio.province } : {}),
        ...(envio.department ? { state_name: envio.department } : {}),
      },
    };
  }

  return {
    token,
    issuer_id,
    payment_method_id,
    installments: 1,
    transaction_amount: pedido.amountExpected, // Invariante 1: del servidor
    description: items.map((i) => `${i.id}x${i.quantity}`).join(', '),
    external_reference: orderId,
    statement_descriptor: DESCRIPTOR_TARJETA,
    // Tiene prioridad sobre la URL del panel. source_news=webhooks evita el formato IPN, que llega sin firma.
    ...(PUBLIC_BASE_URL.startsWith('https://')
      ? { notification_url: `${PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/mp/webhook?source_news=webhooks` }
      : {}),
    ...(envio ? { metadata: shippingParaMetadata(envio) } : {}),
    additional_info: ap,
    ...(THREEDS_ENABLED === '1' ? { three_d_secure_mode: 'optional' } : {}),
    payer: {
      email,
      ...(nombre.first_name ? { first_name: nombre.first_name } : {}),
      ...(nombre.last_name ? { last_name: nombre.last_name } : {}),
      ...(identification ? { identification } : {}),
    },
  };
}

// Payload anterior a la mejora antifraude: sin additional_info ni nombre en payer.
// Conserva token, importe, email, documento, external_reference y metadata.
function payloadMinimoMP(full) {
  const { additional_info: _ai, three_d_secure_mode: _3ds, ...resto } = full;
  const { first_name: _f, last_name: _l, ...payer } = full.payer;
  return { ...resto, payer };
}

// Tarea 1: leer la dirección desde la metadata del pago confirmado (fuente de
// verdad tras la confirmación). Fallback al pedido en memoria si MP no la
// devolviera (p. ej. reconciliación de un pago viejo).
function leerDireccionDelPago(payment, pedido) {
  const m = payment?.metadata;
  if (m && (m.ship_name || m.ship_line)) {
    return {
      name: m.ship_name || '',
      phone: m.ship_phone || '',
      line: m.ship_line || '',
      reference: m.ship_reference || '',
      district: m.ship_district || '',
      province: m.ship_province || '',
      department: m.ship_department || '',
      zip: m.ship_zip || '',
      country: (m.ship_country || 'PE').toUpperCase(),
    };
  }
  return pedido?.shipping || null;
}

// Tarea 2: log de compras confirmadas — una línea JSON por pago aprobado.
async function registrarCompra(record) {
  await appendJsonl(PURCHASE_LOG, record);
}

const fmtPEN = (soles) => `S/ ${Number(soles).toFixed(2)}`;

// Sobreventa: dos clientes pagaron la última unidad. No se bloquea el registro;
// se avisa por consola y por el buzón interno para revisar/reembolsar.
async function alertarSobreventa(orderId, paymentId, sobreventa) {
  const detalle = sobreventa.map((s) => `${CATALOGO[s.sku]?.title || s.sku}: disponible ${s.disponible}`).join('; ');
  console.error(`SOBREVENTA pedido=${orderId} pago=${paymentId} → ${detalle}`);
  if (!RESEND_LISTO || !VENTAS_EMAIL_INTERNO) return;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [VENTAS_EMAIL_INTERNO],
        subject: 'SOBREVENTA - revisar/reembolsar',
        text: [
          'Se aprobó un pago de un producto que ya no tenía stock.',
          `Pedido: ${orderId}`,
          `Pago MP: ${paymentId}`,
          `Detalle: ${detalle}`,
          '',
          'Revisa el pedido: reembolsa en Mercado Pago o repón stock (stock.json + pm2 reload).',
        ].join('\n'),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) console.error(`Resend sobreventa ${orderId}: HTTP ${r.status}`);
  } catch (err) {
    console.error(`Resend sobreventa ${orderId}: ${err.message}`);
  }
}

// Tarea 3: comprobante por correo vía Resend. Envía solo los correos pedidos
// (`wantCliente` / `wantInterno`) y devuelve `{ cliente, interno }` indicando
// cuáles quedan cubiertos (salieron OK o no hacían falta). Nunca lanza. Así el
// orquestador reintenta cada correo por separado sin duplicar el que ya salió.
async function enviarComprobanteResend({ orderId, email, nombre, items, totalPEN, direccion, paymentId, fecha, wantCliente = true, wantInterno = true }) {
  if (!RESEND_LISTO) {
    // Fallback legacy: n8n, solo si está configurado y Resend no.
    if (N8N_WEBHOOK_URL) {
      const ok = await notificarN8N({ orderId, email, nombre, items, totalPEN, paymentId, fecha });
      return { cliente: ok, interno: ok };
    }
    console.warn(`comprobante ${orderId}: sin Resend ni n8n configurados — no se envía.`);
    return { cliente: false, interno: false };
  }

  const filas = items
    .map((i) => `  · ${i.cantidad}× ${i.title || i.id} — ${fmtPEN((i.price / 100) * i.cantidad)}`)
    .join('\n');
  const dir = direccion
    ? [
        direccion.name,
        direccion.line + (direccion.reference ? ` (${direccion.reference})` : ''),
        [direccion.district, direccion.province, direccion.department].filter(Boolean).join(', '),
        [direccion.zip, direccion.country].filter(Boolean).join(' '),
        direccion.phone ? `Tel. ${direccion.phone}` : '',
      ].filter(Boolean).join('\n')
    : '(no facilitada)';
  const wsp = SOPORTE_WHATSAPP
    ? `Cualquier duda escríbenos por WhatsApp: ${SOPORTE_WHATSAPP}`
    : ''; // [PENDIENTE-PAUL] — sin número no se incluye la línea

  const textoCliente = [
    `Hola${nombre ? ` ${nombre}` : ''},`,
    '',
    'Gracias por tu compra en AP Beauty. Hemos recibido tu pago y ya estamos preparando tu pedido.',
    '',
    `Pedido: ${orderId}`,
    `Fecha: ${fecha}`,
    '',
    'Detalle:',
    filas,
    '',
    `Total pagado: ${fmtPEN(totalPEN)} (IGV incluido)`,
    '',
    'Envío a:',
    dir,
    '',
    wsp,
  ].filter((l) => l !== '').join('\n');

  const enviar = (payload) => fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });

  let okCliente = !wantCliente;
  if (wantCliente) {
    try {
      if (email) {
        const r = await enviar({
          from: RESEND_FROM,
          to: [email],
          subject: `Tu compra en AP Beauty — pedido ${orderId}`,
          text: textoCliente,
        });
        okCliente = r.ok;
        if (!r.ok) console.error(`Resend cliente ${orderId}: HTTP ${r.status}`);
      } else {
        console.warn(`comprobante ${orderId}: el pago no trae email de cliente.`);
        okCliente = true; // sin email no hay nada que reintentar
      }
    } catch (err) {
      console.error(`Resend cliente ${orderId}: ${err.message}`);
    }
  }

  let okInterno = !wantInterno || !VENTAS_EMAIL_INTERNO;
  if (wantInterno && VENTAS_EMAIL_INTERNO) {
    try {
      const r = await enviar({
        from: RESEND_FROM,
        to: [VENTAS_EMAIL_INTERNO],
        subject: `Nueva venta ${fmtPEN(totalPEN)} — pedido ${orderId}`,
        text: [
          `Pedido: ${orderId}`,
          `Pago MP: ${paymentId}`,
          `Fecha: ${fecha}`,
          `Cliente: ${nombre || '(sin nombre)'} <${email || 'sin-email'}>`,
          '',
          'Detalle:',
          filas,
          `Total: ${fmtPEN(totalPEN)} (IGV incluido)`,
          '',
          'Envío a:',
          dir,
        ].join('\n'),
      });
      okInterno = r.ok;
      if (!r.ok) console.error(`Resend interno ${orderId}: HTTP ${r.status}`);
    } catch (err) {
      console.error(`Resend interno ${orderId}: ${err.message}`);
    }
  }

  return { cliente: okCliente, interno: okInterno };
}

// LEGACY — n8n. Solo como fallback si no hay Resend. Ver briefing 2026-09-06.
async function notificarN8N({ orderId, email, nombre, items, totalPEN, paymentId, fecha }) {
  try {
    const r = await fetch(N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(N8N_WEBHOOK_TOKEN ? { Authorization: `Bearer ${N8N_WEBHOOK_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        order_id: orderId,
        customer_name: nombre,
        customer_email: email,
        items: items.map((i) => ({ name: i.title || i.id, quantity: i.cantidad, price_pen: Math.round((i.price / 100) * 100) / 100 })),
        total_pen: totalPEN,
        payment_id: String(paymentId || ''),
        payment_date: fecha,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) { console.error(`n8n comprobante ${orderId}: HTTP ${r.status}`); return false; }
    console.log(`n8n comprobante enviado: ${orderId}`);
    return true;
  } catch (err) {
    console.error(`n8n comprobante ${orderId}: ${err.message}`);
    return false;
  }
}

// Orquestador del post-pago. Idempotente por `payment_id`.
async function procesarPagoAprobado(orderId, pedido, payment) {
  if (!pedido) return;
  const pid = String(payment?.id ?? pedido.paymentId ?? '');
  if (!pid) { console.error(`procesarPagoAprobado ${orderId}: pago sin id.`); return; }

  let st = postPago.get(pid);
  if (st?.logged && st?.mailCliente && st?.mailInterno) return;
  if (st?.busy) return; // otra llamada (process-payment ↔ webhook) ya lo está procesando
  if (!st) { st = { logged: false, mailCliente: false, mailInterno: false }; postPago.set(pid, st); }
  st.busy = true;
  try {

  const direccion = leerDireccionDelPago(payment, pedido);
  const nombre = payment?.card?.cardholder?.name
    || direccion?.name
    || [payment?.payer?.first_name, payment?.payer?.last_name].filter(Boolean).join(' ')
    || '';
  const email = payment?.payer?.email || pedido.payerEmail || '';
  const fecha = payment?.date_approved || payment?.date_created || new Date().toISOString();

  if (!st.logged) {
    try {
      await registrarCompra({ // tarea 2
        ts: new Date().toISOString(),
        order_id: orderId,
        payment_id: pid,
        gateway: 'mercadopago',
        status: payment?.status || 'approved',
        currency: MONEDA,
        total_pen: pedido.amountExpected,
        items: pedido.items.map((i) => ({
          sku: skuBase(i.id), variante: i.id, title: i.title || i.id,
          quantity: i.cantidad, unit_price_pen: Math.round((i.price / 100) * 100) / 100,
        })),
        customer: { name: nombre, email },
        shipping: direccion, // tarea 1
        payment_date: fecha,
      });
      st.logged = true;
      // Descuento SOLO tras quedar en el log (el log es la fuente al reiniciar).
      const sobreventa = descontarStock(pedido.items);
      if (sobreventa.length) await alertarSobreventa(orderId, pid, sobreventa);
    } catch (err) {
      console.error(`registrarCompra ${orderId}: ${err.message}`); // el webhook reintenta
    }
  }

  if (!st.mailCliente || !st.mailInterno) {
    const r = await enviarComprobanteResend({
      orderId, email, nombre, items: pedido.items,
      totalPEN: pedido.amountExpected, direccion, paymentId: pid, fecha,
      wantCliente: !st.mailCliente, wantInterno: !st.mailInterno,
    });
    if (r.cliente) st.mailCliente = true;
    if (r.interno) st.mailInterno = true;
  }
  } finally {
    st.busy = false;
  }
}

// ─────────────────────────────────────────────────────────────
// POST /api/mp/create-order
// Body: { items: [{ id, quantity }] }   (id = id de carrito, con talla al final)
// Respuesta: { orderId, amount }  → amount (SOLES) alimenta initialization.amount del Brick
// Invariante 1: el precio SIEMPRE sale de CATALOGO, nunca del cliente.
// CATALOGO.price está en céntimos de sol → /100 para la unidad mayor que usa MP.
// ─────────────────────────────────────────────────────────────
// GET /api/stock → { sku: { disponible, agotado } } solo de SKUs controlados.
// no-store: el contador debe ser siempre el actual (Cloudflare: Cache=Bypass en /api/*).
const stockLimiter = rateLimit({ windowMs: 60_000, max: 120 });
app.get('/api/stock', stockLimiter, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!stock.ok) return res.status(503).json({ error: 'inventario no disponible' });
  const out = {};
  for (const sku of stock.inicial.keys()) {
    const disponible = Math.max(0, disponibleDe(sku));
    out[sku] = { disponible, agotado: disponible === 0 };
  }
  return res.json(out);
});

app.post('/api/mp/create-order', mpLimiter, (req, res) => {
  if (GATEWAY !== 'mercadopago') {
    return res.status(503).json({ error: 'checkout no disponible todavía' });
  }

  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'carrito vacío o inválido' });
  }

  let amountExpected = 0; // en soles (unidad mayor), como espera la API de MP
  const resumen = [];

  for (const item of items) {
    const q = item?.quantity;
    const cantidad = typeof q === 'number' ? q : (typeof q === 'string' && /^\d{1,3}$/.test(q) ? Number(q) : NaN);
    if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 99) {
      return res.status(400).json({ error: `cantidad inválida para ${item?.id}` });
    }

    // Allowlist — resolver el SKU del catálogo recortando el sufijo de talla.
    const producto = CATALOGO[skuBase(item?.id)];
    if (!producto) {
      return res.status(400).json({ error: `producto no reconocido: ${item?.id}` });
    }

    amountExpected += (producto.price / 100) * cantidad;
    resumen.push({ id: item.id, cantidad, title: producto.title, price: producto.price });
  }

  amountExpected = Math.round(amountExpected * 100) / 100; // 2 decimales, sin artefactos float

  if (!stock.ok) return res.status(503).json({ error: 'inventario no disponible, inténtalo en unos minutos' });
  const sinStock = problemaDeStock(resumen);
  if (sinStock) return res.status(409).json(sinStock);

  const orderId = crypto.randomUUID();
  pedidosMP.set(orderId, { amountExpected, estado: 'pendiente', items: resumen, paymentId: null });

  return res.json({ orderId, amount: amountExpected });
});

// ─────────────────────────────────────────────────────────────
// POST /api/mp/process-payment — callback onSubmit del Card Payment Brick.
// Body: { orderId, token, issuer_id, payment_method_id, payer: { email }, shipping, device_id }
// Respuesta: { status, id }
//
// Invariante 1: transaction_amount SIEMPRE sale de pedidosMP (orderId), nunca
// del cardFormData del cliente — el Brick lo manda pero lo ignoramos.
// Sin cuotas (decisión usuario 2026-08-10): installments fijo a 1, se ignora
// cualquier valor que mande el cliente.
// Nota invariante 5: esta llamada es servidor→servidor contra la API de MP
// (no un redirect/return URL del navegador), así que un status "approved" en
// la respuesta directa SÍ es fuente fiable para marcar el pedido pagado. El
// webhook cubre el caso "in_process" (confirmación bancaria diferida, común
// en Perú) y actúa como red de seguridad/reconciliación.
// ─────────────────────────────────────────────────────────────
app.post('/api/mp/process-payment', mpLimiter, async (req, res) => {
  if (GATEWAY !== 'mercadopago' || !MP_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'checkout no disponible todavía' });
  }

  try {
    const { orderId, token, issuer_id, payment_method_id, payer, shipping, device_id } = req.body || {};
    const pedido = pedidosMP.get(orderId);
    if (!pedido) {
      return res.status(400).json({ error: 'pedido no encontrado o expirado' });
    }
    // Un pago RECHAZADO no cobró nada: el cliente puede reintentar con otra tarjeta sobre el
    // mismo pedido (máx. MAX_INTENTOS_PAGO). Antes devolvía 409 «pedido ya procesado» y
    // el frontend lo tomaba por conflicto de stock. Cualquier otro estado no se reabre.
    if (pedido.estado === 'rechazado' && (pedido.intentos || 0) < MAX_INTENTOS_PAGO) {
      pedido.estado = 'pendiente';
    }
    if (pedido.estado === 'rechazado') {
      return res.status(409).json({ error: 'Superaste los intentos de pago de este pedido. Preparamos un pago nuevo: vuelve a introducir los datos de tu tarjeta.' });
    }
    if (pedido.estado !== 'pendiente') {
      return res.status(409).json({ error: 'pedido ya procesado' });
    }

    // Stock — validar ANTES de llamar a MP: un producto sin stock nunca se cobra.
    if (!stock.ok) return res.status(503).json({ error: 'inventario no disponible, inténtalo en unos minutos' });
    const sinStock = problemaDeStock(pedido.items);
    if (sinStock) return res.status(409).json(sinStock);

    if (payer?.email) pedido.payerEmail = payer.email; // fallback para el comprobante

    // Tarea 1 — dirección de envío (form del frontend, hermano del Brick).
    // Se guarda en el pedido y viaja a MP como `metadata` para poder leerla
    // de vuelta desde el pago confirmado (webhook / reconciliación).
    const envio = sanearShipping(shipping);
    // Nombre y apellido: MP puntúa más riesgo a un comprador con nombre incompleto
    // (cc_rejected_high_risk). 400 SIN tocar el pedido → el cliente corrige y reintenta.
    if (envio && envio.name.split(/\s+/).filter(Boolean).length < 2) {
      return res.status(400).json({ error: 'Escribe tu nombre y apellido', field: 'shipping.name' });
    }
    if (envio) pedido.shipping = envio;

    // Device ID (fingerprint antifraude de MP). Lo recolecta el SDK JS de MP en
    // el navegador (security.js / Card Payment Brick) y lo manda el frontend en
    // el body. Sin él, MP rechaza pagos en Perú con "no pasó los controles de
    // seguridad". Se reenvía tal cual como header `X-meli-session-id`.
    const deviceId = /^[\w.\-]{1,300}$/.test(String(device_id || '')) ? String(device_id) : '';
    if (deviceId) pedido.deviceId = deviceId;
    else console.warn(`process-payment ${orderId}: sin device_id — riesgo de rechazo antifraude de MP.`);

    const payloadMP = construirPayloadMP({ pedido, orderId, token, issuer_id, payment_method_id, payer, envio });
    console.info(`process-payment ${orderId}: payer.email=${payloadMP.payer.email ? 'ok' : (payer?.email ? 'inválido' : 'AUSENTE')} nombre=${payloadMP.payer.first_name ? 'ok' : 'ausente'} dirección=${payloadMP.additional_info.shipments ? 'ok' : 'ausente'} doc=${payloadMP.payer.identification ? 'ok' : 'ausente'}`);

    const llamarMP = (body, idemKey) => fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        // Idempotencia propia del orderId: si el cliente reintenta la misma
        // orden (doble click, retry de red), MP no duplica el cobro.
        'X-Idempotency-Key': idemKey,
        ...(deviceId ? { 'X-meli-session-id': deviceId } : {}),
      },
      body: JSON.stringify(body),
    });

    // Clave de idempotencia por INTENTO: con la misma clave MP devolvería el rechazo cacheado
    // del primer intento aunque el cliente use otra tarjeta.
    pedido.intentos = (pedido.intentos || 0) + 1;
    const idemKey = pedido.intentos === 1 ? orderId : `${orderId}-a${pedido.intentos}`;

    let response = await llamarMP(payloadMP, idemKey);
    let payment = await response.json();

    // Fallback: si MP rechaza con 400 los datos extra (additional_info / nombre),
    // UN reintento con el payload mínimo anterior. Un 400 significa que no se
    // creó ningún pago, así que no hay riesgo de doble cobro; clave de
    // idempotencia distinta porque el cuerpo cambia.
    if (response.status === 400) {
      const causa = (Array.isArray(payment.cause) ? payment.cause : [])
        .map((c) => `${c?.code}:${cap(c?.description, 120)}`).join(' | ');
      console.warn(`process-payment ${orderId}: MP 400 con datos extra → reintento con payload mínimo. message=${cap(payment.message, 160)} cause=${causa}`);
      response = await llamarMP(payloadMinimoMP(payloadMP), `${idemKey}-min`);
      payment = await response.json();
    }

    if (response.ok && !['approved', 'in_process', 'pending'].includes(payment.status)) {
      // Solo ids/estados: nunca token ni datos de tarjeta.
      console.warn(`pago rechazado ${orderId}: payment_id=${payment.id} status=${payment.status} status_detail=${payment.status_detail}`);
    }
    if (!response.ok) {
      console.error(`Error de la API de Mercado Pago (${orderId}): http=${response.status} message=${cap(payment?.message, 200)} error=${cap(payment?.error, 80)}`);
      return res.status(502).json({ error: 'no se pudo procesar el pago' });
    }

    pedido.paymentId = payment.id;
    if (payment.status === 'approved') {
      pedido.estado = 'pagado';
      pedido.paidAt = new Date().toISOString();
      procesarPagoAprobado(orderId, pedido, payment); // fire-and-forget: stock + log + correo
    } else if (payment.status === 'in_process' || payment.status === 'pending') {
      pedido.estado = 'pendiente_confirmacion'; // el webhook resolverá (y notificará)
    } else {
      pedido.estado = 'rechazado';
    }
    pedidosMP.set(orderId, pedido);

    const respuesta = { status: payment.status, status_detail: payment.status_detail ?? null, id: payment.id };
    // 3DS 2.0: MP pide verificar con el banco. El frontend monta el Status Screen Brick con
    // estos dos valores; el resultado final llega por webhook (→ /api/mp/order-status).
    if (payment.status === 'pending' && payment.status_detail === 'pending_challenge' && payment.three_ds_info?.external_resource_url) {
      respuesta.three_ds_info = {
        external_resource_url: String(payment.three_ds_info.external_resource_url),
        creq: String(payment.three_ds_info.creq || ''),
      };
    }
    return res.json(respuesta);
  } catch (err) {
    console.error('Error procesando pago Mercado Pago:', err.message);
    return res.status(500).json({ error: 'no se pudo procesar el pago' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/mp/order-status/:orderId — el frontend lo consulta mientras el cliente completa el
// desafío 3DS. Solo LEE el estado que fija el webhook (invariante 5: nunca se confirma desde
// el navegador). orderId = UUID aleatorio; no expone datos personales.
// ─────────────────────────────────────────────────────────────
const orderStatusLimiter = rateLimit({ windowMs: 60_000, max: 60 });
app.get('/api/mp/order-status/:orderId', orderStatusLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const pedido = pedidosMP.get(req.params.orderId);
  if (!pedido) return res.status(404).json({ error: 'pedido no encontrado o expirado' });
  const estado = pedido.estado === 'pagado' ? 'approved' : pedido.estado === 'rechazado' ? 'rejected' : 'pending';
  return res.json({ estado });
});

// ─────────────────────────────────────────────────────────────
// POST /api/mp/webhook — notificación IPN de Mercado Pago.
// Invariante 2: firma x-signature (HMAC-SHA256) validada ANTES de tocar datos.
// Formato MP: header "ts=...,v1=..." + manifest "id:{data.id};request-id:{x-request-id};ts:{ts};"
// ─────────────────────────────────────────────────────────────
function firmaMPValida(req) {
  if (!MP_WEBHOOK_SECRET) return false;

  const firma = req.headers['x-signature'];
  const requestId = req.headers['x-request-id'];
  const dataId = req.query?.['data.id'] || req.body?.data?.id;
  if (!firma || !dataId) return false;

  const partes = Object.fromEntries(
    String(firma).split(',').map((p) => p.trim().split('=').map((s) => s.trim())),
  );
  const { ts, v1 } = partes;
  if (!ts || !v1) return false;

  const manifest = `id:${String(dataId).toLowerCase()};request-id:${requestId || ''};ts:${ts};`;
  const hash = crypto.createHmac('sha256', MP_WEBHOOK_SECRET).update(manifest).digest('hex');

  const a = Buffer.from(hash, 'utf8');
  const b = Buffer.from(v1, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/mp/webhook', async (req, res) => {
  // Invariante 2 — validar firma ANTES de tocar ningún dato del pedido.
  if (!firmaMPValida(req)) {
    console.warn('Firma de webhook Mercado Pago inválida o ausente.');
    return res.status(400).send('firma inválida');
  }

  // Invariante 3 — idempotencia por id de notificación.
  const notifId = req.body?.id ?? `${req.query?.['data.id']}:${req.body?.action}`;
  if (notificacionesMP.has(notifId)) {
    return res.status(200).json({ received: true, duplicate: true });
  }
  notificacionesMP.add(notifId);

  const dataId = req.query?.['data.id'] || req.body?.data?.id;
  if (req.body?.type !== 'payment' || !dataId || !MP_ACCESS_TOKEN) {
    return res.status(200).json({ received: true, ignored: true });
  }

  try {
    // Nunca confiamos en el cuerpo del webhook para importe/estado: se
    // vuelve a pedir el pago completo a la API de MP con nuestro access token.
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${dataId}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });
    // 404: id que no existe (p. ej. la simulación del panel); reintentar no sirve.
    if (r.status === 404) return res.status(200).json({ received: true, ignored: true });
    if (!r.ok) throw new Error(`MP respondió http=${r.status}`);
    const payment = await r.json();
    const orderId = payment.external_reference;
    const pedido = orderId ? pedidosMP.get(orderId) : null;

    if (pedido) {
      // Invariante 4 — importe cobrado vs calculado en servidor (PEN, tolerancia 0.01).
      const diff = Math.abs(payment.transaction_amount - pedido.amountExpected);
      if (diff > 0.01) {
        console.error(
          `IMPORTE NO COINCIDE orderId=${orderId} esperado=${pedido.amountExpected} ` +
          `cobrado=${payment.transaction_amount}. Pedido NO confirmado.`,
        );
        return res.status(200).json({ received: true, mismatch: true });
      }

      pedido.paymentId = payment.id;
      if (payment.status === 'approved') {
        pedido.estado = 'pagado';
        pedido.paidAt = new Date().toISOString();
        // Idempotente por payment_id: si process-payment ya lo procesó, no repite
        // stock/log; solo reintenta el correo si aún no había salido.
        procesarPagoAprobado(orderId, pedido, payment);
      } else if (payment.status === 'rejected' || payment.status === 'cancelled') {
        pedido.estado = 'rechazado';
      }
      pedidosMP.set(orderId, pedido);
      console.log(`Webhook MP: pedido ${orderId} → ${pedido.estado} (payment ${payment.id})`);
    } else if (payment.status === 'approved') {
      console.warn(`Webhook MP: payment ${payment.id} aprobado sin pedido en memoria — revisar a mano.`);
    }
  } catch (err) {
    console.error('Error consultando pago en webhook MP:', err.message);
    notificacionesMP.delete(notifId);
    return res.status(500).json({ received: false }); // sin 200, MP reintenta
  }

  return res.status(200).json({ received: true });
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const server = app.listen(PORT, () => console.log(`AP Beauty backend escuchando en :${PORT} · moneda ${MONEDA} · pasarela ${GATEWAY}`));

// Apagado limpio para reloads de PM2 sin cortar peticiones en curso.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`${sig} recibido, cerrando servidor...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
