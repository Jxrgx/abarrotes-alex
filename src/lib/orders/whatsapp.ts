import { formatCents } from "@/lib/format";

import type { OrderReceipt } from "./schema";

// Único lugar donde se construye el mensaje y el enlace de WhatsApp de un pedido
// (docs/whatsapp-order-flow.md). Los importes salen del COMPROBANTE devuelto por
// create_whatsapp_order (snapshot de la base), nunca de los precios actuales del
// catálogo ni del carrito. Sin datos técnicos (UUIDs, ids, status) ni datos
// personales: el cliente escribe lo demás en el chat.

// Una línea por valor: un salto de línea en un nombre no rompe el formato.
function singleLine(value: string) {
  return value.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

export function buildOrderWhatsAppMessage(
  receipt: Pick<OrderReceipt, "folio" | "items" | "subtotalCents" | "shippingCents" | "totalCents"> & { source?: OrderReceipt["source"] },
) {
  const shippingKnown = receipt.shippingCents !== null;
  // Pedido del checkout anterior: la tienda ya tiene sus datos; el mensaje es una consulta.
  const greeting =
    receipt.source === "checkout"
      ? `Hola, tengo una consulta sobre mi pedido ${receipt.folio}.`
      : `¡Hola! Quiero realizar el siguiente pedido: ${receipt.folio}.`;
  const lines: string[] = [
    greeting,
    "",
    "*MI PEDIDO*",
    "",
    ...receipt.items.map((item) => {
      const name = singleLine([item.name, item.presentation].filter(Boolean).join(" "));
      return `${item.quantity} × ${name} — ${formatCents(item.subtotalCents)}`;
    }),
    "",
    `*Subtotal:* ${formatCents(receipt.subtotalCents)}`,
    `Envío: ${shippingKnown ? formatCents(receipt.shippingCents!) : "Por confirmar"}`,
    `*${shippingKnown ? "Total" : "Total parcial"}:* ${formatCents(receipt.totalCents)}`,
  ];
  return lines.join("\n");
}

// https://wa.me/<número internacional, solo dígitos>?text=<mensaje codificado>
// El número sale de la base (branches.whatsapp_number vía el comprobante). null si no
// es válido: sin número no hay enlace.
export function buildWhatsAppUrl(phone: string | null, message: string) {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** Enlace listo para un comprobante (o null si la sucursal no tiene WhatsApp válido). */
export function orderWhatsAppUrl(receipt: OrderReceipt) {
  return buildWhatsAppUrl(receipt.branch.whatsappNumber, buildOrderWhatsAppMessage(receipt));
}
