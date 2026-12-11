import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { orderRequestSchema, type OrderReceipt } from "./schema";
import {
  cartFingerprint,
  findOrderReceipt,
  MAX_RECEIPTS,
  nextAttempt,
  parseLegacyConfirmation,
  parseStoredReceipt,
  RECEIPT_TTL_MS,
  withReceipt,
} from "./session";
import { classifyRegistration, launchWhatsApp, submitOrder } from "./submit";

// Fase 11: flujo del pedido por WhatsApp en el navegador (sin red real). Datos sintéticos.
const BRANCH = "00000000-0000-4000-8000-000000000001";
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function receipt(folio = "ALEX-000001", overrides: Partial<OrderReceipt> = {}): OrderReceipt {
  return {
    orderId: "3f0c1a6e-0000-4000-8000-000000000001",
    folio,
    status: "new",
    source: "whatsapp",
    createdAt: "2026-12-11T10:00:00Z",
    deliveryType: null,
    paymentMethod: null,
    subtotalCents: 2500,
    shippingCents: null,
    totalCents: 2500,
    replayed: false,
    branch: { name: "Sucursal", whatsappNumber: "525500000000" },
    items: [{ productId: P1, name: "Leche", presentation: "1 L", unitPriceCents: 2500, quantity: 1, subtotalCents: 2500 }],
    ...overrides,
  };
}

describe("intento de pedido (clientRequestId)", () => {
  const fp = cartFingerprint(BRANCH, [{ productId: P1, quantity: 1 }]);
  const stored = JSON.stringify({ id: ID_A, fingerprint: fp, createdAt: 1_000 });

  test("doble clic, red caída, recarga o volver de WhatsApp: mismo carrito → mismo id", () => {
    assert.equal(nextAttempt(stored, fp, 1_000 + 5_000, () => ID_B).id, ID_A);
  });

  test("la huella no depende del orden de los productos", () => {
    assert.equal(
      cartFingerprint(BRANCH, [{ productId: P1, quantity: 1 }, { productId: P2, quantity: 3 }]),
      cartFingerprint(BRANCH, [{ productId: P2, quantity: 3 }, { productId: P1, quantity: 1 }]),
    );
  });

  test("cambia la cantidad, el producto o la sucursal → id nuevo", () => {
    const changed = cartFingerprint(BRANCH, [{ productId: P1, quantity: 2 }]);
    assert.equal(nextAttempt(stored, changed, 2_000, () => ID_B).id, ID_B);
  });

  test("sin vencimiento: aunque pasen horas o días, el resultado desconocido se reintenta con el MISMO id", () => {
    const later = 1_000 + 3 * 24 * 60 * 60 * 1000;
    assert.equal(nextAttempt(stored, fp, later, () => ID_B).id, ID_A);
  });

  test("corrupto → id nuevo", () => {
    assert.equal(nextAttempt("{roto", fp, 1_000, () => ID_B).id, ID_B);
    assert.equal(nextAttempt(JSON.stringify({ id: "no-uuid", fingerprint: fp, createdAt: 1_000 }), fp, 1_000, () => ID_B).id, ID_B);
  });

  test("tras cerrar el intento (éxito o «Hacer un pedido nuevo») el mismo carrito usa un id nuevo", () => {
    assert.equal(nextAttempt(null, fp, 2_000, () => ID_B).id, ID_B);
  });
});

describe("classifyRegistration: reintento vs. recuperación vs. pedido nuevo", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");

  test("pedido nuevo → registrado (abre WhatsApp)", () => {
    assert.equal(classifyRegistration(receipt(), now), "registered");
  });

  test("reintento reciente (doble clic, red caída) → registrado, mismo folio", () => {
    assert.equal(classifyRegistration(receipt("ALEX-000001", { replayed: true, replayedAgeSeconds: 40 }), now), "registered");
  });

  test("respuesta perdida y regreso horas después → «existing»: no duplica ni abre WhatsApp solo", () => {
    assert.equal(classifyRegistration(receipt("ALEX-000001", { replayed: true, replayedAgeSeconds: 3 * 3600 }), now), "existing");
  });

  test("usa el reloj del servidor; sin él, la fecha del pedido", () => {
    // Teléfono con el reloj adelantado un día: manda la antigüedad del servidor.
    assert.equal(classifyRegistration(receipt("ALEX-000001", { replayed: true, replayedAgeSeconds: 10 }), now + 86_400_000), "registered");
    assert.equal(classifyRegistration(receipt("ALEX-000001", { replayed: true, createdAt: "2026-12-11T11:50:00Z" }), now), "registered");
    assert.equal(classifyRegistration(receipt("ALEX-000001", { replayed: true, createdAt: "2026-12-11T09:00:00Z" }), now), "existing");
  });
});

