// Fase 11 — pedido por WhatsApp (migración 20261211000100, docs/whatsapp-order-flow.md):
// registro sin datos personales, precios en la base (normal, promoción, mayoreo),
// PRICE_CHANGED, disponibilidad, idempotencia, pedidos históricos intactos tras migrar,
// confirmación administrativa (modalidad + envío), máquina de estados, dashboard, push,
// Realtime y RLS. PGlite efímero; datos SINTÉTICOS (nunca datos reales).
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import { createDatabase, createSyntheticOrder, USERS } from "./harness.mjs";

const MIGRATION = "20261211000100_whatsapp_order_flow.sql";
const BRANCH = "00000000-0000-4000-8000-000000000001";
const SECRET = "secreto-de-prueba-con-mas-de-32-caracteres";
let ctx;
let SUBCATEGORY;
let seq = 0;

async function makeProduct(price, { promo = null, tiers = [], available = true, active = true } = {}) {
  seq += 1;
  const product = await ctx.one(
    `insert into products (name, slug, subcategory_id, is_active, presentation, unit) values ($1, $2, $3, $4, 1, 'L') returning id`,
    [`Leche sintética ${seq}`, `leche-sintetica-${seq}`, SUBCATEGORY, active],
  );
  const bp = await ctx.one(
    `insert into branch_products (branch_id, product_id, price, is_available) values ($1, $2, $3, $4) returning id`,
    [BRANCH, product.id, price, available],
  );
  if (promo !== null) await ctx.db.query(`insert into promotions (branch_product_id, promotional_price) values ($1, $2)`, [bp.id, promo]);
  for (const [min, max, unit] of tiers) {
    await ctx.db.query(`insert into wholesale_prices (branch_product_id, min_quantity, max_quantity, unit_price) values ($1, $2, $3, $4)`, [bp.id, min, max, unit]);
  }
  return { productId: product.id, bpId: bp.id };
}

async function whatsappOrder(items, expected, { requestId = crypto.randomUUID(), who = "anon", persist = true } = {}) {
  const result = await ctx.as(
    who,
    `select public.create_whatsapp_order($1, $2, $3::jsonb, $4) as receipt`,
    [requestId, BRANCH, JSON.stringify(items), expected],
    { persist },
  );
  return result.ok ? { ok: true, receipt: result.rows[0].receipt, requestId } : result;
}
const count = async (sql, params = []) => Number((await ctx.one(sql, params)).n);
const orderCount = () => count(`select count(*) as n from orders`);
const confirm = (id, delivery, shipping = null, who = "admin") =>
  ctx.as(who, `select public.confirm_order($1, $2::public.delivery_type, $3) as r`, [id, delivery, shipping], { persist: true });
const change = (id, expected, next, who = "admin") =>
  ctx.as(who, `select public.update_order_status($1, $2, $3) as s`, [id, expected, next], { persist: true });
const row = (id) => ctx.one(`select * from orders where id = $1`, [id]);

before(async () => {
  // Base ANTES de la Fase 11 con pedidos del checkout anterior; luego se migra.
  ctx = await createDatabase({ until: MIGRATION });
  SUBCATEGORY = (await ctx.one(`select id from subcategories order by sort_order limit 1`)).id;
});

describe("migración sobre pedidos históricos", () => {
  test("pedidos del checkout anterior conservan datos, importes, estados, historial y folios", async () => {
    const pickup = await createSyntheticOrder(ctx, { deliveryType: "pickup" });
    const delivery = await createSyntheticOrder(ctx, { deliveryType: "delivery" });
    await ctx.as("admin", `select public.update_order_status($1, 'new', 'confirmed')`, [delivery], { persist: true });
    const snapshot = async () =>
      (await ctx.db.query(`select o.*, (select json_agg(h order by h.created_at, h.new_status) from order_status_history h where h.order_id = o.id) as history,
        (select json_agg(i order by i.product_name) from order_items i where i.order_id = o.id) as items from orders o order by folio`)).rows;
    const before = await snapshot();

    await ctx.applyPendingMigrations();

    const after = await snapshot();
    assert.equal(after.length, before.length);
    for (const [index, old] of before.entries()) {
      const now = after[index];
      assert.equal(now.source, "checkout", "origen de los pedidos existentes");
      const rest = { ...now };
      delete rest.source;
      assert.deepEqual(rest, old, `pedido ${old.folio} sin cambios`);
    }
    assert.ok(after.every((o) => o.customer_name && o.customer_phone && o.delivery_type && o.payment_method));
    // El checkout anterior (create_order) sigue funcionando tras migrar (compatibilidad con
    // la app desplegada mientras se publica la nueva).
    const later = await createSyntheticOrder(ctx, { deliveryType: "delivery" });
    assert.equal((await row(later)).source, "checkout");
    assert.ok(pickup && delivery);
  });
});

