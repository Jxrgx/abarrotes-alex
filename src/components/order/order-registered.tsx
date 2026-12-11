"use client";

import { CircleCheck, MessageCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";

import { buttonVariants } from "@/components/ui/button";
import { formatCents } from "@/lib/format";
import type { OrderReceipt } from "@/lib/orders/schema";
import { findOrderReceipt, readReceiptsRaw, subscribeReceipts } from "@/lib/orders/session";
import { orderWhatsAppUrl } from "@/lib/orders/whatsapp";

const FOLIO_PATTERN = /^ALEX-\d{6,}$/;

// Comprobante y recuperación del pedido de WhatsApp (docs/whatsapp-order-flow.md).
//
// Registrar el pedido NO equivale a que la tienda lo recibió: wa.me no permite saber si
// el cliente pulsó Enviar. Por eso el texto dice «registrado» y pide enviar el mensaje;
// nunca afirma que el mensaje se envió ni que la tienda lo aceptó.
//
// «Abrir WhatsApp» solo navega al enlace armado con el comprobante guardado: NUNCA llama
// otra vez a la base (no puede crear otro pedido ni consumir otro folio).
export function OrderRegistered({
  receipt,
  opening = false,
  headingLevel = "h1",
}: {
  receipt: OrderReceipt;
  opening?: boolean;
  /** h2 dentro de /carrito (la página ya tiene su h1). */
  headingLevel?: "h1" | "h2";
}) {
  const Heading = headingLevel;
  // «Abriendo WhatsApp…» solo unos segundos: si el cliente vuelve (Atrás, bfcache) o la
  // apertura no ocurrió, se invita a usar el botón.
  const [openingNow, setOpeningNow] = useState(opening);
  useEffect(() => {
    if (!opening) return;
    const timer = setTimeout(() => setOpeningNow(false), 3000);
    return () => clearTimeout(timer);
  }, [opening]);
  const whatsappUrl = orderWhatsAppUrl(receipt);
  // Pedido del checkout anterior (compatibilidad): la tienda ya tiene los datos de entrega.
  const legacy = receipt.source === "checkout";
  const shippingKnown = receipt.shippingCents !== null;

  return (
    <div className="mx-auto max-w-2xl">
      <div className="text-center">
        <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-success-soft">
          <CircleCheck className="size-8 text-success-strong" aria-hidden="true" />
        </span>
        <Heading className="mt-4 text-3xl font-semibold tracking-tight md:text-4xl">Tu pedido está registrado</Heading>
        <p className="mt-2 text-muted-foreground">
          Folio: <span className="font-semibold text-foreground tabular-nums">{receipt.folio}</span>
        </p>

        {whatsappUrl ? (
          <div className="mx-auto mt-5 max-w-md">
            <p className="text-base">
              {legacy
                ? "La tienda ya tiene los datos de entrega que capturaste. Si tienes dudas, escríbenos por WhatsApp."
                : "Envía el mensaje para coordinar la entrega de tu pedido con la tienda."}
            </p>
            {/* Mismo enlace que la apertura automática; misma pestaña (una sola ventana). */}
            <a
              href={whatsappUrl}
              className={buttonVariants({ variant: legacy ? "secondary" : "whatsapp", size: "lg", className: "mt-4 h-12 w-full" })}
            >
              <MessageCircle aria-hidden="true" />
              {legacy ? "Contactar por WhatsApp" : "Abrir WhatsApp"}
            </a>
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {legacy ? "Conserva tu folio para cualquier aclaración." : openingNow ? "Abriendo WhatsApp…" : "Si WhatsApp no se abrió, pulsa el botón."}
            </p>
          </div>
        ) : (
          <p className="mx-auto mt-5 max-w-md rounded-lg bg-warning-soft p-3 text-sm text-warning-strong">
            No pudimos preparar el mensaje de WhatsApp. Comunícate con la tienda y menciona tu folio {receipt.folio}.
          </p>
        )}
      </div>

      <section aria-labelledby="pedido-detalle" className="mt-8 rounded-xl border bg-card p-4 md:p-5">
        <h2 id="pedido-detalle" className="text-lg font-semibold">
          Tu pedido
        </h2>

        <ul className="mt-2 divide-y divide-border-subtle text-sm">
          {receipt.items.map((item) => (
            <li key={item.productId} className="flex items-start justify-between gap-3 py-2.5">
              <span>
                <span className="tabular-nums">{item.quantity} ×</span>{" "}
                {[item.name, item.presentation].filter(Boolean).join(" ")}
                {/* Snapshot del pedido: no se consultan las reglas actuales. */}
                {item.pricingType === "wholesale" && (
                  <span className="block text-xs text-primary-dark">
                    Precio mayoreo · {formatCents(item.unitPriceCents)} c/u
                  </span>
                )}
                {item.pricingType === "promotion" && (
                  <span className="block text-xs text-primary-dark">Oferta · {formatCents(item.unitPriceCents)} c/u</span>
                )}
              </span>
              <span className="shrink-0 tabular-nums">{formatCents(item.subtotalCents)}</span>
            </li>
          ))}
        </ul>

        <dl className="space-y-2 border-t pt-3 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Subtotal</dt>
            <dd className="tabular-nums">{formatCents(receipt.subtotalCents)}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Envío</dt>
            <dd>{shippingKnown ? formatCents(receipt.shippingCents!) : "Por confirmar"}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4 border-t pt-2">
            <dt className="font-medium">{shippingKnown ? "Total" : "Total parcial"}</dt>
            <dd className="text-xl font-semibold tabular-nums">{formatCents(receipt.totalCents)}</dd>
          </div>
        </dl>
        <p className="mt-2 text-xs text-subtle-foreground">
          {legacy
            ? `El costo de envío lo confirma ${receipt.branch.name}.`
            : `La entrega, el costo de envío y el pago se acuerdan por WhatsApp con ${receipt.branch.name}.`}
        </p>
      </section>

      <div className="mt-6 text-center">
        <Link href="/productos" className={buttonVariants({ variant: "secondary" })}>
          Seguir comprando
        </Link>
      </div>
    </div>
  );
}

// /pedido/[folio]: NO consulta la base (orders no es legible públicamente). El detalle
// solo aparece si el comprobante está guardado en este navegador (prueba de posesión).
// Sin él, la misma respuesta para cualquier folio: no hay enumeración.
export function OrderRecovery({ folio }: { folio: string }) {
  // undefined = servidor / hidratación; string = valor del navegador.
  const raw = useSyncExternalStore<string | undefined>(subscribeReceipts, readReceiptsRaw, () => undefined);
  // Hora fija del montaje para la vigencia del comprobante (render puro).
  const [now] = useState(() => Date.now());
  if (raw === undefined) {
    return <div role="status" aria-label="Cargando" className="mx-auto h-96 max-w-2xl animate-pulse rounded-xl bg-muted" />;
  }
  const receipt = findOrderReceipt(raw, folio, now);
  if (!receipt) return <OrderWithoutReceipt folio={folio} />;
  return <OrderRegistered receipt={receipt} />;
}

function OrderWithoutReceipt({ folio }: { folio: string }) {
  return (
    <div className="mx-auto max-w-md py-8 text-center">
      <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-background-secondary">
        <CircleCheck className="size-8 text-muted-foreground" aria-hidden="true" />
      </span>
      <h1 className="mt-4 text-2xl font-semibold tracking-tight md:text-3xl">Consulta de pedido</h1>
      {FOLIO_PATTERN.test(folio) && (
        <p className="mt-2 text-muted-foreground">
          Folio <span className="font-semibold text-foreground tabular-nums">{folio}</span>
        </p>
      )}
      <p className="mt-3 text-sm text-muted-foreground">
        Por tu privacidad, el detalle solo se muestra en el dispositivo donde hiciste el pedido. Si ya enviaste tu mensaje
        por WhatsApp, la tienda te atenderá por ese medio; menciona tu folio para cualquier aclaración.
      </p>
      <Link href="/productos" className={buttonVariants({ className: "mt-6" })}>
        Volver a la tienda
      </Link>
    </div>
  );
}
