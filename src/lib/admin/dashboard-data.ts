import { decimalToCents } from "@/lib/catalog/pricing";
import type { OrderSource, OrderStatus } from "@/lib/orders/status";
import type { Database } from "@/types/database";

// Forma tipada del dashboard (montos en centavos). Módulo puro: se prueba sin red.

export type DashboardRecentOrder = {
  id: string;
  folio: string;
  source: OrderSource;
  /** null = pedido de WhatsApp (los datos se acuerdan en el chat). */
  customerName: string | null;
  deliveryType: Database["public"]["Enums"]["delivery_type"] | null;
  totalCents: number;
  /** true = envío por confirmar: el total es parcial. */
  shippingPending: boolean;
  status: OrderStatus;
  createdAt: string;
};

export type DashboardTopProduct = {
  productId: string;
  name: string;
  presentation: string | null;
  quantity: number;
  orders: number;
};

export type DashboardData = {
  /** Inicio de "hoy" en la zona del negocio, calculado por la base. */
  todayStart: string;
  ordersToday: number;
  cancelledToday: number;
  /** Suma de totales conocidos de hoy, sin cancelados. */
  amountTodayCents: number;
  /** amountToday / pedidos no cancelados de hoy. */
  averageTicketCents: number;
  /** Pedidos en estados pendientes (cualquier fecha). */
  pending: number;
  /**
   * Fase 11 — solicitudes vs. pedidos confirmados. Confirmado = estado distinto de
   * new y cancelled (la tienda aceptó el pedido). No es dinero cobrado.
   */
  confirmedToday: number;
  confirmedAmountTodayCents: number;
  confirmedAverageTicketCents: number;
  /** Pedidos de WhatsApp «Pendiente de contacto» (cualquier fecha). */
  awaitingContact: number;
  recent: DashboardRecentOrder[];
  topProducts: DashboardTopProduct[];
};

type RawDashboard = {
  today_start: string;
  today: {
    orders: number;
    cancelled: number;
    amount: string;
    average_ticket: string;
    // Fase 11 (ausentes si la base aún no tiene la migración …20261211000100).
    confirmed_orders?: number;
    confirmed_amount?: string;
    confirmed_average_ticket?: string;
  };
  pending: number;
  awaiting_contact?: number;
  recent: {
    id: string;
    folio: string;
    source?: OrderSource;
    customer_name: string | null;
    delivery_type: DashboardRecentOrder["deliveryType"];
    total: string;
    shipping_pending: boolean;
    status: OrderStatus;
    created_at: string;
  }[];
  top_products: {
    product_id: string;
    name: string;
    presentation: string | null;
    quantity: number;
    orders: number;
  }[];
};

export function toDashboardData(raw: RawDashboard): DashboardData {
  return {
    todayStart: raw.today_start,
    ordersToday: raw.today.orders,
    cancelledToday: raw.today.cancelled,
    amountTodayCents: decimalToCents(raw.today.amount),
    averageTicketCents: decimalToCents(raw.today.average_ticket),
    pending: raw.pending,
    confirmedToday: raw.today.confirmed_orders ?? 0,
    confirmedAmountTodayCents: decimalToCents(raw.today.confirmed_amount ?? "0"),
    confirmedAverageTicketCents: decimalToCents(raw.today.confirmed_average_ticket ?? "0"),
    awaitingContact: raw.awaiting_contact ?? 0,
    recent: raw.recent.map((order) => ({
      id: order.id,
      folio: order.folio,
      source: order.source ?? "checkout",
      customerName: order.customer_name,
      deliveryType: order.delivery_type,
      totalCents: decimalToCents(order.total),
      shippingPending: order.shipping_pending,
      status: order.status,
      createdAt: order.created_at,
    })),
    topProducts: raw.top_products.map((product) => ({
      productId: product.product_id,
      name: product.name,
      presentation: product.presentation,
      quantity: Number(product.quantity),
      orders: product.orders,
    })),
  };
}

export type { RawDashboard };
