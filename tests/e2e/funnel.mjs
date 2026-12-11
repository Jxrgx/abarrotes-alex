// Recorrido de compra guiado (UX): inicio → Agregar → barra "Ver mi pedido" → carrito →
// «Realizar pedido por WhatsApp» (Fase 11) → recuperación "Tu pedido está registrado".
// SIN credenciales. El flujo completo (registro, apertura de WhatsApp, errores) está en
// tests/e2e/whatsapp-order.mjs.
//
// SEGURIDAD DE DATOS: no se registra ningún pedido. Toda petición a /api/pedidos se
// aborta en el navegador y se cuenta. La recuperación usa un comprobante SINTÉTICO
// (ALEX-999999) escrito en localStorage. Al terminar, carrito y almacenamiento vacíos.
// Las capturas quedan en tests/e2e/.artifacts/ (ignorado por git).
// Uso: npm run test:e2e:funnel   (E2E_BASE_URL para apuntar a otra instancia)
import { BASE, check, launch, mainText, newPage, relevantConsole, screenshot, sleep, summary } from "./lib.mjs";

const MOCK_FOLIO = "ALEX-999999";
let orderRequests = 0;
let lastOrderBody = null;

async function guard(page) {
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.isInterceptResolutionHandled()) return;
    if (new URL(request.url()).pathname === "/api/pedidos") {
      orderRequests++;
      lastOrderBody = JSON.parse(request.postData() ?? "null");
      return request.abort("failed");
    }
    return request.continue();
  });
}

const bar = (page) =>
  page.evaluate(() => {
    const link = [...document.querySelectorAll("a[href='/carrito']")].find((a) => a.textContent.includes("Ver mi pedido"));
    const box = link?.closest(".fixed");
    if (!box || !box.checkVisibility()) return null;
    const r = box.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, vh: innerHeight, text: box.innerText.replace(/\s+/g, " ").trim(), label: link.getAttribute("aria-label"), linkHeight: link.getBoundingClientRect().height };
  });
async function tap(page, finder) {
  const handle = (await page.evaluateHandle(finder)).asElement();
  if (!handle) return false;
  await handle.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await handle.tap();
  return true;
}