describe("comprobantes recuperables", () => {
  test("guardar y recuperar por folio; otro folio no lo ve", () => {
    const raw = withReceipt(null, receipt(), 10);
    assert.equal(parseStoredReceipt(raw, "ALEX-000001", 20)?.folio, "ALEX-000001");
    assert.equal(parseStoredReceipt(raw, "ALEX-000002", 20), null);
  });

  test("no contiene datos personales (el pedido no los tiene)", () => {
    const raw = withReceipt(null, receipt(), 10);
    assert.doesNotMatch(raw, /customer|phone|address|contact|name":"(?!Leche|Sucursal)/);
  });

  test(`máximo ${MAX_RECEIPTS}, los más recientes`, () => {
    let raw: string | null = null;
    for (let n = 1; n <= MAX_RECEIPTS + 2; n++) raw = withReceipt(raw, receipt(`ALEX-00000${n}`), n);
    assert.equal(Object.keys(JSON.parse(raw!)).length, MAX_RECEIPTS);
    assert.equal(parseStoredReceipt(raw, "ALEX-000001", 10), null);
    assert.ok(parseStoredReceipt(raw, `ALEX-00000${MAX_RECEIPTS + 2}`, 10));
  });

  test("vencidos (7 días), corruptos o manipulados → sin comprobante", () => {
    const raw = withReceipt(null, receipt(), 0);
    assert.equal(parseStoredReceipt(raw, "ALEX-000001", RECEIPT_TTL_MS), null);
    assert.equal(parseStoredReceipt("no json", "ALEX-000001", 1), null);
    const forged = JSON.stringify({ "ALEX-000001": { receipt: { folio: "ALEX-000001" }, savedAt: 1 } });
    assert.equal(parseStoredReceipt(forged, "ALEX-000001", 2), null);
  });

  test("comprobantes del checkout anterior (sessionStorage) se siguen mostrando", () => {
    const legacyReceipt = { ...receipt("ALEX-000009"), source: undefined, deliveryType: "pickup" as const };
    const legacy = JSON.stringify({ "ALEX-000009": { receipt: legacyReceipt, contact: { name: "X" }, savedAt: 1 } });
    assert.equal(parseLegacyConfirmation(legacy, "ALEX-000009")?.source, "checkout");
    assert.equal(findOrderReceipt(`\u0000${legacy}`, "ALEX-000009", 5)?.deliveryType, "pickup");
    assert.equal(findOrderReceipt(`${withReceipt(null, receipt(), 1)}\u0000`, "ALEX-000001", 5)?.source, "whatsapp");
  });
});

describe("contrato de POST /api/pedidos", () => {
  test("solo ids, cantidades, sucursal, intento y subtotal visto; precios y datos extra se descartan", () => {
    const parsed = orderRequestSchema.parse({
      clientRequestId: ID_A,
      branchId: BRANCH,
      items: [{ productId: P1, quantity: 2, unitPrice: 0.01, pricingType: "wholesale" }],
      expectedSubtotalCents: 5000,
      customer: { name: "Inventado", phone: "0000000000" },
      total: 1,
    });
    assert.deepEqual(parsed, { clientRequestId: ID_A, branchId: BRANCH, items: [{ productId: P1, quantity: 2 }], expectedSubtotalCents: 5000 });
  });

  test("el subtotal esperado es obligatorio (nunca se registra otro precio en silencio)", () => {
    assert.equal(orderRequestSchema.safeParse({ clientRequestId: ID_A, branchId: BRANCH, items: [] }).success, false);
  });

  test("cantidades fuera de 1–99 o decimales y más de 100 partidas se rechazan", () => {
    const base = { clientRequestId: ID_A, branchId: BRANCH, expectedSubtotalCents: 0 };
    for (const quantity of [0, 100, 1.5, -1]) {
      assert.equal(orderRequestSchema.safeParse({ ...base, items: [{ productId: P1, quantity }] }).success, false, String(quantity));
    }
    const many = Array.from({ length: 101 }, (_, i) => ({ productId: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, quantity: 1 }));
    assert.equal(orderRequestSchema.safeParse({ ...base, items: many }).success, false);
  });
});

describe("submitOrder", () => {
  const body = { clientRequestId: ID_A, branchId: BRANCH, items: [{ productId: P1, quantity: 1 }], expectedSubtotalCents: 2500 };
  const respond = (status: number, json: unknown) => async () =>
    new Response(typeof json === "string" ? json : JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });

  test("201 con comprobante → registrado", async () => {
    const outcome = await submitOrder(body, respond(201, { order: receipt() }) as typeof fetch);
    assert.equal(outcome.kind, "registered");
  });

  test("error de red → «network» (reintentar con el mismo id)", async () => {
    const outcome = await submitOrder(body, (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch);
    assert.equal(outcome.kind, "network");
  });

  test("respuesta ilegible (502 HTML) → «network», nunca registrado", async () => {
    const outcome = await submitOrder(body, respond(502, "<html>Bad gateway</html>") as typeof fetch);
    assert.equal(outcome.kind, "network");
  });

  test("PRICE_CHANGED, agotado, no disponible y carrito vacío llegan como error (sin WhatsApp)", async () => {
    for (const code of ["PRICE_CHANGED", "PRODUCT_OUT_OF_STOCK", "PRODUCT_UNAVAILABLE", "CART_EMPTY", "WHATSAPP_UNAVAILABLE"]) {
      const outcome = await submitOrder(body, respond(409, { error: { code, message: "x", subtotalCents: 2600 } }) as typeof fetch);
      assert.equal(outcome.kind, "error");
      assert.equal(outcome.kind === "error" && outcome.error.code, code);
    }
  });

  test("reintento idempotente: el mismo cuerpo (mismo id) recupera el mismo folio", async () => {
    const seen: string[] = [];
    const server = (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)).clientRequestId);
      return new Response(JSON.stringify({ order: { ...receipt(), replayed: seen.length > 1 } }), { status: seen.length > 1 ? 200 : 201 });
    }) as unknown as typeof fetch;
    const first = await submitOrder(body, server);
    const second = await submitOrder(body, server);
    assert.deepEqual(seen, [ID_A, ID_A]);
    assert.equal(first.kind === "registered" && first.order.folio, second.kind === "registered" && second.order.folio);
  });
});

