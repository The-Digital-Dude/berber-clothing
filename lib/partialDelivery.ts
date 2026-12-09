import prisma from "@/lib/prisma"
import { sendDeliveredPurchases } from "@/lib/metaPurchase"
import { createAdminNotification } from "@/lib/adminNotifications"
import { sendOrderStatusUpdate } from "@/lib/email"
import { getCollectedAmountFromPayouts } from "@/lib/steadfast"

export const PARTIAL_STATUS = "PARTIALLY_DELIVERED"
const MAX_COMBINATIONS = 20000

/**
 * Payment status of a PARTIALLY delivered COD order. The order is never "paid in
 * full": an earlier rider-only "delivered" update could mark it PAID before
 * Steadfast revised it to partial. PARTIAL means part of the cash was
 * collected (or is not known yet); UNPAID means the courier collected no more
 * than the delivery charge, so nothing for the goods.
 */
export function partialPaymentStatus(shippingCharge: any, collected: number | null): "PARTIAL" | "UNPAID" {
  if (collected != null && collected <= (Number(shippingCharge) || 0)) return "UNPAID"
  return "PARTIAL"
}

type MatchItem = { id: string; quantity: number; price: number }
export type MatchResult =
  | { kind: "unique"; quantities: Record<string, number> }
  | { kind: "ambiguous"; count: number }
  | { kind: "none" }

/**
 * Steadfast reports a partial delivery per PARCEL: the cash it collected, not
 * which items the customer kept. This looks for the one combination of
 * delivered quantities whose value equals the collected cash. The customer may
 * also have paid the shipping charge, and deposits/advances already paid come
 * off the cash due, so those are tried as offsets. Only a single matching
 * combination counts; anything else is left for a person to decide.
 */
export function matchDeliveredItems(
  items: MatchItem[],
  collected: number,
  opts: { shippingCharge?: number; prepaid?: number } = {}
): MatchResult {
  const prepaid = opts.prepaid ?? 0
  const shipping = opts.shippingCharge ?? 0
  const base = Math.round(collected + prepaid)
  const targets = new Set([base, Math.round(base - shipping)].filter((t) => t > 0))
  if (targets.size === 0 || items.length === 0) return { kind: "none" }

  let combos = 1
  for (const it of items) combos *= it.quantity + 1
  if (combos > MAX_COMBINATIONS) return { kind: "none" }

  const found: number[][] = []
  const cur: number[] = new Array(items.length).fill(0)
  const walk = (i: number, sum: number) => {
    if (i === items.length) {
      const allZero = cur.every((q) => q === 0)
      const allFull = cur.every((q, idx) => q === items[idx].quantity)
      if (!allZero && !allFull && targets.has(Math.round(sum))) found.push([...cur])
      return
    }
    for (let q = 0; q <= items[i].quantity; q++) {
      cur[i] = q
      walk(i + 1, sum + q * items[i].price)
    }
    cur[i] = 0
  }
  walk(0, 0)

  if (found.length === 1) {
    return { kind: "unique", quantities: Object.fromEntries(items.map((it, idx) => [it.id, found[0][idx]])) }
  }
  return found.length === 0 ? { kind: "none" } : { kind: "ambiguous", count: found.length }
}

type OrderForMatch = {
  items: { id: string; quantity: number; price: any }[]
  shippingCharge: any
  depositPaid: boolean
  depositAmount: any
  advancePaid: boolean
  advanceCharge: any
}

export function suggestForOrder(order: OrderForMatch, collected: number): MatchResult {
  const prepaid =
    (order.depositPaid ? Number(order.depositAmount) || 0 : 0) + (order.advancePaid ? Number(order.advanceCharge) || 0 : 0)
  return matchDeliveredItems(
    order.items.map((i) => ({ id: i.id, quantity: i.quantity, price: Number(i.price) })),
    collected,
    { shippingCharge: Number(order.shippingCharge) || 0, prepaid }
  )
}

/**
 * Settles a partial delivery: records how many units of each line were
 * delivered, returns the undelivered units to stock, marks the COD as only
 * partly paid, and tells the customer. Runs once per order (guarded by
 * partialItemsConfirmed), so webhook retries can't double-restock.
 */
