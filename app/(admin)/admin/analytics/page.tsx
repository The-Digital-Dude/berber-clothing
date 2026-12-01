import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { redirect } from "next/navigation"
import AnalyticsDashboard from "./AnalyticsDashboard"
import { dhakaDateKey, loadOrders, rangeFor, summarize, dailyNetSales } from "@/lib/metrics"

export const dynamic = "force-dynamic"

export default async function AnalyticsPage() {
  const { error } = await requireAdmin()
  if (error) redirect("/admin/login")

  // Same Dhaka calendar-day windows and sales definition as Dashboard/Reports/Inventory (lib/metrics.ts)
  const { from: d30, to: windowEnd } = rangeFor(30)
  const { from: d7 } = rangeFor(7)
  const { from: d90 } = rangeFor(90)

  const [
    // Funnel: last 30 days
    funnelCounts,
    // Top products by page views (last 30 days)
    topProductViews,
    // Top products by add-to-cart (last 30 days)
    topProductCart,
    // Top searches (all time, top 20)
    topSearches,
    // Zero-result searches (last 30 days)
    zeroResultSearches,
    // Order counts by status
    ordersByStatus,
    // New customers last 30d
    newCustomers,
    // Total customers
    totalCustomers,
    // Repeat customers (more than 1 order)
    repeatCustomers,
  ] = await Promise.all([
    prisma.funnelEvent.groupBy({
      by: ["event"],
      _count: { event: true },
      where: { createdAt: { gte: d30 } },
    }).catch(() => []),

    prisma.funnelEvent.groupBy({
      by: ["productId"],
      _count: { productId: true },
      where: { event: "page_view", productId: { not: null }, createdAt: { gte: d30 } },
      orderBy: { _count: { productId: "desc" } },
      take: 8,
    }).catch(() => []),

    prisma.funnelEvent.groupBy({
      by: ["productId"],
      _count: { productId: true },
      where: { event: "add_to_cart", productId: { not: null }, createdAt: { gte: d30 } },
      orderBy: { _count: { productId: "desc" } },
      take: 8,
    }).catch(() => []),

    prisma.searchAnalytic.groupBy({
      by: ["query"],
      _count: { query: true },
      orderBy: { _count: { query: "desc" } },
      take: 20,
    }).catch(() => []),

    prisma.searchAnalytic.findMany({
      where: { resultsCount: 0, createdAt: { gte: d30 } },
      select: { query: true },
    }).then(rows => {
      const freq: Record<string, number> = {}
      for (const r of rows) freq[r.query] = (freq[r.query] ?? 0) + 1
      return Object.entries(freq)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([query, count]) => ({ query, count }))
    }).catch(() => []),

    prisma.order.groupBy({
      by: ["status"],
      where: { orderType: { not: "EXCHANGE" } },
      _count: { status: true },
    }).catch(() => []),

    prisma.user.count({ where: { role: "CUSTOMER", createdAt: { gte: d30 } } }).catch(() => 0),
    prisma.user.count({ where: { role: "CUSTOMER" } }).catch(() => 0),
    // Repeat customers: registered customers with more than one delivered order
    prisma.order.groupBy({
      by: ["userId"],
      where: { userId: { not: null }, status: { in: ["DELIVERED", "PARTIALLY_DELIVERED"] }, orderType: { not: "EXCHANGE" } },
      _count: { userId: true },
      having: { userId: { _count: { gt: 1 } } },
    }).then(r => r.length).catch(() => 0),
  ])

  // Sales: delivered orders only, net of discount, by order date
  const { orders: salesOrders, sources } = await loadOrders({ from: d90, to: windowEnd })
  const inWindow = (from: Date) => salesOrders.filter((o) => o.createdAt >= from)
  const sum7 = summarize(inWindow(d7), sources)
  const sum30 = summarize(inWindow(d30), sources)
  const sum90 = summarize(inWindow(d90), sources)
  const dailySales = dailyNetSales(inWindow(d30), sources)
  const revenue7d = { _sum: { total: Math.round(sum7.netSales) } }
  const revenue30d = { _sum: { total: Math.round(sum30.netSales) } }
  const revenue90d = { _sum: { total: Math.round(sum90.netSales) } }
  const aovData = { _avg: { total: sum30.aov }, _count: sum30.placed }

  // Build 30-day revenue chart (net sales per Dhaka day)
  const dayMs = 86400000
  const revenueByDay = Array.from({ length: 30 }, (_, i) => {
    const date = new Date(d30.getTime() + i * dayMs)
    const shifted = new Date(date.getTime() + 6 * 60 * 60 * 1000)
    return {
      date: shifted.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
      total: Math.round(dailySales[dhakaDateKey(date)] || 0),
    }
  })

  // Resolve product IDs → names
  const productIds = [
    ...new Set([
      ...topProductViews.map(r => r.productId!),
      ...topProductCart.map(r => r.productId!),
    ].filter(Boolean))
  ]
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true },
  }).catch(() => [])
  const productName = Object.fromEntries(products.map(p => [p.id, p.name]))

  const funnelMap = Object.fromEntries(funnelCounts.map(f => [f.event, f._count.event]))

  return (
    <AnalyticsDashboard
      revenueByDay={revenueByDay}
      revenue7d={Number(revenue7d._sum.total || 0)}
      revenue30d={Number(revenue30d._sum.total || 0)}
      revenue90d={Number(revenue90d._sum.total || 0)}
      aov={Math.round(Number(aovData._avg.total || 0))}
      orderCount30d={(aovData as any)._count ?? 0}
      newCustomers={newCustomers}
      totalCustomers={totalCustomers}
      repeatCustomers={repeatCustomers}
      funnelCounts={funnelMap}
      topProductViews={topProductViews.map(r => ({ name: productName[r.productId!] ?? r.productId!, count: r._count.productId }))}
      topProductCart={topProductCart.map(r => ({ name: productName[r.productId!] ?? r.productId!, count: r._count.productId }))}
      topSearches={topSearches.map(s => ({ query: s.query, count: s._count.query }))}
      zeroResultSearches={zeroResultSearches}
      ordersByStatus={ordersByStatus.map(o => ({ status: o.status, count: o._count.status }))}
    />
  )
}
