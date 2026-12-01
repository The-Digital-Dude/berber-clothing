import prisma from "@/lib/prisma"
import { dhakaStartOfDay, loadOrders, rangeFor, summarize } from "@/lib/metrics"
import { requireAdmin } from "@/lib/adminAuth"
import { redirect } from "next/navigation"
import InventoryBulkClient from "./InventoryBulkClient"

export const dynamic = "force-dynamic"

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<{ search?: string; status?: string; page?: string; limit?: string }>
}) {
  const { error } = await requireAdmin()
  if (error) redirect("/admin/login")

  const params = await searchParams
  const search = (params.search || "").trim()
  const status = (params.status || "all").trim()
  const page = Math.max(1, parseInt(params.page || "1", 10))
  const limit = Math.max(10, Math.min(100, parseInt(params.limit || "25", 10)))
  const skip = (page - 1) * limit

  const where: any = {
    ...(search
      ? {
          OR: [
            { product: { name: { contains: search, mode: "insensitive" } } },
            { sku: { contains: search, mode: "insensitive" } },
            { color: { contains: search, mode: "insensitive" } },
            { size: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(status === "out"
      ? { stock: 0 }
      : status === "low"
      ? { stock: { gt: 0, lt: 5 } }
      : status === "in"
      ? { stock: { gte: 5 } }
      : {}),
  }

  // Timeframe boundaries: Dhaka calendar days, identical to every other report (lib/metrics.ts)
  const now = new Date()
  const startOfToday = dhakaStartOfDay(now)
  const { from: d7 } = rangeFor(7, now)
  const { from: d30, to: windowEnd } = rangeFor(30, now)
  const dhakaNow = new Date(now.getTime() + 6 * 60 * 60 * 1000)
  const startOfMonth = new Date(Date.UTC(dhakaNow.getUTCFullYear(), dhakaNow.getUTCMonth(), 1) - 6 * 60 * 60 * 1000)

  const [
    variants,
    totalFiltered,
    totalSKUs,
    outOfStockCount,
    lowStockCount,
    allVariantsValuation,
  ] = await Promise.all([
    prisma.productVariant.findMany({
      where,
      include: { product: { select: { name: true, slug: true, price: true } } },
      orderBy: [{ product: { name: "asc" } }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.productVariant.count({ where }),
    prisma.productVariant.count(),
    prisma.productVariant.count({ where: { stock: 0 } }),
    prisma.productVariant.count({ where: { stock: { gt: 0, lt: 5 } } }),
    prisma.productVariant.findMany({
      select: {
        stock: true,
        price: true,
        costPrice: true,
        product: { select: { price: true } },
      },
    }),
  ])

  // 1. Calculate Warehouse Stock Valuation (Current Inventory)
  let totalStockUnits = 0
  let totalInventoryCost = 0
  let totalRetailValue = 0

  for (const v of allVariantsValuation) {
    const stock = Math.max(0, v.stock)
    const cost = Number(v.costPrice || 0)
    const retail = Number(v.price ?? v.product?.price ?? 0)
    totalStockUnits += stock
    totalInventoryCost += stock * cost
    totalRetailValue += stock * retail
  }

  const projectedGrossProfit = totalRetailValue - totalInventoryCost
  const projectedMargin = totalRetailValue > 0 ? (projectedGrossProfit / totalRetailValue) * 100 : 0

  // 2. Realized sales: delivered orders only (shared definition, lib/metrics.ts)
  const { orders: salesOrders, sources } = await loadOrders({ to: windowEnd })
  function computeMetrics(from: Date) {
    const m = summarize(salesOrders.filter((o) => o.createdAt >= from), sources)
    return {
      grossRevenue: m.grossSales,
      netRevenue: m.netSales,
      cogs: m.cogs,
      grossProfit: m.grossProfit,
      margin: m.margin,
      unitsSold: m.units,
      ordersCount: m.deliveredOrders,
    }
  }

  const salesPerformance = {
    today: computeMetrics(startOfToday),
    d7: computeMetrics(d7),
    d30: computeMetrics(d30),
    thisMonth: computeMetrics(startOfMonth),
    allTime: computeMetrics(new Date(0)),
  }

  const totalPages = Math.ceil(totalFiltered / limit) || 1

  return (
    <InventoryBulkClient
      key={`inventory-${page}-${limit}-${search}-${status}`}
      variants={JSON.parse(JSON.stringify(variants))}
      stats={{
        totalSKUs,
        totalUnits: totalStockUnits,
        lowStock: lowStockCount,
        outOfStock: outOfStockCount,
      }}
      valuation={{
        totalStockUnits,
        totalInventoryCost,
        totalRetailValue,
        projectedGrossProfit,
        projectedMargin,
      }}
      salesPerformance={salesPerformance}
      pagination={{
        page,
        limit,
        total: totalFiltered,
        totalPages,
      }}
      currentSearch={search}
      currentStatus={status}
    />
  )
}
