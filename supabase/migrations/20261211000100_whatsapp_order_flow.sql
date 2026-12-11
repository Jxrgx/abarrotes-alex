-- =============================================================================
-- Abarrotes Alex · Fase 11 — Pedido por WhatsApp (docs/whatsapp-order-flow.md)
-- =============================================================================
-- El cliente ya no llena un checkout: desde el carrito pulsa «Realizar pedido por
-- WhatsApp». El servidor registra el pedido (folio, partidas, precios validados en la
-- base) SIN datos personales y el navegador abre WhatsApp con el resumen. Entrega,
-- ubicación, envío y pago se acuerdan por WhatsApp; el admin confirma después.
--
-- Diseño:
--   - orders.source ('checkout' | 'whatsapp'). Los pedidos existentes quedan como
--     'checkout' (default constante: sin reescribir la tabla ni tocar sus datos).
--   - customer_name, customer_phone, delivery_type y payment_method pasan a admitir NULL
--     SOLO para pedidos 'whatsapp' (constraint): lo desconocido queda NULL, nunca un
--     valor inventado. Los pedidos 'checkout' siguen exigiendo todo.
--   - Un pedido no puede pasar de 'new' (salvo cancelarse) sin modalidad de entrega:
--     constraint + máquina de estados. La modalidad, una vez definida, no cambia.
--   - public.create_whatsapp_order: misma autoridad que create_order (precios,
--     promociones, mayoreo, disponibilidad, idempotencia, atomicidad, folio), sin
--     datos personales y con el subtotal esperado OBLIGATORIO (PRICE_CHANGED).
--   - public.confirm_order: el admin confirma un pedido de WhatsApp y define en la
--     misma transacción la modalidad y, opcionalmente, el envío acordado. No hay
--     privilegios nuevos sobre columnas de importes.
--   - public.set_order_shipping: registrar/corregir el envío después de confirmar
--     (domicilio, no finalizado, envío esperado para concurrencia) con bitácora
--     auditable en public.order_shipping_history.
--   - admin_dashboard: claves NUEVAS (solicitudes vs. confirmados) sin cambiar las
--     existentes; claim_order_push y order_receipt agregan 'source'.
--
-- Compatibilidad con la versión desplegada (antes de desplegar la app nueva):
--   create_order, update_order_status, admin_dashboard y claim_order_push conservan
--   firma y respuesta (solo se AGREGAN claves). El checkout anterior sigue funcionando.
-- Estructura únicamente: no inserta, borra ni modifica datos existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Origen del pedido
-- -----------------------------------------------------------------------------

create type public.order_source as enum ('checkout', 'whatsapp');

-- Default constante: PostgreSQL no reescribe la tabla; los pedidos existentes leen
-- 'checkout' (su origen real) y create_order (que no lo envía) sigue creando 'checkout'.
alter table public.orders
  add column source public.order_source not null default 'checkout';

comment on column public.orders.source is
  'Flujo de origen: checkout (formulario anterior, con datos del cliente) o whatsapp (sin datos personales; se coordinan por WhatsApp).';

-- -----------------------------------------------------------------------------
-- 2. Datos desconocidos = NULL (solo en pedidos de WhatsApp)
-- -----------------------------------------------------------------------------

alter table public.orders alter column customer_name drop not null;
alter table public.orders alter column customer_phone drop not null;
alter table public.orders alter column delivery_type drop not null;
alter table public.orders alter column payment_method drop not null;

-- Los pedidos del checkout conservan TODAS sus garantías anteriores.
alter table public.orders
  add constraint orders_checkout_requires_customer check (
    source <> 'checkout'
    or (customer_name is not null and customer_phone is not null
        and delivery_type is not null and payment_method is not null)
  );

-- Domicilio exige dirección solo en el checkout: en WhatsApp la dirección se acuerda
-- en el chat y no se captura en el sistema (no se inventa).
alter table public.orders drop constraint orders_delivery_address;
alter table public.orders
  add constraint orders_delivery_address check (
    delivery_type is distinct from 'delivery'
    or source = 'whatsapp'
    or char_length(btrim(coalesce(address, ''))) > 0
  );

