# Pruebas

| Comando | Qué prueba | Requiere |
| --- | --- | --- |
| `npm test` | Unitarias (`src/**/*.test.ts`, `node --test`) | — |
| `npm run test:db` | Integración con PostgreSQL embebido (PGlite): migraciones + seed + RLS, máquina de estados de pedidos, promociones, Storage | — |
| `npm run test:security` | Seguridad **sin credenciales**: headers, endpoints públicos con entradas abusivas (nunca un pedido válido), panel sin sesión, RPC y Storage con la llave pública | App corriendo, `.env.local` (solo variables públicas) |
| `npm run test:e2e` | Regresión en navegador: auth, módulos del panel, tienda, búsqueda en el grid y carrito | App corriendo, Chrome, `.env.local` |
| `npm run test:e2e:store` | Tienda como cliente (móvil y desktop): inicio, catálogo, búsqueda en el grid (en vivo, URL, atrás/adelante, desde el inicio), `?page=`, carrito (cantidades, multitab, storage corrupto, API caída), checkout hasta el envío y confirmación. **`/api/pedidos` se intercepta en el navegador y se simula**: nunca llega al servidor (no crea pedidos ni consume folios) | App corriendo, Chrome |
| `npm run test:e2e:admin` | Panel con sesión real, **solo lectura**: dashboard, teclado (skip link, menú móvil, diálogos con trampa de foco y Escape), formularios enviados solo vacíos y cerrados sin guardar, estado del producto `__E2E__`, pedidos (ALEX-000003 terminal), responsive 320–1440 y zoom 200 % | App corriendo, Chrome, `.env.local` |
| `npm run test:e2e:funnel` | Recorrido de compra guiado a 390 px táctil (y 320/430/768/1440): hero, Agregar → barra "Ver mi pedido" (no tapa el footer, se oculta al escribir y bajo diálogos), carrito "Tu pedido", checkout por secciones (domicilio/recoger, numeración, errores con foco visible bajo el header) y confirmación con comprobante **sintético**. `/api/pedidos` se aborta (0 pedidos) | App corriendo, Chrome |
| `npm run test:e2e:pagination` | Paginación con varias páginas sobre el catálogo semilla: Siguiente/Anterior, `aria-current`, primera/última deshabilitadas, sin repetidos, atrás/adelante/refresh, reset a página 1 al buscar u ordenar, **orden por precio global** entre páginas, página inexistente, carrito y móvil. Solo lectura | Instancia local con `QA_CATALOG_PAGE_SIZE=4` (`QA_CATALOG_PAGE_SIZE=4 npx next start -p 3102`) |
| `npm run test:e2e:wholesale` | Precios por mayoreo sobre el catálogo **sintético** del modo `fixture`: tarjetas (oferta + mayoreo, rango acotado, agotado, por peso), stepper 1→2→3→2, anuncios `aria-live`, carrito 2→3→2→6→12 (subtotales al instante), `localStorage` sin precios, checkout (petición interceptada: solo ids y cantidades), confirmación con snapshot, 320–1440 y panel (editor de niveles, por peso, detalle del pedido) **sin guardar**. 0 datos creados | Instancia local con `fault-injection.mjs` en modo `fixture` (ver abajo) |
| `npm run test:e2e:whatsapp` | **Pedido por WhatsApp (Fase 11)** sobre el catálogo sintético del modo `fixture`: CTA verde, errores (red, 500, `PRICE_CHANGED`, agotado, sin WhatsApp) sin vaciar el carrito, mismo `clientRequestId` en reintentos y recargas, doble clic = 1 petición, apertura única de `wa.me` en la misma pestaña sin `window.open`, mensaje exacto y codificación, vuelta a `/pedido/<folio>`, reapertura sin crear otro pedido, privacidad, 320–1440 y panel (detalle «Pendiente de contacto» y diálogo de confirmación **sin guardar**). `/api/pedidos` y `wa.me` se interceptan: **0 pedidos, 0 mensajes** | Instancia local con `fault-injection.mjs` en modo `fixture` |
| `npm run test:e2e:notifications` | PWA y avisos de pedidos: manifest solo en el panel, Service Worker registrado sin pedir permiso, tarjeta de notificaciones y un push **sintético** entregado por Chrome (CDP) al SW (aviso en la app con el panel visible; notificación del sistema fuera). Sin pedidos ni pushes reales | App corriendo, Chrome, `.env.local` |
| `npm run test:e2e:dialogs` | `AdminDialog` en todos los módulos (Nueva/Editar/Duplicar y confirmación) a 320, 375, 390 y 430 (táctil) y 768/1440 (modal), **solo lectura**: hoja anclada al fondo, una sola zona de scroll, título y acciones visibles, sin foco en campos de texto al abrir en táctil, Esc y retorno del foco, y **teclado y barra de iOS 26 simulados** (`visualViewport`/`innerHeight` reducidos). Chromium no reproduce Safari iOS: la prueba final es en un iPhone físico | App corriendo, Chrome, `.env.local` |
| `npm run test:e2e:states` | Estados de error y vacíos con Supabase **simulado** caído o vacío (ver abajo) | Instancia local con `fault-injection.mjs` |
| `npm run test:e2e:orders` | Pedidos con sesión real, **solo lectura** (no cambia estados) | Ídem |
| `npm run test:e2e:promotions -- <runId>` | Promociones con sesión real sobre el producto `__E2E__ Producto <runId>` | Ídem + datos `__E2E__` |
| `npm run test:e2e:order-lifecycle -- --crear-pedido` | ⚠️ **Crea UN pedido persistente** (consume un folio; no se borra) con datos sintéticos por la tienda y lo recorre por el panel hasta Entregado. Solo ejecución explícita: `--ensayo` valida el checkout sin crear nada; `--continuar=ALEX-…` reanuda sobre el pedido E2E existente. Se niega a crear otro si ya existe "__E2E__ Cliente estados" | Ídem |
| `npm run test:e2e:cleanup -- <runId>` | Borra las promociones del producto `__E2E__` creadas por la prueba anterior | Ídem |

