"use client";

import { LoaderCircle, Pencil } from "lucide-react";
import { useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { controlClassName, Field, fieldDescribedBy } from "@/components/ui/field";
import { setOrderShipping } from "@/lib/admin/order-actions";
import { cn } from "@/lib/utils";

import { AdminDialog, DialogBody, DialogFooter } from "./admin-dialog";
import { useToast } from "./toast";

const toInput = (cents: number) => (cents / 100).toFixed(2);

// «Registrar envío» / «Editar envío» (Fase 11): un solo campo. La base valida el importe,
// recalcula el total, rechaza si el envío cambió mientras se revisaba (se envía el que
// se VIO) y deja la bitácora. Solo se muestra en pedidos a domicilio no finalizados.
export function OrderShippingEditor({ orderId, folio, shippingCents }: {
  orderId: string;
  folio: string;
  /** Envío actual; null = «por confirmar». */
  shippingCents: number | null;
}) {
  const toast = useToast();
  const uid = useId();
  const inputId = `envio-${uid}`;
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const registered = shippingCents !== null;

  function openDialog() {
    setValue(registered ? toInput(shippingCents) : "");
    setFieldError(null);
    setError(null);
    setOpen(true);
  }

  function save() {
    setFieldError(null);
    setError(null);
    startTransition(async () => {
      try {
        const result = await setOrderShipping(orderId, shippingCents, value);
        startTransition(() => {
          if (result.ok) {
            setOpen(false);
            toast(result.message);
          } else if (result.field === "shipping") {
            setFieldError(result.message);
          } else if (result.stale) {
            setOpen(false);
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

  return (
    <>
      <Button variant="ghost" className="h-10 px-2 text-primary hover:text-primary-dark" onClick={openDialog}>
        <Pencil aria-hidden="true" />
        {registered ? "Editar envío" : "Registrar envío"}
        <span className="sr-only"> del pedido {folio}</span>
      </Button>

      <AdminDialog
        open={open}
        onClose={() => !pending && setOpen(false)}
        title={registered ? "Editar envío" : "Registrar envío"}
        description={`Costo de envío acordado con el cliente para ${folio}. El total se recalcula solo.`}
        busy={pending}
      >
        <DialogBody>
          <Field
            id={inputId}
            label="Costo de envío"
            hint="Déjalo vacío para marcarlo como «Por confirmar»."
            error={fieldError ?? undefined}
          >
            <input
              id={inputId}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              maxLength={12}
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                setFieldError(null);
              }}
              aria-invalid={fieldError ? true : undefined}
              aria-describedby={fieldDescribedBy(inputId, { hint: true, error: fieldError ?? undefined })}
              className={cn(controlClassName, "h-11")}
            />
          </Field>
          {error && (
            <p role="alert" className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive-strong">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending} data-autofocus>
            Cancelar
          </Button>
          <Button onClick={save} disabled={pending} aria-busy={pending}>
            {pending ? (
              <>
                <LoaderCircle className="animate-spin" aria-hidden="true" />
                Guardando…
              </>
            ) : (
              "Guardar envío"
            )}
          </Button>
        </DialogFooter>
      </AdminDialog>
    </>
  );
}