export async function confirmPartialDelivery(
  orderId: string,
  quantities: Record<string, number>,
  collectedAmount: number | null,
  source: "auto" | "admin"
): Promise<{ ok: true } | { ok: false; error: string }> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, user: { select: { email: true, name: true } } },
  })
  if (!order) return { ok: false, error: "Order not found" }
  if (order.partialItemsConfirmed) return { ok: false, error: "This partial delivery was already settled" }
  if (order.status !== PARTIAL_STATUS) return { ok: false, error: "Order is not marked as partially delivered" }

  for (const it of order.items) {
    const q = quantities[it.id]
    if (!Number.isInteger(q) || q < 0 || q > it.quantity) {
      return { ok: false, error: `Invalid delivered quantity for ${it.productName}` }
    }
  }
  const deliveredAny = order.items.some((it) => quantities[it.id] > 0)
  if (!deliveredAny) {
    return { ok: false, error: "Nothing was delivered. Cancel or return the order instead." }
  }
  const deliveredAll = order.items.every((it) => quantities[it.id] === it.quantity)
  const isCod = order.paymentMethod === "COD"
  const cash = collectedAmount != null && collectedAmount >= 0 ? collectedAmount : null

  const delivered = order.items.filter((i) => quantities[i.id] > 0).map((i) => `${quantities[i.id]}x ${i.productName} (${i.size})`)
  const returned = order.items.filter((i) => quantities[i.id] < i.quantity).map((i) => `${i.quantity - quantities[i.id]}x ${i.productName} (${i.size})`)

  const settled = await prisma.$transaction(async (tx) => {
    // Claim the settlement; a concurrent/retried call finds count 0 and stops.
    const claim = await tx.order.updateMany({
      where: { id: orderId, partialItemsConfirmed: false },
      data: {
        partialItemsConfirmed: true,
        partialCollectedAmount: cash,
        ...(deliveredAll
          ? { status: "DELIVERED", ...(isCod ? { paymentStatus: "PAID" } : {}) }
          : isCod ? { paymentStatus: partialPaymentStatus(order.shippingCharge, cash) } : {}),
      },
    })
    if (claim.count === 0) return false

    for (const it of order.items) {
      const delivered = quantities[it.id]
      await tx.orderItem.update({ where: { id: it.id }, data: { deliveredQuantity: delivered } })
      const back = it.quantity - delivered
      if (back > 0) {
        await tx.productVariant.update({ where: { id: it.variantId }, data: { stock: { increment: back } } })
      }
    }
    await tx.orderStatusLog.create({
      data: {
        orderId,
        status: deliveredAll ? "DELIVERED" : PARTIAL_STATUS,
        note: `Partial delivery settled (${source === "auto" ? "auto-matched from collected cash" : "confirmed by admin"}). Delivered: ${delivered.join(", ")}.${returned.length ? ` Returned and restocked: ${returned.join(", ")}.` : ""}${cash != null ? ` Cash collected: Tk ${Math.round(cash)}.` : ""}`,
      },
    })
    return true
  })
  if (!settled) return { ok: false, error: "This partial delivery was already settled" }

  const email = order.guestEmail || order.user?.email
  if (email) {
    sendOrderStatusUpdate({
      to: email,
      customerName: order.shippingName || order.user?.name || "there",
      orderNumber: order.orderNumber,
      status: deliveredAll ? "DELIVERED" : PARTIAL_STATUS,
      note: deliveredAll
        ? null
        : `Delivered: ${delivered.join(", ")}.${returned.length ? ` Not delivered and returning to us: ${returned.join(", ")}.` : ""}${cash != null ? ` Cash collected by the courier: Tk ${Math.round(cash)}.` : ""}`,
    }).catch(() => {})
  }
  // Tell Meta about the real delivered value (see lib/metaPurchase.ts)
  await sendDeliveredPurchases(5).catch(() => {})
  return { ok: true }
}

/**
 * Called when Steadfast CONFIRMS a partial delivery (not the rider-only
 * "approval pending" state). Puts the order into PARTIALLY_DELIVERED, then,
 * when the collected cash is known and matches exactly one set of items,
 * settles it automatically. Otherwise raises an admin notification to finish
 * it by hand. Safe to call repeatedly.
 */
