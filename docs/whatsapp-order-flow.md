# Pedido por WhatsApp (Fase 11)

El cliente ya no llena un checkout. Desde el carrito pulsa **«Realizar pedido por
WhatsApp»**: el servidor registra el pedido (folio, partidas e importes validados en la
base) **sin datos personales** y el navegador abre WhatsApp con el resumen listo para
enviar. Entrega, ubicación, envío y pago se acuerdan en el chat; Alexander confirma el
pedido después desde el panel.

> **Registrar un pedido NO equivale a que el mensaje de WhatsApp se envió.** Un enlace
> `wa.me` no permite saber si el cliente pulsó «Enviar» ni si la tienda lo recibió. Por eso
> el pedido nace como **«Pendiente de contacto»** y ninguna pantalla afirma que el mensaje
> fue enviado o recibido.

```
Carrito ──clic──▶ POST /api/pedidos { clientRequestId, branchId, items[{productId, quantity}], expectedSubtotalCents }
                     │ Zod (solo esas claves) → supabase.rpc (anon)
                     ▼
          public.create_whatsapp_order  SECURITY DEFINER, una transacción
            ├─ idempotencia (client_request_id) → mismo folio
            ├─ carrito, sucursal, productos visibles y disponibles
            ├─ sucursal con WhatsApp válido (si no: WHATSAPP_UNAVAILABLE, sin pedido)
            ├─ orders (source='whatsapp', datos personales y modalidad NULL, folio)
            ├─ order_items con private.line_price (normal · promoción · mayoreo)
            ├─ PRICE_CHANGED si el subtotal difiere (revierte todo)
            ├─ historial NULL → new
            └─ trigger: evento de push + Broadcast privado admin:orders
          ◀── comprobante (folio, partidas, importes, WhatsApp de la sucursal)
Navegador: guarda comprobante → vacía carrito → URL = /pedido/<folio> → abre wa.me (misma pestaña)
after(): push «Nueva solicitud de pedido» (como máximo una vez por pedido)
```

## Recorrido del cliente

1. **Carrito** (sin cambios: imágenes, cantidades, eliminar, vaciar, ofertas, mayoreo,
   subtotales, agotados). Resumen: Subtotal, Envío «Por confirmar», el texto «Coordina la
   entrega de tu pedido y el pago directamente con nosotros por WhatsApp.», el botón verde
   **«Realizar pedido por WhatsApp»** (ancho completo, icono de mensaje, texto blanco) y
   debajo «Se abrirá WhatsApp con tu pedido listo para enviar.».
2. Al pulsar: «Registrando tu pedido…» (botón deshabilitado, `aria-busy`).
3. **Éxito**: comprobante guardado → carrito vacío → la pestaña pasa a mostrar «Tu pedido
   está registrado» (folio, «Abrir WhatsApp», detalle) y navega a WhatsApp.
4. **Vuelta desde WhatsApp** (Atrás, reabrir la app o la PWA): `/pedido/<folio>` con el
   mismo comprobante y el botón «Abrir WhatsApp». No es un paso obligatorio: solo se ve si
   el cliente regresa o si WhatsApp no se abrió.

`/checkout` ya no existe: redirige a `/carrito` (307, `next.config.ts`). No hay dos flujos
públicos de compra.

## Estados del botón

| Estado | Qué ve el cliente | Carrito | WhatsApp |
| --- | --- | --- | --- |
| Disponible | «Realizar pedido por WhatsApp» | — | — |
| Registrando | «Registrando tu pedido…», deshabilitado | intacto | no |
| Error de red / respuesta ilegible | «No pudimos confirmar si tu pedido se registró… no se duplicará» + «Intentar de nuevo» (mismo id) | intacto | no |
| `INTERNAL_ERROR` | «No pudimos registrar tu pedido…» | intacto | no |
| `PRICE_CHANGED` | «Los precios cambiaron. El nuevo subtotal es $X. Revisa tu pedido y pulsa de nuevo» (se revalida el carrito; intento nuevo) | intacto | no |
| Agotado / no disponible | Lista de productos + «Quítalos de tu carrito» | intacto (no se borra en silencio) | no |
| `WHATSAPP_UNAVAILABLE` / `BRANCH_UNAVAILABLE` | Aviso; botón deshabilitado | intacto | no |
| Carrito con agotados/no disponibles | Aviso; botón deshabilitado | intacto | no |
| Registrado | «Tu pedido está registrado» + «Abrir WhatsApp» | vacío | sí (una vez) |
| Apertura bloqueada / sin app | La misma pantalla registrada: «Si WhatsApp no se abrió, pulsa el botón.» | vacío | con el botón |

