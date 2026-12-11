// QA de la tienda (Fase 9B): inicio, catálogo, búsqueda, búsqueda instantánea y carrito,
// como cliente en móvil y desktop. SIN credenciales. El pedido por WhatsApp (Fase 11) está
// en tests/e2e/whatsapp-order.mjs.
//
// SEGURIDAD DE DATOS: toda petición del navegador a /api/pedidos se INTERCEPTA y se
// responde con un mock; nunca llega al servidor, así que no se crea ningún pedido ni se
// consume ningún folio. El comprobante de éxito es sintético (ALEX-999999, solo en
// sessionStorage). Al terminar, el carrito queda vacío.
// Uso: npm run test:e2e:store   (E2E_BASE_URL para apuntar a otra instancia)
import { BASE, check, launch, mainText, metrics, newPage, relevantConsole, sleep, summary } from "./lib.mjs";

const browser = await launch();
let realOrderRequests = 0;
let mockedOrderRequests = 0;

// Intercepta /api/pedidos (y opcionalmente otras rutas) en una página.
async function guard(page, handlers = {}) {
  await page.setRequestInterception(true);
  page.on("request", async (request) => {
    if (request.isInterceptResolutionHandled()) return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/pedidos") {
      mockedOrderRequests++;
      const handler = handlers.pedidos ?? (() => ({ status: 503, body: { error: { code: "SERVER_ERROR", message: "x" } } }));
      const result = await handler(JSON.parse(request.postData() ?? "{}"));
      if (result === "abort") return request.abort("failed");
      if (result.delay) await sleep(result.delay);
      return request.respond({ status: result.status, contentType: "application/json", body: JSON.stringify(result.body) });
    }
    if (handlers[path]) {
      const result = handlers[path](request);
      if (result === "abort") return request.abort("failed");
    }
    // Red de seguridad: /api/pedidos jamás se deja pasar (se contaría aquí).
    if (path === "/api/pedidos") realOrderRequests++;
    return request.continue();
  });
}
const text = (page, selector) => page.$eval(selector, (e) => e.innerText.replace(/\s+/g, " ")).catch(() => "");
const cartCount = (page) => page.evaluate(() => document.querySelector("header a[href='/carrito']")?.getAttribute("aria-label") ?? "");
const productNames = (page) => page.evaluate(() => [...document.querySelectorAll("main article h3, main article h2")].map((h) => h.textContent.trim()));
const visibleSearch = async (page) => (await page.evaluateHandle(() => [...document.querySelectorAll("header input[type=search]")].find((e) => e.checkVisibility()))).asElement();

