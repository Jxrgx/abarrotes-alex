// Fase 11 — «Realizar pedido por WhatsApp» en el navegador (docs/whatsapp-order-flow.md),
// sobre el catálogo SINTÉTICO del modo `fixture` (tests/e2e/fixture-data.mjs). Requiere una
// instancia LOCAL:
//   npm run build
//   QA_FAULT_FILE=<archivo con "fixture"> NODE_OPTIONS="--import ./tests/e2e/fault-injection.mjs" npx next start -p 3101
//   E2E_BASE_URL=http://localhost:3101 npm run test:e2e:whatsapp
//
// SEGURIDAD DE DATOS: /api/pedidos se INTERCEPTA en el navegador y se responde con
// comprobantes sintéticos (folios ALEX-999xxx): nunca llega al servidor, no se crea ningún
// pedido ni se consume ningún folio. Las navegaciones a https://wa.me/ también se
// interceptan (página falsa): nunca se abre WhatsApp ni se envía un mensaje real. El panel
// (opcional, con credenciales) solo abre el pedido sintético y cierra sin guardar.
import { BASE, check, hasCreds, launch, login, mainText, newPage, relevantConsole, screenshot, sleep, summary } from "./lib.mjs";

if (!/localhost|127\.0\.0\.1/.test(BASE)) throw new Error("Solo contra una instancia local con el modo fixture.");