Si falla la creación, **nunca** se abre WhatsApp ni se muestra un folio.

## Apertura de WhatsApp (móvil y PWA)

`launchWhatsApp()` (`src/lib/orders/submit.ts`): `history.replaceState` a
`/pedido/<folio>` y luego `location.assign(wa.me…)` en la **misma pestaña**.

- `window.open` después de un `await` pierde la activación del usuario: Safari iOS (y a
  veces Chrome) lo bloquea como emergente, devuelve `null` o deja una pestaña vacía. Una
  navegación de la propia pestaña no es una ventana emergente: no se bloquea y nunca abre
  dos ventanas. La E2E verifica que `window.open` no se usa.
- **Android (Chrome y PWA instalada)**: `wa.me` se entrega a la app de WhatsApp; desde la
  PWA (fuera de su scope) Chrome abre la app o una pestaña personalizada.
- **iPhone (Safari y PWA)**: abre la app (enlace universal) o la página de `wa.me` con
  «Continuar al chat». Desde la PWA instalada iOS abre una vista de Safari.
- **Desktop**: abre WhatsApp Web en la pestaña; Atrás regresa al comprobante.
- Si nada de lo anterior ocurre, la pantalla registrada ya está visible con «Abrir
  WhatsApp» (un `<a href>`: gesto explícito del usuario, siempre permitido).
- Sin cambios en manifiestos, iconos ni Service Worker (el SW no tiene `fetch`).
- **Pendiente**: prueba física en Android/iPhone (Chromium no reproduce los enlaces
  universales ni la PWA de iOS).

## Idempotencia

`clientRequestId` por **intento**: huella = sucursal + productos + cantidades, guardado en
`localStorage` (`abarrotes-alex:order-attempt`). **No vence por tiempo**: vive hasta que
se conoce el resultado. Se distinguen tres situaciones:

| Situación | Qué pasa | Id |
| --- | --- | --- |
| **Reintentar un resultado desconocido** (doble clic, red caída, error 5xx, recarga, volver tarde desde WhatsApp sin haber visto el registro) | Mismo id → la base devuelve el pedido existente (`replayed`) sin otro folio, push ni Broadcast. Aunque pasen horas o días | mismo |
| **Recuperar un pedido existente** | Si el reintento devuelve un pedido creado hace **< 30 min** (antigüedad calculada por el **servidor**, `replayedAgeSeconds`), se trata como el mismo intento: comprobante, carrito vacío, WhatsApp. Si es **más antiguo**, no se abre WhatsApp solo ni se vacía el carrito: «Ya habías registrado un pedido con estos productos: ALEX-… (fecha)» con **«Enviar ese pedido por WhatsApp»** (recupera ese folio; si fue cancelado no se ofrece) o **«Hacer un pedido nuevo»** | mismo |
| **Iniciar voluntariamente un pedido nuevo** con los mismos productos | Tras un registro exitoso (o recuperado) el intento se cierra y el carrito se vacía: volver a agregar los productos genera un id nuevo. «Hacer un pedido nuevo» también cierra el intento de forma explícita | nuevo |

- También se usa un id nuevo si cambia la huella (producto, cantidad o sucursal) y después
  de `PRICE_CHANGED` (el cliente confirma otro monto).
- Candado en el componente (un envío a la vez) + garantía final en la base (índice único).
- **Reabrir WhatsApp nunca llama a `create_whatsapp_order`**: usa el comprobante guardado
  (también «Enviar ese pedido por WhatsApp»).
- Limitación: si la respuesta se pierde y el cliente **cambia el carrito** antes de
  reintentar, el pedido anterior queda registrado («Pendiente de contacto») y el nuevo
  carrito es otro pedido; Alexander cancela el que nunca llegue por WhatsApp.

## Comprobante y recuperación

- `localStorage` `abarrotes-alex:order-receipts`: máximo **5** comprobantes, **7 días**.
  Contiene folio, partidas e importes (snapshot de la base) y el número de WhatsApp de la
  sucursal; **ningún dato personal** (el pedido no los tiene). `localStorage` (no
  `sessionStorage`) porque iOS/Android suelen cerrar la pestaña mientras el cliente está en
  WhatsApp.
- `/pedido/[folio]` **no consulta la base** (`orders` sigue sin lectura pública): el
  detalle solo aparece en el navegador que hizo el pedido. Cualquier otro folio (adivinado,
  otro dispositivo) muestra la misma pantalla genérica sin detalle: sin enumeración.
