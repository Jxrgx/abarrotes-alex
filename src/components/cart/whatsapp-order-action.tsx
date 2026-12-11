"use client";

import { AlertCircle, History, LoaderCircle, MessageCircle, RefreshCw } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { resolveCartLines } from "@/lib/cart/lines";
import type { CartState } from "@/lib/cart/schema";
import { dispatchCart } from "@/lib/cart/store";
import { formatBusinessDateTimeFull } from "@/lib/datetime";
import { formatCents } from "@/lib/format";
import type { OrderErrorCode, OrderReceipt } from "@/lib/orders/schema";
import { cartFingerprint, getOrderAttemptId, resetOrderAttempt, saveOrderReceipt } from "@/lib/orders/session";
import { classifyRegistration, launchWhatsApp, submitOrder } from "@/lib/orders/submit";
import { orderWhatsAppUrl } from "@/lib/orders/whatsapp";

type Summary = ReturnType<typeof resolveCartLines>;

type Status =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "network" }
  | { kind: "server" }
  | { kind: "priceChanged"; subtotalCents?: number; fingerprint: string }
  | { kind: "products"; code: "PRODUCT_UNAVAILABLE" | "PRODUCT_OUT_OF_STOCK"; names: string[] }
  | { kind: "closed"; code: Extract<OrderErrorCode, "BRANCH_UNAVAILABLE" | "WHATSAPP_UNAVAILABLE"> }
  | { kind: "cart"; message: string }
  /** El mismo intento ya había registrado un pedido hace tiempo (respuesta perdida). */
  | { kind: "existing"; order: OrderReceipt };

// «Realizar pedido por WhatsApp» (docs/whatsapp-order-flow.md):
//   1. registra el pedido en el servidor (ids + cantidades + subtotal visto);
//   2. con el comprobante: lo guarda, vacía el carrito y abre WhatsApp con el resumen.
// Si el registro falla, el carrito no se toca y WhatsApp NO se abre.
export function WhatsAppOrderAction({
  cart,
  summary,
  refreshing,
  refresh,
  onRegistered,
}: {
  cart: CartState;
  summary: Summary;
  refreshing: boolean;
  refresh: () => void;
  onRegistered: (receipt: OrderReceipt) => void;
}) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const inFlight = useRef(false);

  const items = cart.items.map(({ productId, quantity }) => ({ productId, quantity }));
  const fingerprint = cart.branchId ? cartFingerprint(cart.branchId, items) : "";
  const submitting = status.kind === "submitting";
  const disabled =
    submitting ||
    refreshing ||
    summary.blocked ||
    summary.pending ||
    summary.branchUnavailable ||
    summary.payableCount === 0 ||
    status.kind === "closed" ||
    !cart.branchId;

  async function submit() {
    // Doble clic: un solo envío a la vez. La idempotencia del servidor es la garantía final.
    if (inFlight.current || disabled || !cart.branchId) return;
    inFlight.current = true;
    setStatus({ kind: "submitting" });

    // Mismo carrito → mismo id (reintento, recarga, volver de WhatsApp): mismo folio.
    const clientRequestId = getOrderAttemptId(fingerprint);
    const outcome = await submitOrder({
      clientRequestId,
      branchId: cart.branchId,
      items,
      expectedSubtotalCents: summary.subtotalCents,
    });

    if (outcome.kind === "registered") {
      // Pedido de hace tiempo con este mismo intento: no se duplica ni se abre WhatsApp
      // solo; el cliente decide (recuperarlo o empezar uno nuevo).
      if (classifyRegistration(outcome.order, Date.now()) === "existing") {
        inFlight.current = false;
        setStatus({ kind: "existing", order: outcome.order });
        return;
      }
      complete(outcome.order);
      return;
    }

    inFlight.current = false;
    if (outcome.kind === "network") {
      setStatus({ kind: "network" });
      return;
    }

    const error = outcome.error;
    switch (error.code) {
      case "PRICE_CHANGED":
        // Intento nuevo: el cliente debe ver el monto nuevo y pulsar otra vez.
        resetOrderAttempt();
        refresh();
        setStatus({ kind: "priceChanged", subtotalCents: error.subtotalCents, fingerprint });
        break;
      case "PRODUCT_UNAVAILABLE":
      case "PRODUCT_OUT_OF_STOCK": {
        refresh();
        const names = (error.productIds ?? []).map((id) => {
          const info = summary.lines.find((line) => line.item.productId === id)?.info;
          return info ? [info.name, info.presentation].filter(Boolean).join(" ") : "Un producto de tu carrito";
        });
        setStatus({ kind: "products", code: error.code, names });
        break;
      }
      case "BRANCH_UNAVAILABLE":
      case "WHATSAPP_UNAVAILABLE":
        setStatus({ kind: "closed", code: error.code });
        break;
      case "CART_EMPTY":
      case "INVALID_CART":
      case "INVALID_QUANTITY":
        refresh();
        setStatus({ kind: "cart", message: error.message });
        break;
      default:
        setStatus({ kind: "server" });
    }
  }

  // Orden importante: comprobante recuperable → intento cerrado → pantalla registrada →
  // carrito vacío → WhatsApp. Nunca se vacía antes de tener el comprobante.
  function complete(order: OrderReceipt) {
    saveOrderReceipt(order);
    resetOrderAttempt();
    onRegistered(order);
    dispatchCart({ type: "clear" });
    const url = orderWhatsAppUrl(order);
    if (url) launchWhatsApp(url, order.folio);
  }

  // «Hacer un pedido nuevo»: decisión explícita; el siguiente clic usa un intento nuevo.
  function startNewOrder() {
    resetOrderAttempt();
    setStatus({ kind: "idle" });
  }

  if (status.kind === "existing") {
    return <ExistingOrder order={status.order} onRecover={() => complete(status.order)} onNew={startNewOrder} />;
  }

  // El aviso de precio cambiado deja de aplicar si el carrito cambió después.
  const visibleStatus = status.kind === "priceChanged" && status.fingerprint !== fingerprint ? null : status;

  return (
    <div className="mt-4">
      <Message status={visibleStatus} summary={summary} />
      <Button
        variant="whatsapp"
        size="lg"
        className="mt-3 h-12 w-full whitespace-normal"
        onClick={submit}
        disabled={disabled}
        aria-busy={submitting}
        aria-describedby="pedido-whatsapp-ayuda"
      >
        {submitting ? (
          <>
            <LoaderCircle className="animate-spin" aria-hidden="true" />
            Registrando tu pedido…
          </>
        ) : status.kind === "network" ? (
          <>
            <RefreshCw aria-hidden="true" />
            Intentar de nuevo
          </>
        ) : (
          <>
            <MessageCircle aria-hidden="true" />
            Realizar pedido por WhatsApp
          </>
        )}
      </Button>
      <p id="pedido-whatsapp-ayuda" className="mt-2 text-center text-xs text-muted-foreground">
        Se abrirá WhatsApp con tu pedido listo para enviar.
      </p>
    </div>
  );
}

