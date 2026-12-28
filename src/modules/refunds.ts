import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { orders } from '../db/schema.js';
import type { PaymentGateway } from '../gateway/gateway.js';

/**
 * Возврат денег по заказу с отметкой refund_pending. Отметка ставится в той же транзакции, что и статус
 * refunded, а снимается только после ответа шлюза: ошибка или перезапуск сервера возврат не потеряют.
 * SKIP LOCKED — два процесса не отправят один возврат одновременно.
 */
async function refundOrder(db: Database, gateway: PaymentGateway, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select({ paymentId: orders.paymentId, total: orders.total })
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.refundPending, true)))
      .for('update', { skipLocked: true });
    if (!order?.paymentId) return false;
    await gateway.refund(order.paymentId, order.total);
    await tx.update(orders).set({ refundPending: false }).where(eq(orders.id, id));
    return true;
  });
}

/** Возвраты по очереди. Ошибка одного не мешает остальным: его повторит уборка. */
export async function sendRefunds(db: Database, gateway: PaymentGateway, ids: string[]) {
  const done = { refunded: 0, failed: 0 };
  for (const id of ids) {
    try {
      if (await refundOrder(db, gateway, id)) done.refunded += 1;
    } catch {
      done.failed += 1;
    }
  }
  return done;
}

/** Повторить возвраты, которые шлюз ещё не принял. Самые старые — первыми. */
export async function sweepRefunds(db: Database, gateway: PaymentGateway) {
  const pending = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.refundPending, true))
    .orderBy(asc(orders.updatedAt))
    .limit(100);
  return sendRefunds(
    db,
    gateway,
    pending.map((o) => o.id),
  );
}
