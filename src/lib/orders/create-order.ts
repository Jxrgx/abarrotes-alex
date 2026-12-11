import "server-only";

import type { PostgrestError } from "@supabase/supabase-js";

import { decimalToCents, type PricingType } from "@/lib/catalog/pricing";
import { getPublicSupabase } from "@/lib/supabase/public";

import {
  type CreateOrderResult,
  ORDER_ERROR_CODES,
  type OrderErrorCode,
  type OrderReceipt,
  type OrderRequest,
  orderError,
} from "./schema";

// Frontera de confianza: del request solo se usan ids, cantidades y el subtotal que vio
// el cliente (para comparar). Precios, promociones, mayoreo, subtotales, total y folio
// los calcula public.create_whatsapp_order en PostgreSQL, en una sola transacción. El
// pedido no lleva datos personales: entrega y pago se coordinan por WhatsApp.
export async function createOrder(input: OrderRequest): Promise<CreateOrderResult> {
  // Errores evidentes antes de ir a la base (la función los vuelve a validar).
  if (input.items.length === 0) return { ok: false, error: orderError("CART_EMPTY") };
  if (new Set(input.items.map((item) => item.productId.toLowerCase())).size !== input.items.length) {
    return { ok: false, error: orderError("INVALID_CART") };
  }

  // Siempre como anon (cliente público, sin cookies): la seguridad está en la función.
  const supabase = getPublicSupabase();
  const { data, error } = await supabase.rpc("create_whatsapp_order", {
    p_client_request_id: input.clientRequestId,
    p_branch_id: input.branchId,
    p_items: input.items.map((item) => ({ product_id: item.productId, quantity: item.quantity })),
    // Centavos enteros -> número con 2 decimales exactos en JSON (1999 -> 19.99).
    p_expected_subtotal: input.expectedSubtotalCents / 100,
  });

  if (error) return { ok: false, error: mapDatabaseError(error) };
  return { ok: true, order: toReceipt(data as DbReceipt) };
}

function mapDatabaseError(error: PostgrestError) {
  // Errores de negocio: SQLSTATE P0001 con el código en el mensaje y contexto JSON en details.
  if (error.code === "P0001" && (ORDER_ERROR_CODES as readonly string[]).includes(error.message)) {
    const code = error.message as OrderErrorCode;
    let detail: { product_ids?: string[]; subtotal?: string } = {};
    try {
      detail = JSON.parse(error.details || "{}");
    } catch {
      // Sin contexto adicional.
    }
    return orderError(code, {
      productIds: detail.product_ids,
      subtotalCents: detail.subtotal ? decimalToCents(detail.subtotal) : undefined,
    });
  }
  // Dato mal formado que llegó a la base (p. ej. un UUID inválido).
  if (error.code === "22P02") return orderError("INVALID_REQUEST");

  // Solo el código: nunca el request.
  console.error(`[orders] create_whatsapp_order falló: ${error.code}`);
  return orderError("INTERNAL_ERROR");
}

type DbReceipt = {
  order_id: string;
  folio: string;
  status: string;
  source?: "checkout" | "whatsapp";
  created_at: string;
  delivery_type: "delivery" | "pickup" | null;
  payment_method: string | null;
  subtotal: string;
  shipping_cost: string | null;
  total: string;
  replayed: boolean;
  branch: { name: string; whatsapp_number: string | null };
  items: {
    product_id: string;
    name: string;
    presentation: string | null;
    unit_price: string;
    quantity: number;
    subtotal: string;
    pricing_type?: PricingType | null;
  }[];
};

export function toReceipt(receipt: DbReceipt): OrderReceipt {
  return {
    orderId: receipt.order_id,
    folio: receipt.folio,
    status: receipt.status,
    source: receipt.source ?? "whatsapp",
    createdAt: receipt.created_at,
    deliveryType: receipt.delivery_type,
    paymentMethod: receipt.payment_method,
    subtotalCents: decimalToCents(receipt.subtotal),
    shippingCents: receipt.shipping_cost === null ? null : decimalToCents(receipt.shipping_cost),
    totalCents: decimalToCents(receipt.total),
    replayed: receipt.replayed,
    branch: { name: receipt.branch.name, whatsappNumber: receipt.branch.whatsapp_number },
    items: receipt.items.map((item) => ({
      productId: item.product_id,
      name: item.name,
      presentation: item.presentation,
      unitPriceCents: decimalToCents(item.unit_price),
      quantity: item.quantity,
      subtotalCents: decimalToCents(item.subtotal),
      pricingType: item.pricing_type ?? null,
    })),
  };
}
