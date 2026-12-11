import { ArrowLeft, MessageCircle, MessagesSquare } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { AdminGuard } from "@/components/admin/admin-guard";
import { AdminLoadError } from "@/components/admin/admin-list";
import { OrderStatusActions } from "@/components/admin/order-status-actions";
import { OrderShippingEditor } from "@/components/admin/order-shipping-editor";
import { OrderStatusBadge } from "@/components/admin/order-status-badge";
import { Badge } from "@/components/ui/badge";
import { loadAdminSection } from "@/lib/admin/load";
import { type AdminOrderDetail, getAdminOrder } from "@/lib/admin/orders";
import { requireAdmin } from "@/lib/auth/session";
import { formatBusinessDateTimeFull } from "@/lib/datetime";
import { formatCents, formatPhone } from "@/lib/format";
import { DELIVERY_TYPE_LABELS, isFinalStatus, orderStatusLabel, PENDING_DELIVERY_LABEL } from "@/lib/orders/status";

export const metadata: Metadata = { title: "Detalle de pedido" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function OrderDetailPage({ params }: PageProps<"/admin/pedidos/[id]">) {
  return (
    <div className="mx-auto max-w-4xl">
      <Link href="/admin/pedidos" className="mb-3 inline-flex h-10 items-center gap-1.5 rounded-lg pr-3 text-sm font-medium text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden="true" />
        Pedidos
      </Link>
      <AdminGuard fallback={<OrderDetailSkeleton />}>
        <OrderDetail params={params} />
      </AdminGuard>
    </div>
  );
}

async function OrderDetail({ params }: Pick<PageProps<"/admin/pedidos/[id]">, "params">) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const admin = await requireAdmin(); // ya verificado por AdminGuard (cache por request)
  const result = await loadAdminSection(() => getAdminOrder(id));
  if (!result.ok) return <AdminLoadError title="No pudimos cargar el pedido." retryHref={`/admin/pedidos/${id}`} />;
  const order = result.data;
  // Inexistente o fuera de permisos: misma respuesta (no revela nada).
  if (!order) notFound();

  const pending = !isFinalStatus(order.status);
  // Fase 11: pedido de WhatsApp. Sin datos personales en el sistema (se acuerdan en el
  // chat): no se muestran secciones vacías ni enlaces tel:/WhatsApp hacia el cliente.
  const viaWhatsApp = order.source === "whatsapp";
  return (
    <article aria-labelledby="pedido-folio" className={pending ? "pb-24 lg:pb-0" : undefined}>
      {/* Lo operativo primero: folio, estado, cliente, entrega y la acción siguiente. */}
      <header className="space-y-3 rounded-xl border bg-card p-4 md:p-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 id="pedido-folio" className="text-2xl font-semibold tracking-tight tabular-nums md:text-3xl">
            {order.folio}
          </h1>
          <OrderStatusBadge status={order.status} source={order.source} />
          <Badge variant="neutral">
            {order.deliveryType ? DELIVERY_TYPE_LABELS[order.deliveryType] : `Entrega ${PENDING_DELIVERY_LABEL.toLowerCase()}`}
          </Badge>
          {viaWhatsApp && <Badge variant="success">Pedido por WhatsApp</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">
          {[order.customerName, formatBusinessDateTimeFull(order.createdAt), order.branchName].filter(Boolean).join(" · ")}
        </p>
        <div className="hidden lg:block">
          <OrderStatusActions orderId={order.id} folio={order.folio} status={order.status} deliveryType={order.deliveryType} source={order.source} variant="panel" />
        </div>
        {!pending && (
          <p className="text-sm text-muted-foreground lg:hidden">Estado final: ya no se puede cambiar.</p>
        )}
      </header>

      {viaWhatsApp ? (
        <WhatsAppCoordination order={order} />
      ) : (
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <Section title="Cliente">
          <p className="font-medium">{order.customerName}</p>
          {order.customerPhone && (
          <>
          <p className="tabular-nums">
            <a href={`tel:${order.customerPhone}`} className="inline-flex min-h-10 items-center text-primary underline-offset-4 hover:underline">
              {formatPhone(order.customerPhone)}
            </a>
          </p>
          <a
            href={`https://wa.me/${whatsappNumber(order.customerPhone)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-10 items-center gap-2 rounded-lg border border-input px-3 text-sm font-medium hover:bg-accent"
          >
            <MessageCircle className="size-4" aria-hidden="true" />
            Escribir al cliente por WhatsApp
          </a>
          </>
          )}
        </Section>

        <Section title="Entrega">
          <p className="font-medium">{order.deliveryType === "delivery" ? "Entrega a domicilio" : "Recoger en sucursal"}</p>
          {order.deliveryType === "delivery" ? (
            <dl className="space-y-1 text-sm">
              <Row label="Dirección">{order.address}</Row>
              {order.neighborhood && <Row label="Colonia">{order.neighborhood}</Row>}
              {order.addressReferences && <Row label="Referencias">{order.addressReferences}</Row>}
            </dl>
          ) : (
            <p className="text-sm text-muted-foreground">{order.branchName}</p>
          )}
        </Section>

        <Section title="Pago">
          <Payment order={order} />
        </Section>

        {order.customerNotes && (
          <Section title="Notas del cliente">
            <p className="text-sm whitespace-pre-line">{order.customerNotes}</p>
          </Section>
        )}
      </div>
      )}

      <Section title="Productos" className="mt-4">
        <ul className="divide-y divide-border-subtle">
          {order.items.map((item) => (
            <li key={item.id} className="flex items-start gap-3 py-2.5">
              <span className="min-w-12 shrink-0 font-semibold tabular-nums">{formatQuantity(item.quantity)} ×</span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{item.name}</span>
                {item.presentation && <span className="block text-xs text-subtle-foreground">{item.presentation}</span>}
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-subtle-foreground tabular-nums">
                  {formatCents(item.unitPriceCents)} c/u
                  {/* Snapshot: la regla con la que se cobró, no las reglas actuales. */}
                  {item.pricingType === "wholesale" && <Badge variant="brand">Mayoreo</Badge>}
                  {item.pricingType === "promotion" && <Badge variant="offer">Oferta</Badge>}
                </span>
              </span>
              <span className="shrink-0 text-sm font-semibold tabular-nums">{formatCents(item.subtotalCents)}</span>
            </li>
          ))}
        </ul>
        <dl className="mt-3 space-y-1.5 border-t pt-3 text-sm">
          <SummaryRow label="Subtotal">{formatCents(order.subtotalCents)}</SummaryRow>
          <SummaryRow label="Envío">
            <span className="inline-flex flex-wrap items-center justify-end gap-x-1">
              {/* Fase 11: registrar/corregir el envío acordado (domicilio, pedido no finalizado). */}
              {order.deliveryType === "delivery" && pending && (
                <OrderShippingEditor orderId={order.id} folio={order.folio} shippingCents={order.shippingCents} />
              )}
              {order.shippingCents === null ? <span className="text-warning-strong">Por confirmar</span> : formatCents(order.shippingCents)}
            </span>
          </SummaryRow>
          <SummaryRow label={order.shippingCents === null ? "Total sin envío" : "Total"} strong>
            {formatCents(order.totalCents)}
          </SummaryRow>
          {order.shippingCents === null && <p className="text-xs text-subtle-foreground">El total final se completa al confirmar el costo de envío.</p>}
        </dl>
      </Section>

      <Section title="Historial" className="mt-4">
        <ol className="space-y-3 border-l-2 border-border pl-4">
          {timeline(order).map((entry) => (
            <li key={entry.id} className="relative">
              <span className={`absolute top-1.5 -left-[1.4rem] size-2.5 rounded-full ${entry.kind === "shipping" ? "bg-subtle-foreground" : "bg-primary"}`} aria-hidden="true" />
              <p className="text-sm font-medium">{entry.kind === "status" ? orderStatusLabel(entry.newStatus, order.source) : shippingChangeLabel(entry.previousCents, entry.newCents)}</p>
              <p className="text-xs text-subtle-foreground">
                <time dateTime={entry.createdAt}>{formatBusinessDateTimeFull(entry.createdAt)}</time> · {changedByLabel(entry.changedBy, admin.userId, admin.fullName)}
              </p>
            </li>
          ))}
        </ol>
      </Section>

      {pending && <OrderStatusActions orderId={order.id} folio={order.folio} status={order.status} deliveryType={order.deliveryType} source={order.source} variant="bar" />}
    </article>
  );
}

// Historial: cambios de estado y de envío (bitácora auditable) en orden cronológico.
function timeline(order: AdminOrderDetail) {
  return [
    ...order.history.map((entry) => ({ ...entry, kind: "status" as const })),
    ...order.shippingHistory.map((entry) => ({ ...entry, kind: "shipping" as const })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function shippingChangeLabel(previous: number | null, next: number | null) {
  if (next === null) return "Envío marcado por confirmar";
  if (previous === null) return `Envío registrado: ${formatCents(next)}`;
  return `Envío corregido: ${formatCents(previous)} → ${formatCents(next)}`;
}

// changed_by: NULL = Sistema (create_order). La RLS de profiles solo deja leer el propio
// perfil, así que otros administradores se muestran sin nombre (nunca el UUID).
function changedByLabel(changedBy: string | null, currentUserId: string, currentName: string | null) {
  if (changedBy === null) return "Sistema";
  if (changedBy === currentUserId) return currentName ? `Tú (${currentName})` : "Tú";
  return "Otro administrador";
}

// Pedido de WhatsApp: un aviso discreto en lugar de secciones de cliente/pago vacías.
// Tras confirmar, la modalidad acordada (y el envío, en el resumen de productos).
function WhatsAppCoordination({ order }: { order: AdminOrderDetail }) {
  return (
    <section aria-label="Entrega y pago" className="mt-4 flex items-start gap-3 rounded-xl border bg-card p-4 md:p-5">
      <MessagesSquare className="mt-0.5 size-5 shrink-0 text-success-strong" aria-hidden="true" />
      <div className="space-y-1 text-sm">
        <p className="text-muted-foreground">Los datos de entrega y pago se coordinan por WhatsApp.</p>
        {order.deliveryType ? (
          <p className="font-medium">
            {order.deliveryType === "delivery" ? "Entrega a domicilio" : `Recoger en sucursal · ${order.branchName}`}
          </p>
        ) : (
          <p className="text-subtle-foreground">
            Al confirmar el pedido indicarás si es a domicilio o para recoger, y el envío si ya lo acordaron.
          </p>
        )}
      </div>
    </section>
  );
}

function Payment({ order }: { order: AdminOrderDetail }) {
  const method = order.paymentMethod === "cash" ? "Efectivo" : (order.paymentMethod ?? "Por confirmar");
  const change = order.cashAmountCents === null ? null : order.cashAmountCents - order.totalCents;
  return (
    <dl className="space-y-1 text-sm">
      <Row label="Método">{method}</Row>
      {order.cashAmountCents !== null && <Row label="Paga con">{formatCents(order.cashAmountCents)}</Row>}
      {change !== null && change >= 0 && (
        <Row label="Cambio aproximado">
          {formatCents(change)}
          {order.shippingCents === null && <span className="block text-xs text-subtle-foreground">Sin contar el envío, que está por confirmar.</span>}
        </Row>
      )}
      {change !== null && change < 0 && <p className="text-xs text-warning-strong">El monto con el que paga es menor que el total.</p>}
    </dl>
  );
}

// Teléfonos de 10 dígitos son de México (52); los demás ya traen la lada del país.
function whatsappNumber(phone: string) {
  return phone.length === 10 ? `52${phone}` : phone;
}

function formatQuantity(quantity: number) {
  return Number.isInteger(quantity) ? String(quantity) : quantity.toLocaleString("es-MX", { maximumFractionDigits: 3 });
}

function Section({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={`space-y-2 rounded-xl border bg-card p-4 md:p-5 ${className ?? ""}`}>
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function SummaryRow({ label, strong = false, children }: { label: string; strong?: boolean; children: ReactNode }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 ${strong ? "text-base font-semibold" : ""}`}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{children}</dd>
    </div>
  );
}

function OrderDetailSkeleton() {
  return (
    <div role="status" aria-label="Cargando pedido" className="space-y-4">
      <div className="h-32 animate-pulse rounded-xl bg-muted" />
      <div className="grid gap-4 md:grid-cols-2">
        <div className="h-36 animate-pulse rounded-xl bg-muted" />
        <div className="h-36 animate-pulse rounded-xl bg-muted" />
      </div>
      <div className="h-64 animate-pulse rounded-xl bg-muted" />
    </div>
  );
}
