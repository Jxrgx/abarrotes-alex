"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/session";
import { ORDER_STATUS_TOASTS } from "@/lib/orders/status";
import { createClient } from "@/lib/supabase/server";
import { normalizePrice } from "@/lib/admin/price-input";
import { Constants } from "@/types/database";

// Cambio de estado de un pedido (Fase 8E). La autoridad es la base:
// public.update_order_status(pedido, estado_esperado, estado_nuevo) exige admin,
// bloquea la fila, rechaza si el estado cambió mientras se revisaba (ORD01) y si la
// transición no es válida (ORD02). El historial lo escribe el trigger existente.

export type OrderStatusResult = { ok: true; message: string } | { ok: false; message: string; stale?: boolean };

const status = z.enum(Constants.public.Enums.order_status);
const input = z.object({ orderId: z.uuid(), expected: status, next: status });

function revalidateOrder(orderId: string) {
  revalidatePath("/admin"); // dashboard: pendientes y recientes
  revalidatePath("/admin/pedidos");
  revalidatePath(`/admin/pedidos/${orderId}`);
}

export async function changeOrderStatus(orderId: string, expected: string, next: string): Promise<OrderStatusResult> {
  await requireAdmin();
  const parsed = input.safeParse({ orderId, expected, next });
  if (!parsed.success) return { ok: false, message: "No pudimos cambiar el estado. Recarga la página." };

  const supabase = await createClient();
  const { error } = await supabase.rpc("update_order_status", {
    p_order_id: parsed.data.orderId,
    p_expected_status: parsed.data.expected,
    p_new_status: parsed.data.next,
  });

  if (error) {
    console.error(`[admin] update_order_status: ${error.code}`); // solo el código
    switch (error.code) {
      case "ORD01":
        // Otro admin lo cambió: se refresca para mostrar el estado actual.
        revalidateOrder(parsed.data.orderId);
        return { ok: false, stale: true, message: "El pedido cambió mientras lo estabas revisando. Actualizamos la información." };
      case "ORD02":
        revalidateOrder(parsed.data.orderId);
        return { ok: false, message: "Este cambio de estado no está permitido para el pedido." };
      case "ORD03":
        // Pedido de WhatsApp sin modalidad: se confirma con confirmWhatsAppOrder.
        revalidateOrder(parsed.data.orderId);
        return { ok: false, message: "Primero confirma el pedido indicando si es a domicilio o para recoger." };
      case "P0002":
        return { ok: false, message: "No encontramos este pedido." };
      case "42501":
        return { ok: false, message: "No tienes permiso para realizar esta acción." };
      default:
        return { ok: false, message: "No pudimos cambiar el estado. Inténtalo de nuevo." };
    }
  }

  revalidateOrder(parsed.data.orderId);
  return { ok: true, message: ORDER_STATUS_TOASTS[parsed.data.next] };
}

// ---------------------------------------------------------------------------
// Fase 11: confirmar un pedido de WhatsApp (docs/whatsapp-order-flow.md).
// public.confirm_order define la modalidad, el envío acordado (opcional) y pasa a
// 'confirmed' en UNA transacción; recalcula el total en la base. El admin no recibe
// privilegios sobre columnas de importes: solo puede invocar esta operación acotada.

const confirmInput = z.object({
  orderId: z.uuid(),
  deliveryType: z.enum(Constants.public.Enums.delivery_type),
  /** Texto escrito por el admin ("45", "$45.50"); vacío = envío por confirmar. */
  shipping: z.string().max(20),
});

