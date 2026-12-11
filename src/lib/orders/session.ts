import type { OrderReceipt } from "./schema";

// Estado del pedido de WhatsApp en el navegador (docs/whatsapp-order-flow.md):
//
//   1. Intento de pedido (clientRequestId) — idempotencia ante doble clic, red caída,
//      recarga o volver desde WhatsApp. Mismo carrito → mismo id, SIN vencimiento: el id
//      vive hasta que se conoce el resultado (registro exitoso o PRICE_CHANGED lo
//      cierran). Así un pedido cuyo resultado fue desconocido nunca se duplica por
//      volver tarde; el servidor lo devuelve (replayed). Un pedido nuevo voluntario con
//      los mismos productos usa un id nuevo porque el éxito anterior cerró el intento
//      (y el carrito se vació). Ver classifyRegistration en submit.ts.
//   2. Comprobantes — para /pedido/[folio] y para volver a abrir WhatsApp SIN llamar
//      otra vez a la base. No contienen datos personales (el pedido no los tiene): solo
//      folio, partidas e importes, como el carrito. Por eso viven en localStorage: así
//      sobreviven a que el sistema cierre la pestaña mientras el cliente está en
//      WhatsApp (iOS/Android lo hacen con frecuencia). Máximo 5, durante 7 días.
//
// Las funciones puras (parse*/next*) se prueban sin navegador; las demás envuelven
// localStorage con try/catch (modo privado, almacenamiento bloqueado).

const ATTEMPT_KEY = "abarrotes-alex:order-attempt";
const RECEIPTS_KEY = "abarrotes-alex:order-receipts";
/** Comprobantes del checkout anterior (sessionStorage, Fase 6B–10). Solo lectura. */
const LEGACY_CONFIRMATIONS_KEY = "abarrotes-alex:order-confirmations";

export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECEIPTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLIO = /^ALEX-\d{6,}$/;

function storage(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function readRaw(kind: "local" | "session", key: string) {
  try {
    return storage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeRaw(kind: "local" | "session", key: string, value: string | null) {
  try {
    const target = storage(kind);
    if (!target) return false;
    if (value === null) target.removeItem(key);
    else target.setItem(key, value);
    return true;
  } catch {
    // Sin almacenamiento: el flujo sigue; la idempotencia del servidor es la garantía.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Intento de pedido (clientRequestId)
// ---------------------------------------------------------------------------

/** Huella del contenido que define un intento: sucursal + productos + cantidades. */
export function cartFingerprint(branchId: string, items: { productId: string; quantity: number }[]) {
  const lines = items.map((item) => `${item.productId}:${item.quantity}`).sort();
  return `${branchId}|${lines.join(",")}`;
}

type StoredAttempt = { id: string; fingerprint: string; createdAt: number };

/**
 * Puro: devuelve el intento a usar. Misma huella → mismo id, sin importar cuánto tiempo
 * pasó (el servidor devuelve el pedido existente si ya se creó). Huella distinta o valor
 * corrupto → id nuevo.
 */
export function nextAttempt(raw: string | null, fingerprint: string, now: number, newId: () => string): StoredAttempt {
  try {
    const stored = raw ? (JSON.parse(raw) as Partial<StoredAttempt>) : null;
    if (
      stored &&
      stored.fingerprint === fingerprint &&
      typeof stored.id === "string" &&
      UUID.test(stored.id) &&
      typeof stored.createdAt === "number"
    ) {
      return stored as StoredAttempt;
    }
  } catch {
    // Valor corrupto: intento nuevo.
  }
  return { id: newId(), fingerprint, createdAt: now };
}

export function getOrderAttemptId(fingerprint: string): string {
  const attempt = nextAttempt(readRaw("local", ATTEMPT_KEY), fingerprint, Date.now(), () => crypto.randomUUID());
  writeRaw("local", ATTEMPT_KEY, JSON.stringify(attempt));
  return attempt.id;
}

/**
 * Cierra el intento: tras un pedido registrado (o recuperado), tras PRICE_CHANGED, o
 * cuando el cliente elige explícitamente «Hacer un pedido nuevo».
 */
export function resetOrderAttempt() {
  writeRaw("local", ATTEMPT_KEY, null);
}

// ---------------------------------------------------------------------------
// Comprobantes
// ---------------------------------------------------------------------------

export type StoredReceipt = { receipt: OrderReceipt; savedAt: number };

function isReceipt(value: unknown, folio?: string): value is OrderReceipt {
  const receipt = value as OrderReceipt | null;
  return Boolean(
    receipt &&
      typeof receipt.folio === "string" &&
      FOLIO.test(receipt.folio) &&
      (folio === undefined || receipt.folio === folio) &&
      Array.isArray(receipt.items) &&
      typeof receipt.subtotalCents === "number" &&
      typeof receipt.totalCents === "number" &&
      receipt.branch &&
      typeof receipt.branch.name === "string",
  );
}

function parseMap(raw: string | null): Record<string, StoredReceipt> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Puro: agrega un comprobante, descarta vencidos y conserva los más recientes. */
export function withReceipt(raw: string | null, receipt: OrderReceipt, now: number): string {
  const all = parseMap(raw);
  all[receipt.folio] = { receipt, savedAt: now };
  const recent = Object.entries(all)
    .filter(([, entry]) => isReceipt(entry?.receipt) && now - entry.savedAt < RECEIPT_TTL_MS)
    .sort(([, a], [, b]) => b.savedAt - a.savedAt)
    .slice(0, MAX_RECEIPTS);
  return JSON.stringify(Object.fromEntries(recent));
}

/** Puro: comprobante vigente de ese folio, o null. */
export function parseStoredReceipt(raw: string | null, folio: string, now: number): OrderReceipt | null {
  const entry = parseMap(raw)[folio];
  if (!entry || !isReceipt(entry.receipt, folio) || typeof entry.savedAt !== "number") return null;
  if (now - entry.savedAt >= RECEIPT_TTL_MS) return null;
  return entry.receipt;
}

/** Puro: comprobante del checkout anterior (sessionStorage) para mostrar su detalle. */
export function parseLegacyConfirmation(raw: string | null, folio: string): OrderReceipt | null {
  const entry = parseMap(raw)[folio] as { receipt?: unknown } | undefined;
  if (!entry || !isReceipt(entry.receipt, folio)) return null;
  return { ...entry.receipt, source: "checkout" };
}

/** Guarda el comprobante. false si el navegador no permite almacenarlo. */
export function saveOrderReceipt(receipt: OrderReceipt): boolean {
  return writeRaw("local", RECEIPTS_KEY, withReceipt(readRaw("local", RECEIPTS_KEY), receipt, Date.now()));
}

/** Texto crudo estable (para useSyncExternalStore). */
export function readReceiptsRaw(): string {
  return `${readRaw("local", RECEIPTS_KEY) ?? ""}\u0000${readRaw("session", LEGACY_CONFIRMATIONS_KEY) ?? ""}`;
}

export function findOrderReceipt(raw: string, folio: string, now: number): OrderReceipt | null {
  const [local, legacy] = raw.split("\u0000");
  return parseStoredReceipt(local || null, folio, now) ?? parseLegacyConfirmation(legacy || null, folio);
}

export function subscribeReceipts(onChange: () => void) {
  const handler = (event: StorageEvent) => {
    if (event.key === null || event.key === RECEIPTS_KEY) onChange();
  };
  window.addEventListener("storage", handler);
  return () => window.removeEventListener("storage", handler);
}