describe("create_whatsapp_order", () => {
  test("registro sin datos personales: NULL (nunca valores inventados), estado new, folio e historial", async () => {
    const { productId } = await makeProduct("25.00");
    const before = await orderCount();
    const result = await whatsappOrder([{ product_id: productId, quantity: 1 }], 25);
    assert.ok(result.ok, result.message);
    const receipt = result.receipt;
    assert.match(receipt.folio, /^ALEX-\d{6}$/);
    assert.equal(receipt.source, "whatsapp");
    assert.equal(receipt.status, "new");
    assert.equal(receipt.delivery_type, null);
    assert.equal(receipt.payment_method, null);
    assert.equal(receipt.subtotal, "25.00");
    assert.equal(receipt.shipping_cost, null);
    assert.equal(receipt.total, "25.00");
    assert.equal(receipt.branch.whatsapp_number, "525500000000");
    assert.equal(await orderCount(), before + 1);

    const order = await row(receipt.order_id);
    for (const column of ["customer_name", "customer_phone", "delivery_type", "payment_method", "address", "neighborhood", "address_references", "cash_amount", "customer_notes", "shipping_cost"]) {
      assert.equal(order[column], null, column);
    }
    const history = (await ctx.db.query(`select previous_status, new_status, changed_by from order_status_history where order_id = $1`, [receipt.order_id])).rows;
    assert.deepEqual(history, [{ previous_status: null, new_status: "new", changed_by: null }]);
  });

  test("precio normal, promoción y mayoreo calculados en la base (snapshot por partida)", async () => {
    const normal = await makeProduct("22.00");
    const promo = await makeProduct("30.00", { promo: "27.00" });
    const wholesale = await makeProduct("22.00", { tiers: [[3, 5, "20.00"], [6, null, "18.50"]] });
    // 2 × 22 + 1 × 27 + 6 × 18.50 = 44 + 27 + 111 = 182
    const result = await whatsappOrder(
      [
        { product_id: normal.productId, quantity: 2, unit_price: 0.01 },
        { product_id: promo.productId, quantity: 1, pricing_type: "wholesale" },
        { product_id: wholesale.productId, quantity: 6 },
      ],
      182,
    );
    assert.ok(result.ok, result.message);
    assert.equal(result.receipt.subtotal, "182.00");
    const byProduct = Object.fromEntries(result.receipt.items.map((item) => [item.product_id, item]));
    assert.deepEqual([byProduct[normal.productId].unit_price, byProduct[normal.productId].pricing_type], ["22.00", "normal"]);
    assert.deepEqual([byProduct[promo.productId].unit_price, byProduct[promo.productId].pricing_type], ["27.00", "promotion"]);
    assert.deepEqual([byProduct[wholesale.productId].unit_price, byProduct[wholesale.productId].pricing_type], ["18.50", "wholesale"]);
  });

  test("PRICE_CHANGED: se revierte todo (sin pedido, partidas, evento push ni Broadcast) y devuelve el subtotal real", async () => {
    const { productId } = await makeProduct("22.00", { tiers: [[3, null, "20.00"]] });
    const orders = await orderCount();
    const events = await count(`select count(*) as n from private.order_push_events`);
    const messages = await count(`select count(*) as n from realtime.messages`);
    const result = await whatsappOrder([{ product_id: productId, quantity: 3 }], 66); // vio 3 × 22; la base cobra 3 × 20
    assert.equal(result.ok, false);
    assert.equal(result.message, "PRICE_CHANGED");
    assert.equal(await orderCount(), orders);
    assert.equal(await count(`select count(*) as n from private.order_push_events`), events);
    assert.equal(await count(`select count(*) as n from realtime.messages`), messages);
    // El subtotal real viaja en DETAIL para mostrarlo al cliente.
    const raw = await ctx.db
      .query(`select public.create_whatsapp_order($1, $2, $3::jsonb, 66)`, [crypto.randomUUID(), BRANCH, JSON.stringify([{ product_id: productId, quantity: 3 }])])
      .catch((error) => error);
    assert.equal(JSON.parse(raw.detail).subtotal, "60.00");
    // Con el subtotal nuevo confirmado explícitamente, sí se registra.
    assert.ok((await whatsappOrder([{ product_id: productId, quantity: 3 }], 60)).ok);
  });

  test("el subtotal esperado es obligatorio", async () => {
    const { productId } = await makeProduct("10.00");
    const result = await whatsappOrder([{ product_id: productId, quantity: 1 }], null);
    assert.equal(result.message, "INVALID_REQUEST");
  });

  test("agotado, no disponible (inactivo o de otra sucursal), carrito vacío, inválido y cantidades", async () => {
    const soldOut = await makeProduct("10.00", { available: false });
    const inactive = await makeProduct("10.00", { active: false });
    const orders = await orderCount();
    assert.equal((await whatsappOrder([{ product_id: soldOut.productId, quantity: 1 }], 10)).message, "PRODUCT_OUT_OF_STOCK");
    assert.equal((await whatsappOrder([{ product_id: inactive.productId, quantity: 1 }], 10)).message, "PRODUCT_UNAVAILABLE");
    assert.equal((await whatsappOrder([{ product_id: crypto.randomUUID(), quantity: 1 }], 10)).message, "PRODUCT_UNAVAILABLE");
    assert.equal((await whatsappOrder([], 0)).message, "CART_EMPTY");
    assert.equal((await whatsappOrder([{ product_id: "x", quantity: 1 }], 10)).message, "INVALID_CART");
    for (const quantity of [0, 100, 1.5]) {
      assert.equal((await whatsappOrder([{ product_id: soldOut.productId, quantity }], 10)).message, "INVALID_QUANTITY", String(quantity));
    }
    const many = Array.from({ length: 101 }, () => ({ product_id: crypto.randomUUID(), quantity: 1 }));
    assert.equal((await whatsappOrder(many, 10)).message, "INVALID_CART");
    assert.equal(await orderCount(), orders, "ningún intento fallido deja pedidos");
  });

  test("sucursal inactiva o sin WhatsApp válido → no se registra", async () => {
    const { productId } = await makeProduct("10.00");
    await ctx.db.exec(`begin; update branches set whatsapp_number = null where id = '${BRANCH}';`);
    try {
      const result = await ctx.db.query(`select public.create_whatsapp_order($1, $2, $3::jsonb, 10)`, [crypto.randomUUID(), BRANCH, JSON.stringify([{ product_id: productId, quantity: 1 }])]).catch((error) => error);
      assert.match(result.message, /WHATSAPP_UNAVAILABLE/);
    } finally {
      await ctx.db.exec("rollback;");
    }
    const unknownBranch = await ctx.as("anon", `select public.create_whatsapp_order($1, $2, $3::jsonb, 10)`, [crypto.randomUUID(), crypto.randomUUID(), JSON.stringify([{ product_id: productId, quantity: 1 }])]);
    assert.equal(unknownBranch.message, "BRANCH_UNAVAILABLE");
  });

  test("idempotencia: doble clic / reintento / volver desde WhatsApp → mismo folio, sin otro pedido ni otro evento", async () => {
    const { productId } = await makeProduct("10.00");
    const first = await whatsappOrder([{ product_id: productId, quantity: 2 }], 20);
    const orders = await orderCount();
    const events = await count(`select count(*) as n from private.order_push_events`);
    const again = await whatsappOrder([{ product_id: productId, quantity: 2 }], 20, { requestId: first.requestId });
    assert.equal(again.receipt.folio, first.receipt.folio);
    assert.equal(again.receipt.replayed, true);
    assert.equal(await orderCount(), orders);
    assert.equal(await count(`select count(*) as n from private.order_push_events`), events);
  });

  test("seguridad: anon no lee pedidos ni partidas, no inserta y no confirma; no hay lectura pública", async () => {
    for (const table of ["orders", "order_items", "order_status_history"]) {
      const read = await ctx.as("anon", `select count(*)::int as n from ${table}`);
      assert.ok(!read.ok || read.rows[0].n === 0, table);
    }
    const insert = await ctx.as("anon", `insert into orders (branch_id, source, subtotal, total) values ('${BRANCH}', 'whatsapp', 0, 0)`);
    assert.equal(insert.ok, false);
    const { productId } = await makeProduct("10.00");
    const { receipt } = await whatsappOrder([{ product_id: productId, quantity: 1 }], 10);
    for (const who of ["anon", "employee", "noprofile"]) {
      const result = await confirm(receipt.order_id, "pickup", null, who);
      assert.equal(result.ok, false, who);
    }
    assert.equal((await row(receipt.order_id)).status, "new");
  });
});

