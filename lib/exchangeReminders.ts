import prisma from "@/lib/prisma"
import { createAdminNotification } from "@/lib/adminNotifications"

// An exchange parcel marked DELIVERED should have brought the worn item back
// in the same visit. If it still isn't marked received after this many days,
// flag it.
const RETURN_OVERDUE_DAYS = 3
// Once the worn item is received, the price-difference refund should be paid
// within this many days.
const REFUND_OVERDUE_DAYS = 2
const CHECK_EVERY_MS = 10 * 60 * 1000

let lastCheck = 0

/**
 * Raises bell notifications for exchanges whose worn item or refund is
 * overdue. There is no scheduler for this app's cron endpoints on our side, so
 * this runs lazily whenever an admin loads their notifications (throttled),
 * and each exchange is only ever notified once per kind (deduped on
 * type + entityId). Never throws.
 */
export async function raiseExchangeReminders(): Promise<void> {
  if (Date.now() - lastCheck < CHECK_EVERY_MS) return
  lastCheck = Date.now()
  try {
    const day = 24 * 60 * 60 * 1000
    const returnCutoff = new Date(Date.now() - RETURN_OVERDUE_DAYS * day)
    const refundCutoff = new Date(Date.now() - REFUND_OVERDUE_DAYS * day)

    const [returnOverdue, refundOverdue] = await Promise.all([
      prisma.order.findMany({
        where: { orderType: "EXCHANGE", status: "DELIVERED", exchangeReturnStatus: "PENDING_PICKUP", updatedAt: { lte: returnCutoff } },
        select: { id: true, orderNumber: true, shippingName: true },
        take: 50,
      }),
      prisma.order.findMany({
        where: {
          orderType: "EXCHANGE",
          status: { not: "CANCELLED" },
          exchangeReturnStatus: "RECEIVED",
          exchangeRefundAmount: { gt: 0 },
          exchangeRefundPaidAt: null,
          updatedAt: { lte: refundCutoff },
        },
        select: { id: true, orderNumber: true, shippingName: true, exchangeRefundAmount: true },
        take: 50,
      }),
    ])

    const ids = [...returnOverdue, ...refundOverdue].map((o) => o.id)
    if (ids.length === 0) return
    const existing = await prisma.adminNotification.findMany({
      where: { type: { in: ["exchange_return_overdue", "exchange_refund_overdue"] }, entityId: { in: ids } },
      select: { type: true, entityId: true },
    })
    const seen = new Set(existing.map((n) => `${n.type}:${n.entityId}`))

    for (const o of returnOverdue) {
      if (seen.has(`exchange_return_overdue:${o.id}`)) continue
      await createAdminNotification({
        type: "exchange_return_overdue",
        title: "Exchange: worn item not received",
        message: `${o.orderNumber} (${o.shippingName}) was delivered over ${RETURN_OVERDUE_DAYS} days ago but the worn item hasn't been marked received.`,
        link: `/admin/orders/${o.id}`,
        entityId: o.id,
      })
    }
    for (const o of refundOverdue) {
      if (seen.has(`exchange_refund_overdue:${o.id}`)) continue
      await createAdminNotification({
        type: "exchange_refund_overdue",
        title: "Exchange: refund overdue",
        message: `${o.orderNumber}: refund of Tk ${Math.round(Number(o.exchangeRefundAmount))} to ${o.shippingName} is still unpaid.`,
        link: `/admin/orders/${o.id}`,
        entityId: o.id,
      })
    }
  } catch (err) {
    console.error("raiseExchangeReminders failed", err)
  }
}