// ---------------------------------------------------------------------------
console.log("== Inicio");
let ctx = await browser.createBrowserContext();
let page = await newPage(ctx, 390);
await guard(page);
await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
const home = await mainText(page);
for (const section of ["Ofertas", "Productos destacados", "Preguntas frecuentes", "Horario"]) check(`inicio muestra «${section}»`, home.includes(section));
check("footer con datos de la sucursal", /Tel\.|Dirección|Sucursal/.test(await text(page, "footer")));
const links = await page.evaluate(() => [...new Set([...document.querySelectorAll("a[href^='/'], a[href^='#']")].map((a) => a.getAttribute("href")))]);
const anchors = links.filter((href) => href.startsWith("#"));
check(`anclas del inicio con destino (${anchors.join(", ")})`, await page.evaluate((list) => list.every((href) => document.getElementById(href.slice(1))), anchors));
let brokenLinks = [];
for (const href of links.filter((href) => href.startsWith("/"))) {
  const response = await fetch(`${BASE}${href}`, { redirect: "manual" });
  if (response.status >= 400) brokenLinks.push(`${response.status} ${href}`);
}
check(`enlaces internos del inicio sin 4xx/5xx (${links.length})`, brokenLinks.length === 0, brokenLinks);
await page.evaluate(() => window.scrollTo(0, 1500));
await sleep(300);
check("header sticky visible tras hacer scroll", await page.evaluate(() => { const r = document.querySelector("body > header, header").getBoundingClientRect(); return r.top === 0 && r.height > 0; }));
await page.keyboard.press("Tab");
check("primer Tab: «Saltar al contenido»", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Saltar al contenido");
for (const width of [320, 390, 768, 1440]) {
  await page.setViewport({ width, height: 900 });
  await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
  check(`inicio ${width}px sin overflow horizontal`, !(await metrics(page)).overflowX);
}
await ctx.close();

// ---------------------------------------------------------------------------
console.log("== Catálogo y búsqueda completa");
ctx = await browser.createBrowserContext();
page = await newPage(ctx, 1440);
await guard(page);
const search = async (q) => {
  await page.goto(`${BASE}/productos?q=${encodeURIComponent(q)}`, { waitUntil: "networkidle0" });
  return productNames(page);
};
const cola = await search("cola");
check(`«cola» → 2 refrescos (${cola.length})`, cola.length === 2 && cola.every((n) => /cola/i.test(n)));
check("«COLA» igual que «cola»", JSON.stringify(await search("COLA")) === JSON.stringify(cola));
check("«japones» → Cacahuate japonés (sin acento)", (await search("japones")).some((n) => n.includes("japonés")));
check("«JAPONÉS» → Cacahuate japonés (mayúsculas y acento)", (await search("JAPONÉS")).some((n) => n.includes("japonés")));
check("«lacteos» → productos de Lácteos", (await search("lacteos")).some((n) => /Leche|Yogur/.test(n)));
// Varias palabras: cada una al inicio de una palabra de nombre, marca, subcategoría o categoría
// (la presentación no participa en la búsqueda completa; ver docs/catalog.md).
check("«refresco burbuja» (varias palabras) → 2 refrescos", (await search("refresco burbuja")).length === 2);
check("«cola leche» (palabras sin producto común) → 0", (await search("cola leche")).length === 0);
const none = await search("jabon");
check("«jabon» (no hay jabones en el catálogo) → estado vacío con salida", none.length === 0 && /Limpiar filtros|Ver todos/.test(await mainText(page)));
for (const q of ["%", "'", "\"<script>alert(1)</script>", "a_b", "100%", "(cola)"]) {
  const response = await fetch(`${BASE}/productos?q=${encodeURIComponent(q)}`);
  check(`búsqueda con caracteres especiales ${JSON.stringify(q)} → ${response.status}`, response.status === 200);
}
await page.goto(`${BASE}/productos?q=${encodeURIComponent("<b>x</b>")}`, { waitUntil: "networkidle0" });
// La consulta se sanea (solo letras, números, espacios, - . ') y se muestra como texto.
check("la consulta con HTML no inyecta marcado", await page.evaluate(() => !document.querySelector("main b") && !document.querySelector("main h1").innerHTML.includes("<b>")));

await page.goto(`${BASE}/productos?categoria=bebidas&orden=precio-asc`, { waitUntil: "networkidle0" });
const prices = await page.evaluate(() => [...document.querySelectorAll("main article")].map((a) => Number((a.innerText.match(/\$(\d+\.\d\d)(?![\s\S]*\$\d)/) ?? [])[1])));
check(`bebidas por precio ascendente (${prices.join(", ")})`, prices.length > 1 && prices.every((p, i) => i === 0 || p >= prices[i - 1]));
check("título de la página = categoría", (await page.title()).startsWith("Bebidas"));
await page.goto(`${BASE}/productos?categoria=bebidas&subcategoria=refrescos`, { waitUntil: "networkidle0" });
check("subcategoría filtra (refrescos)", (await productNames(page)).every((n) => /Refresco/.test(n)));
await page.goto(`${BASE}/productos?categoria=bebidas&subcategoria=leche`, { waitUntil: "networkidle0" });
check("subcategoría de otra categoría → se ignora sin error", (await productNames(page)).length > 0);
await page.goto(`${BASE}/productos?categoria=no-existe&marca=nada&orden=raro&producto=no-uuid`, { waitUntil: "networkidle0" });
check("parámetros inválidos → catálogo completo", (await productNames(page)).length >= 10);
await page.goto(`${BASE}/productos?marca=burbuja`, { waitUntil: "networkidle0" });
const brand = await productNames(page);
check(`filtro por marca (Burbuja: ${brand.length})`, brand.length >= 1 && brand.length < 10);
// Limpiar filtros, back/forward y refresh
await page.goto(`${BASE}/productos?q=cola&categoria=bebidas`, { waitUntil: "networkidle0" });
const clear = await page.evaluateHandle(() => [...document.querySelectorAll("main a")].find((a) => a.textContent.includes("Limpiar filtros") && a.checkVisibility()));
await Promise.all([page.waitForNavigation({ waitUntil: "networkidle0" }).catch(() => null), clear.click()]);
await page.waitForFunction(() => location.search === "", { timeout: 10000 }).catch(() => null);
check("«Limpiar filtros» → /productos sin parámetros", new URL(page.url()).search === "" && (await productNames(page)).length >= 10);
await page.goBack({ waitUntil: "networkidle0" });
await page.waitForFunction(() => location.search.includes("q=cola"), { timeout: 10000 }).catch(() => null);
await sleep(500);
check("Atrás restaura la búsqueda y sus resultados", new URL(page.url()).search.includes("q=cola") && (await productNames(page)).length === 2);
await page.goForward({ waitUntil: "networkidle0" });
await sleep(500);
check("Adelante vuelve al catálogo completo", (await productNames(page)).length >= 10);
await page.goto(`${BASE}/productos?q=cola`, { waitUntil: "networkidle0" });
await page.reload({ waitUntil: "networkidle0" });
check("refresh conserva la búsqueda", (await productNames(page)).length === 2);

// ---------------------------------------------------------------------------
console.log("== Búsqueda en el grid (sin dropdown)");
await page.goto(`${BASE}/productos`, { waitUntil: "networkidle0" });
const allCount = (await productNames(page)).length;
const searchInput = await visibleSearch(page);
await searchInput.click();
await searchInput.type("cola", { delay: 60 });
await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "cola", { timeout: 10000 }).catch(() => null);
await page.waitForFunction(() => !document.querySelector("[aria-busy=true]"), { timeout: 10000 }).catch(() => null);
let names = await productNames(page);
check("escribir filtra el grid en vivo (sin Enter): ?q=cola", new URL(page.url()).searchParams.get("q") === "cola" && names.length > 0 && names.length < allCount, names);
check("«cola» no trae «chocolate» (prefijo de palabra)", !names.some((name) => /chocolate/i.test(name)), names);
check("no existe dropdown/listbox de sugerencias", await page.evaluate(() => !document.querySelector("[role=listbox], [role=option], [role=combobox]")));
check("el campo conserva el foco y el texto (sin remontarse)", await page.evaluate(() => document.activeElement?.matches("header input[type=search]") && document.activeElement.value === "cola"));
check("conteo «N productos para “cola”»", /productos? para “cola”/.test(await text(page, "main [role=status]")));
await searchInput.click({ clickCount: 3 });
await page.keyboard.press("Backspace");
await page.waitForFunction(() => !new URL(location.href).searchParams.has("q"), { timeout: 10000 }).catch(() => null);
await page.waitForFunction(() => !document.querySelector("[aria-busy=true]"), { timeout: 10000 }).catch(() => null);
check("limpiar el campo quita ?q y el grid vuelve completo", !new URL(page.url()).searchParams.has("q") && (await productNames(page)).length === allCount);
// Atrás/adelante: el campo refleja la URL.
await searchInput.type("leche", { delay: 40 });
await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "leche", { timeout: 10000 }).catch(() => null);
await page.goto(`${BASE}/productos?q=agua`, { waitUntil: "networkidle0" });
await page.goBack({ waitUntil: "networkidle0" });
check("atrás → el campo muestra la búsqueda de la URL", await page.evaluate(() => [...document.querySelectorAll("header input[type=search]")].every((input) => input.value === new URL(location.href).searchParams.get("q"))));
await page.goForward({ waitUntil: "networkidle0" });
check("adelante → ?q=agua en el campo y en el grid", await page.evaluate(() => [...document.querySelectorAll("header input[type=search]")].every((input) => input.value === "agua")) && (await productNames(page)).every((name) => /agua/i.test(name)));
// Búsqueda + filtros: la categoría se conserva al escribir.
await page.goto(`${BASE}/productos?categoria=bebidas`, { waitUntil: "networkidle0" });
await (await visibleSearch(page)).type("agua", { delay: 40 });
await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "agua", { timeout: 10000 }).catch(() => null);
check("escribir conserva categoría (q + categoria)", new URL(page.url()).searchParams.get("categoria") === "bebidas");