describe("constraints de orders", () => {
  test("un pedido del checkout sigue exigiendo nombre, teléfono, modalidad y pago", async () => {
    const result = await ctx.db.query(`insert into orders (branch_id, source, customer_name, customer_phone, delivery_type, subtotal, total) values ($1, 'checkout', null, '5500000000', 'pickup', 0, 0)`, [BRANCH]).catch((error) => error);
    assert.equal(result.code, "23514");
  });

  test("sin modalidad no se puede estar más allá de new (salvo cancelado)", async () => {
    const result = await ctx.db.query(`insert into orders (branch_id, source, status, subtotal, total) values ($1, 'whatsapp', 'preparing', 0, 0)`, [BRANCH]).catch((error) => error);
    assert.equal(result.code, "23514");
  });
});

describe("confirmación administrativa (confirm_order)", () => {
  async function newRequest(price = "25.00") {
    const { productId } = await makeProduct(price);
    return (await whatsappOrder([{ product_id: productId, quantity: 1 }], Number(price))).receipt.order_id;
  }

  test("domicilio con envío acordado: total recalculado en la base, historial con el admin", async () => {
    const id = await newRequest("25.00");
    const result = await confirm(id, "delivery", "35.50");
    assert.ok(result.ok, result.message);
    const order = await row(id);
    assert.deepEqual([order.status, order.delivery_type, order.shipping_cost, order.subtotal, order.total], ["confirmed", "delivery", "35.50", "25.00", "60.50"]);
    const history = (await ctx.db.query(`select previous_status, new_status, changed_by from order_status_history where order_id = $1 order by created_at, new_status`, [id])).rows;
    assert.deepEqual(history.map((h) => h.new_status).sort(), ["confirmed", "new"]);
    assert.equal(history.find((h) => h.new_status === "confirmed").changed_by, USERS.admin);
    assert.equal(order.customer_name, null, "no exige ni inventa datos del cliente");
  });

  test("domicilio sin envío: queda «por confirmar» (NULL), no gratis", async () => {
    const id = await newRequest();
    assert.ok((await confirm(id, "delivery", null)).ok);
    const order = await row(id);
    assert.equal(order.shipping_cost, null);
    assert.equal(order.total, order.subtotal);
  });

  test("recoger en sucursal: envío 0; un costo distinto de 0 se rechaza", async () => {
    const rejected = await newRequest();
    assert.equal((await confirm(rejected, "pickup", "10")).code, "ORD05");
    assert.equal((await row(rejected)).status, "new");
    const id = await newRequest("25.00");
    assert.ok((await confirm(id, "pickup", null)).ok);
    const order = await row(id);
    assert.deepEqual([order.delivery_type, order.shipping_cost, order.total], ["pickup", "0.00", "25.00"]);
  });

  test("envío inválido (negativo, texto, 3 decimales, enorme) → ORD05 sin cambios", async () => {
    const id = await newRequest();
    for (const shipping of ["-5", "abc", "1.234", "100000", "1e3"]) {
      assert.equal((await confirm(id, "delivery", shipping)).code, "ORD05", shipping);
    }
    assert.equal((await row(id)).status, "new");
  });

  test("concurrencia: ya confirmado o cancelado → ORD01; pedidos del checkout → ORD04", async () => {
    const id = await newRequest();
    assert.ok((await confirm(id, "pickup")).ok);
    assert.equal((await confirm(id, "delivery")).code, "ORD01");
    const cancelled = await newRequest();
    assert.ok((await change(cancelled, "new", "cancelled")).ok);
    assert.equal((await confirm(cancelled, "pickup")).code, "ORD01");
    const legacy = await createSyntheticOrder(ctx, { deliveryType: "pickup" });
    assert.equal((await confirm(legacy, "delivery")).code, "ORD04");
    assert.equal((await confirm(crypto.randomUUID(), "pickup")).code, "P0002");
  });

  test("el admin no obtiene permisos de importes: UPDATE directo de envío/total/modalidad falla", async () => {
    const id = await newRequest();
    for (const set of ["shipping_cost = 1", "total = 1", "delivery_type = 'pickup'", "customer_name = 'X'"]) {
      const result = await ctx.as("admin", `update orders set ${set} where id = $1`, [id]);
      assert.equal(result.code, "42501", set);
    }
  });
});