export async function confirmWhatsAppOrder(
  orderId: string,
  deliveryType: string,
  shipping: string,
): Promise<OrderStatusResult & { field?: "shipping" }> {
  await requireAdmin();
  const parsed = confirmInput.safeParse({ orderId, deliveryType, shipping });
  if (!parsed.success) return { ok: false, message: "No pudimos confirmar el pedido. Recarga la página." };

  // Recoger en sucursal: envío $0 siempre (la base lo fija). Domicilio: opcional.
  let shippingCost: string | undefined;
  if (parsed.data.deliveryType === "delivery" && parsed.data.shipping.trim()) {
    const normalized = normalizePrice(parsed.data.shipping);
    if (normalized === null) {
      return { ok: false, field: "shipping", message: "Escribe un costo válido, por ejemplo 35 o 35.50." };
    }
    shippingCost = normalized;
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("confirm_order", {
    p_order_id: parsed.data.orderId,
    p_delivery_type: parsed.data.deliveryType,
    p_shipping_cost: shippingCost,
  });

  if (error) {
    console.error(`[admin] confirm_order: ${error.code}`); // solo el código
    switch (error.code) {
      case "ORD01":
      case "ORD04":
        revalidateOrder(parsed.data.orderId);
        return { ok: false, stale: true, message: "El pedido cambió mientras lo estabas revisando. Actualizamos la información." };
      case "ORD05":
        return { ok: false, field: "shipping", message: "Escribe un costo válido, por ejemplo 35 o 35.50." };
      case "P0002":
        return { ok: false, message: "No encontramos este pedido." };
      case "42501":
        return { ok: false, message: "No tienes permiso para realizar esta acción." };
      default:
        return { ok: false, message: "No pudimos confirmar el pedido. Inténtalo de nuevo." };
    }
  }

  revalidateOrder(parsed.data.orderId);
  return { ok: true, message: "Pedido confirmado" };
}

// ---------------------------------------------------------------------------
// Fase 11: registrar o corregir el envío después de confirmar (pedidos a domicilio no
// finalizados). public.set_order_shipping exige admin, compara el envío que el admin VIO
// (concurrencia), recalcula el total en la base y deja la bitácora.

const shippingInput = z.object({
  orderId: z.uuid(),
  /** Envío que mostraba la pantalla, en centavos; null = «por confirmar». */
  expectedCents: z.number().int().nonnegative().max(9_999_999).nullable(),
  /** Texto escrito por el admin; vacío = volver a «por confirmar». */
  shipping: z.string().max(20),
});

const centsToText = (cents: number) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

export async function setOrderShipping(
  orderId: string,
  expectedCents: number | null,
  shipping: string,
): Promise<OrderStatusResult & { field?: "shipping" }> {
  await requireAdmin();
  const parsed = shippingInput.safeParse({ orderId, expectedCents, shipping });
  if (!parsed.success) return { ok: false, message: "No pudimos guardar el envío. Recarga la página." };

  let next: string | null = null;
  if (parsed.data.shipping.trim()) {
    next = normalizePrice(parsed.data.shipping);
    if (next === null) return { ok: false, field: "shipping", message: "Escribe un costo válido, por ejemplo 35 o 35.50." };
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("set_order_shipping", {
    p_order_id: parsed.data.orderId,
    p_expected_shipping: parsed.data.expectedCents === null ? null : centsToText(parsed.data.expectedCents),
    p_shipping_cost: next,
  });

  if (error) {
    console.error(`[admin] set_order_shipping: ${error.code}`); // solo el código
    switch (error.code) {
      case "ORD01":
        revalidateOrder(parsed.data.orderId);
        return { ok: false, stale: true, message: "El envío cambió mientras lo estabas revisando. Actualizamos la información." };
      case "ORD05":
        return { ok: false, field: "shipping", message: "Escribe un costo válido, por ejemplo 35 o 35.50." };
      case "ORD06":
        return { ok: false, message: "Solo los pedidos a domicilio tienen costo de envío." };
      case "ORD07":
        revalidateOrder(parsed.data.orderId);
        return { ok: false, stale: true, message: "El pedido ya está entregado o cancelado: el envío no se puede cambiar." };
      case "P0002":
        return { ok: false, message: "No encontramos este pedido." };
      case "42501":
        return { ok: false, message: "No tienes permiso para realizar esta acción." };
      default:
        return { ok: false, message: "No pudimos guardar el envío. Inténtalo de nuevo." };
    }
  }

  revalidateOrder(parsed.data.orderId);
  return { ok: true, message: next === null ? "Envío marcado por confirmar" : "Envío guardado" };
}
