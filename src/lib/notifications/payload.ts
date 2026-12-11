import { formatCents } from "@/lib/format";

// Contenido de la notificación push de un pedido nuevo. SIN datos personales del
// cliente (nombre, teléfono, dirección, referencias, notas): solo folio, total y tipo
// de entrega (o «Entrega por acordar»). El detalle se consulta en el panel, con sesión de admin.
// Ver docs/notifications.md.

export type NewOrderPush = {
  title: string;
  body: string;
  /** Ruta interna del panel (relativa, mismo origen). */
  url: string;
  /** Agrupa/evita duplicados del mismo pedido en el sistema de notificaciones. */
  tag: string;
  orderId: string;
  folio: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DELIVERY_LABELS: Record<string, string> = {
  delivery: "Entrega a domicilio",
  pickup: "Recoger en sucursal",
};

// Fase 11: un pedido de WhatsApp es una SOLICITUD (el cliente aún debe enviar el
// mensaje y la tienda confirmarlo) y su modalidad todavía no existe: nunca se muestra
// «Entrega a domicilio» ni «Recoger en sucursal» si no se acordó.
export function buildNewOrderPushPayload(order: {
  orderId: string;
  folio: string;
  totalCents: number;
  deliveryType: string | null;
  source?: string | null;
}): NewOrderPush {
  if (!UUID.test(order.orderId)) throw new Error("orderId inválido");
  const delivery = order.deliveryType ? (DELIVERY_LABELS[order.deliveryType] ?? "Pedido") : "Entrega por acordar";
  const request = order.source === "whatsapp";
  return {
    title: request ? "Nueva solicitud de pedido" : `Nuevo pedido ${order.folio}`,
    body: request
      ? `${order.folio} · ${formatCents(order.totalCents)} · ${delivery}`
      : `${formatCents(order.totalCents)} · ${delivery}`,
    url: `/admin/pedidos/${order.orderId}`,
    tag: `pedido-${order.orderId}`,
    orderId: order.orderId,
    folio: order.folio,
  };
}
