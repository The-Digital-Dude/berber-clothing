import prisma from "@/lib/prisma"

/**
 * ONE source of truth for every sales number in the admin (Dashboard,
 * Analytics, Reports, Inventory, Customers, Orders, Delivery).
 *
 * Definitions (agreed with the store owner):
 *  - SALES = delivered orders only: DELIVERED, plus the delivered share of a
 *    settled PARTIALLY_DELIVERED order. Cancelled and returned never count.
 *  - NET SALES = item value minus discount. Shipping and gift-wrap charges are
 *    NOT revenue.
 *  - PIPELINE = placed but not delivered yet (PENDING/CONFIRMED/PROCESSING/
 *    PACKED/SHIPPED). Shown separately, never added to sales.
 *  - NEEDS REVIEW = PARTIALLY_DELIVERED not yet settled. Counted as sales only
 *    for the cash the courier collected (minus the shipping charge) when
 *    that is known; the rest of the order sits in review.
 *  - A sale belongs to the day the ORDER WAS PLACED, in Asia/Dhaka time.
 *  - "Last N days" means today plus the previous N-1 calendar days (Dhaka).
 *  - Exchange orders are not orders/sales of their own: they add only the
 *    price difference (and never inflate order counts).
 */

import { DHAKA_OFFSET_MS, dhakaDateKey, dhakaStartOfDay } from "@/lib/dhaka"
export { dhakaDateKey, dhakaStartOfDay }

export type RangeKey = "today" | "7" | "30" | "90" | "all"

/** Calendar-day window: today + previous (days-1) days, Dhaka time. `to` is exclusive (start of tomorrow). */
export function rangeFor(range: RangeKey | number, now: Date = new Date()): { from: Date; to: Date } {
  const todayStart = dhakaStartOfDay(now)
  const to = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000)
  if (range === "all") return { from: new Date(0), to }
  const days = range === "today" ? 1 : Number(range)
  return { from: new Date(todayStart.getTime() - (days - 1) * 24 * 60 * 60 * 1000), to }
}

// ---------------------------------------------------------------------------

