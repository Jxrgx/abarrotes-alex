import { Badge } from "@/components/ui/badge";
import { ORDER_STATUS_TONES, type OrderSource, type OrderStatus, orderStatusLabel } from "@/lib/orders/status";

// Estado del pedido: siempre con texto (el color solo acompaña). Un pedido de WhatsApp
// en `new` se muestra como «Pendiente de contacto» (Fase 11).
export function OrderStatusBadge({ status, source = "checkout" }: { status: OrderStatus; source?: OrderSource }) {
  const awaitingContact = source === "whatsapp" && status === "new";
  return <Badge variant={awaitingContact ? "warning" : ORDER_STATUS_TONES[status]}>{orderStatusLabel(status, source)}</Badge>;
}
