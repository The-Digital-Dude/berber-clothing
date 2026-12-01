import { NextRequest, NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/auth"
import { loadOrders, rangeFor, saleLinesOf } from "@/lib/metrics"

export async function GET(req: NextRequest) {
  const session = await requireAdmin()
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  // Delivered units only, same window and definitions as Reports (lib/metrics.ts)
  const days = Math.max(1, Math.min(365, Number(req.nextUrl.searchParams.get("days") || 30)))
  const { from: since, to } = rangeFor(days)
  const { orders, sources } = await loadOrders({ from: since, to })
  const stats = new Map<string, { revenue: number; units: number; orderIds: Set<string> }>()
  for (const o of orders) {
    for (const l of saleLinesOf(o, sources)) {
      const row = stats.get(l.productId) ?? { revenue: 0, units: 0, orderIds: new Set<string>() }
      row.revenue += l.price * l.units
      row.units += l.units
      row.orderIds.add(o.id)
      stats.set(l.productId, row)
    }
  }
  const topByRevenue = [...stats.entries()]
    .map(([productId, v]) => ({ productId, revenue: v.revenue, units: v.units, orders: v.orderIds.size }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 20)

  const productIds = topByRevenue.map(r => r.productId)
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, slug: true, images: { take: 1 } },
  })
  const productMap = Object.fromEntries(products.map(p => [p.id, p]))

  // Product views
  const views = await prisma.productView.groupBy({
    by: ["productId"],
    where: { productId: { in: productIds }, createdAt: { gte: since } },
    _count: { id: true },
  })
  const viewMap = Object.fromEntries(views.map(v => [v.productId, v._count.id]))

  const rows = topByRevenue.map(r => ({
    product: productMap[r.productId] || { id: r.productId, name: "Unknown", slug: "" },
    revenue: r.revenue,
    unitsSold: r.units,
    orders: r.orders,
    views: viewMap[r.productId] || 0,
    conversionRate: viewMap[r.productId]
      ? ((r.orders / viewMap[r.productId]) * 100).toFixed(1) + "%"
      : "—",
  }))

  return NextResponse.json({ rows, period: `last ${days} days` })
}