describe("launchWhatsApp (apertura robusta)", () => {
  function fakeWindow({ replaceThrows = false } = {}) {
    const calls: string[] = [];
    return {
      calls,
      win: {
        history: {
          replaceState: (_state: unknown, _title: string, url: string) => {
            if (replaceThrows) throw new Error("SecurityError");
            calls.push(`replace:${url}`);
          },
        },
        location: { assign: (url: string) => calls.push(`assign:${url}`) },
      } as unknown as Pick<Window, "location" | "history">,
    };
  }

  test("primero deja /pedido/<folio> en el historial y luego navega UNA vez a wa.me (sin window.open)", () => {
    const { calls, win } = fakeWindow();
    launchWhatsApp("https://wa.me/525500000000?text=hola", "ALEX-000001", win);
    assert.deepEqual(calls, ["replace:/pedido/ALEX-000001", "assign:https://wa.me/525500000000?text=hola"]);
  });

  test("sin History API igual abre WhatsApp", () => {
    const { calls, win } = fakeWindow({ replaceThrows: true });
    launchWhatsApp("https://wa.me/525500000000?text=x", "ALEX-000001", win);
    assert.deepEqual(calls, ["assign:https://wa.me/525500000000?text=x"]);
  });
});

describe("compatibilidad temporal con el checkout anterior", () => {
  const legacyBody = {
    clientRequestId: ID_A,
    branchId: BRANCH,
    items: [{ productId: P1, quantity: 2 }],
    customer: { name: "Cliente Sintético", phone: "55 0000 0000" },
    delivery: { type: "delivery", address: "Calle Sintética 1", neighborhood: "Centro", references: "Portón azul" },
    payment: { method: "cash", cashAmountCents: 50000 },
    notes: "Sin bolsa",
    expectedSubtotalCents: 5000,
  };

  test("se reconoce EXPLÍCITAMENTE por sus claves; el formato nuevo no", async () => {
    const { isLegacyCheckoutBody } = await import("./legacy-checkout");
    assert.equal(isLegacyCheckoutBody(legacyBody), true);
    assert.equal(isLegacyCheckoutBody({ customer: {} }), true);
    assert.equal(isLegacyCheckoutBody({ clientRequestId: ID_A, branchId: BRANCH, items: [], expectedSubtotalCents: 0 }), false);
    assert.equal(isLegacyCheckoutBody([]), false);
    assert.equal(isLegacyCheckoutBody(null), false);
  });

  test("conserva todos los datos del cliente (no se convierte en pedido de WhatsApp)", async () => {
    const { legacyCheckoutRequestSchema } = await import("./legacy-checkout");
    const parsed = legacyCheckoutRequestSchema.parse(legacyBody);
    assert.equal(parsed.customer.name, "Cliente Sintético");
    assert.equal(parsed.customer.phone, "5500000000");
    assert.deepEqual(parsed.delivery, { type: "delivery", address: "Calle Sintética 1", neighborhood: "Centro", references: "Portón azul" });
    assert.equal(parsed.payment.cashAmountCents, 50000);
    assert.equal(parsed.notes, "Sin bolsa");
  });

  test("datos inválidos del formato anterior se rechazan con sus campos (como antes)", async () => {
    const { legacyCheckoutRequestSchema } = await import("./legacy-checkout");
    const result = legacyCheckoutRequestSchema.safeParse({ ...legacyBody, customer: { name: "A", phone: "12" } });
    assert.equal(result.success, false);
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
    assert.ok(paths.includes("customer.name") && paths.includes("customer.phone"), paths.join());
  });

  test("comprobante de un pedido del checkout: mensaje de consulta, no «quiero realizar»", async () => {
    const { buildOrderWhatsAppMessage } = await import("./whatsapp");
    const text = buildOrderWhatsAppMessage({ ...receipt(), source: "checkout" });
    assert.match(text, /^Hola, tengo una consulta sobre mi pedido ALEX-000001\./);
    assert.doesNotMatch(text, /Quiero realizar/);
  });
});