## Integración (`tests/integration`)

`harness.mjs` crea una base PGlite con un stub mínimo de Supabase (roles `anon` /
`authenticated`, `auth.uid()`, esquema `storage`), aplica **todas** las migraciones y el
seed, y agrega usuarios sintéticos (admin, admin2, employee, sin profile). `as(rol, sql)`
ejecuta como ese rol dentro de una transacción (revertida salvo `persist: true`).
`createSyntheticOrder()` crea pedidos con `create_order` y datos inventados.
`createDatabase({ until: "<archivo>.sql" })` aplica solo las migraciones anteriores a ese
archivo; `applyPendingMigrations()` aplica el resto (simula desplegar una migración sobre
datos existentes; lo usa `whatsapp-orders.test.mjs` para probar que los pedidos históricos
no cambian).

## E2E (`tests/e2e`)

- Variables: `E2E_BASE_URL` (por defecto `http://localhost:3000`), `CHROME_PATH` (por
  defecto Chrome en Windows) y `ADMIN_TEST_EMAIL` / `ADMIN_TEST_PASSWORD` (cuenta de
  **desarrollo**, solo en `.env.local`; los scripts la cargan con `--env-file`).
- Las credenciales nunca se imprimen ni aparecen en capturas (el correo se enmascara).
- Capturas en `tests/e2e/.artifacts/` (**ignorada por git**: pueden mostrar datos de clientes).
- Solo `test:e2e:order-lifecycle` crea un pedido (y únicamente con `--crear-pedido`); las
  demás suites no crean pedidos. Nunca se cambia el estado de pedidos que no creó la prueba.

## Estados de error y vacíos (`test:e2e:states`)

`tests/e2e/fault-injection.mjs` es un preload de Node que envuelve el `fetch` del servidor
hacia Supabase **solo en la instancia local que lo cargue** (nunca en producción). El modo
(`off`, `rest-down`, `all-down`, `empty`) se lee de un archivo que la suite reescribe:

```powershell
npm run build
$env:QA_FAULT_FILE = "$env:TEMPqa-fault.txt"; Set-Content $env:QA_FAULT_FILE off -NoNewline
$env:NODE_OPTIONS = "--import ./tests/e2e/fault-injection.mjs"; npx next start -p 3101
# en otra terminal, con el mismo QA_FAULT_FILE:
$env:E2E_BASE_URL = "http://localhost:3101"; npm run test:e2e:states
```

Solo bloquea o simula lecturas; no escribe en la base. Al terminar deja el modo en `off`.

### Modo `fixture` (catálogo sintético para QA visual)

Con la base real vacía, `fixture` sirve desde la memoria del proceso local un catálogo de
ejemplo (`tests/e2e/fixture-data.mjs`: productos con mayoreo, oferta, agotado y por peso,
más un pedido de ejemplo para el panel). En ese modo **toda escritura REST (POST/PATCH/
DELETE y RPC) se bloquea** con 403; Auth y las lecturas que no simula van a la base real.

```powershell
npm run build
$env:QA_FAULT_FILE = "$env:TEMPqa-fault.txt"; Set-Content $env:QA_FAULT_FILE fixture -NoNewline
$env:NODE_OPTIONS = "--import ./tests/e2e/fault-injection.mjs"; npx next start -p 3101
# en otra terminal:
$env:E2E_BASE_URL = "http://localhost:3101"; npm run test:e2e:wholesale
```

La instancia debe usar una base con la migración de mayoreo aplicada (el catálogo y el
detalle de pedidos sintéticos no tocan la base, pero el resto de las lecturas sí).

## Navegadores

Las suites usan Chrome (Chromium). Safari no se prueba automáticamente: la base es
Safari 16.4+ (Tailwind 4). `storefront.mjs` simula la ausencia de
`Element.checkVisibility` (Safari < 17.4). `crypto.randomUUID` (checkout) exige contexto
seguro: en producción (HTTPS) funciona; al probar desde un teléfono por `http://IP-local`
el checkout no puede generar el id del intento.

## Reglas de datos

- Solo datos **sintéticos** en archivos versionados: nunca nombres, teléfonos ni
  direcciones de clientes reales.
- Datos de prueba en la base remota: prefijo `__E2E__`, se dejan inactivos al terminar
  (catálogo sin DELETE) o se borran si la RLS lo permite (promociones).
- Nunca `service_role`.

## Fase 11 (pedido por WhatsApp)

- El checkout se retiró: `storefront.mjs`, `funnel.mjs`, `wholesale.mjs`, `states.mjs` y
  `security.mjs` ya no lo recorren; el flujo de pedido vive en `whatsapp-order.mjs`.
- `storefront.mjs` (búsqueda y categorías) depende del **catálogo semilla**; no aplica al
  modo `fixture` ni al catálogo real.
- `npm run test:security` con `E2E_SKIP_DIRECT_SUPABASE=1` omite las solicitudes directas
  a Supabase (para correr contra producción en modo solo lectura).
- `fixture-data.mjs` incluye un pedido de WhatsApp sintético (`ALEX-QA0002`, sin datos
  personales ni modalidad) para el QA visual del panel.