export async function handleCourierPartialDelivery(orderId: string, collectedAmount: number | null): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } })
  if (!order || order.partialItemsConfirmed) return

  if (order.status !== PARTIAL_STATUS) {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: PARTIAL_STATUS,
        ...(collectedAmount != null ? { partialCollectedAmount: collectedAmount } : {}),
        ...(order.paymentMethod === "COD" ? { paymentStatus: partialPaymentStatus(order.shippingCharge, collectedAmount) } : {}),
      },
    })
    await prisma.orderStatusLog.create({
      data: { orderId, status: PARTIAL_STATUS, note: "Steadfast reported a partial delivery" },
    }).catch(() => {})
  } else if (collectedAmount != null && order.partialCollectedAmount == null) {
    await prisma.order.update({ where: { id: orderId }, data: { partialCollectedAmount: collectedAmount } })
  }

  let cash = collectedAmount ?? (order.partialCollectedAmount != null ? Number(order.partialCollectedAmount) : null)
  if (cash == null) cash = await lookupCollectedFromPayouts(orderId)
  if (cash != null) {
    const match = suggestForOrder(order, cash)
    if (match.kind === "unique") {
      const done = await confirmPartialDelivery(orderId, match.quantities, cash, "auto")
      if (done.ok) return
    }
  }

  const already = await prisma.adminNotification.findFirst({ where: { type: "partial_delivery_review", entityId: orderId }, select: { id: true } })
  if (already) return
  await createAdminNotification({
    type: "partial_delivery_review",
    title: "Partial delivery needs review",
    message: `${order.orderNumber} (${order.shippingName}) was partially delivered by Steadfast. ${cash != null ? `Collected Tk ${Math.round(cash)}, but the delivered items couldn't be matched exactly.` : "Enter the cash collected and confirm which items were delivered."}`,
    link: `/admin/orders/${orderId}`,
    entityId: orderId,
  })
}

/** Looks up the order's Steadfast consignment in payouts; stores the amount if found. */
export async function lookupCollectedFromPayouts(orderId: string): Promise<number | null> {
  const delivery = await prisma.delivery.findUnique({ where: { orderId }, select: { consignmentId: true } })
  if (!delivery?.consignmentId) return null
  const amount = await getCollectedAmountFromPayouts(delivery.consignmentId)
  if (amount != null) {
    const o = await prisma.order.findUnique({ where: { id: orderId }, select: { paymentMethod: true, shippingCharge: true, status: true, partialItemsConfirmed: true } })
    await prisma.order.update({
      where: { id: orderId },
      data: {
        partialCollectedAmount: amount,
        ...(o && o.paymentMethod === "COD" && o.status === PARTIAL_STATUS && !o.partialItemsConfirmed
          ? { paymentStatus: partialPaymentStatus(o.shippingCharge, amount) }
          : {}),
      },
    })
  }
  return amount
}

const RECONCILE_EVERY_MS = 30 * 60 * 1000
let lastReconcile = 0

/**
 * Partial deliveries usually can't be settled on the day: Steadfast only
 * reports the collected cash once the parcel is in a payout. This re-checks
 * unsettled partial orders and settles the ones whose items now match.
 * Runs lazily when admins load notifications (throttled). Never throws.
 */
export async function reconcilePartialDeliveries(): Promise<void> {
  if (Date.now() - lastReconcile < RECONCILE_EVERY_MS) return
  lastReconcile = Date.now()
  try {
    const orders = await prisma.order.findMany({
      where: { status: PARTIAL_STATUS, partialItemsConfirmed: false, orderType: { not: "EXCHANGE" } },
      include: { items: true },
      take: 20,
    })
    for (const order of orders) {
      const cash = order.partialCollectedAmount != null ? Number(order.partialCollectedAmount) : await lookupCollectedFromPayouts(order.id)
      if (cash == null) continue
      const match = suggestForOrder(order, cash)
      if (match.kind === "unique") await confirmPartialDelivery(order.id, match.quantities, cash, "auto")
    }
  } catch (err) {
    console.error("reconcilePartialDeliveries failed", err)
  }
}
