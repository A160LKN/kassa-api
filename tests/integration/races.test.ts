/**
 * Гонки на настоящем PostgreSQL: такие ошибки не видны ни руками, ни в последовательных тестах —
 * только когда запросы приходят одновременно.
 */
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { idempotencyKeys, orders, seats } from '../../src/db/schema.js';
import { holdSeats } from '../../src/modules/seats.js';
import { createOrder, handlePaymentWebhook, sweep } from '../../src/modules/orders.js';
import { idempotent, sweepIdempotencyKeys } from '../../src/modules/idempotency.js';
import { AppError } from '../../src/lib/errors.js';
import { eventId, FakeGateway, makeApp, publishedEvent, register, type TestContext } from '../helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await makeApp();
});
afterEach(async () => {
  await ctx.app.close();
});

const outcome = (promises: Promise<unknown>[]) =>
  Promise.allSettled(promises).then((results) => ({
    ok: results.filter((r) => r.status === 'fulfilled').length,
    codes: results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as AppError).code] : [])),
  }));

it('50 покупателей одновременно берут одно место — достаётся ровно одному', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const seatId = event.seats[0]?.id ?? 0;
  const buyers = await Promise.all(Array.from({ length: 50 }, () => register(ctx.app)));

  const { ok, codes } = await outcome(buyers.map((b) => holdSeats(ctx.db, event.id, b.id, [seatId], 10)));

  expect(ok).toBe(1);
  expect(codes).toEqual(Array(49).fill('seats_unavailable'));
  const [seat] = await ctx.db.select().from(seats).where(eq(seats.id, seatId));
  expect(buyers.map((b) => b.id)).toContain(seat?.heldBy);
});

it('пересекающиеся наборы мест: всё или ничего, ни одно место не занято дважды', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const ids = event.seats.map((s) => s.id);
  const buyers = await Promise.all(Array.from({ length: 20 }, () => register(ctx.app)));

  // Каждый хочет три соседних места — наборы пересекаются
  await outcome(buyers.map((b, i) => holdSeats(ctx.db, event.id, b.id, ids.slice(i % 8, (i % 8) + 3), 10)));

  const held = await ctx.db.select().from(seats).where(eq(seats.status, 'held'));
  const perBuyer = new Map<number, number>();
  for (const seat of held) perBuyer.set(seat.heldBy ?? 0, (perBuyer.get(seat.heldBy ?? 0) ?? 0) + 1);
  expect([...perBuyer.values()].every((n) => n === 3)).toBe(true); // никто не получил «часть набора»
});

it('истёкшую бронь может взять другой покупатель', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const [first, second] = [await register(ctx.app), await register(ctx.app)];
  const seatId = event.seats[0]?.id ?? 0;
  await holdSeats(ctx.db, event.id, first.id, [seatId], 10);
  await expect(holdSeats(ctx.db, event.id, second.id, [seatId], 10)).rejects.toMatchObject({
    code: 'seats_unavailable',
  });

  await ctx.db
    .update(seats)
    .set({ holdExpiresAt: sql`now() - interval '1 second'` })
    .where(eq(seats.id, seatId));
  await expect(holdSeats(ctx.db, event.id, second.id, [seatId], 10)).resolves.toMatchObject({
    seatIds: [seatId],
  });
});

it('один Idempotency-Key, 10 одновременных запросов — заказ создаётся один раз', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const buyer = await register(ctx.app);
  const seatIds = [event.seats[0]?.id ?? 0];
  await holdSeats(ctx.db, event.id, buyer.id, seatIds, 10);

  const attempt = () =>
    idempotent(ctx.db, buyer.id, 'double-click-key', { seatIds }, async () => ({
      status: 201,
      body: await createOrder(ctx.db, buyer.id, event.id, seatIds, 15),
    }));
  const results = await Promise.allSettled(Array.from({ length: 10 }, attempt));

  const created = await ctx.db.select().from(orders);
  expect(created).toHaveLength(1);
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as AppError).code] : []));
  expect(errors.every((code) => code === 'idempotency_in_progress')).toBe(true);
});