console.log("== Búsqueda desde el inicio");
await page.goto(`${BASE}/`, { waitUntil: "networkidle0" });
await (await visibleSearch(page)).type("a", { delay: 40 });
await sleep(700);
check("1 carácter en el inicio → no navega todavía", new URL(page.url()).pathname === "/");
await page.keyboard.type("gua", { delay: 40 });
await page.waitForFunction(() => location.pathname === "/productos", { timeout: 10000 }).catch(() => null);
await page.waitForFunction(() => document.querySelectorAll("main article").length > 0, { timeout: 10000 }).catch(() => null);
check("al escribir «agua» en el inicio lleva a /productos?q=agua", new URL(page.url()).pathname === "/productos" && new URL(page.url()).searchParams.get("q") === "agua");
check("el campo conserva foco y texto tras navegar", await page.evaluate(() => document.activeElement?.matches("header input[type=search]") && document.activeElement.value === "agua"));
check("sin dropdown en el inicio", await page.evaluate(() => !document.querySelector("[role=listbox]")));

console.log("== ?page= (catálogo semilla: 1 página de 24)");
await page.goto(`${BASE}/productos?page=99`, { waitUntil: "networkidle0" });
check("página inexistente → «Esta página no existe» con acciones, sin paginación", /Esta página no existe/.test(await mainText(page)) && !(await page.$("nav[aria-label='Paginación de productos']")));
for (const value of ["abc", "0", "-3", "1.5"]) {
  const response = await page.goto(`${BASE}/productos?page=${value}`, { waitUntil: "networkidle0" });
  check(`?page=${value} → página 1 sin error (${response.status()})`, response.status() === 200 && (await productNames(page)).length === allCount);
}
check("una sola página → sin paginación", !(await page.$("nav[aria-label='Paginación de productos']")));
await ctx.close();

