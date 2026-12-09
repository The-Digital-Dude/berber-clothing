import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { getCourierCostFromPayouts } from "@/lib/steadfast"
import { bucketOf, dailyNetSales, dhakaDateKey, loadOrders, rangeFor, saleLinesOf, summarize, valueOfOrder, type RangeKey } from "@/lib/metrics"

export const dynamic = "force-dynamic"

const RANGES: RangeKey[] = ["today", "7", "30", "90", "all"]
const METHOD_LABEL: Record<string, string> = { BKASH: "bKash", NAGAD: "Nagad", COD: "COD", UDDOKTAPAY: "UddoktaPay", SSLCOMMERZ: "SSLCommerz" }

export async function GET(req: Request) {
  const { error } = await requireAdmin()
  if (error) return error
  try {
    const { searchParams } = new URL(req.url)
    const requested = (searchParams.get("range") || "30") as RangeKey
    const range: RangeKey = RANGES.includes(requested) ? requested : "30"

    // Same window and same definitions as Dashboard, Analytics, Inventory,
    // Customers, Orders and Delivery (see lib/metrics.ts).
    const { from, to } = rangeFor(range)
    const { orders, sources } = await loadOrders({ from, to })
    const summary = summarize(orders, sources)

    const [newCustomers, expenses, courier] = await Promise.all([
      prisma.user.count({ where: { role: "CUSTOMER", createdAt: { gte: from, lt: to } } }),
      prisma.expense.findMany({ where: { date: { gte: from, lt: to } }, select: { amount: true, category: true } }),
      getCourierCostFromPayouts(from, to),
    ])

    // Payment methods and statuses cover the same placed orders (excluding exchange orders)
    // so they always add up to the Order Volume card.
    const placed = orders.filter((o) => o.orderType !== "EXCHANGE")
    const methodCounts: Record<string, number> = {}
    placed.forEach((o) => { methodCounts[o.paymentMethod] = (methodCounts[o.paymentMethod] || 0) + 1 })
    const paymentData = Object.entries(methodCounts).map(([m, value]) => ({ name: METHOD_LABEL[m] || m, value }))
    const statusData = Object.entries(summary.byStatus).map(([name, count]) => ({ name, count }))

    // Daily net sales (by order date, Dhaka). Zero days included for bounded ranges.
    const daily = dailyNetSales(orders, sources)
    const revenueData: { date: string; revenue: number }[] = []
    if (range === "all") {
      Object.entries(daily).sort((a, b) => a[0].localeCompare(b[0])).forEach(([date, revenue]) => revenueData.push({ date, revenue: Math.round(revenue) }))
    } else {
      for (let t = from.getTime(); t < to.getTime(); t += 86_400_000) {
        const key = dhakaDateKey(new Date(t))
        revenueData.push({ date: key, revenue: Math.round(daily[key] || 0) })
      }
    }

    // Top products: delivered units only
    const productStats: Record<string, { name: string; units: number; revenue: number }> = {}
    const names = new Map(
      (await prisma.orderItem.findMany({ where: { order: { createdAt: { gte: from, lt: to } } }, select: { productId: true, productName: true }, distinct: ["productId"] }))
        .map((r) => [r.productId, r.productName])
    )
    for (const o of orders) {
      for (const l of saleLinesOf(o, sources)) {
        const row = (productStats[l.productId] ||= { name: names.get(l.productId) || l.productId, units: 0, revenue: 0 })
        row.units += l.units
        row.revenue += l.price * l.units
      }
    }
    const topProducts = Object.values(productStats).sort((a, b) => b.revenue - a.revenue).slice(0, 10)

    const exportData = orders.map((o) => {
      const v = valueOfOrder(o, sources)
      return {
        OrderNumber: o.orderNumber,
        Date: o.createdAt,
        Status: o.status,
        PaymentMethod: o.paymentMethod,
        PaymentStatus: o.paymentStatus,
        Total: Number(o.total),
        Bucket: bucketOf(o),
        NetSales: Math.round(v.netSales),
      }
    })

    // P&L (all on the Sales definition)
    const totalExpenses = expenses.reduce((sum, e) => sum + Number(e.amount), 0)
    const expensesByCategory: Record<string, number> = {}
    expenses.forEach((e) => { expensesByCategory[e.category] = (expensesByCategory[e.category] || 0) + Number(e.amount) })
    const courierCost = courier?.cost ?? null
    const netProfit = summary.grossProfit - (courierCost ?? 0) - totalExpenses

    return NextResponse.json({
      range,
      window: { from, to },
      summary: {
        totalOrders: summary.placed,
        deliveredOrders: summary.deliveredOrders,
        totalRevenue: Math.round(summary.netSales), // Net Sales (delivered)
        averageOrderValue: summary.aov,
        newCustomers,
        pipelineCount: summary.pipelineCount,
        pipelineValue: Math.round(summary.pipelineValue),
        reviewCount: summary.reviewCount,
        reviewValue: Math.round(summary.reviewValue),
        cancelledCount: summary.cancelledCount,
        returnedCount: summary.returnedCount,
        orderValue: Math.round(summary.orderValue),
        deliveredValue: Math.round(summary.deliveredValue),
        deliveredShare: summary.orderValue > 0 ? (summary.deliveredValue / summary.orderValue) * 100 : 0,
      },
      pnl: {
        revenue: Math.round(summary.netSales),
        cogs: Math.round(summary.cogs),
        grossProfit: Math.round(summary.grossProfit),
        margin: summary.margin,
        courierCost: courierCost == null ? null : Math.round(courierCost),
        courierPayouts: courier?.payouts ?? 0,
        expenses: Math.round(totalExpenses),
        netProfit: Math.round(netProfit),
        expensesByCategory: Object.entries(expensesByCategory).map(([name, value]) => ({ name, value })),
      },
      reconciliation: {
        placed: summary.placed,
        delivered: summary.deliveredOrders,
        pipeline: summary.pipelineCount,
        needsReview: summary.reviewCount,
        cancelled: summary.cancelledCount,
        returned: summary.returnedCount,
        itemValue: Math.round(summary.grossSales),
        discount: Math.round(summary.discount),
        netSales: Math.round(summary.netSales),
        cogs: Math.round(summary.cogs),
        pipelineValue: Math.round(summary.pipelineValue),
        reviewValue: Math.round(summary.reviewValue),
        orderValue: Math.round(summary.orderValue),
        deliveredValue: Math.round(summary.deliveredValue),
        undeliveredValue: Math.round(summary.undeliveredValue),
        cancelledValue: Math.round(summary.cancelledValue),
        returnedValue: Math.round(summary.returnedValue),
        exchangeValue: Math.round(summary.exchangeValue),
      },
      paymentData,
      statusData,
      revenueData,
      topProducts,
      exportData,
    })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