it('брошенный ключ (процесс упал посреди запроса) не блокирует повтор навсегда', async () => {
  const buyer = await register(ctx.app);
  const action = () => Promise.resolve({ status: 201, body: { ok: true } });
  // Ключ занят, ответа нет: так выглядит запрос, процесс которого упал
  await ctx.db.insert(idempotencyKeys).values({
    userId: buyer.id,
    key: 'crashed-key',
    requestHash: 'x'.repeat(64),
    createdAt: new Date(Date.now() - 5 * 60_000),
  });
  await expect(idempotent(ctx.db, buyer.id, 'crashed-key', { a: 1 }, action)).resolves.toMatchObject({
    status: 201,
    replayed: false,
  });

  // Свежий ключ без ответа — тот же запрос ещё идёт: повтор честно получает 409
  const sameRequest = createHash('sha256')
    .update(JSON.stringify({ a: 1 }))
    .digest('hex');
  await ctx.db
    .insert(idempotencyKeys)
    .values({ userId: buyer.id, key: 'running-key', requestHash: sameRequest });
  await expect(idempotent(ctx.db, buyer.id, 'running-key', { a: 1 }, action)).rejects.toMatchObject({
    code: 'idempotency_in_progress',
  });
});

it('уборка удаляет ключи старше суток и оставляет свежие', async () => {
  const buyer = await register(ctx.app);
  const old = new Date(Date.now() - 25 * 3600_000);
  await ctx.db.insert(idempotencyKeys).values([
    { userId: buyer.id, key: 'old', requestHash: 'x'.repeat(64), statusCode: 201, createdAt: old },
    { userId: buyer.id, key: 'fresh', requestHash: 'x'.repeat(64), statusCode: 201 },
  ]);
  expect(await sweepIdempotencyKeys(ctx.db)).toBeGreaterThanOrEqual(1);
  const left = await ctx.db.select().from(idempotencyKeys).where(eq(idempotencyKeys.userId, buyer.id));
  expect(left.map((k) => k.key)).toEqual(['fresh']);
});

it('вебхук пришёл 5 раз одновременно — заказ оплачивается один раз', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const buyer = await register(ctx.app);
  const seatIds = [event.seats[0]?.id ?? 0];
  await holdSeats(ctx.db, event.id, buyer.id, seatIds, 10);
  const order = await createOrder(ctx.db, buyer.id, event.id, seatIds, 15);
  await ctx.db.update(orders).set({ paymentId: 'pay_1' }).where(eq(orders.id, order.id));

  const gateway = new FakeGateway();
  const payload = {
    event_id: eventId(),
    type: 'payment.succeeded' as const,
    payment_id: 'pay_1',
    order_id: order.id,
    amount: order.total,
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => handlePaymentWebhook(ctx.db, gateway, payload)),
  );

  expect(results.sort()).toEqual(['duplicate', 'duplicate', 'duplicate', 'duplicate', 'paid']);
  const [seat] = await ctx.db
    .select()
    .from(seats)
    .where(eq(seats.id, seatIds[0] ?? 0));
  expect(seat?.status).toBe('sold');
});

it('уборка освобождает истёкшие брони и заказы, а живые не трогает', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const buyer = await register(ctx.app);
  const [a, b, c] = event.seats.map((s) => s.id);
  await holdSeats(ctx.db, event.id, buyer.id, [a ?? 0, b ?? 0, c ?? 0], 10);
  const order = await createOrder(ctx.db, buyer.id, event.id, [a ?? 0], 15);
  await ctx.db
    .update(orders)
    .set({ expiresAt: sql`now() - interval '1 minute'` })
    .where(eq(orders.id, order.id));
  await ctx.db
    .update(seats)
    .set({ holdExpiresAt: sql`now() - interval '1 minute'` })
    .where(eq(seats.id, a ?? 0));
  await ctx.db
    .update(seats)
    .set({ holdExpiresAt: sql`now() - interval '1 minute'` })
    .where(eq(seats.id, b ?? 0));

  expect(await sweep(ctx.db)).toEqual({ orders: 1, seats: 2 });
  const after = await ctx.db.select().from(seats).where(eq(seats.eventId, event.id));
  expect(after.find((s) => s.id === c)?.status).toBe('held'); // живая бронь осталась
  expect(after.filter((s) => s.status === 'free')).toHaveLength(event.seats.length - 1);
  const [expired] = await ctx.db.select().from(orders).where(eq(orders.id, order.id));
  expect(expired?.status).toBe('expired');
  expect(await sweep(ctx.db)).toEqual({ orders: 0, seats: 0 }); // повторный запуск ничего не ломает
});