-- Sin modalidad definida, el pedido solo puede estar «Pendiente de contacto» (new)
-- o cancelado. Así preparar/enviar/entregar siempre conoce su rama.
alter table public.orders
  add constraint orders_delivery_type_after_new check (
    delivery_type is not null or status in ('new', 'cancelled')
  );

create index orders_source_status_idx on public.orders (source, status);

-- -----------------------------------------------------------------------------
-- 3. Máquina de estados: misma definición + modalidad desconocida
-- -----------------------------------------------------------------------------
-- Con delivery_type NULL solo se permite cancelar. Las ramas definidas no cambian.

create or replace function private.order_status_transition_allowed(
  p_delivery_type public.delivery_type,
  p_from public.order_status,
  p_to public.order_status
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_from in ('delivered', 'cancelled') then false          -- estados finales
    when p_to = 'cancelled' then true                             -- cancelar antes de entregar
    when p_delivery_type is null then false                       -- sin modalidad: solo cancelar
    when p_from = 'new' then p_to = 'confirmed'
    when p_from = 'confirmed' then p_to = 'preparing'
    when p_from = 'preparing' then p_to = 'ready'
    when p_from = 'ready' then p_to = case p_delivery_type
                                        when 'delivery' then 'on_the_way'::public.order_status
                                        else 'ready_for_pickup'::public.order_status
                                      end
    when p_from = 'on_the_way' then p_delivery_type = 'delivery' and p_to = 'delivered'
    when p_from = 'ready_for_pickup' then p_delivery_type = 'pickup' and p_to = 'delivered'
    else false
  end;
$$;

-- El trigger valida con la modalidad RESULTANTE de la fila (confirm_order define la
-- modalidad y pasa a 'confirmed' en el mismo UPDATE). La modalidad definida es fija.
create or replace function private.validate_order_status_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.delivery_type is not null and new.delivery_type is distinct from old.delivery_type then
    raise exception 'DELIVERY_TYPE_LOCKED' using errcode = 'ORD04';
  end if;
  if new.status is distinct from old.status
     and not private.order_status_transition_allowed(new.delivery_type, old.status, new.status) then
    raise exception 'INVALID_STATUS_TRANSITION' using errcode = 'ORD02';
  end if;
  return new;
end;
$$;

drop trigger validate_status_transition on public.orders;
create trigger validate_status_transition
  before update of status, delivery_type on public.orders
  for each row execute function private.validate_order_status_transition();

-- Misma firma. Nuevo: un pedido sin modalidad no avanza por esta vía (ORD03); se
-- confirma con confirm_order. Cancelar sigue permitido.
create or replace function public.update_order_status(
  p_order_id uuid,
  p_expected_status public.order_status,
  p_new_status public.order_status
)
returns public.order_status
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_current public.order_status;
  v_delivery public.delivery_type;
begin
  if not (select private.is_admin()) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select o.status, o.delivery_type into v_current, v_delivery
  from public.orders o
  where o.id = p_order_id
  for update;

  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_current <> p_expected_status then
    raise exception 'ORDER_STATUS_CHANGED' using errcode = 'ORD01';
  end if;
  if v_delivery is null and p_new_status <> 'cancelled' then
    raise exception 'DELIVERY_TYPE_REQUIRED' using errcode = 'ORD03';
  end if;
  if not private.order_status_transition_allowed(v_delivery, v_current, p_new_status) then
    raise exception 'INVALID_STATUS_TRANSITION' using errcode = 'ORD02';
  end if;

  update public.orders set status = p_new_status where id = p_order_id;
  return p_new_status;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Comprobante: + source (clave nueva; el resto igual)
-- -----------------------------------------------------------------------------

create or replace function private.order_receipt(p_order_id uuid, p_replayed boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'order_id', o.id,
    'folio', o.folio,
    'status', o.status,
    'source', o.source,
    'created_at', o.created_at,
    'delivery_type', o.delivery_type,
    'payment_method', o.payment_method,
    'subtotal', o.subtotal::text,
    'shipping_cost', o.shipping_cost::text,
    'total', o.total::text,
    'replayed', p_replayed,
    'branch', jsonb_build_object('name', b.name, 'whatsapp_number', b.whatsapp_number),
    'items', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'product_id', i.product_id,
          'name', i.product_name,
          'presentation', i.product_presentation,
          'unit_price', i.unit_price::text,
          'quantity', trim_scale(i.quantity),
          'subtotal', i.subtotal::text,
          'pricing_type', i.pricing_type
        )
        order by i.product_name, i.product_presentation
      )
      from public.order_items i
      where i.order_id = o.id
    ), '[]'::jsonb)
  )
  from public.orders o
  join public.branches b on b.id = o.branch_id
  where o.id = p_order_id;
