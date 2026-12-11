import type { OrderError, OrderReceipt, OrderRequest } from "./schema";

// Envío del pedido de WhatsApp desde el navegador (docs/whatsapp-order-flow.md).
// Separado del componente para probar cada desenlace sin navegador.

export type SubmitOutcome =
  | { kind: "registered"; order: OrderReceipt }
  /** No sabemos si el servidor lo recibió: reintentar con el MISMO clientRequestId. */
  | { kind: "network" }
  | { kind: "error"; error: OrderError };

export async function submitOrder(
  body: OrderRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SubmitOutcome> {
  let response: Response;
  let json: { order?: OrderReceipt; error?: OrderError } | null;
  try {
    response = await fetchImpl("/api/pedidos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    json = await response.json().catch(() => null);
  } catch {
    return { kind: "network" };
  }
  if (response.ok && json?.order && typeof json.order.folio === "string") {
    return { kind: "registered", order: json.order };
  }
  // Sin un error legible (proxy, 502, HTML): igual que una caída de red.
  if (!json?.error || typeof json.error.code !== "string") return { kind: "network" };
  return { kind: "error", error: json.error };
}

/** Un reintento devuelve el pedido creado hace poco: es el mismo intento (red caída, doble clic). */
export const RECENT_REPLAY_MS = 30 * 60 * 1000;

/**
 * Qué significa una respuesta exitosa (docs/whatsapp-order-flow.md, «Idempotencia»):
 *   - "registered": pedido nuevo, o reintento de un resultado desconocido reciente
 *     (replayed y creado hace < 30 min) → seguir: comprobante, carrito vacío, WhatsApp.
 *   - "existing": el servidor devolvió un pedido creado hace tiempo con este mismo
 *     intento (la respuesta original se perdió y el cliente volvió más tarde). No se
 *     duplica ni se abre WhatsApp solo: el cliente elige entre recuperar ese pedido o
 *     iniciar uno nuevo con los mismos productos (intento nuevo, decisión explícita).
 */
export function classifyRegistration(order: OrderReceipt, now: number): "registered" | "existing" {
  if (!order.replayed) return "registered";
  // Preferir la antigüedad calculada por el servidor (el reloj del teléfono puede estar mal).
  if (typeof order.replayedAgeSeconds === "number") {
    return order.replayedAgeSeconds * 1000 < RECENT_REPLAY_MS ? "registered" : "existing";
  }
  const created = Date.parse(order.createdAt);
  if (!Number.isFinite(created)) return "existing";
  return now - created < RECENT_REPLAY_MS ? "registered" : "existing";
}

/**
 * Apertura de WhatsApp tras registrar el pedido. Estrategia: navegar la MISMA pestaña
 * al enlace wa.me (location.assign), no window.open:
 *   - window.open después de un await pierde la activación del usuario y Safari iOS (y a
 *     veces Chrome) lo bloquea como ventana emergente, devolviendo null o nada;
 *   - una navegación de la propia pestaña no es una ventana emergente: no se bloquea, no
 *     deja pestañas vacías y nunca abre dos ventanas;
 *   - Android (Chrome y PWA) entrega wa.me a la app de WhatsApp; iOS abre la app o la
 *     página de wa.me con «Continuar al chat»; en desktop abre WhatsApp Web.
 * Antes de navegar, la URL de la pestaña se reemplaza por /pedido/<folio>: al volver
 * desde WhatsApp (Atrás o al reabrir la app) el cliente ve su comprobante con el botón
 * «Abrir WhatsApp», que reutiliza el mismo enlace y nunca crea otro pedido.
 */
export function launchWhatsApp(
  url: string,
  folio: string,
  win: Pick<Window, "location" | "history"> = window,
) {
  try {
    win.history.replaceState(null, "", `/pedido/${encodeURIComponent(folio)}`);
  } catch {
    // Sin History API: la pantalla registrada ya está en pantalla con el botón.
  }
  win.location.assign(url);
}