- Los comprobantes del checkout anterior (`sessionStorage`) se siguen mostrando.

## Vaciado del carrito

Orden en el éxito: guardar comprobante → cerrar el intento → mostrar la pantalla
registrada → **vaciar el carrito** → abrir WhatsApp. Ante cualquier error el carrito y las
cantidades no se tocan. Si WhatsApp no se abre después de registrar, el pedido no se
duplica: el folio y el botón siguen disponibles.

## Mensaje

`buildOrderWhatsAppMessage(receipt)` (`src/lib/orders/whatsapp.ts`), solo con importes del
comprobante devuelto por la base (nunca precios actuales del catálogo):

```
¡Hola! Quiero realizar el siguiente pedido: ALEX-000001.

*MI PEDIDO*

1 × Leche Lala deslactosada 1 L — $25.00

*Subtotal:* $25.00
Envío: Por confirmar
*Total parcial:* $25.00
```

Sin UUIDs, ids, estados ni datos personales. `buildWhatsAppUrl` →
`https://wa.me/<dígitos>?text=<encodeURIComponent>` (acentos, ñ, ×, —, `*`, `&`, `#`,
saltos de línea y emojis probados). El número es `branches.whatsapp_number` (base), nunca
está escrito en el código.

## Modelo de datos (migración `20261211000100_whatsapp_order_flow.sql`)

| Cambio | Detalle |
| --- | --- |
| `public.order_source` | `checkout` · `whatsapp` |
| `orders.source` | `NOT NULL DEFAULT 'checkout'`: los pedidos existentes quedan como `checkout` sin reescribir la tabla |
| `customer_name`, `customer_phone`, `delivery_type`, `payment_method` | Admiten NULL. Desconocido = NULL; nunca «Cliente WhatsApp», «0000000000» ni modalidad por defecto |
| `orders_checkout_requires_customer` | `source='checkout'` exige nombre, teléfono, modalidad y pago (garantías anteriores intactas) |
| `orders_delivery_address` | Domicilio exige dirección solo en `checkout` (en WhatsApp la dirección se acuerda en el chat) |
| `orders_delivery_type_after_new` | Sin modalidad solo se puede estar en `new` o `cancelled` |
| `create_whatsapp_order(id, sucursal, items, subtotal_esperado)` | Pública (anon/authenticated). Subtotal esperado **obligatorio** |
| `private.validate_order_cart` | Mismas reglas de carrito/sucursal/productos que `create_order` |
| `confirm_order(pedido, modalidad, envío?)` | Solo admin (ver abajo) |
| `order_receipt`, `claim_order_push` | + clave `source` |
| `admin_dashboard` | + `confirmed_*` y `awaiting_contact` (claves anteriores intactas) |

La UI muestra «Por confirmar» (cliente), «Por acordar» (entrega) y «Por confirmar» (envío);
esos textos **no** se guardan.

## Estado inicial y máquina de estados

Se reutiliza `new`. En pedidos `whatsapp` se muestra **«Pendiente de contacto»**
(`orderStatusLabel`). No se creó un estado nuevo: `new` ya significa «registrado, sin
aceptar», y otro valor de enum obligaría a cambiar dashboard, filtros, push y la máquina de
estados sin ganar información.

```
whatsapp: new («Pendiente de contacto») ──confirm_order──▶ confirmed → preparing → ready
             ├─ domicilio: → on_the_way → delivered
             └─ recoger:   → ready_for_pickup → delivered
          cancelled desde cualquier estado no final (también «Pendiente de contacto»)
```

- `private.order_status_transition_allowed(NULL, …)`: con modalidad desconocida solo se
  permite cancelar. El trigger valida con la modalidad **resultante** de la fila.
- `update_order_status` rechaza avanzar un pedido sin modalidad (`ORD03`); se confirma con
  `confirm_order`.
- La modalidad, una vez definida, no cambia (`ORD04`, trigger; también para un `UPDATE`
  directo).
- Concurrencia, historial (`log_status_change`) y estado esperado se conservan.

## Confirmación administrativa

Detalle del pedido → **«Confirmar pedido»** abre un diálogo corto: «¿Cómo se entrega?»
(Entrega a domicilio / Recoger en sucursal, **sin preselección**) y, solo para domicilio,
«Costo de envío (opcional)». Sin nombre, teléfono ni dirección.

`public.confirm_order(p_order_id, p_delivery_type, p_shipping_cost text)`:

