import "server-only";

import type { PostgrestError } from "@supabase/supabase-js";
import { z } from "zod";

import { decimalToCents } from "@/lib/catalog/pricing";
import { getPublicSupabase } from "@/lib/supabase/public";

import { toReceipt } from "./create-order";
import { type CreateOrderResult, ORDER_ERROR_CODES, type OrderErrorCode, orderError } from "./schema";

// =============================================================================
// COMPATIBILIDAD TEMPORAL con el checkout anterior (Fase 6B–10). RETIRAR después del
// despliegue de la Fase 11 (ver docs/whatsapp-order-flow.md, «Compatibilidad»).
//
// Una pestaña abierta con la versión anterior puede seguir enviando el formulario del
// checkout (nombre, teléfono, entrega, pago, notas) a POST /api/pedidos. Ese request se
// reconoce EXPLÍCITAMENTE (claves `customer`/`delivery`/`payment`) y se registra como antes,
// con public.create_order y source = 'checkout': los datos que el cliente ya escribió NO
// se pierden ni se convierte en un pedido de WhatsApp. La validación es la misma que tenía
// el checkout (aquí y en la base).
// =============================================================================

const LEGACY_KEYS = ["customer", "delivery", "payment"] as const;

/** true si el cuerpo trae alguna clave exclusiva del checkout anterior. */
export function isLegacyCheckoutBody(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && !Array.isArray(body) && LEGACY_KEYS.some((key) => key in body));
}

const onlyDigits = (value: string) => value.replace(/\D/g, "");
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || undefined);

/** Contrato del checkout anterior (sin cambios respecto a la Fase 10). */
export const legacyCheckoutRequestSchema = z.object({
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
  customer: z.object({
    name: z.string().trim().min(2).max(120),
    phone: z.string().transform(onlyDigits).pipe(z.string().regex(/^\d{10,15}$/)),
  }),
  delivery: z.discriminatedUnion("type", [
    z.object({ type: z.literal("pickup") }),
    z.object({
      type: z.literal("delivery"),
      address: z.string().trim().min(1).max(300),
      neighborhood: z.string().trim().min(1).max(120),
      references: optionalText(300),
    }),
  ]),
  payment: z.object({
    method: z.literal("cash"),
    cashAmountCents: z.number().int().positive().max(9_999_999).optional(),
  }),
  notes: optionalText(500),
  expectedSubtotalCents: z.number().int().nonnegative().optional(),
});

export type LegacyCheckoutRequest = z.infer<typeof legacyCheckoutRequestSchema>;

// Misma llamada que la Fase 10 (create_order, anon). Recoger: sin dirección, efectivo ni notas.
export async function createLegacyCheckoutOrder(input: LegacyCheckoutRequest): Promise<CreateOrderResult> {
  if (input.items.length === 0) return { ok: false, error: orderError("CART_EMPTY") };
  if (new Set(input.items.map((item) => item.productId.toLowerCase())).size !== input.items.length) {
    return { ok: false, error: orderError("INVALID_CART") };
  }

  const delivery = input.delivery;
  const delivering = delivery.type === "delivery";
  const supabase = getPublicSupabase();
  const { data, error } = await supabase.rpc("create_order", {
    p_client_request_id: input.clientRequestId,
    p_branch_id: input.branchId,
    p_items: input.items.map((item) => ({ product_id: item.productId, quantity: item.quantity })),
    p_customer_name: input.customer.name,
    p_customer_phone: input.customer.phone,
    p_delivery_type: delivery.type,
    p_payment_method: input.payment.method,
    p_address: delivering ? delivery.address : undefined,
    p_neighborhood: delivering ? delivery.neighborhood : undefined,
    p_address_references: delivering ? delivery.references : undefined,
    p_cash_amount: delivering && input.payment.cashAmountCents !== undefined ? input.payment.cashAmountCents / 100 : undefined,
    p_customer_notes: delivering ? input.notes : undefined,
    p_expected_subtotal: input.expectedSubtotalCents === undefined ? undefined : input.expectedSubtotalCents / 100,
  });

  if (error) return { ok: false, error: mapLegacyError(error) };
  return { ok: true, order: toReceipt(data as Parameters<typeof toReceipt>[0]) };
}

// Columnas de create_order -> rutas del request (el checkout anterior marca esos campos).
const FIELD_PATHS: Record<string, string> = {
  client_request_id: "clientRequestId",
  customer_name: "customer.name",
  customer_phone: "customer.phone",
  delivery_type: "delivery.type",
  address: "delivery.address",
  neighborhood: "delivery.neighborhood",
  address_references: "delivery.references",
  payment_method: "payment.method",
  cash_amount: "payment.cashAmountCents",
  customer_notes: "notes",
};

function mapLegacyError(error: PostgrestError) {
  if (error.code === "P0001" && (ORDER_ERROR_CODES as readonly string[]).includes(error.message)) {
    let detail: { product_ids?: string[]; field?: string; subtotal?: string } = {};
    try {
      detail = JSON.parse(error.details || "{}");
    } catch {
      // Sin contexto adicional.
    }
    return orderError(error.message as OrderErrorCode, {
      productIds: detail.product_ids,
      fields: detail.field ? [FIELD_PATHS[detail.field] ?? detail.field] : undefined,
      subtotalCents: detail.subtotal ? decimalToCents(detail.subtotal) : undefined,
    });
  }
  if (error.code === "22P02") return orderError("INVALID_CHECKOUT_DATA");
  // Nunca se registra el request (contiene datos personales).
  console.error(`[orders] create_order (checkout anterior) falló: ${error.code}`);
  return orderError("INTERNAL_ERROR");
}
