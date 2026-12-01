import { NextRequest, NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { bucketOf, valueOfOrder } from "@/lib/metrics"
import { requireAdmin } from "@/lib/auth"
import { parseDateInput } from "@/lib/dhaka"
import { dhakaDateKey } from "@/lib/dhaka"

export async function GET(req: NextRequest) {
  const session = await requireAdmin()
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const status = req.nextUrl.searchParams.get("status") || ""
  const from = req.nextUrl.searchParams.get("from") || ""
  const to = req.nextUrl.searchParams.get("to") || ""

  const where: any = {}
  if (status) where.status = status
  if (from || to) {
    where.createdAt = {}
    if (from) where.createdAt.gte = parseDateInput(from)
    if (to) where.createdAt.lte = parseDateInput(to, { endOfDay: true })
  }

  const orders = await prisma.order.findMany({
    where,
    include: {
      items: { select: { productId: true, productName: true, size: true, color: true, quantity: true, deliveredQuantity: true, price: true, exchangeReplacesItemId: true, exchangeReturnStatus: true } },
      user: { select: { name: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 5000,
  })

  const rows: string[] = [
    "orderNumber,date,customerName,customerEmail,phone,address,area,district,division,items,subtotal,shipping,discount,total,paymentMethod,paymentStatus,status,deliveryDate,note,countsAs,netSales",
  ]

  for (const o of orders) {
    const itemSummary = o.items
      .map((i) => `${i.productName} (${i.size}/${i.color}) x${i.quantity}`)
      .join(" | ")
    rows.push([
      csv(o.orderNumber),
      csv(new Date(o.createdAt).toLocaleDateString("en-BD", { timeZone: "Asia/Dhaka" })),
      csv(o.user?.name || o.shippingName),
      csv(o.user?.email || o.guestEmail || ""),
      csv(o.shippingPhone),
      csv(o.shippingAddress),
      csv(o.shippingArea),
      csv(o.shippingDistrict),
      csv(o.shippingDivision),
      csv(itemSummary),
      csv(String(Number(o.subtotal))),
      csv(String(Number(o.shippingCharge))),
      csv(String(Number(o.discount))),
      csv(String(Number(o.total))),
      csv(o.paymentMethod),
      csv(o.paymentStatus),
      csv(o.status),
      csv(o.deliveryDate ? new Date(o.deliveryDate).toLocaleDateString("en-BD", { timeZone: "Asia/Dhaka" }) : ""),
      csv(o.note || ""),
      csv(bucketOf(o as any)),
      csv(String(Math.round(valueOfOrder(o as any, new Map()).netSales))),
    ].join(","))
  }

  return new NextResponse(rows.join("\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="orders-${dhakaDateKey()}.csv"`,
    },
  })
}

function csv(val: string): string {
  if (val.includes(",") || val.includes('"') || val.includes("\n")) {
    return `"${val.replace(/"/g, '""')}"`
  }
  return val
}