describe("envío después de confirmar (set_order_shipping)", () => {
  const setShipping = (id, expected, shipping, who = "admin") =>
    ctx.as(who, `select public.set_order_shipping($1, $2, $3) as r`, [id, expected, shipping], { persist: true });
  const shippingLog = async (id) =>
    (await ctx.db.query(`select previous_shipping_cost::text as prev, new_shipping_cost::text as next, changed_by from order_shipping_history where order_id = $1 order by created_at, id`, [id])).rows;
  async function confirmedDelivery(price = "25.00", shipping = null) {
    const { productId } = await makeProduct(price);
    const id = (await whatsappOrder([{ product_id: productId, quantity: 1 }], Number(price))).receipt.order_id;
    assert.ok((await confirm(id, "delivery", shipping)).ok);
    return id;
  }

  test("registrar después de confirmar: total recalculado en la base y bitácora con el admin", async () => {
    const id = await confirmedDelivery("25.00");
    const result = await setShipping(id, null, "30");
    assert.ok(result.ok, result.message);
    const order = await row(id);
    assert.deepEqual([order.shipping_cost, order.total, order.subtotal], ["30.00", "55.00", "25.00"]);
    assert.deepEqual(await shippingLog(id), [{ prev: null, next: "30.00", changed_by: USERS.admin }]);
    const items = await ctx.db.query(`select unit_price::text, subtotal::text from order_items where order_id = $1`, [id]);
    assert.deepEqual(items.rows, [{ unit_price: "25.00", subtotal: "25.00" }], "partidas intactas");
  });

  test("corregir (también tras avanzar a preparando) y volver a «por confirmar»", async () => {
    const id = await confirmedDelivery("25.00", "20");
    assert.ok((await change(id, "confirmed", "preparing")).ok);
    assert.ok((await setShipping(id, "20.00", "35.50")).ok);
    assert.equal((await row(id)).total, "60.50");
    assert.ok((await setShipping(id, "35.50", "")).ok);
    const order = await row(id);
    assert.deepEqual([order.shipping_cost, order.total], [null, "25.00"]);
    assert.deepEqual((await shippingLog(id)).map((e) => [e.prev, e.next]), [[null, "20.00"], ["20.00", "35.50"], ["35.50", null]]);
  });

  test("mismo valor → sin cambio ni bitácora", async () => {
    const id = await confirmedDelivery("25.00", "20");
    assert.ok((await setShipping(id, "20", "20.00")).ok);
    assert.equal((await shippingLog(id)).length, 1);
  });

  test("concurrencia: envío esperado distinto → ORD01 sin sobrescribir", async () => {
    const id = await confirmedDelivery("25.00");
    assert.ok((await setShipping(id, null, "30", "admin")).ok);
    const stale = await setShipping(id, null, "45", "admin2");
    assert.equal(stale.code, "ORD01");
    assert.equal((await row(id)).shipping_cost, "30.00");
  });

  test("recoger, sin modalidad, entregado o cancelado → rechazado", async () => {
    const { productId } = await makeProduct("10.00");
    const pickup = (await whatsappOrder([{ product_id: productId, quantity: 1 }], 10)).receipt.order_id;
    assert.ok((await confirm(pickup, "pickup")).ok);
    assert.equal((await setShipping(pickup, "0", "15")).code, "ORD06", "recoger: envío siempre 0");
    assert.equal((await row(pickup)).shipping_cost, "0.00");
    const pending = (await whatsappOrder([{ product_id: productId, quantity: 1 }], 10)).receipt.order_id;
    assert.equal((await setShipping(pending, null, "15")).code, "ORD06", "pendiente de contacto: primero confirmar");

    const delivered = await confirmedDelivery();
    for (const [from, to] of [["confirmed", "preparing"], ["preparing", "ready"], ["ready", "on_the_way"], ["on_the_way", "delivered"]]) {
      assert.ok((await change(delivered, from, to)).ok);
    }
    assert.equal((await setShipping(delivered, null, "15")).code, "ORD07");
    const cancelled = await confirmedDelivery();
    assert.ok((await change(cancelled, "confirmed", "cancelled")).ok);
    assert.equal((await setShipping(cancelled, null, "15")).code, "ORD07");
  });

  test("importe inválido (negativo, texto, 3 decimales, enorme) → ORD05", async () => {
    const id = await confirmedDelivery();
    for (const value of ["-5", "abc", "1.234", "100000", "1e3"]) assert.equal((await setShipping(id, null, value)).code, "ORD05", value);
    assert.equal((await row(id)).shipping_cost, null);
  });

  test("solo admin: anon, empleado y sin profile no registran envío ni leen la bitácora", async () => {
    const id = await confirmedDelivery();
    for (const who of ["anon", "employee", "noprofile"]) {
      assert.equal((await setShipping(id, null, "15", who)).ok, false, who);
      const read = await ctx.as(who, `select count(*)::int as n from order_shipping_history`);
      assert.ok(!read.ok || read.rows[0].n === 0, who);
    }
    const direct = await ctx.as("admin", `insert into order_shipping_history (order_id, new_shipping_cost) values ($1, 1)`, [id]);
    assert.equal(direct.code, "42501", "sin escritura directa en la bitácora");
  });

  test("pedidos a domicilio del checkout anterior también pueden registrar su envío", async () => {
    const legacy = await createSyntheticOrder(ctx, { deliveryType: "delivery" });
    assert.ok((await setShipping(legacy, null, "25")).ok);
    const order = await row(legacy);
    assert.equal(order.shipping_cost, "25.00");
    assert.equal(order.customer_name, "Cliente Sintético", "datos del cliente intactos");
  });
});