describe('уборка трогает только заказы, которые ждут оплаты', () => {
  /** Заказ на одно место, срок оплаты которого истёк два часа назад. */
  async function oldOrder(status: 'paid' | 'cancelled' | 'refunded', paymentId: string | null) {
    const organizer = await register(ctx.app, 'organizer');
    const event = await publishedEvent(ctx.app, organizer);
    const buyer = await register(ctx.app);
    const seatId = event.seats[0]?.id ?? 0;
    await holdSeats(ctx.db, event.id, buyer.id, [seatId], 10);
    const order = await createOrder(ctx.db, buyer.id, event.id, [seatId], 15);
    await ctx.db
      .update(orders)
      .set({ status, paymentId, expiresAt: sql`now() - interval '2 hours'` })
      .where(eq(orders.id, order.id));
    await ctx.db
      .update(seats)
      .set(
        status === 'paid'
          ? { status: 'sold', heldBy: null, holdExpiresAt: null }
          : { status: 'free', heldBy: null, holdExpiresAt: null, orderId: null },
      )
      .where(eq(seats.id, seatId));
    const read = async () => (await ctx.db.select().from(orders).where(eq(orders.id, order.id)))[0];
    return { organizer, event, order, read };
  }

  it.each([
    ['paid', 'pay_old'],
    ['cancelled', null],
    ['refunded', 'pay_old'],
  ] as const)('заказ %s со сроком оплаты 2 часа назад не меняется', async (status, paymentId) => {
    const { read } = await oldOrder(status, paymentId);
    const before = await read();

    expect(await sweep(ctx.db)).toEqual({ orders: 0, seats: 0 });
    expect(await read()).toEqual(before);
  });

  it('отмена события после уборки возвращает деньги за оплаченный заказ', async () => {
    const { organizer, event, order, read } = await oldOrder('paid', 'pay_old');
    await sweep(ctx.db);

    const response = await ctx.app.inject({
      method: 'POST',
      url: `/events/${event.id}/cancel`,
      headers: organizer.headers,
    });

    expect(response.json()).toEqual({ refunded: 1 });
    expect(ctx.gateway.refunds).toEqual([{ paymentId: 'pay_old', amount: order.total }]);
    expect((await read())?.status).toBe('refunded');
  });

  it('заказ с начатой оплатой ждёт вебхук час после срока и только потом истекает', async () => {
    const organizer = await register(ctx.app, 'organizer');
    const event = await publishedEvent(ctx.app, organizer);
    const buyer = await register(ctx.app);
    const seatId = event.seats[0]?.id ?? 0;
    await holdSeats(ctx.db, event.id, buyer.id, [seatId], 10);
    const order = await createOrder(ctx.db, buyer.id, event.id, [seatId], 15);
    const expiredAgo = (minutes: number) =>
      ctx.db
        .update(orders)
        .set({ paymentId: 'pay_slow', expiresAt: sql`now() - make_interval(mins => ${minutes})` })
        .where(eq(orders.id, order.id));

    await expiredAgo(30);
    expect((await sweep(ctx.db)).orders).toBe(0);
    await expiredAgo(120);
    expect((await sweep(ctx.db)).orders).toBe(1);
  });
});

it('база сама не даёт бронь без владельца или срока', async () => {
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  await expect(
    ctx.db
      .update(seats)
      .set({ status: 'held' })
      .where(eq(seats.id, event.seats[0]?.id ?? 0)),
  ).rejects.toMatchObject({ cause: { constraint: 'seats_hold_consistent' } });
});

it('фоновая уборка запускается по расписанию и останавливается', async () => {
  const { startSweeper } = await import('../../src/jobs/sweeper.js');
  const organizer = await register(ctx.app, 'organizer');
  const event = await publishedEvent(ctx.app, organizer);
  const buyer = await register(ctx.app);
  const seatId = event.seats[0]?.id ?? 0;
  await holdSeats(ctx.db, event.id, buyer.id, [seatId], 10);
  await ctx.db
    .update(seats)
    .set({ holdExpiresAt: sql`now() - interval '1 second'` })
    .where(eq(seats.id, seatId));
  const logged: unknown[] = [];
  const log = { info: (data: unknown) => logged.push(data), error: () => undefined } as never;

  const stop = startSweeper(ctx.db, ctx.gateway, 0.05, log);
  await expect.poll(() => logged.length, { timeout: 2000 }).toBeGreaterThan(0);
  stop();
  expect(logged[0]).toEqual({ orders: 0, seats: 1 });
});