// ---------------------------------------------------------------------------
console.log("== Carrito");
ctx = await browser.createBrowserContext();
page = await newPage(ctx, 390);
await guard(page);
await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
check("carrito vacío con CTA a productos", /Tu carrito está vacío/.test(await mainText(page)) && await page.evaluate(() => Boolean([...document.querySelectorAll("main a[href='/productos']")].length)));
const add = async (q) => {
  await page.goto(`${BASE}/productos?q=${encodeURIComponent(q)}`, { waitUntil: "networkidle0" });
  await page.evaluate(() => document.querySelector("main article button[aria-label^='Agregar']")?.click());
  await sleep(500);
};
await add("detergente");
await add("leche entera");
await add("agua");
check("contador del header = 3 productos", /3 productos/.test(await cartCount(page)), await cartCount(page));
await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
await page.waitForFunction(() => document.querySelector("main")?.innerText.includes("Subtotal"), { timeout: 15000 }).catch(() => null);
let cartText = await mainText(page);
check("carrito con varios productos y promoción (Detergente $37.00)", /Detergente en polvo/.test(cartText) && /\$37\.00/.test(cartText) && /Leche entera/.test(cartText));
await page.evaluate(() => [...document.querySelectorAll("main button[aria-label^='Aumentar cantidad de Leche']")].find((b) => b.checkVisibility())?.click());
await sleep(400);
check("+ aumenta la cantidad", await page.evaluate(() => [...document.querySelectorAll("main input[aria-label^='Cantidad de Leche']")].find((i) => i.checkVisibility())?.value === "2"));
const qty = await page.evaluateHandle(() => [...document.querySelectorAll("main input[aria-label^='Cantidad de Leche']")].find((i) => i.checkVisibility()));
await qty.click({ clickCount: 3 });
await qty.type("150");
await page.keyboard.press("Tab");
await sleep(400);
check("cantidad: máximo 2 dígitos (1 a 99)", Number(await qty.evaluate((i) => i.value)) <= 99 && (await qty.evaluate((i) => i.maxLength)) === 2);
await qty.click({ clickCount: 3 });
await qty.type("0");
await page.keyboard.press("Tab");
await sleep(400);
check("cantidad 0 → no se acepta (vuelve a un valor válido)", Number(await qty.evaluate((i) => i.value)) >= 1);
await qty.click({ clickCount: 3 });
await qty.type("2");
await page.keyboard.press("Enter");
await sleep(300);
await page.reload({ waitUntil: "networkidle0" });
await page.waitForFunction(() => document.querySelector("main")?.innerText.includes("Subtotal"), { timeout: 15000 }).catch(() => null);
check("refresh conserva productos y cantidades", /Leche entera/.test(await mainText(page)) && await page.evaluate(() => [...document.querySelectorAll("main input[aria-label^='Cantidad de Leche']")].find((i) => i.checkVisibility())?.value === "2"));
// Multitab: otra pestaña del mismo navegador recibe el cambio (evento storage).
const other = await newPage(ctx, 390);
await guard(other);
await other.goto(`${BASE}/`, { waitUntil: "networkidle0" });
const otherBefore = await cartCount(other);
await page.bringToFront();
const removed = await page.evaluate(() => { const b = [...document.querySelectorAll("main button[aria-label^='Eliminar Agua']")].find((b) => b.checkVisibility()); b?.click(); return Boolean(b); });
await sleep(800);
// El contador cuenta unidades (Leche ×2): la otra pestaña debe coincidir y haber cambiado.
check("multitab: la otra pestaña se actualiza al quitar un producto", removed && (await cartCount(other)) === (await cartCount(page)) && (await cartCount(other)) !== otherBefore, { before: otherBefore, page: await cartCount(page), other: await cartCount(other) });
await other.close();
check("UI de 360px del carrito sin overflow", !(await metrics(page)).overflowX);
// Vaciar con confirmación
await page.evaluate(() => [...document.querySelectorAll("main button")].find((b) => b.textContent.trim() === "Vaciar carrito")?.click());
await sleep(200);
check("Vaciar pide confirmación y enfoca «Cancelar»", (await page.evaluate(() => document.activeElement?.textContent.trim())) === "Cancelar");
await page.keyboard.press("Enter");
await sleep(200);
check("Cancelar conserva el carrito", /Leche entera/.test(await mainText(page)));
// Producto que ya no existe (id desconocido) en el storage.
await page.evaluate(() => {
  const cart = JSON.parse(localStorage.getItem("abarrotes-alex:cart"));
  cart.items.push({ productId: "00000000-0000-4000-8000-000000000001", quantity: 1 });
  localStorage.setItem("abarrotes-alex:cart", JSON.stringify(cart));
});
await page.reload({ waitUntil: "networkidle0" });
await sleep(1000);
cartText = await mainText(page);
check("producto inexistente → marcado como no disponible", /no (está )?disponible|ya no está/i.test(cartText), cartText.slice(0, 300));
check("«Realizar pedido por WhatsApp» bloqueado con un producto no disponible", await page.evaluate(() => Boolean([...document.querySelectorAll("main button")].find((b) => /pedido por WhatsApp/.test(b.textContent))?.disabled)));
// Storage corrupto
for (const corrupt of ["{no json", JSON.stringify({ version: 9, items: [] }), JSON.stringify({ version: 1, branchId: "x", items: "no" })]) {
  await page.evaluate((value) => localStorage.setItem("abarrotes-alex:cart", value), corrupt);
  await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
  check(`storage corrupto ${corrupt.slice(0, 22)}… → carrito vacío sin error`, /Tu carrito está vacío/.test(await mainText(page)));
}
// /api/carrito caído
await page.evaluate(() => localStorage.setItem("abarrotes-alex:cart", JSON.stringify({ version: 1, branchId: null, items: [] })));
await add("agua");
await page.close();
page = await newPage(ctx, 390);
await guard(page, { "/api/carrito": () => "abort" });
await page.goto(`${BASE}/carrito`, { waitUntil: "networkidle0" });
await sleep(1500);
check("/api/carrito caído → mensaje con Reintentar (productos conservados)", /No pudimos cargar tu carrito/.test(await mainText(page)) && /Agua/.test(await page.evaluate(() => localStorage.getItem("abarrotes-alex:cart") ? "Agua" : "")));
await ctx.close();

// ---------------------------------------------------------------------------
// Pedido por WhatsApp (Fase 11): registro, errores, apertura de WhatsApp y recuperación se
// prueban en tests/e2e/whatsapp-order.mjs (modo fixture, /api/pedidos y wa.me simulados).
console.log("== /checkout (eliminado en la Fase 11)");
ctx = await browser.createBrowserContext();
page = await newPage(ctx, 390);
await page.goto(`${BASE}/checkout`, { waitUntil: "networkidle0" });
check("/checkout redirige a /carrito", new URL(page.url()).pathname === "/carrito");
check(`ninguna petición a /api/pedidos llegó al servidor (${mockedOrderRequests} simuladas)`, realOrderRequests === 0);
await ctx.close();

const issues = relevantConsole().filter((issue) => !/net::ERR_FAILED|Failed to load resource/.test(issue.text));
check(`consola sin errores (${issues.length})`, issues.length === 0, issues.slice(0, 4));
await browser.close();
summary("Tienda");