const PIPELINE_STATUSES = ["PENDING", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED"]

export type MetricOrder = {
  id: string
  orderNumber?: string
  createdAt: Date
  status: string
  orderType: string
  subtotal: any
  discount: any
  shippingCharge: any
  total: any
  paymentMethod: string
  paymentStatus: string
  userId?: string | null
  partialItemsConfirmed: boolean
  partialCollectedAmount: any
  items: {
    productId: string
    quantity: number
    deliveredQuantity: number | null
    price: any
    exchangeReplacesItemId: string | null
    exchangeReturnStatus: string | null
    variant?: { costPrice: any } | null
  }[]
}

type ExchangeSource = { productId: string; variant?: { costPrice: any } | null }

export type OrderBucket = "SALE" | "REVIEW" | "PIPELINE" | "CANCELLED" | "RETURNED"

export type OrderValue = {
  bucket: OrderBucket
  /** item value minus discount that counts as a sale (delivered share) */
  netSales: number
  /** item value (before discount) that counts as a sale */
  grossSales: number
  discount: number
  cogs: number
  units: number
  /** item value minus discount sitting in pipeline / needs review (not yet a sale) */
  openValue: number
}

const n = (x: any) => Number(x || 0)

const itemValue = (o: MetricOrder) => o.items.reduce((s, i) => s + n(i.price) * i.quantity, 0)
const unitsOf = (i: MetricOrder["items"][number]) => i.deliveredQuantity ?? i.quantity
const lineCost = (i: MetricOrder["items"][number], units: number) => units * n(i.variant?.costPrice)

export function bucketOf(o: MetricOrder): OrderBucket {
  if (o.status === "CANCELLED") return "CANCELLED"
  if (o.status === "RETURNED") return "RETURNED"
  if (o.status === "DELIVERED") return "SALE"
  if (o.status === "PARTIALLY_DELIVERED") return o.partialItemsConfirmed ? "SALE" : "REVIEW"
  return "PIPELINE"
}

/** Value of one order under the shared definitions. */
export function valueOfOrder(o: MetricOrder, sources: Map<string, ExchangeSource>): OrderValue {
  const bucket = bucketOf(o)
  const discount = n(o.discount)
  const empty: OrderValue = { bucket, netSales: 0, grossSales: 0, discount: 0, cogs: 0, units: 0, openValue: 0 }
  if (bucket === "CANCELLED" || bucket === "RETURNED") return empty

  const isExchange = o.orderType === "EXCHANGE"
  // Exchange orders: revenue is only the extra money charged (stored as subtotal);
  // a like-for-like swap is not a new sale, a different product or extra item is.
  const lines = isExchange
    ? o.items.filter((i) => !i.exchangeReplacesItemId || sources.get(i.exchangeReplacesItemId)?.productId !== i.productId)
    : o.items
  const restockedCostBack = isExchange
    ? o.items.reduce((sum, i) => {
        const src = i.exchangeReplacesItemId ? sources.get(i.exchangeReplacesItemId) : null
        if (!src || src.productId === i.productId || i.exchangeReturnStatus !== "RECEIVED_RESTOCKED") return sum
        return sum + i.quantity * n(src.variant?.costPrice)
      }, 0)
    : 0

  const gross = isExchange ? n(o.subtotal) : itemValue(o)
  const full = Math.max(0, gross - discount)

  if (bucket === "PIPELINE") return { ...empty, openValue: full }

  if (bucket === "REVIEW") {
    // Unsettled partial delivery: only cash the courier is known to have
    // collected (net of the delivery charge) counts, scaled onto the order.
    const collected = o.partialCollectedAmount != null ? n(o.partialCollectedAmount) : null
    const counted = collected == null ? 0 : Math.min(full, Math.max(0, collected - n(o.shippingCharge)))
    const share = full > 0 ? counted / full : 0
    const cogsFull = lines.reduce((s, i) => s + lineCost(i, i.quantity), 0)
    return {
      bucket,
      netSales: counted,
      grossSales: gross * share,
      discount: discount * share,
      cogs: cogsFull * share,
      units: Math.round(lines.reduce((s, i) => s + i.quantity, 0) * share),
      openValue: Math.max(0, full - counted),
    }
  }

  // SALE: DELIVERED, or a settled partial (delivered units only)
  const ordered = itemValue(o)
  const deliveredShare =
    !isExchange && o.status === "PARTIALLY_DELIVERED" && ordered > 0
      ? o.items.reduce((s, i) => s + n(i.price) * unitsOf(i), 0) / ordered
      : 1
  const cogs = lines.reduce((s, i) => s + lineCost(i, unitsOf(i)), 0) - restockedCostBack
  return {
    bucket,
    netSales: full * deliveredShare,
    grossSales: gross * deliveredShare,
    discount: discount * deliveredShare,
    cogs,
    units: lines.reduce((s, i) => s + unitsOf(i), 0),
    openValue: 0,
  }
}

/** Lines that count as sold units for an order (delivered units only), for per-product reports. */
export function saleLinesOf(
  o: MetricOrder,
  sources: Map<string, ExchangeSource>
): { productId: string; units: number; price: number; cost: number }[] {
  if (bucketOf(o) !== "SALE") return []
  const lines =
    o.orderType === "EXCHANGE"
      ? o.items.filter((i) => !i.exchangeReplacesItemId || sources.get(i.exchangeReplacesItemId)?.productId !== i.productId)
      : o.items
  return lines.map((i) => ({ productId: i.productId, units: unitsOf(i), price: n(i.price), cost: n(i.variant?.costPrice) }))
}

export type SalesSummary = {
  /** orders placed in the window, excluding exchange orders (all statuses) */
  placed: number
  byStatus: Record<string, number>
  /** orders that count as sales (delivered / settled partial), excluding exchange orders */
  deliveredOrders: number
  netSales: number
  grossSales: number
  discount: number
  cogs: number
  grossProfit: number
  margin: number
  units: number
  aov: number
  pipelineCount: number
  pipelineValue: number
  reviewCount: number
  reviewValue: number
  cancelledCount: number
  returnedCount: number
  /** booked value of everything placed (items - discount), for the reconciliation tie-out */
  bookedValue: number
  /** Total Order Value: items - discount of EVERY order placed (all statuses, no exchange orders, no shipping). */
  orderValue: number
  /** Total Delivered Value: the delivered part of those same orders (delivered + delivered share of partials). */
  deliveredValue: number
  /** value of cancelled orders */
  cancelledValue: number
  /** value of returned orders */
  returnedValue: number
  /** value of the undelivered units of settled partial deliveries */
  undeliveredValue: number
  /** extra money from exchange orders (counted in netSales, not in orderValue/deliveredValue) */
  exchangeValue: number
}

export function summarize(orders: MetricOrder[], sources: Map<string, ExchangeSource>): SalesSummary {
  const s: SalesSummary = {
    placed: 0, byStatus: {}, deliveredOrders: 0, netSales: 0, grossSales: 0, discount: 0, cogs: 0, grossProfit: 0,
    margin: 0, units: 0, aov: 0, pipelineCount: 0, pipelineValue: 0, reviewCount: 0, reviewValue: 0,
    cancelledCount: 0, returnedCount: 0, bookedValue: 0,
    orderValue: 0, deliveredValue: 0, cancelledValue: 0, returnedValue: 0, undeliveredValue: 0, exchangeValue: 0,
  }
  for (const o of orders) {
    const isExchange = o.orderType === "EXCHANGE"
    if (!isExchange) {
      s.placed++
      s.byStatus[o.status] = (s.byStatus[o.status] || 0) + 1
    }
    const v = valueOfOrder(o, sources)
    s.netSales += v.netSales
    s.grossSales += v.grossSales
    s.discount += v.discount
    s.cogs += v.cogs
    s.units += v.units
    if (isExchange) { s.exchangeValue += v.netSales; continue }
    const full = Math.max(0, itemValue(o) - n(o.discount))
    s.orderValue += full
    s.deliveredValue += v.netSales
    if (v.bucket === "CANCELLED") s.cancelledValue += full
    if (v.bucket === "RETURNED") s.returnedValue += full
    if (v.bucket === "SALE") s.undeliveredValue += Math.max(0, full - v.netSales)
    if (v.bucket === "SALE") s.deliveredOrders++
    if (v.bucket === "PIPELINE") { s.pipelineCount++; s.pipelineValue += v.openValue }
    if (v.bucket === "REVIEW") { s.reviewCount++; s.reviewValue += v.openValue }
    if (v.bucket === "CANCELLED") s.cancelledCount++
    if (v.bucket === "RETURNED") s.returnedCount++
    if (v.bucket !== "CANCELLED" && v.bucket !== "RETURNED") {
      s.bookedValue += Math.max(0, itemValue(o) - n(o.discount))
    }
  }
  s.grossProfit = s.netSales - s.cogs
  s.margin = s.netSales > 0 ? (s.grossProfit / s.netSales) * 100 : 0
  s.aov = s.deliveredOrders > 0 ? s.netSales / s.deliveredOrders : 0
  return s
}

/** Net sales per Dhaka calendar day (by order date). */
export function dailyNetSales(orders: MetricOrder[], sources: Map<string, ExchangeSource>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const o of orders) {
    const v = valueOfOrder(o, sources)
    if (v.netSales <= 0) continue
    const key = dhakaDateKey(o.createdAt)
    out[key] = (out[key] || 0) + v.netSales
  }
  return out
}