const BRANCH = "00000000-0000-4000-8000-000000000001";
const product = (n) => `f0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const GLOBITO = product(1); // 22, mayoreo 3–5 → 20
const REFRESCO = product(2); // 22, oferta 19
const JABON = product(5); // agotado
const LECHE = product(6); // 27.50
const CART = { version: 1, branchId: BRANCH, items: [{ productId: GLOBITO, quantity: 3 }, { productId: REFRESCO, quantity: 1 }, { productId: LECHE, quantity: 2 }] };
const EXPECTED_SUBTOTAL = 3 * 2000 + 1900 + 2 * 2750; // 13 400
const WA_NUMBER = "525500000000";

let orderRequests = 0;
let waRequests = [];
let bodies = [];
let mode = "ok";
let folioSeq = 9000;

function receipt(body) {
  const names = { [GLOBITO]: ["Globito «ñandú» & cía", "220 g", 2000, "wholesale"], [REFRESCO]: ["Refresco de cola", "600 ml", 1900, "promotion"], [LECHE]: ["Leche entera", "1 L", 2750, "normal"] };
  const items = body.items.map(({ productId, quantity }) => {
    const [name, presentation, unit, pricingType] = names[productId] ?? ["Producto", null, 1000, "normal"];
    return { productId, name, presentation, unitPriceCents: unit, quantity, subtotalCents: unit * quantity, pricingType };
  });
  const subtotal = items.reduce((sum, item) => sum + item.subtotalCents, 0);
  folioSeq += 1;
  return {
    orderId: `f9000000-0000-4000-8000-00000000${folioSeq}`, folio: `ALEX-99${folioSeq}`, status: "new", source: "whatsapp", createdAt: new Date().toISOString(),
    deliveryType: null, paymentMethod: null, subtotalCents: subtotal, shippingCents: null, totalCents: subtotal, replayed: false,
    branch: { name: "Sucursal Sintética", whatsappNumber: WA_NUMBER }, items,
  };
}

async function guard(page) {
  await page.setRequestInterception(true);
  // Detecta cualquier intento de ventana emergente (la estrategia no usa window.open).
  await page.evaluateOnNewDocument(() => {
    window.__opens = 0;
    const original = window.open;
    window.open = (...args) => {
      window.__opens += 1;
      return original.apply(window, args);
    };
  });
  page.on("request", async (request) => {
    if (request.isInterceptResolutionHandled()) return;
    const url = request.url();
    if (url.startsWith("https://wa.me/") || url.startsWith("https://api.whatsapp.com/")) {
      if (request.isNavigationRequest()) waRequests.push(url);
      return request.respond({ status: 200, contentType: "text/html", body: "<!doctype html><title>WhatsApp (simulado)</title><p>WhatsApp simulado</p>" });
    }
    if (new URL(url).pathname === "/api/pedidos") {
      orderRequests += 1;
      const body = JSON.parse(request.postData() ?? "{}");
      bodies.push(body);
      const json = (status, payload, delay = 0) => sleep(delay).then(() => request.respond({ status, contentType: "application/json", body: JSON.stringify(payload) }));
      if (mode === "network") return request.abort("failed");
      if (mode === "server") return json(500, { error: { code: "INTERNAL_ERROR", message: "x" } });
      if (mode === "price") return json(409, { error: { code: "PRICE_CHANGED", message: "x", subtotalCents: 13000 } });
      if (mode === "stock") return json(409, { error: { code: "PRODUCT_OUT_OF_STOCK", message: "x", productIds: [LECHE] } });
      if (mode === "closed") return json(409, { error: { code: "WHATSAPP_UNAVAILABLE", message: "x" } });
      // Respuesta original perdida y el cliente vuelve 2 h después: el servidor devuelve el
      // pedido ya registrado con ese intento (replayed, antigüedad del servidor).
      if (mode === "old") {
        const old = { ...receipt(body), replayed: true, replayedAgeSeconds: 7200, createdAt: new Date(Date.now() - 7_200_000).toISOString() };
        return json(200, { order: old });
      }
      return json(201, { order: receipt(body) }, 1500);
    }
    return request.continue();
  });
}

const setCart = (page, cart) => page.evaluate((value) => localStorage.setItem("abarrotes-alex:cart", JSON.stringify(value)), cart);
const storedCart = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("abarrotes-alex:cart") ?? "null"));
const waButton = (page) =>
  page.evaluate(() => {
    const button = [...document.querySelectorAll("main button")].find((b) => /pedido por WhatsApp|Registrando|Intentar de nuevo/.test(b.textContent));
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    const card = button.closest("section")?.getBoundingClientRect();
    return { text: button.textContent.trim(), disabled: button.disabled, busy: button.getAttribute("aria-busy"), bg: style.backgroundColor, color: style.color, height: Math.round(rect.height), width: Math.round(rect.width), cardWidth: Math.round(card?.width ?? 0), described: document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent ?? "" };
  });
const clickWa = (page) => page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => /pedido por WhatsApp|Intentar de nuevo/.test(b.textContent))?.click());
const alertText = (page) => page.evaluate(() => document.querySelector("main [role=alert]")?.textContent.replace(/\s+/g, " ") ?? "");
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
async function openCart(page) {
  await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
  await page.waitForFunction(() => /Realizar pedido por WhatsApp/.test(document.querySelector("main")?.innerText ?? ""), { timeout: 15000 }).catch(() => null);
  await sleep(300);
}

const browser = await launch();
try {
  const ctx = await browser.createBrowserContext();
  const page = await newPage(ctx, 390);
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await guard(page);

  console.log("== Carrito: nuevo CTA");
  await page.goto(`${BASE}/productos`, { waitUntil: "networkidle0" });
  await setCart(page, CART);
  await openCart(page);
  let text = await mainText(page);
  const button = await waButton(page);
  check("botón «Realizar pedido por WhatsApp» visible y habilitado", button?.text.includes("Realizar pedido por WhatsApp") && !button.disabled, button);
  check("botón verde con texto blanco (tokens whatsapp)", button?.bg === "rgb(6, 118, 71)" && button?.color === "rgb(255, 255, 255)", button);
  check("ancho completo y alto ≥ 44 px", button && button.height >= 44 && button.width >= button.cardWidth - 48, button);
  check("texto de apoyo y «Se abrirá WhatsApp con tu pedido listo para enviar.»", /Coordina la entrega de tu pedido y el pago directamente con nosotros por WhatsApp\./.test(text) && button?.described === "Se abrirá WhatsApp con tu pedido listo para enviar.");
  check("sin «Continuar pedido» ni textos de formulario posterior", !/Continuar pedido|completa tus datos|Después eliges|formulario/i.test(text));
  check("carrito conserva subtotal, envío por confirmar, mayoreo y oferta", /\$134\.00/.test(text) && /Envío\s*Por confirmar/i.test(text) && /Mayoreo/.test(text) && /Oferta/.test(text), text.slice(0, 400));
  await screenshot(page, "whatsapp-carrito-390.png", { fullPage: true });

  console.log("== /checkout ya no es parte del recorrido");
  await page.goto(`${BASE}/checkout`, { waitUntil: "networkidle0" });
  check("/checkout redirige a /carrito", new URL(page.url()).pathname === "/carrito");

  console.log("== Errores: el carrito se conserva y WhatsApp no se abre");
  await openCart(page);
  mode = "network";
  await clickWa(page);
  await sleep(800);
  check("error de red → mensaje, «Intentar de nuevo», carrito intacto, sin WhatsApp", /No pudimos confirmar si tu pedido se registró/.test(await alertText(page)) && (await waButton(page))?.text.includes("Intentar de nuevo") && (await storedCart(page))?.items.length === 3 && waRequests.length === 0);
  const firstId = bodies.at(-1)?.clientRequestId;
  mode = "server";
  await clickWa(page);
  await sleep(800);
  check("reintento con el MISMO clientRequestId (idempotencia)", bodies.at(-1)?.clientRequestId === firstId && Boolean(firstId));
  check("error 500 → mensaje genérico sin detalles técnicos", /No pudimos registrar tu pedido/.test(await alertText(page)) && !/INTERNAL|stack|postgres/i.test(await mainText(page)));
  // Recargar no cambia el intento (mismo carrito, < 30 min).
  await page.reload({ waitUntil: "networkidle0" });
  await sleep(500);
  await clickWa(page);
  await sleep(800);
  check("tras recargar, el reintento conserva el clientRequestId", bodies.at(-1)?.clientRequestId === firstId);

  mode = "price";
  await clickWa(page);
  await sleep(1200);
  check("PRICE_CHANGED → muestra el nuevo subtotal y pide confirmar de nuevo (sin WhatsApp)", /El nuevo subtotal es \$130\.00/.test(await alertText(page)) && waRequests.length === 0 && (await storedCart(page))?.items.length === 3, await alertText(page));
  mode = "stock";
  await clickWa(page);
  await sleep(1200);
  check("tras PRICE_CHANGED el siguiente intento usa un clientRequestId nuevo", bodies.at(-1)?.clientRequestId !== firstId);
  check("agotado → lista el producto y pide quitarlo", /se agotaron/.test(await alertText(page)) && /Leche entera/.test(await alertText(page)), await alertText(page));
  mode = "closed";
  await openCart(page);
  await clickWa(page);
  await sleep(800);
  check("WhatsApp de la tienda no disponible → aviso y botón deshabilitado", /no podemos recibir pedidos por WhatsApp/.test(await alertText(page)) && (await waButton(page))?.disabled);
  const body = bodies.at(-1);
  check("request: solo clientRequestId, branchId, items (productId, quantity) y expectedSubtotalCents", JSON.stringify(Object.keys(body).sort()) === JSON.stringify(["branchId", "clientRequestId", "expectedSubtotalCents", "items"]) && body.items.every((item) => JSON.stringify(Object.keys(item).sort()) === JSON.stringify(["productId", "quantity"])) && body.expectedSubtotalCents === EXPECTED_SUBTOTAL, body);

  console.log("== Éxito: doble clic, un solo pedido, WhatsApp una vez");
  mode = "ok";
  await openCart(page);
  const before = orderRequests;
  await page.evaluate(() => {
    const b = [...document.querySelectorAll("main button")].find((x) => /pedido por WhatsApp/.test(x.textContent));
    b.click();
    b.click();
  });
  await sleep(300);
  const busy = await waButton(page);
  check("registrando: botón deshabilitado con «Registrando tu pedido…»", busy?.disabled && busy?.busy === "true" && /Registrando tu pedido/.test(busy.text), busy);
  await page.waitForFunction(() => location.href.startsWith("https://wa.me/"), { timeout: 15000 }).catch(() => null);
  check("doble clic → UNA petición a /api/pedidos", orderRequests - before === 1, orderRequests - before);
  check("WhatsApp se abre una sola vez, en la misma pestaña, sin window.open", waRequests.length === 1 && page.url().startsWith("https://wa.me/"), waRequests);
  const waUrl = new URL(waRequests[0] ?? "https://x/");
  const message = waUrl.searchParams.get("text") ?? "";
  const folio = `ALEX-99${folioSeq}`;
  check("número de la sucursal desde el comprobante", waUrl.pathname === `/${WA_NUMBER}`);
  check(
    "mensaje: saludo con folio, *MI PEDIDO*, partidas, subtotal, envío por confirmar y total parcial",
    message ===
      [
        `¡Hola! Quiero realizar el siguiente pedido: ${folio}.`,
        "",
        "*MI PEDIDO*",
        "",
        "3 × Globito «ñandú» & cía 220 g — $60.00",
        "1 × Refresco de cola 600 ml — $19.00",
        "2 × Leche entera 1 L — $55.00",
        "",
        "*Subtotal:* $134.00",
        "Envío: Por confirmar",
        "*Total parcial:* $134.00",
      ].join("\n"),
    message,
  );
  check("acentos, ñ, «», & y saltos de línea codificados en la URL", /%C3%B1and%C3%BA/.test(waRequests[0]) && /%26/.test(waRequests[0]) && /%0A/.test(waRequests[0]) && !/[\sñ«»&]/.test(waRequests[0].split("?text=")[1]));

  console.log("== Volver desde WhatsApp: comprobante y recuperación");
  await page.goBack({ waitUntil: "networkidle0" }).catch(() => null);
  await sleep(800);
  text = await mainText(page);
  check("al volver: /pedido/<folio> con «Tu pedido está registrado» y el folio", new URL(page.url()).pathname === `/pedido/${folio}` && /Tu pedido está registrado/.test(text) && text.includes(folio), { url: page.url(), text: text.slice(0, 200) });
  check("texto: «Envía el mensaje para coordinar la entrega…»; no afirma que se envió", /Envía el mensaje para coordinar la entrega de tu pedido con la tienda\./.test(text) && !/fue enviado|recibimos tu mensaje|mensaje enviado/i.test(text));
  check("carrito vacío solo después del registro", (await storedCart(page))?.items.length === 0);
  const stored = await page.evaluate(() => localStorage.getItem("abarrotes-alex:order-receipts") ?? "");
  check("comprobante guardado sin datos personales", stored.includes(folio) && !/customer|phone|address|contact/i.test(stored));
  const reopen = await page.evaluate(() => [...document.querySelectorAll("main a")].find((a) => /Abrir WhatsApp/.test(a.textContent))?.href ?? null);
  check("botón «Abrir WhatsApp» con el mismo enlace", reopen === waRequests[0]);
  await screenshot(page, "whatsapp-registrado-390.png", { fullPage: true });
  const ordersBeforeReopen = orderRequests;
  await page.evaluate(() => [...document.querySelectorAll("main a")].find((a) => /Abrir WhatsApp/.test(a.textContent))?.click());
  await page.waitForFunction(() => location.href.startsWith("https://wa.me/"), { timeout: 10000 }).catch(() => null);
  check("reabrir WhatsApp NO llama a /api/pedidos", orderRequests === ordersBeforeReopen && waRequests.length === 2);
  await page.goBack({ waitUntil: "load", timeout: 15000 }).catch(() => null);
  await sleep(500);
  check("nunca se usó window.open", (await page.evaluate(() => window.__opens).catch(() => null)) === 0);
  await page.reload({ waitUntil: "networkidle0" });
  await sleep(500);
  check("recargar /pedido/<folio> conserva el comprobante (localStorage)", (await mainText(page)).includes("Globito"));
  const other = await newPage(await browser.createBrowserContext(), 390);
  await other.goto(`${BASE}/pedido/${folio}`, { waitUntil: "networkidle0" });
  await sleep(500);
  const otherText = await mainText(other);
  check("otro navegador / folio adivinado: sin detalle ni botón (sin enumeración)", !otherText.includes("Globito") && !/Abrir WhatsApp/.test(otherText) && otherText.includes(folio));
  await other.browserContext().close();

  console.log("== Bloqueos del botón");
  await setCart(page, { version: 1, branchId: BRANCH, items: [{ productId: JABON, quantity: 1 }, { productId: LECHE, quantity: 1 }] });
  await openCart(page);
  check("producto agotado en el carrito → botón deshabilitado con explicación", (await waButton(page))?.disabled && /Quita los productos agotados/.test(await alertText(page)));
  await setCart(page, { version: 1, branchId: null, items: [] });
  await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
  check("carrito vacío → sin botón de pedido", /Tu carrito está vacío/.test(await mainText(page)) && !(await waButton(page)));

  console.log("== Pedido ya registrado hace tiempo (respuesta perdida): recuperar o empezar uno nuevo");
  await setCart(page, CART);
  await openCart(page);
  mode = "old";
  let waBefore = waRequests.length;
  await clickWa(page);
  await sleep(1000);
  let existing = await mainText(page);
  const oldId = bodies.at(-1)?.clientRequestId;
  check("aviso «Ya habías registrado un pedido con estos productos» con folio; sin WhatsApp; carrito intacto", /Ya habías registrado un pedido con estos productos/.test(existing) && waRequests.length === waBefore && (await storedCart(page))?.items.length === 3 && new URL(page.url()).pathname === "/carrito", existing.slice(0, 300));
  check("dos acciones explícitas: «Enviar ese pedido por WhatsApp» y «Hacer un pedido nuevo»", /Enviar ese pedido por WhatsApp/.test(existing) && /Hacer un pedido nuevo/.test(existing));
  await screenshot(page, "whatsapp-pedido-existente-390.png", { fullPage: true });
  await page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => /Hacer un pedido nuevo/.test(b.textContent))?.click());
  await sleep(300);
  mode = "network";
  await clickWa(page);
  await sleep(800);
  check("«Hacer un pedido nuevo» → el siguiente envío usa un clientRequestId NUEVO (compra repetida legítima)", Boolean(oldId) && bodies.at(-1)?.clientRequestId !== oldId);
  // Recuperar el pedido existente: mismo folio, WhatsApp una vez, sin otra petición.
  mode = "old";
  await clickWa(page);
  await sleep(1000);
  const requestsBeforeRecover = orderRequests;
  waBefore = waRequests.length;
  await page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => /Enviar ese pedido por WhatsApp/.test(b.textContent))?.click());
  await page.waitForFunction(() => location.href.startsWith("https://wa.me/"), { timeout: 10000 }).catch(() => null);
  check("recuperar → abre WhatsApp una vez con ese folio, sin llamar otra vez a /api/pedidos", waRequests.length === waBefore + 1 && orderRequests === requestsBeforeRecover && /ALEX-99/.test(decodeURIComponent(waRequests.at(-1) ?? "")));
  await page.goBack({ waitUntil: "load", timeout: 15000 }).catch(() => null);
  await sleep(500);
  check("recuperado: carrito vacío y comprobante en /pedido/<folio>", (await storedCart(page))?.items.length === 0 && /Tu pedido está registrado/.test(await mainText(page)));
  mode = "ok";

  console.log("== Responsive (320, 390, 430, 768, 1440)");
  for (const width of [320, 390, 430, 768, 1440]) {
    const view = await newPage(ctx, width);
    if (width < 768) await view.setViewport({ width, height: 800, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await guard(view);
    await view.goto(`${BASE}/productos`, { waitUntil: "networkidle0" });
    await setCart(view, CART);
    await openCart(view);
    const b = await waButton(view);
    const reachable = await view.evaluate(() => {
      const el = [...document.querySelectorAll("main button")].find((x) => /pedido por WhatsApp/.test(x.textContent));
      el?.scrollIntoView({ block: "center" });
      const r = el?.getBoundingClientRect();
      return Boolean(r && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight);
    });
    check(`${width}: sin desbordamiento, botón alcanzable, ≥ 44 px, en una o dos líneas`, !(await overflow(view)) && reachable && b?.height >= 44 && b?.height <= 72, b);
    await screenshot(view, `whatsapp-carrito-${width}.png`, { fullPage: width < 768 });
    await view.evaluate(() => localStorage.clear());
    await view.close();
  }
  await ctx.close();

  console.log("== Panel (sesión real, solo lectura; pedido sintético del fixture)");
  if (!hasCreds()) {
    console.log("  (sin credenciales: se omite el panel)");
  } else {
    const adminCtx = await browser.createBrowserContext();
    for (const width of [390, 1440]) {
      const admin = await newPage(adminCtx, width);
      if (width === 390) {
        await admin.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        await login(admin);
      }
      await admin.goto(`${BASE}/admin/pedidos/f9000000-0000-4000-8000-000000000002`, { waitUntil: "networkidle0" });
      const detail = await mainText(admin);
      check(`${width}: «Pendiente de contacto», «Entrega por acordar» y aviso de coordinación por WhatsApp`, /Pendiente de contacto/.test(detail) && /Entrega por acordar/.test(detail) && /Los datos de entrega y pago se coordinan por WhatsApp\./.test(detail), detail.slice(0, 400));
      check(`${width}: sin secciones vacías ni enlaces tel:/WhatsApp al cliente`, !(await admin.$("main a[href^='tel:']")) && !/Escribir al cliente/.test(detail) && !/Método/.test(detail));
      check(`${width}: productos con precios históricos, Mayoreo/Oferta, envío por confirmar`, /Mayoreo/.test(detail) && /Oferta/.test(detail) && /Por confirmar/.test(detail));
      check(`${width}: historial «Pendiente de contacto» · Sistema`, /Pendiente de contacto/.test(detail) && /Sistema/.test(detail));
      await admin.evaluate(() => [...document.querySelectorAll("main button")].find((b) => b.checkVisibility() && /Confirmar pedido/.test(b.textContent))?.click());
      await admin.waitForSelector("dialog[open]", { timeout: 10000 }).catch(() => null);
      await sleep(300);
      const dialog = await admin.evaluate(() => document.querySelector("dialog[open]")?.innerText.replace(/\s+/g, " ") ?? "");
      const radios = await admin.evaluate(() => [...document.querySelectorAll("dialog[open] input[type=radio]")].map((r) => r.checked));
      check(`${width}: confirmar → diálogo corto con Domicilio / Recoger, sin modalidad preseleccionada`, /Entrega a domicilio/.test(dialog) && /Recoger en sucursal/.test(dialog) && radios.length === 2 && radios.every((r) => !r) && !/Nombre|Teléfono|Dirección/.test(dialog), dialog.slice(0, 300));
      await admin.evaluate(() => [...document.querySelectorAll("dialog[open] input[type=radio]")].find((r) => r.value === "delivery")?.click());
      await sleep(200);
      check(`${width}: domicilio muestra «Costo de envío (opcional)»`, await admin.evaluate(() => /Costo de envío \(opcional\)/.test(document.querySelector("dialog[open]")?.innerText ?? "")));
      await admin.evaluate(() => [...document.querySelectorAll("dialog[open] input[type=radio]")].find((r) => r.value === "pickup")?.click());
      await sleep(200);
      check(`${width}: recoger oculta el costo de envío`, await admin.evaluate(() => !/Costo de envío/.test(document.querySelector("dialog[open]")?.innerText ?? "")));
      await screenshot(admin, `whatsapp-admin-confirmar-${width}.png`);
      await admin.keyboard.press("Escape");
      await sleep(300);
      check(`${width}: cerrado sin guardar`, !(await admin.$("dialog[open]")));
      check(`${width}: detalle sin desbordamiento`, !(await overflow(admin)));
      await screenshot(admin, `whatsapp-admin-pedido-${width}.png`, { fullPage: true });
      // Pedido histórico del checkout: conserva sus datos.
      await admin.goto(`${BASE}/admin/pedidos/f9000000-0000-4000-8000-000000000001`, { waitUntil: "networkidle0" });
      const legacy = await mainText(admin);
      check(`${width}: pedido histórico conserva cliente, teléfono y «Nuevo»`, /Cliente Sintético QA/.test(legacy) && Boolean(await admin.$("main a[href^='tel:']")) && /Nuevo/.test(legacy) && !/Pendiente de contacto/.test(legacy));
      check(`${width}: recoger en sucursal → sin «Registrar envío»`, !/Registrar envío|Editar envío/.test(legacy));
      // Pedido de WhatsApp confirmado a domicilio: registrar/editar envío (sin guardar).
      await admin.goto(`${BASE}/admin/pedidos/f9000000-0000-4000-8000-000000000003`, { waitUntil: "networkidle0" });
      const confirmed = await mainText(admin);
      check(`${width}: confirmado a domicilio → «Editar envío» junto al envío y bitácora «Envío registrado: $20.00»`, /Editar envío/.test(confirmed) && /\$20\.00/.test(confirmed) && /Envío registrado: \$20\.00/.test(confirmed), confirmed.slice(0, 500));
      await admin.evaluate(() => [...document.querySelectorAll("main button")].find((b) => b.checkVisibility() && /Editar envío/.test(b.textContent))?.click());
      await admin.waitForSelector("dialog[open]", { timeout: 10000 }).catch(() => null);
      await sleep(300);
      const shippingDialog = await admin.evaluate(() => ({ text: document.querySelector("dialog[open]")?.innerText.replace(/\s+/g, " ") ?? "", inputs: document.querySelectorAll("dialog[open] input").length, value: document.querySelector("dialog[open] input")?.value }));
      check(`${width}: diálogo corto de envío: un campo precargado y ayuda «Por confirmar»`, shippingDialog.inputs === 1 && shippingDialog.value === "20.00" && /Por confirmar/.test(shippingDialog.text), shippingDialog);
      await screenshot(admin, `whatsapp-admin-envio-${width}.png`);
      await admin.keyboard.press("Escape");
      await sleep(300);
      check(`${width}: envío cerrado sin guardar`, !(await admin.$("dialog[open]")));
      await admin.close();
    }
    await adminCtx.close();
  }

  const issues = relevantConsole().filter((issue) => !/ERR_FAILED|Failed to load resource/.test(issue.text ?? ""));
  check(`consola sin errores (${issues.length})`, issues.length === 0, issues.slice(0, 3));
  check(`ninguna petición a /api/pedidos llegó al servidor (${orderRequests} simuladas)`, orderRequests >= 7);
} finally {
  await browser.close();
}
summary("Pedido por WhatsApp");