const browser = await launch();
try {
  const ctx = await browser.createBrowserContext();
  const page = await newPage(ctx, 390);
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await guard(page);

  console.log("== Inicio sin carrito (390)");
  await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload({ waitUntil: "networkidle0" });
  const hero = await page.evaluate(() => document.querySelector("#hero-title")?.closest("section")?.innerText.replace(/\s+/g, " ") ?? "");
  check("hero explica el proceso: carrito → pedido por WhatsApp (Fase 11)", /Haz tu pedido fácil y rápido/.test(hero) && /Agrega tus productos al carrito y realiza tu pedido por WhatsApp./.test(hero) && !/completa tus datos/.test(hero), hero);
  check("beneficios visibles en móvil (domicilio, sucursal, efectivo)", await page.evaluate(() => ["Entrega a domicilio", "Recoge en sucursal", "Pago en efectivo"].every((t) => [...document.querySelectorAll("#hero-title ~ ul li, section ul li")].some((li) => li.checkVisibility() && li.textContent.includes(t)))));
  check("CTA principal «Ver productos»", await page.evaluate(() => [...document.querySelectorAll("main a")].some((a) => a.checkVisibility() && a.textContent.trim().startsWith("Ver productos"))));
  check("sin productos en el carrito no hay barra «Ver mi pedido»", (await bar(page)) === null);
  await screenshot(page, "funnel-home-vacio-390.png");

  console.log("== Agregar → aparece la barra");
  check("tocar «Agregar» en el inicio", await tap(page, () => [...document.querySelectorAll("main #productos article button[aria-label^='Agregar']")].find((b) => b.checkVisibility())));
  await sleep(500);
  let b = await bar(page);
  check("barra visible con cantidad y «Ver mi pedido»", b && /1 producto/.test(b.text) && /Ver mi pedido/.test(b.text) && /1 producto/.test(b.label), b);
  check("barra anclada al fondo, botón ≥ 44px", b && Math.abs(b.bottom - b.vh) <= 1 && b.linkHeight >= 44, b);
  check("la tarjeta muestra el selector de cantidad (feedback conservado)", await page.evaluate(() => Boolean(document.querySelector("main #productos article [aria-label*='Aumentar'], main #productos article [aria-label*='Quitar'], main #productos article [aria-label*='Disminuir']"))));
  await tap(page, () => [...document.querySelectorAll("main #productos article button[aria-label^='Agregar']")].find((b) => b.checkVisibility()));
  await sleep(400);
  b = await bar(page);
  check("la barra se actualiza (2 productos)", b && /2 productos/.test(b.text), b);
  await screenshot(page, "funnel-home-con-carrito-390.png");
  // No tapa el contenido: al final de la página, el footer termina antes de la barra.
  const end = await page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); const f = document.querySelector("footer").getBoundingClientRect(); return { footerBottom: f.bottom }; });
  await sleep(300);
  b = await bar(page);
  check("al final de la página el footer no queda bajo la barra", b && end.footerBottom <= b.top + 1, { ...end, barTop: b?.top });
  await page.evaluate(() => scrollTo(0, 0));
  // Escribiendo en la búsqueda (teclado abierto) la barra se oculta.
  await page.evaluate(() => [...document.querySelectorAll("header input[type=search]")].find((e) => e.checkVisibility())?.focus());
  await sleep(200);
  check("con la búsqueda enfocada la barra se oculta", (await bar(page)) === null);
  await page.evaluate(() => document.activeElement?.blur());

  console.log("== /productos con carrito");
  await page.goto(`${BASE}/productos`, { waitUntil: "networkidle0" });
  check("barra visible en /productos", Boolean(await bar(page)));
  await screenshot(page, "funnel-productos-con-carrito-390.png");
  await tap(page, () => [...document.querySelectorAll("main button")].find((x) => x.checkVisibility() && x.textContent.includes("Filtros")));
  await sleep(400);
  const covered = await page.evaluate(() => {
    const link = [...document.querySelectorAll("a[href='/carrito']")].find((a) => a.textContent.includes("Ver mi pedido"));
    const r = link.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(document.querySelector("dialog[open]")) && !link.contains(top);
  });
  check("con Filtros abierto la barra queda debajo del diálogo", covered);
  await page.keyboard.press("Escape");
  await sleep(200);

  console.log("== Desktop (sin barra; carrito del header)");
  for (const width of [768, 1440]) {
    await page.setViewport({ width, height: 900 });
    await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
    check(`[${width}] sin barra inferior; contador en el header`, (await bar(page)) === null && /2 productos/.test(await page.evaluate(() => document.querySelector("header a[href='/carrito']")?.getAttribute("aria-label") ?? "")));
  }
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  console.log("== Ver mi pedido → carrito");
  await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
  await tap(page, () => [...document.querySelectorAll("a[href='/carrito']")].find((a) => a.textContent.includes("Ver mi pedido")));
  await page.waitForFunction(() => location.pathname === "/carrito", { timeout: 10000 }).catch(() => null);
  await page.waitForFunction(() => /Realizar pedido por WhatsApp/.test(document.querySelector("main")?.innerText ?? ""), { timeout: 15000 }).catch(() => null);
  let text = await mainText(page);
  check("«Ver mi pedido» lleva al carrito", new URL(page.url()).pathname === "/carrito");
  check("carrito: «Tu pedido» + ayuda", /Tu pedido/.test(text) && /Revisa los productos y ajusta las cantidades antes de enviar tu pedido por WhatsApp/.test(text), text.slice(0, 160));
  check("carrito: subtotal, envío por confirmar y «Realizar pedido por WhatsApp»", /Subtotal/.test(text) && /Envío\s*Por confirmar/i.test(text) && /Realizar pedido por WhatsApp/.test(text) && !/Continuar pedido/.test(text));
  check("carrito: sin lenguaje de pago en línea", !/Comprar ahora|Pagar ahora|Finalizar compra|checkout/i.test(text));
  check("carrito: sin barra «Ver mi pedido» (tiene su propia acción)", (await bar(page)) === null);
  await screenshot(page, "funnel-carrito-390.png", { fullPage: true });

  console.log("== Realizar pedido por WhatsApp (petición abortada: nada se registra)");
  const cartBefore = await page.evaluate(() => localStorage.getItem("abarrotes-alex:cart"));
  await tap(page, () => [...document.querySelectorAll("main button")].find((b) => /Realizar pedido por WhatsApp/.test(b.textContent)));
  await page.waitForFunction(() => /No pudimos confirmar si tu pedido se registró/.test(document.querySelector("main")?.innerText ?? ""), { timeout: 15000 }).catch(() => null);
  text = await mainText(page);
  check("sin respuesta del servidor → aviso con reintento; carrito intacto; sigue en /carrito", /No pudimos confirmar si tu pedido se registró/.test(text) && /Intentar de nuevo/.test(text) && (await page.evaluate(() => localStorage.getItem("abarrotes-alex:cart"))) === cartBefore && new URL(page.url()).pathname === "/carrito");
  check("el pedido enviado lleva solo ids, cantidades y el subtotal visto (sin datos personales)", lastOrderBody && !("customer" in lastOrderBody) && !("delivery" in lastOrderBody) && Number.isInteger(lastOrderBody.expectedSubtotalCents) && lastOrderBody.items.every((i) => Object.keys(i).sort().join() === "productId,quantity"), lastOrderBody);
  await page.goto(`${BASE}/checkout`, { waitUntil: "networkidle0" });
  check("/checkout ya no existe: lleva al carrito", new URL(page.url()).pathname === "/carrito");

  console.log("== Recuperación (comprobante sintético)");
  await page.evaluate((folio) => {
    const receipt = { orderId: "00000000-0000-4000-8000-000000000999", folio, status: "new", source: "whatsapp", createdAt: new Date().toISOString(), deliveryType: null, paymentMethod: null, subtotalCents: 4250, shippingCents: null, totalCents: 4250, replayed: false, branch: { name: "Sucursal Sintética", whatsappNumber: "5215500000000" }, items: [{ productId: "00000000-0000-4000-8000-000000000001", name: "Agua natural", presentation: "1.5 L", unitPriceCents: 1500, quantity: 1, subtotalCents: 1500 }, { productId: "00000000-0000-4000-8000-000000000002", name: "Leche entera", presentation: "1 L", unitPriceCents: 2750, quantity: 1, subtotalCents: 2750 }] };
    localStorage.setItem("abarrotes-alex:order-receipts", JSON.stringify({ [folio]: { receipt, savedAt: Date.now() } }));
  }, MOCK_FOLIO);
  await page.goto(`${BASE}/pedido/${MOCK_FOLIO}`, { waitUntil: "networkidle0" });
  text = await mainText(page);
  check("recuperación: «Tu pedido está registrado», folio, instrucción y «Abrir WhatsApp»", /Tu pedido está registrado/.test(text) && text.includes(MOCK_FOLIO) && /Envía el mensaje para coordinar la entrega/.test(text) && /Abrir WhatsApp/.test(text) && !/fue enviado|¡Pedido recibido!/.test(text), text.slice(0, 300));
  const wa = await page.evaluate(() => decodeURIComponent(new URL(document.querySelector("a[href^='https://wa.me/']")?.href ?? "https://x").searchParams.get("text") ?? ""));
  check("mensaje: «¡Hola! Quiero realizar el siguiente pedido: ALEX-999999.»", wa.startsWith("¡Hola! Quiero realizar el siguiente pedido: ALEX-999999.") && /\*Total parcial:\* \$42\.50/.test(wa), wa);
  check("la recuperación no abre WhatsApp sola", new URL(page.url()).pathname === `/pedido/${MOCK_FOLIO}`);
  check("recuperación: sin barra «Ver mi pedido»", (await bar(page)) === null);
  await screenshot(page, "funnel-recuperacion-390.png", { fullPage: true });

  check(`ninguna petición a /api/pedidos llegó al servidor (${orderRequests} interceptada y abortada)`, orderRequests === 1);
  // El aborto intencional de /api/pedidos registra un net::ERR_FAILED esperado.
  const issues = relevantConsole().filter((issue) => !/Failed to load resource: net::ERR_FAILED/.test(issue.text));
  check(`consola sin errores (${issues.length})`, issues.length === 0, issues.slice(0, 3));
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await ctx.close();
} finally {
  await browser.close();
}
summary("Recorrido de compra");