$$;

-- -----------------------------------------------------------------------------
-- 5. Validación del carrito (mismas reglas que create_order, pasos 2, 4 y 5)
-- -----------------------------------------------------------------------------

create function private.validate_order_cart(p_branch_id uuid, p_items jsonb)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_item_count integer;
  v_ids uuid[];
begin
  -- Arreglo de 1 a 100 objetos {product_id: uuid, quantity: 1..99}, sin repetidos.
  -- Cualquier otra clave (unit_price, pricing_type, …) se ignora: no se lee nunca.
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    perform private.raise_order_error('INVALID_CART');
  end if;
  v_item_count := jsonb_array_length(p_items);
  if v_item_count = 0 then
    perform private.raise_order_error('CART_EMPTY');
  end if;
  if v_item_count > 100 then
    perform private.raise_order_error('INVALID_CART', '{"reason":"too_many_items"}');
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) as element
    where jsonb_typeof(element) <> 'object'
       or jsonb_typeof(element -> 'product_id') is distinct from 'string'
       or lower(element ->> 'product_id') !~ v_uuid_pattern
       or jsonb_typeof(element -> 'quantity') is distinct from 'number'
  ) then
    perform private.raise_order_error('INVALID_CART', '{"reason":"malformed_item"}');
  end if;

  select array_agg((element ->> 'product_id')::uuid) into v_ids
  from jsonb_array_elements(p_items) as element
  where (element ->> 'quantity')::numeric not between 1 and 99
     or (element ->> 'quantity')::numeric <> trunc((element ->> 'quantity')::numeric);
  if v_ids is not null then
    perform private.raise_order_error('INVALID_QUANTITY', jsonb_build_object('product_ids', v_ids));
  end if;

  if (select count(distinct (element ->> 'product_id')::uuid) from jsonb_array_elements(p_items) as element)
     <> v_item_count then
    perform private.raise_order_error('INVALID_CART', '{"reason":"duplicate_product"}');
  end if;

  -- Sucursal activa.
  if not exists (select 1 from public.branches where id = p_branch_id and is_active) then
    perform private.raise_order_error('BRANCH_UNAVAILABLE');
  end if;

  -- Productos existentes en la sucursal y visibles (producto, subcategoría y categoría
  -- activos). No se descartan en silencio.
  select array_agg(requested.product_id) into v_ids
  from (
    select (element ->> 'product_id')::uuid as product_id from jsonb_array_elements(p_items) as element
  ) as requested
  where not exists (
    select 1
    from public.branch_products bp
    join public.products p on p.id = bp.product_id
    join public.subcategories s on s.id = p.subcategory_id
    join public.categories c on c.id = s.category_id
    where bp.branch_id = p_branch_id
      and bp.product_id = requested.product_id
      and p.is_active and s.is_active and c.is_active
  );
  if v_ids is not null then
    perform private.raise_order_error('PRODUCT_UNAVAILABLE', jsonb_build_object('product_ids', v_ids));
  end if;

  select array_agg(bp.product_id) into v_ids
  from public.branch_products bp
  where bp.branch_id = p_branch_id
    and not bp.is_available
    and bp.product_id in (
      select (element ->> 'product_id')::uuid from jsonb_array_elements(p_items) as element
    );
  if v_ids is not null then
    perform private.raise_order_error('PRODUCT_OUT_OF_STOCK', jsonb_build_object('product_ids', v_ids));
  end if;
end;
$$;

