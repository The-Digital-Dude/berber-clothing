import prisma from "@/lib/prisma"
import { sendPurchaseEvent } from "@/lib/metaConversionsApi"

/**
 * Meta Purchase events are sent ONLY once the courier has confirmed delivery,
 * with the value that was really delivered. Cancelled, returned and
 * undelivered parts of partial orders therefore never count as revenue (Meta
 * has no way to take a Purchase back once it is sent).
 *
 * Exactly-once: the order is claimed via metaPurchaseSentAt before sending;
 * a failed send releases the claim so the next sweep retries.
 */
export async function sendDeliveredPurchases(limit = 20): Promise<number> {
  const orders = await prisma.order.findMany({
    where: {
      metaPurchaseSentAt: null,
      orderType: { not: "EXCHANGE" },
      OR: [
        { status: "DELIVERED" },
        { status: "PARTIALLY_DELIVERED", partialItemsConfirmed: true },
      ],
    },
    take: limit,
    include: { items: true, user: { select: { id: true, email: true } } },
  })

  let sent = 0
  const pixel = await prisma.setting.findUnique({ where: { key: "meta_pixel_id" } }).catch(() => null)

  for (const o of orders) {
    const claim = await prisma.order.updateMany({
      where: { id: o.id, metaPurchaseSentAt: null },
      data: { metaPurchaseSentAt: new Date() },
    })
    if (claim.count === 0) continue

    const partial = o.status === "PARTIALLY_DELIVERED"
    const value = partial
      ? o.items.reduce((s, i) => s + Number(i.price) * (i.deliveredQuantity ?? 0), 0)
      : Number(o.total)
    const email = o.user?.email || o.guestEmail || null
    const isManual = /manual order/i.test(o.note || "") && !o.metaFbp && !o.metaClientIp

    if (value <= 0) continue // nothing delivered, nothing to report

    const ok = await sendPurchaseEvent({
      eventId: o.id,
      value,
      email,
      phone: o.shippingPhone,
      eventSourceUrl: `${process.env.NEXT_PUBLIC_SITE_URL || "https://www.berber.clothing"}/order/${o.orderNumber}`,
      clientIp: o.metaClientIp,
      userAgent: o.metaUserAgent,
      fbp: o.metaFbp,
      fbc: o.metaFbc,
      datasetId: pixel?.value || null,
      contentIds: o.items.map((i) => i.productId),
      externalId: o.userId || email || o.shippingPhone || null,
      fullName: o.shippingName,
      city: o.shippingDistrict,
      state: o.shippingDivision,
      actionSource: isManual ? "chat" : "website",
    })
    if (ok) sent++
    else await prisma.order.update({ where: { id: o.id }, data: { metaPurchaseSentAt: null } }).catch(() => {})
  }
  return sent
}

let lastRun = 0
/** Lazy trigger (no scheduler): called from the admin notifications poll, at most every 5 minutes. */
export async function sweepMetaPurchases(): Promise<void> {
  if (Date.now() - lastRun < 5 * 60 * 1000) return
  lastRun = Date.now()
  await sendDeliveredPurchases().catch((e) => console.error("sweepMetaPurchases failed", e))
}
