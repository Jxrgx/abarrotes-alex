import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { OrderReceipt } from "./schema";
import { buildOrderWhatsAppMessage, buildWhatsAppUrl, orderWhatsAppUrl } from "./whatsapp";

// Fase 11: mensaje del pedido por WhatsApp (docs/whatsapp-order-flow.md). Datos sintéticos.
const receipt: OrderReceipt = {
  orderId: "3f0c1a6e-0000-4000-8000-000000000001",
  folio: "ALEX-000124",
  status: "new",
  source: "whatsapp",
  createdAt: "2026-12-11T10:00:00Z",
  deliveryType: null,
  paymentMethod: null,
  subtotalCents: 11800,
  shippingCents: null,
  totalCents: 11800,
  replayed: false,
  branch: { name: "Abarrotes Alex - Sucursal Principal", whatsappNumber: "525500000000" },
  items: [
    // Promoción y mayoreo: el importe viene del comprobante, no del precio actual.
    { productId: "p-1", name: "Refresco de cola", presentation: "600 ml", unitPriceCents: 1500, quantity: 2, subtotalCents: 3000, pricingType: "promotion" },
    { productId: "p-2", name: "Galletas de chocolate", presentation: "250 g", unitPriceCents: 2400, quantity: 1, subtotalCents: 2400, pricingType: "normal" },
    { productId: "p-3", name: "Leche entera", presentation: "1 L", unitPriceCents: 3200, quantity: 2, subtotalCents: 6400, pricingType: "wholesale" },
  ],
};

describe("buildOrderWhatsAppMessage", () => {
  const message = buildOrderWhatsAppMessage(receipt);

  test("formato exacto del pedido (saludo, folio, partidas, subtotal, envío y total parcial)", () => {
    assert.equal(
      message,
      [
        "¡Hola! Quiero realizar el siguiente pedido: ALEX-000124.",
        "",
        "*MI PEDIDO*",
        "",
        "2 × Refresco de cola 600 ml — $30.00",
        "1 × Galletas de chocolate 250 g — $24.00",
        "2 × Leche entera 1 L — $64.00",
        "",
        "*Subtotal:* $118.00",
        "Envío: Por confirmar",
        "*Total parcial:* $118.00",
      ].join("\n"),
    );
  });

  test("ejemplo del dueño: 1 × Leche Lala deslactosada 1L — $25.00", () => {
    const text = buildOrderWhatsAppMessage({
      folio: "ALEX-000001",
      subtotalCents: 2500,
      shippingCents: null,
      totalCents: 2500,
      items: [{ productId: "x", name: "Leche Lala deslactosada", presentation: "1 L", unitPriceCents: 2500, quantity: 1, subtotalCents: 2500 }],
    });
    assert.match(text, /^¡Hola! Quiero realizar el siguiente pedido: ALEX-000001\.$/m);
    assert.match(text, /^1 × Leche Lala deslactosada 1 L — \$25\.00$/m);
    assert.match(text, /^\*Subtotal:\* \$25\.00$/m);
    assert.match(text, /^\*Total parcial:\* \$25\.00$/m);
  });

  test("sin datos técnicos, administrativos ni personales inventados", () => {
    assert.doesNotMatch(message, /3f0c1a6e|p-1|p-2|status|\bnew\b|whatsapp|promotion|wholesale|Nombre|Dirección|Cliente|undefined|null/i);
  });

  test("producto sin presentación y nombre con salto de línea", () => {
    const text = buildOrderWhatsAppMessage({
      ...receipt,
      items: [{ productId: "x", name: "Pan\r\ndulce", presentation: null, unitPriceCents: 500, quantity: 3, subtotalCents: 1500 }],
    });
    assert.match(text, /^3 × Pan dulce — \$15\.00$/m);
  });

  test("si el envío ya se conoce, muestra Total", () => {
    const text = buildOrderWhatsAppMessage({ ...receipt, shippingCents: 3000, totalCents: 14800 });
    assert.match(text, /^Envío: \$30\.00$/m);
    assert.match(text, /^\*Total:\* \$148\.00$/m);
  });
});

describe("buildWhatsAppUrl", () => {
  test("codifica ¡, acentos, ñ, ×, —, saltos de línea, *, $ y emojis; número solo con dígitos", () => {
    const message = buildOrderWhatsAppMessage({
      ...receipt,
      items: [{ productId: "x", name: "Piñata Niños Héroes 😊", presentation: null, unitPriceCents: 100, quantity: 1, subtotalCents: 100 }],
    });
    const url = buildWhatsAppUrl("+52 55 0000-0000", message);
    assert.ok(url);
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, "https://wa.me/525500000000");
    assert.equal(parsed.searchParams.get("text"), message, "ida y vuelta sin pérdidas");
    assert.match(url, /%C2%A1Hola/); // ¡
    assert.match(url, /%0A/); // salto de línea
    assert.match(url, /Pi%C3%B1ata/); // ñ
    assert.match(url, /%C3%97/); // ×
    assert.match(url, /%E2%80%94/); // —
    assert.doesNotMatch(url.split("?text=")[1], /[\s$ñé\n&#¡×—]/); // nada sin codificar
  });

  test("caracteres que romperían la URL (&, #, ?, +) se codifican", () => {
    const url = buildWhatsAppUrl("525500000000", "A & B #1 ¿ok? 2+2");
    assert.equal(url, "https://wa.me/525500000000?text=A%20%26%20B%20%231%20%C2%BFok%3F%202%2B2");
  });

  test("número inválido o ausente → sin enlace", () => {
    assert.equal(buildWhatsAppUrl(null, "x"), null);
    assert.equal(buildWhatsAppUrl("123", "x"), null);
    assert.equal(buildWhatsAppUrl("0525500000000", "x"), null);
  });

  test("orderWhatsAppUrl usa el número de la sucursal del comprobante (de la base)", () => {
    const url = orderWhatsAppUrl(receipt);
    assert.ok(url?.startsWith("https://wa.me/525500000000?text=%C2%A1Hola"));
    assert.equal(orderWhatsAppUrl({ ...receipt, branch: { ...receipt.branch, whatsappNumber: null } }), null);
  });
});