describe("máquina de estados con pedidos de WhatsApp", () => {
  async function request() {
    const { productId } = await makeProduct("12.00");
    return (await whatsappOrder([{ product_id: productId, quantity: 1 }], 12)).receipt.order_id;
  }

  test("sin modalidad: update_order_status solo permite cancelar (ORD03 para avanzar)", async () => {
    const id = await request();
    for (const next of ["confirmed", "preparing", "delivered"]) assert.equal((await change(id, "new", next)).code, "ORD03", next);
    assert.ok((await change(id, "new", "cancelled")).ok, "pendiente de contacto se puede cancelar");
    assert.equal((await change(id, "cancelled", "new")).ok, false);
  });

  test("domicilio: confirmado → preparando → listo → en camino → entregado; no pasa por «listo para recoger»", async () => {
    const id = await request();
    assert.ok((await confirm(id, "delivery", "20")).ok);
    for (const [from, to] of [["confirmed", "preparing"], ["preparing", "ready"]]) assert.ok((await change(id, from, to)).ok);
    assert.equal((await change(id, "ready", "ready_for_pickup")).code, "ORD02");
    for (const [from, to] of [["ready", "on_the_way"], ["on_the_way", "delivered"]]) assert.ok((await change(id, from, to)).ok);
    const history = await count(`select count(*) as n from order_status_history where order_id = $1`, [id]);
    assert.equal(history, 6, "historial sin duplicados");
  });

  test("recoger: … → listo para recoger → entregado; no pasa por «en camino»", async () => {
    const id = await request();
    assert.ok((await confirm(id, "pickup")).ok);
    for (const [from, to] of [["confirmed", "preparing"], ["preparing", "ready"]]) assert.ok((await change(id, from, to)).ok);
    assert.equal((await change(id, "ready", "on_the_way")).code, "ORD02");
    assert.ok((await change(id, "ready", "ready_for_pickup")).ok);
    assert.ok((await change(id, "ready_for_pickup", "delivered")).ok);
  });

  test("la modalidad acordada no cambia después (trigger, incluso para el dueño de la base)", async () => {
    const id = await request();
    assert.ok((await confirm(id, "pickup")).ok);
    const result = await ctx.db.query(`update orders set delivery_type = 'delivery' where id = $1`, [id]).catch((error) => error);
    assert.equal(result.code, "ORD04");
  });

  test("espejo TypeScript ↔ SQL con modalidad NULL", async () => {
    const { canTransition } = await import("../../src/lib/orders/status.ts");
    const { rows } = await ctx.db.query(
      `select f::text as "from", t::text as "to", private.order_status_transition_allowed(null, f, t) as allowed
       from unnest(enum_range(null::public.order_status)) f, unnest(enum_range(null::public.order_status)) t where f <> t`,
    );
    assert.deepEqual(rows.filter((r) => canTransition(null, r.from, r.to) !== r.allowed), []);
  });
});