- `SECURITY DEFINER` acotada: exige `private.is_admin()`, solo pedidos `whatsapp` en `new`
  sin modalidad, bloquea la fila (`FOR UPDATE`). El admin **no** recibe privilegios de
  `UPDATE` sobre importes ni modalidad (un `UPDATE` directo sigue fallando con `42501`).
- En **una transacción**: modalidad + envío + `total = subtotal + envío` (calculado en la
  base) + `status = confirmed`. El historial registra al admin.
- Envío: texto `^[0-9]{1,5}(\.[0-9]{1,2})?$` (0 a 99 999.99, sin negativos) → `numeric(10,2)`.
  Domicilio sin costo → `NULL` («Por confirmar», **no** gratis). Recoger → `0` (un costo
  distinto de 0 se rechaza, `ORD05`).
- Errores: `ORD01` (ya confirmado/cancelado por otro admin), `ORD04` (pedido del checkout
  o modalidad ya definida), `ORD05` (envío inválido), `P0002`, `42501`.
- Las partidas (precios históricos) nunca se modifican.

### Envío después de confirmar (`set_order_shipping`)

Si Alexander confirma antes de acordar el costo, en el detalle aparece junto al envío una
acción discreta **«Registrar envío»** (o **«Editar envío»** si ya hay uno): un diálogo con un
solo campo, precargado; vacío = volver a «Por confirmar».

`public.set_order_shipping(p_order_id, p_expected_shipping, p_shipping_cost)`:

- Solo admin (`SECURITY DEFINER` acotada; sin privilegios de `UPDATE` sobre importes).
- Solo pedidos **a domicilio** (`ORD06` en recoger —envío siempre 0— o sin modalidad) y
  **no finalizados** (`ORD07` si está entregado o cancelado). Aplica también a pedidos a
  domicilio del checkout anterior.
- **Concurrencia**: se envía el envío que el admin VIO; si otro admin lo cambió entretanto
  → `ORD01` y la pantalla se actualiza (bloqueo `FOR UPDATE`).
- Importe validado en servidor (`normalizePrice`) y en la base
  (`private.parse_shipping_cost`: 0–99 999.99, máx. 2 decimales, sin signo; `ORD05`).
- `total = subtotal + envío` se recalcula en la base; las partidas no se tocan. Mismo valor
  → sin cambios ni bitácora.
- **Auditable**: `public.order_shipping_history` (anterior, nuevo, quién, cuándo); también
  la escribe `confirm_order` cuando registra un envío a domicilio. RLS: solo admins leen;
  nadie escribe directo. El historial del detalle muestra «Envío registrado: $X», «Envío
  corregido: $X → $Y» o «Envío marcado por confirmar» junto a los cambios de estado.

## Panel

- **Listado** `/admin/pedidos`: Cliente «Por confirmar», Entrega «Por acordar», estado
  «Pendiente de contacto» (badge ámbar). Filtro de entrega «Por acordar»
  (`entrega=por-acordar`). Búsqueda por folio intacta. Pedidos históricos sin cambios.
- **Detalle**: folio, estado, «Entrega por acordar» y «Pedido por WhatsApp»; en lugar de
  secciones Cliente/Pago vacías, un aviso: **«Los datos de entrega y pago se coordinan por
  WhatsApp.»**. Sin enlaces `tel:` ni «Escribir al cliente» (no hay teléfono). Productos con
  precios históricos y badges Mayoreo/Oferta, subtotal, envío («Por confirmar» o el importe,
  con «Registrar/Editar envío» a domicilio) e historial de estados y envío.
- **Dashboard**: ver [admin.md](admin.md) (solicitudes ≠ ventas).

## Notificaciones y Realtime

- Push: **«Nueva solicitud de pedido»** · «ALEX-000001 · $25.00 · Entrega por acordar».
  Nunca «Entrega a domicilio» ni «Recoger en sucursal» sin modalidad. VAPID, suscripciones,
  bandeja (`order_push_events`), reclamo único, limpieza 404/410, clic y ausencia de PII sin
  cambios. Un fallo de push nunca afecta el registro (`after()`).
- Realtime: mismo Broadcast privado `admin:orders` `{ order_id, folio }` (trigger), un
  evento por pedido; el aviso en el panel dice «Nueva solicitud de pedido ALEX-…»
  (dashboard y listado se refrescan, sonido según preferencia).

## Seguridad y riesgo de spam

Se mantiene: JSON ≤ 32 KB mientras dure la compatibilidad con el checkout anterior (16 KB
al retirarla), Zod (claves desconocidas descartadas), 1–100 partidas, cantidad
entera 1–99, sin repetidos, sucursal activa, productos visibles y disponibles, precios
calculados en la base, idempotencia, RLS (`orders` sin lectura ni escritura pública),
`confirm_order` solo admin.

