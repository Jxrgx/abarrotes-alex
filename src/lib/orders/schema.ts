import { z } from "zod";

import type { PricingType } from "@/lib/catalog/pricing";

// Contrato de creación de pedidos (POST /api/pedidos). Desde la Fase 11 el pedido se
// registra SIN datos personales y se envía por WhatsApp (docs/whatsapp-order-flow.md).
// Módulo puro: la validación que cuenta es la del servidor y, al final, la de
// public.create_whatsapp_order. Ver docs/orders.md.

export const ORDER_ERROR_CODES = [
  "CART_EMPTY",
  "INVALID_CART",
  "INVALID_QUANTITY",
  "INVALID_REQUEST",
  "BRANCH_UNAVAILABLE",
  "WHATSAPP_UNAVAILABLE",
  "PRODUCT_UNAVAILABLE",
  "PRODUCT_OUT_OF_STOCK",
  "PRICE_CHANGED",
  /** Solo el formato del checkout anterior (compatibilidad temporal, legacy-checkout.ts). */
  "INVALID_CHECKOUT_DATA",
  "INTERNAL_ERROR",
] as const;

export type OrderErrorCode = (typeof ORDER_ERROR_CODES)[number];

export const ORDER_ERROR_MESSAGES: Record<OrderErrorCode, string> = {
  CART_EMPTY: "Tu carrito está vacío.",
  INVALID_CART: "Tu carrito tiene información inválida. Revísalo e inténtalo de nuevo.",
  INVALID_QUANTITY: "Algunas cantidades no son válidas (de 1 a 99 por producto).",
  INVALID_REQUEST: "No pudimos procesar tu pedido. Recarga la página e inténtalo de nuevo.",
  BRANCH_UNAVAILABLE: "La sucursal no está disponible en este momento.",
  WHATSAPP_UNAVAILABLE: "Por ahora no podemos recibir pedidos por WhatsApp. Inténtalo más tarde.",
  PRODUCT_UNAVAILABLE: "Algunos productos ya no están disponibles. Quítalos de tu carrito para continuar.",
  PRODUCT_OUT_OF_STOCK: "Algunos productos están agotados. Quítalos de tu carrito para continuar.",
  PRICE_CHANGED: "Los precios de tu carrito cambiaron. Revisa el nuevo subtotal antes de continuar.",
  INVALID_CHECKOUT_DATA: "Revisa los datos marcados.",
  INTERNAL_ERROR: "No pudimos registrar tu pedido. Inténtalo de nuevo en unos momentos.",
};

/**
 * Lo ÚNICO que el navegador envía: id del intento, sucursal, ids + cantidades y el
 * subtotal que vio. Cualquier otra clave (precios, nombre, dirección…) se descarta.
 */
export const orderRequestSchema = z.object({
  /** UUID por intento de pedido (idempotencia ante doble clic o reintentos). */
  clientRequestId: z.uuid(),
  branchId: z.uuid(),
  items: z
    .array(
      z.object({
        productId: z.uuid(),
        quantity: z.number().int().min(1).max(99),
      }),
    )
    .max(100),
  /** Subtotal que vio el cliente, en centavos. Obligatorio: detecta PRICE_CHANGED. */
  expectedSubtotalCents: z.number().int().nonnegative().max(999_999_999),
});

export type OrderRequest = z.infer<typeof orderRequestSchema>;

export type OrderReceipt = {
  orderId: string;
  folio: string;
  status: string;
  /** "whatsapp" en el flujo actual; "checkout" en comprobantes del formulario anterior. */
  source: "checkout" | "whatsapp";
  createdAt: string;
  /** null = por acordar (pedido de WhatsApp). */
  deliveryType: "delivery" | "pickup" | null;
  paymentMethod: string | null;
  subtotalCents: number;
  /** null = envío por confirmar. */
  shippingCents: number | null;
  totalCents: number;
  /** true si este intento ya se había creado antes (mismo clientRequestId). */
  replayed: boolean;
  /** Solo si replayed: segundos desde que se creó, según el reloj del servidor. */
  replayedAgeSeconds?: number;
  branch: { name: string; whatsappNumber: string | null };
  items: {
    productId: string;
    name: string;
    presentation: string | null;
    unitPriceCents: number;
    quantity: number;
    subtotalCents: number;
    /** Regla con la que se cobró (snapshot de la base). Ausente en comprobantes antiguos. */
    pricingType?: PricingType | null;
  }[];
};

export type OrderError = {
  code: OrderErrorCode;
  message: string;
  /** Productos afectados (no disponibles, agotados o con cantidad inválida). */
  productIds?: string[];
  /** Solo checkout anterior: campos inválidos con la ruta del request (p. ej. "customer.phone"). */
  fields?: string[];
  /** Subtotal recalculado en el servidor cuando el código es PRICE_CHANGED. */
  subtotalCents?: number;
};

export type CreateOrderResult = { ok: true; order: OrderReceipt } | { ok: false; error: OrderError };

export function orderError(code: OrderErrorCode, extra: Omit<OrderError, "code" | "message"> = {}): OrderError {
  return { code, message: ORDER_ERROR_MESSAGES[code], ...extra };
}