describe("dashboard, push y Realtime", () => {
  test("solicitudes ≠ ventas: pendiente de contacto cuenta como solicitud, no como importe confirmado", async () => {
    const dashboard = async () =>
      (await ctx.as("admin", `select public.admin_dashboard($1, 'America/Merida', array['new','confirmed','preparing','ready','on_the_way','ready_for_pickup']::order_status[]) as d`, [BRANCH])).rows[0].d;
    const before = await dashboard();
    const { productId } = await makeProduct("40.00");
    const pending = (await whatsappOrder([{ product_id: productId, quantity: 1 }], 40)).receipt.order_id;
    let now = await dashboard();
    assert.equal(now.today.orders, before.today.orders + 1);
    assert.equal(now.awaiting_contact, before.awaiting_contact + 1);
    assert.equal(now.pending, before.pending + 1);
    assert.equal(now.today.confirmed_amount, before.today.confirmed_amount, "una solicitud no suma importe confirmado");
    assert.equal(now.recent[0].source, "whatsapp");
    assert.equal(now.recent[0].customer_name, null);

    assert.ok((await confirm(pending, "delivery", "10")).ok);
    now = await dashboard();
    assert.equal(now.awaiting_contact, before.awaiting_contact);
    assert.equal(Number(now.today.confirmed_amount), Number(before.today.confirmed_amount) + 50);
    assert.equal(now.today.confirmed_orders, before.today.confirmed_orders + 1);
    // Claves anteriores intactas (compatibilidad con la app desplegada).
    for (const key of ["orders", "cancelled", "amount", "average_ticket"]) assert.ok(key in now.today, key);
    assert.equal((await ctx.as("employee", `select public.admin_dashboard($1, 'America/Merida', array['new']::order_status[])`, [BRANCH])).code, "42501");
  });

  test("push: un evento por solicitud; el reclamo indica WhatsApp y modalidad NULL, sin PII", async () => {
    await ctx.db.query(`select private.set_push_dispatch_secret($1)`, [SECRET]);
    const { productId } = await makeProduct("25.00");
    const { receipt } = await whatsappOrder([{ product_id: productId, quantity: 1 }], 25);
    assert.equal(await count(`select count(*) as n from private.order_push_events where order_id = $1`, [receipt.order_id]), 1);
    const claimed = (await ctx.as("anon", `select public.claim_order_push($1, $2) as r`, [receipt.order_id, SECRET], { persist: true })).rows[0].r;
    assert.equal(claimed.source, "whatsapp");
    assert.equal(claimed.delivery_type, null);
    assert.equal(claimed.folio, receipt.folio);
    assert.deepEqual(Object.keys(claimed).sort(), ["delivery_type", "folio", "order_id", "source", "subscriptions", "total"]);
    assert.equal((await ctx.as("anon", `select public.claim_order_push($1, $2) as r`, [receipt.order_id, SECRET], { persist: true })).rows[0].r, null, "una sola vez");
  });

  test("Realtime: un Broadcast privado mínimo por solicitud (sin PII); solo admins lo reciben", async () => {
    const { productId } = await makeProduct("25.00");
    const { receipt } = await whatsappOrder([{ product_id: productId, quantity: 1 }], 25);
    const messages = (await ctx.db.query(`select topic, event, payload, private from realtime.messages where payload->>'order_id' = $1`, [receipt.order_id])).rows;
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], { topic: "admin:orders", event: "order_created", payload: { order_id: receipt.order_id, folio: receipt.folio }, private: true });
    const asAdmin = await ctx.as("admin", `select count(*)::int as n from realtime.messages where payload->>'order_id' = $1`, [receipt.order_id], { settings: { "realtime.topic": "admin:orders" } });
    const asEmployee = await ctx.as("employee", `select count(*)::int as n from realtime.messages where payload->>'order_id' = $1`, [receipt.order_id], { settings: { "realtime.topic": "admin:orders" } });
    assert.equal(asAdmin.rows[0].n, 1);
    assert.equal(asEmployee.rows[0].n, 0);
  });
});