**Riesgo residual (aceptado, a decidir en una fase futura):** sin nombre ni teléfono
obligatorios, generar solicitudes falsas es más barato: basta un carrito válido. Cada
solicitud consume un folio, envía un push y aparece en el panel como «Pendiente de
contacto». No permite alterar precios, leer pedidos ni datos de otros clientes. Mitigación
actual: cancelar desde el panel (las solicitudes falsas nunca llegan por WhatsApp, así que
se distinguen fácil). La RPC `create_whatsapp_order` es pública (como `create_order`), por
lo que un rate limit solo en `/api/pedidos` se podría saltar. Opciones pendientes de
autorización: RPC solo servidor + Vercel WAF, Turnstile, interruptor de emergencia
([security.md](security.md) §3–§5).

## Compatibilidad y despliegue

1. **Aplicar la migración antes de desplegar la app.** Es compatible con la versión
   desplegada: `create_order`, `update_order_status`, `admin_dashboard` y
   `claim_order_push` conservan firma y respuesta (solo se agregan claves); el checkout
   anterior sigue creando pedidos `checkout` válidos durante la ventana de despliegue.
2. Desplegar la app. La app nueva necesita `create_whatsapp_order`, `confirm_order` y
   `orders.source` (sin la migración: `PGRST202`/`42703`).
3. **Compatibilidad temporal con pestañas de la versión anterior.** `POST /api/pedidos`
   distingue los dos formatos de forma EXPLÍCITA: si el cuerpo trae `customer`, `delivery`
   o `payment` es el checkout anterior y se valida y registra como antes
   (`src/lib/orders/legacy-checkout.ts` → `create_order`, `source = 'checkout'`, con
   nombre, teléfono, entrega, pago y notas; errores `INVALID_CHECKOUT_DATA` con sus campos).
   Nunca se interpreta como pedido de WhatsApp ni se descartan sus datos. El formato nuevo
   (`expectedSubtotalCents` obligatorio, sin esas claves) va a `create_whatsapp_order`.
   Su comprobante (`source = 'checkout'`) muestra «La tienda ya tiene los datos de entrega
   que capturaste» y «Contactar por WhatsApp» con un mensaje de consulta.
   **Retirar** esta compatibilidad (módulo, código `INVALID_CHECKOUT_DATA`, y volver el
   límite a 16 KB) cuando ya no queden pestañas viejas, p. ej. una semana después del deploy
   (**desplegado el 2026-12-11; revisión pendiente hacia el 2026-12-18**).
4. Rollback de la app (sin revertir la migración): la app anterior mostraría vacíos los
   nombres de pedidos de WhatsApp y no podría avanzarlos (`ORD03`); solo cancelarlos.
5. Recomendado después: revocar `create_order` a `anon` en una migración posterior (ya no lo
   usa la app) para reducir la superficie pública.

## Pruebas

- `npm test`: `whatsapp.test.ts` (formato exacto, codificación, número de la base),
  `order-flow.test.ts` (intento sin vencimiento, reintento vs. recuperación vs. pedido
  nuevo, compatibilidad con el checkout anterior, comprobantes, contrato del request, `submitOrder`,
  `launchWhatsApp`), `notifications.test.ts` (push sin modalidad, etiquetas).
- `npm run test:db`: `whatsapp-orders.test.mjs` (33 casos; incluye `set_order_shipping`:
  registrar, corregir, por confirmar, sin cambios, concurrencia, recoger/sin modalidad/
  entregado/cancelado, importes inválidos, permisos, bitácora, pedidos del checkout; históricos intactos tras migrar,
  sin PII, normal/promoción/mayoreo, `PRICE_CHANGED` con rollback, agotado, no disponible,
  vacío, inválido, sin WhatsApp, idempotencia, RLS, constraints, `confirm_order`, envío,
  transiciones, modalidad fija, dashboard, push, Realtime).
- `npm run test:e2e:whatsapp` (modo `fixture`, `/api/pedidos` y `wa.me` interceptados, 0
  pedidos): CTA, estados de error, doble clic, PRICE_CHANGED, pedido existente
  (recuperar o «Hacer un pedido nuevo» con id nuevo), editor de envío sin guardar, apertura única sin
  `window.open`, mensaje, vuelta desde WhatsApp, reapertura sin crear otro pedido,
  privacidad, 320–1440 y panel (diálogo de confirmación sin guardar).