const ORDER_INCLUDE = {
  items: {
    select: {
      productId: true,
      quantity: true,
      deliveredQuantity: true,
      price: true,
      exchangeReplacesItemId: true,
      exchangeReturnStatus: true,
      variant: { select: { costPrice: true } },
    },
  },
} as const

/** Loads the orders (and exchange source lines) for a window, ready for summarize(). */
export async function loadOrders(opts: { from?: Date; to?: Date; where?: any } = {}): Promise<{
  orders: (MetricOrder & { createdAt: Date })[]
  sources: Map<string, ExchangeSource>
}> {
  const createdAt = opts.from || opts.to ? { ...(opts.from ? { gte: opts.from } : {}), ...(opts.to ? { lt: opts.to } : {}) } : undefined
  const orders = (await prisma.order.findMany({
    where: { ...(opts.where || {}), ...(createdAt ? { createdAt } : {}) },
    select: {
      id: true,
      orderNumber: true,
      createdAt: true,
      status: true,
      orderType: true,
      subtotal: true,
      discount: true,
      shippingCharge: true,
      total: true,
      paymentMethod: true,
      paymentStatus: true,
      userId: true,
      partialItemsConfirmed: true,
      partialCollectedAmount: true,
      ...ORDER_INCLUDE,
    },
  })) as any[]

  const sourceIds = orders.flatMap((o) =>
    o.orderType === "EXCHANGE" ? o.items.map((i: any) => i.exchangeReplacesItemId).filter((x: any): x is string => !!x) : []
  )
  const sourceRows = sourceIds.length
    ? await prisma.orderItem.findMany({
        where: { id: { in: sourceIds } },
        select: { id: true, productId: true, variant: { select: { costPrice: true } } },
      })
    : []
  return { orders, sources: new Map(sourceRows.map((r) => [r.id, r])) }
}

/** Convenience: summary for a window. */
export async function salesSummaryFor(range: RangeKey | number, now?: Date) {
  const { from, to } = rangeFor(range, now)
  const { orders, sources } = await loadOrders({ from, to })
  return { ...summarize(orders, sources), from, to }
}

// ---------------------------------------------------------------------------
// Delivery status vocabulary. The delivery table holds a mix of cases
// (DELIVERED, PARTIAL_DELIVERED, in_review, ...); every screen must bucket
// them the same way.

export type DeliveryBucket = "DELIVERED" | "PARTIAL" | "IN_TRANSIT" | "PENDING" | "HOLD" | "CANCELLED" | "RETURNED" | "FAILED"

export function deliveryBucket(status: string | null | undefined): DeliveryBucket {
  const s = String(status || "").toUpperCase().replace(/\s+/g, "_")
  if (s === "DELIVERED") return "DELIVERED"
  if (s === "PARTIAL_DELIVERED" || s === "PARTIAL_DELIVERED_PENDING" || s === "PARTIALLY_DELIVERED") return "PARTIAL"
  // DELIVERED_PENDING = rider says delivered, Steadfast has not confirmed yet
  if (s === "IN_TRANSIT" || s === "PICKED_UP" || s === "SHIPPED" || s === "DELIVERED_PENDING") return "IN_TRANSIT"
  if (s === "HOLD") return "HOLD"
  if (s === "CANCELLED") return "CANCELLED"
  if (s === "RETURNED" || s === "RETURN_APPROVAL_PENDING") return "RETURNED"
  if (s === "FAILED") return "FAILED"
  // pending / in_review / anything else Steadfast has not moved yet
  return "PENDING"
}
