"use client";

import { LoaderCircle, Store, Truck, XCircle } from "lucide-react";
import { useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { controlClassName, Field, fieldDescribedBy } from "@/components/ui/field";
import { changeOrderStatus, confirmWhatsAppOrder } from "@/lib/admin/order-actions";
import {
  type DeliveryType,
  isFinalStatus,
  nextOrderStatus,
  ORDER_ACTION_LABELS,
  type OrderSource,
  type OrderStatus,
} from "@/lib/orders/status";
import { cn } from "@/lib/utils";

import { AdminDialog, DialogBody, DialogFooter } from "./admin-dialog";
import { WarningNote } from "./catalog-form";
import { useToast } from "./toast";

// Acciones de estado del detalle. Solo ofrece la transición siguiente válida (espejo de
// la máquina de estados) y "Cancelar pedido"; la base vuelve a validarlo todo y además
// rechaza si el estado cambió mientras se revisaba (se envía el estado esperado).
//   - variant "panel": tarjeta en la parte superior (desktop).
//   - variant "bar": barra fija inferior en móvil (respeta safe-area).
//   - Pedido de WhatsApp sin modalidad (Fase 11): «Confirmar pedido» abre un diálogo corto
//     (domicilio / recoger + envío opcional) y usa confirm_order (una transacción).
export function OrderStatusActions({ orderId, folio, status, deliveryType, source = "checkout", variant }: {
  orderId: string;
  folio: string;
  status: OrderStatus;
  deliveryType: DeliveryType | null;
  source?: OrderSource;
  variant: "panel" | "bar";
}) {
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const [target, setTarget] = useState<OrderStatus | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmingOrder, setConfirmingOrder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = nextOrderStatus(deliveryType, status);
  // Sin modalidad: el avance es confirmar definiendo la modalidad (no update_order_status).
  const needsModality = source === "whatsapp" && deliveryType === null && status === "new";

  function run(to: OrderStatus) {
    setTarget(to);
    setError(null);
    startTransition(async () => {
      try {
        const result = await changeOrderStatus(orderId, status, to);
        // Junto con los datos revalidados (ver CatalogFormDialog).
        startTransition(() => {
          setConfirmCancel(false);
          if (result.ok) toast(result.message);
          else if (to === "cancelled" && !result.stale) setError(result.message);
          else toast(result.message, "error");
        });
      } catch {
        setError("No pudimos conectar. Revisa tu conexión e inténtalo de nuevo.");
      }
    });
  }

  if (isFinalStatus(status)) {
    return variant === "panel" ? (
      <p className="rounded-lg bg-background-secondary px-3 py-2 text-sm text-muted-foreground">Estado final: ya no se puede cambiar.</p>
    ) : null;
  }

  const buttons = (
    <>
      {next && (
        <Button
          onClick={() => {
            if (needsModality) {
              setError(null);
              setConfirmingOrder(true);
            } else run(next);
          }}
          disabled={pending} aria-busy={pending && target === next} size={variant === "bar" ? "lg" : "default"} className="flex-1 sm:flex-none">
          {pending && target === next ? (
            <>
              <LoaderCircle className="animate-spin" aria-hidden="true" />
              Guardando…
            </>
          ) : (
            ORDER_ACTION_LABELS[next]
          )}
        </Button>
      )}
      <Button
        variant="secondary"
        onClick={() => {
          setError(null);
          setConfirmCancel(true);
        }}
        disabled={pending}
        size={variant === "bar" ? "lg" : "default"}
        aria-label={`Cancelar el pedido ${folio}`}
        className={cn(variant === "bar" && "px-4")}
      >
        <XCircle aria-hidden="true" />
        {variant === "bar" ? "Cancelar" : "Cancelar pedido"}
      </Button>
    </>
  );

  return (
    <>
      {variant === "panel" ? (
        <div className="flex flex-wrap gap-2">{buttons}</div>
      ) : (
        <div className="fixed inset-x-0 bottom-0 z-20 flex gap-2 border-t bg-background px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-overlay lg:hidden">
          {buttons}
        </div>
      )}

      {needsModality && (
        <ConfirmOrderDialog
          open={confirmingOrder}
          orderId={orderId}
          folio={folio}
          onClose={() => setConfirmingOrder(false)}
        />
      )}

      <AdminDialog open={confirmCancel} onClose={() => !pending && setConfirmCancel(false)} title={`¿Cancelar el pedido ${folio}?`} busy={pending}>
        <DialogBody>
          <WarningNote>
            <p>El pedido quedará como cancelado y no podrá reactivarse.</p>
          </WarningNote>
          {error && (
            <p role="alert" className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive-strong">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setConfirmCancel(false)} disabled={pending} data-autofocus>
            No, volver
          </Button>
          <Button variant="destructive" onClick={() => run("cancelled")} disabled={pending} aria-busy={pending}>
            {pending ? (
              <>
                <LoaderCircle className="animate-spin" aria-hidden="true" />
                Cancelando…
              </>
            ) : (
              "Sí, cancelar pedido"
            )}
          </Button>
        </DialogFooter>
      </AdminDialog>
    </>
  );
}

// Confirmación de un pedido de WhatsApp: lo mínimo que la tienda acordó en el chat.
// Sin nombre, teléfono ni dirección (ya están en WhatsApp). Sin modalidad preseleccionada:
// el admin elige explícitamente (nunca se asume domicilio ni recoger).
function ConfirmOrderDialog({ open, orderId, folio, onClose }: {
  open: boolean;
  orderId: string;
  folio: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const [delivery, setDelivery] = useState<DeliveryType | null>(null);
  const [shipping, setShipping] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [shippingError, setShippingError] = useState<string | null>(null);
  // useId: el detalle monta estas acciones dos veces (panel y barra móvil).
  const uid = useId();
  const shippingId = `envio-${uid}`;

  function close() {
    if (pending) return;
    setError(null);
    setShippingError(null);
    onClose();
  }

  function submit() {
    if (!delivery) {
      setError("Elige si el pedido es a domicilio o para recoger en sucursal.");
      return;
    }
    setError(null);
    setShippingError(null);
    startTransition(async () => {
      try {
        const result = await confirmWhatsAppOrder(orderId, delivery, delivery === "delivery" ? shipping : "");
        startTransition(() => {
          if (result.ok) {
            onClose();
            toast(result.message);
          } else if (result.field === "shipping") {
            setShippingError(result.message);
          } else if (result.stale) {
            onClose();
            toast(result.message, "error");
          } else {
            setError(result.message);
          }
        });
      } catch {
        setError("No pudimos conectar. Revisa tu conexión e inténtalo de nuevo.");
      }
    });
  }

  const choice = (value: DeliveryType, Icon: typeof Truck, title: string, description: string) => (
    <label
      className={cn(
        "flex min-h-14 cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
        delivery === value ? "border-primary bg-primary-subtle" : "border-input hover:bg-accent",
      )}
    >
      <input
        type="radio"
        name={`modalidad-${uid}`}
        value={value}
        checked={delivery === value}
        onChange={() => {
          setDelivery(value);
          setError(null);
        }}
        className="mt-1 size-4 accent-primary"
      />
      <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-subtle-foreground">{description}</span>
      </span>
    </label>
  );

  return (
    <AdminDialog
      open={open}
      onClose={close}
      title={`Confirmar pedido ${folio}`}
      description="Confirma cuando ya acordaste el pedido con el cliente por WhatsApp."
      busy={pending}
    >
      <DialogBody>
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium">¿Cómo se entrega?</legend>
          {choice("delivery", Truck, "Entrega a domicilio", "Puedes registrar el envío acordado.")}
          {choice("pickup", Store, "Recoger en sucursal", "Sin costo de envío.")}
        </fieldset>

        {delivery === "delivery" && (
          <Field
            id={shippingId}
            label="Costo de envío"
            hint="Déjalo vacío si aún no lo acuerdas: se mostrará «Por confirmar»."
            error={shippingError ?? undefined}
          >
            <input
              id={shippingId}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              maxLength={12}
              value={shipping}
              onChange={(event) => {
                setShipping(event.target.value);
                setShippingError(null);
              }}
              aria-invalid={shippingError ? true : undefined}
              aria-describedby={fieldDescribedBy(shippingId, { hint: true, error: shippingError ?? undefined })}
              className={cn(controlClassName, "h-11")}
            />
          </Field>
        )}

        {error && (
          <p role="alert" className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive-strong">
            {error}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={close} disabled={pending} data-autofocus>
          Volver
        </Button>
        <Button onClick={submit} disabled={pending} aria-busy={pending}>
          {pending ? (
            <>
              <LoaderCircle className="animate-spin" aria-hidden="true" />
              Confirmando…
            </>
          ) : (
            "Confirmar pedido"
          )}
        </Button>
      </DialogFooter>
    </AdminDialog>
  );
}