// Recuperación de un pedido ya registrado con estos productos (la respuesta original se
// perdió). Dos acciones explícitas; ninguna crea un pedido sin que el cliente lo pida.
function ExistingOrder({ order, onRecover, onNew }: { order: OrderReceipt; onRecover: () => void; onNew: () => void }) {
  const cancelled = order.status === "cancelled";
  return (
    <div role="alert" className="mt-4 space-y-3 rounded-lg border border-primary-soft bg-primary-subtle p-3 text-sm">
      <p className="flex items-start gap-2">
        <History className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
        <span>
          Ya habías registrado un pedido con estos productos: <span className="font-semibold tabular-nums">{order.folio}</span>{" "}
          ({formatBusinessDateTimeFull(order.createdAt)}).
          {cancelled && " Ese pedido fue cancelado."}
        </span>
      </p>
      {!cancelled && (
        <Button variant="whatsapp" className="h-11 w-full whitespace-normal" onClick={onRecover}>
          <MessageCircle aria-hidden="true" />
          Enviar ese pedido por WhatsApp
        </Button>
      )}
      <Button variant="secondary" className="h-11 w-full" onClick={onNew}>
        Hacer un pedido nuevo
      </Button>
    </div>
  );
}

function Message({ status, summary }: { status: Status | null; summary: Summary }) {
  let content: ReactNode = null;
  if (status?.kind === "network") {
    content = "No pudimos confirmar si tu pedido se registró. Revisa tu conexión e inténtalo de nuevo; no se duplicará.";
  } else if (status?.kind === "server") {
    content = "No pudimos registrar tu pedido. Inténtalo de nuevo en unos momentos.";
  } else if (status?.kind === "priceChanged") {
    content = (
      <>
        Los precios de tu carrito cambiaron.
        {status.subtotalCents !== undefined && ` El nuevo subtotal es ${formatCents(status.subtotalCents)}.`} Revisa tu
        pedido y pulsa de nuevo para continuar.
      </>
    );
  } else if (status?.kind === "products") {
    content = (
      <>
        {status.code === "PRODUCT_OUT_OF_STOCK" ? "Algunos productos se agotaron:" : "Algunos productos ya no están disponibles:"}
        <ul className="mt-1 list-disc pl-5">
          {status.names.map((name, index) => (
            <li key={`${name}-${index}`}>{name}</li>
          ))}
        </ul>
        Quítalos de tu carrito para continuar.
      </>
    );
  } else if (status?.kind === "closed") {
    content =
      status.code === "WHATSAPP_UNAVAILABLE"
        ? "Por ahora no podemos recibir pedidos por WhatsApp. Inténtalo más tarde."
        : "La sucursal no está disponible en este momento.";
  } else if (status?.kind === "cart") {
    content = status.message;
  } else if (summary.blocked) {
    content = "Quita los productos agotados o no disponibles para continuar.";
  }

  if (!content) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg bg-warning-soft p-3 text-sm text-warning-strong">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div>{content}</div>
    </div>
  );
}