revoke all on function private.validate_order_cart(uuid, jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 6. create_whatsapp_order
-- -----------------------------------------------------------------------------
-- Del navegador solo: id del intento, sucursal, ids + cantidades y el subtotal que vio.
-- Sin datos personales: nombre, teléfono, modalidad y pago quedan NULL.

create function public.create_whatsapp_order(
  p_client_request_id uuid,
  p_branch_id uuid,
  p_items jsonb,
  -- OBLIGATORIO: subtotal que el cliente vio. No se usa para calcular; si difiere del
  -- recalculado se rechaza con PRICE_CHANGED (nunca se registra otro precio en silencio).
  p_expected_subtotal numeric
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_subtotal numeric(10, 2);
begin
  if p_client_request_id is null then
    perform private.raise_order_error('INVALID_REQUEST', '{"field":"client_request_id"}');
  end if;

  -- Idempotencia: el mismo intento devuelve el pedido ya creado (sin otro folio).
  select id into v_order_id from public.orders where client_request_id = p_client_request_id;
  if found then
    return private.order_receipt(v_order_id, true);
  end if;

  if p_expected_subtotal is null or p_expected_subtotal < 0 then
    perform private.raise_order_error('INVALID_REQUEST', '{"field":"expected_subtotal"}');
  end if;

  perform private.validate_order_cart(p_branch_id, p_items);

  -- Sin WhatsApp de la sucursal no hay a dónde enviar el pedido: no se registra.
  if not exists (
    select 1 from public.branches
    where id = p_branch_id and whatsapp_number ~ '^[1-9][0-9]{7,14}$'
  ) then
    perform private.raise_order_error('WHATSAPP_UNAVAILABLE');
  end if;

  begin
    insert into public.orders (
      client_request_id, branch_id, source,
      customer_name, customer_phone, delivery_type, payment_method,
      subtotal, shipping_cost, total
    )
    values (
      p_client_request_id, p_branch_id, 'whatsapp',
      null, null, null, null,
      0, null, 0
    )
    returning id into v_order_id;
  exception when unique_violation then
    -- Otro intento simultáneo con el mismo client_request_id ganó la carrera.
    select id into v_order_id from public.orders where client_request_id = p_client_request_id;
    if found then
      return private.order_receipt(v_order_id, true);
    end if;
    raise;
  end;

  -- Misma regla única de precio (normal, promoción, mayoreo por cantidad).
  insert into public.order_items (
    order_id, product_id, product_name, product_presentation, unit_price, quantity, subtotal, pricing_type
  )
  select v_order_id, l.product_id, l.product_name, l.product_presentation, l.unit_price, l.quantity, l.subtotal, l.pricing_type
  from private.priced_order_lines(p_branch_id, p_items) as l;

  select sum(i.subtotal) into v_subtotal from public.order_items i where i.order_id = v_order_id;

  -- Envío por acordar: shipping_cost NULL y total = subtotal (total conocido).
  update public.orders set subtotal = v_subtotal, total = v_subtotal where id = v_order_id;

  if p_expected_subtotal <> v_subtotal then
    -- Revierte todo (pedido, partidas, evento de push y Broadcast).
    perform private.raise_order_error('PRICE_CHANGED', jsonb_build_object('subtotal', v_subtotal::text));
  end if;

  insert into public.order_status_history (order_id, previous_status, new_status, changed_by)
  values (v_order_id, null, 'new', null);

  return private.order_receipt(v_order_id, false);
end;
$$;

comment on function public.create_whatsapp_order is
  'Registra un pedido de WhatsApp (sin datos personales) de forma atómica, recalculando precios en la base. Ver docs/whatsapp-order-flow.md.';

revoke all on function public.create_whatsapp_order(uuid, uuid, jsonb, numeric) from public;
grant execute on function public.create_whatsapp_order(uuid, uuid, jsonb, numeric) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7a. Bitácora del costo de envío (auditable) y validación única del importe
-- -----------------------------------------------------------------------------
-- Cada vez que cambia orders.shipping_cost por confirm_order o set_order_shipping
-- queda una fila: valor anterior, nuevo, quién y cuándo. Solo la escriben esas
-- funciones (SECURITY DEFINER); el admin solo puede leerla.

create table public.order_shipping_history (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  -- NULL = «por confirmar».
  previous_shipping_cost numeric(10, 2) check (previous_shipping_cost >= 0),
  new_shipping_cost numeric(10, 2) check (new_shipping_cost >= 0),
  changed_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint order_shipping_history_changed check (previous_shipping_cost is distinct from new_shipping_cost)
);

create index order_shipping_history_order_id_created_at_idx
  on public.order_shipping_history (order_id, created_at);

comment on table public.order_shipping_history is
  'Bitácora del costo de envío de un pedido (confirm_order / set_order_shipping). Solo lectura para admins.';

alter table public.order_shipping_history enable row level security;
revoke all on public.order_shipping_history from public, anon, authenticated;
grant select on public.order_shipping_history to authenticated;

create policy "Admins can read order shipping history" on public.order_shipping_history
  for select to authenticated using ((select private.is_admin()));

-- Texto decimal "35" / "35.50" (0 a 99 999.99, máx. 2 decimales, sin signo) → numeric.
-- NULL o vacío → NULL («por confirmar»). Cualquier otra cosa → ORD05.
create function private.parse_shipping_cost(p_value text)
returns numeric(10, 2)
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null or btrim(p_value) = '' then
    return null;
  end if;
  if btrim(p_value) !~ '^[0-9]{1,5}(\.[0-9]{1,2})?$' then
    raise exception 'INVALID_SHIPPING' using errcode = 'ORD05';
  end if;
  return btrim(p_value)::numeric(10, 2);
end;
$$;

revoke all on function private.parse_shipping_cost(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7. confirm_order: confirmar + modalidad + envío, atómico
-- -----------------------------------------------------------------------------
-- SECURITY DEFINER para escribir delivery_type/shipping_cost/total SIN otorgar al
-- admin privilegios por columna sobre importes. Acotada: exige admin, solo pedidos de
-- WhatsApp en 'new' sin modalidad, y calcula el total en la base. El historial lo
-- escribe el trigger log_status_change con changed_by = auth.uid() (el admin).

create function public.confirm_order(
  p_order_id uuid,
  p_delivery_type public.delivery_type,
  -- Texto decimal ("45.00"); NULL = envío por confirmar. Recoger: NULL o "0".
  p_shipping_cost text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_shipping numeric(10, 2);
begin
  if not coalesce((select private.is_admin()), false) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_delivery_type is null then
    raise exception 'DELIVERY_TYPE_REQUIRED' using errcode = 'ORD03';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  -- Otro admin ya lo confirmó o lo canceló mientras se revisaba.
  if v_order.status <> 'new' then
    raise exception 'ORDER_STATUS_CHANGED' using errcode = 'ORD01';
  end if;
  -- Solo pedidos de WhatsApp sin modalidad (los del checkout usan update_order_status).
  if v_order.source <> 'whatsapp' or v_order.delivery_type is not null then
    raise exception 'DELIVERY_TYPE_LOCKED' using errcode = 'ORD04';
  end if;

  v_shipping := private.parse_shipping_cost(p_shipping_cost);

  if p_delivery_type = 'pickup' then
    -- Recoger en sucursal: sin costo de envío.
    if v_shipping is not null and v_shipping <> 0 then
      raise exception 'INVALID_SHIPPING' using errcode = 'ORD05';
    end if;
    v_shipping := 0;
  end if;

  update public.orders
     set delivery_type = p_delivery_type,
         shipping_cost = v_shipping,
         total = subtotal + coalesce(v_shipping, 0),
         status = 'confirmed'
   where id = p_order_id;

  -- Envío acordado a domicilio: queda en la bitácora (recoger = 0 implícito).
  if p_delivery_type = 'delivery' and v_shipping is not null then
    insert into public.order_shipping_history (order_id, previous_shipping_cost, new_shipping_cost, changed_by)
    values (p_order_id, null, v_shipping, (select auth.uid()));
  end if;

  return jsonb_build_object(
    'status', 'confirmed',
    'delivery_type', p_delivery_type,
    'shipping_cost', v_shipping::text,
    'total', (v_order.subtotal + coalesce(v_shipping, 0))::text
  );
end;
$$;

comment on function public.confirm_order is
  'Confirma un pedido de WhatsApp definiendo modalidad y envío acordado (solo admin). Ver docs/whatsapp-order-flow.md.';

revoke all on function public.confirm_order(uuid, public.delivery_type, text) from public, anon;
grant execute on function public.confirm_order(uuid, public.delivery_type, text) to authenticated;

-- -----------------------------------------------------------------------------
-- 7b. set_order_shipping: registrar o corregir el envío después de confirmar
-- -----------------------------------------------------------------------------
-- Alexander puede confirmar antes de acordar el costo definitivo. Reglas:
--   - solo admin; solo pedidos a domicilio (recoger = 0 siempre);
--   - solo mientras el pedido no esté entregado ni cancelado;
--   - concurrencia: el admin envía el envío que VIO (p_expected_shipping); si otro admin
--     lo cambió entretanto → ORD01, sin sobrescribir;
--   - el total se recalcula aquí (subtotal + envío); las partidas no se tocan;
--   - cada cambio queda en order_shipping_history (quién, antes, después).
-- SECURITY DEFINER acotada: el admin sigue sin privilegios de UPDATE sobre importes.
-- Aplica a cualquier pedido a domicilio no finalizado (también los del checkout anterior,
-- cuyo envío también quedaba «por confirmar»).

create function public.set_order_shipping(
  p_order_id uuid,
  -- Envío que el admin vio ("35.00"); NULL = lo vio «por confirmar».
  p_expected_shipping text,
  -- Envío nuevo; NULL o vacío = volver a «por confirmar».
  p_shipping_cost text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_expected numeric(10, 2);
  v_shipping numeric(10, 2);
begin
  if not coalesce((select private.is_admin()), false) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  v_expected := private.parse_shipping_cost(p_expected_shipping);
  v_shipping := private.parse_shipping_cost(p_shipping_cost);

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_order.delivery_type is distinct from 'delivery' then
    raise exception 'SHIPPING_NOT_APPLICABLE' using errcode = 'ORD06';
  end if;
  if v_order.status in ('delivered', 'cancelled') then
    raise exception 'ORDER_CLOSED' using errcode = 'ORD07';
  end if;
  if v_order.shipping_cost is distinct from v_expected then
    raise exception 'SHIPPING_CHANGED' using errcode = 'ORD01';
  end if;

  if v_order.shipping_cost is distinct from v_shipping then
    update public.orders
       set shipping_cost = v_shipping,
           total = subtotal + coalesce(v_shipping, 0)
     where id = p_order_id;

    insert into public.order_shipping_history (order_id, previous_shipping_cost, new_shipping_cost, changed_by)
    values (p_order_id, v_order.shipping_cost, v_shipping, (select auth.uid()));
  end if;

  return jsonb_build_object(
    'shipping_cost', v_shipping::text,
    'total', (v_order.subtotal + coalesce(v_shipping, 0))::text,
    'changed', v_order.shipping_cost is distinct from v_shipping
  );
end;
$$;

comment on function public.set_order_shipping is
  'Registra o corrige el envío de un pedido a domicilio no finalizado (solo admin, con envío esperado y bitácora). Ver docs/whatsapp-order-flow.md.';

revoke all on function public.set_order_shipping(uuid, text, text) from public, anon;
grant execute on function public.set_order_shipping(uuid, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- 8. Dashboard: misma firma y claves; se AGREGAN solicitudes vs. confirmados
-- -----------------------------------------------------------------------------
-- Confirmado = estado distinto de new y cancelled (la tienda aceptó el pedido). Un
-- pedido «Pendiente de contacto» es una solicitud, no una venta.

create or replace function public.admin_dashboard(
  p_branch_id uuid,
  p_time_zone text,
  p_pending_statuses public.order_status[],
  p_recent_limit integer default 8,
  p_top_limit integer default 5,
  p_top_days integer default 30
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_local_today date;
  v_start timestamptz;
  v_end timestamptz;
begin
  if not coalesce((select private.is_admin()), false) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;

  v_local_today := (now() at time zone p_time_zone)::date;
  v_start := v_local_today::timestamp at time zone p_time_zone;
  v_end := (v_local_today + 1)::timestamp at time zone p_time_zone;

  return jsonb_build_object(
    'today_start', v_start,
    'today', (
      select jsonb_build_object(
        -- Claves anteriores (sin cambios).
        'orders', count(*),
        'cancelled', count(*) filter (where o.status = 'cancelled'),
        'amount', coalesce(sum(o.total) filter (where o.status <> 'cancelled'), 0)::numeric(12, 2)::text,
        'average_ticket', coalesce(round(avg(o.total) filter (where o.status <> 'cancelled'), 2), 0)::numeric(12, 2)::text,
        -- Fase 11: solo pedidos confirmados por la tienda.
        'confirmed_orders', count(*) filter (where o.status not in ('new', 'cancelled')),
        'confirmed_amount', coalesce(sum(o.total) filter (where o.status not in ('new', 'cancelled')), 0)::numeric(12, 2)::text,
        'confirmed_average_ticket', coalesce(round(avg(o.total) filter (where o.status not in ('new', 'cancelled')), 2), 0)::numeric(12, 2)::text
      )
      from public.orders o
      where o.branch_id = p_branch_id and o.created_at >= v_start and o.created_at < v_end
    ),
    'pending', (
      select count(*) from public.orders o
      where o.branch_id = p_branch_id and o.status = any (p_pending_statuses)
    ),
    -- Fase 11: solicitudes de WhatsApp sin confirmar (cualquier fecha).
    'awaiting_contact', (
      select count(*) from public.orders o
      where o.branch_id = p_branch_id and o.source = 'whatsapp' and o.status = 'new'
    ),
    'recent', coalesce((
      select jsonb_agg(r order by r.created_at desc)
      from (
        select o.id, o.folio, o.customer_name, o.delivery_type, o.total::text as total,
               o.shipping_cost is null as shipping_pending, o.status, o.source, o.created_at
        from public.orders o
        where o.branch_id = p_branch_id
        order by o.created_at desc
        limit p_recent_limit
      ) as r
    ), '[]'::jsonb),
    'top_products', coalesce((
      select jsonb_agg(t order by t.position)
      from (
        select
          row_number() over (order by sum(i.quantity) desc, count(distinct i.order_id) desc, i.product_id) as position,
          i.product_id,
          (array_agg(i.product_name order by i.created_at desc))[1] as name,
          (array_agg(i.product_presentation order by i.created_at desc))[1] as presentation,
          trim_scale(sum(i.quantity)) as quantity,
          count(distinct i.order_id) as orders
        from public.order_items i
        join public.orders o on o.id = i.order_id
        where o.branch_id = p_branch_id
          and o.status <> 'cancelled'
          and o.created_at >= now() - make_interval(days => p_top_days)
        group by i.product_id
        order by position
        limit p_top_limit
      ) as t
    ), '[]'::jsonb)
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 9. Push: + source (para «Nueva solicitud de pedido» y «Entrega por acordar»)
-- -----------------------------------------------------------------------------

create or replace function public.claim_order_push(p_order_id uuid, p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if not private.valid_push_secret(p_secret) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  update private.order_push_events e
  set claimed_at = now()
  from public.orders o
  where e.order_id = p_order_id
    and o.id = e.order_id
    and e.claimed_at is null
    and o.created_at > now() - interval '1 hour';
  if not found then
    return null;
  end if;

  select jsonb_build_object(
    'order_id', o.id,
    'folio', o.folio,
    'total', o.total::text,
    'delivery_type', o.delivery_type,
    'source', o.source,
    'subscriptions', coalesce((
      select jsonb_agg(jsonb_build_object('endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth))
      from public.push_subscriptions s
      join public.profiles p on p.id = s.user_id
      where p.role = 'admin'
    ), '[]'::jsonb)
  )
  into v_result
  from public.orders o
  where o.id = p_order_id;

  return v_result;
end;
$$;
