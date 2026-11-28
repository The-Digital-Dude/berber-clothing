import prisma from "@/lib/prisma"
import { serialize } from "@/lib/utils"
import { notFound } from "next/navigation"
import OrderDetailsClient from "@/components/admin/OrderDetailsClient"

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      user: true,
      address: true,
      items: {
        include: {
          product: { include: { images: true, variants: { orderBy: { size: "asc" } } } }
        }
      },
      payment: true,
      delivery: true,
      statusLogs: { orderBy: { createdAt: "desc" } }
    }
  }).catch(() => null)

  if (!order) {
    notFound()
  }

  const [exchanges, parentOrder, windowSetting] = await Promise.all([
    prisma.order.findMany({
      where: { parentOrderId: order.id },
      orderBy: { createdAt: "desc" },
      select: { id: true, orderNumber: true, status: true, exchangeReturnStatus: true, exchangeRefundAmount: true, exchangeRefundPaidAt: true, items: { select: { exchangeReplacesItemId: true } } },
    }).catch(() => []),
    order.parentOrderId
      ? prisma.order.findUnique({ where: { id: order.parentOrderId }, select: { id: true, orderNumber: true, items: { select: { id: true, productName: true, size: true, color: true, price: true, quantity: true } } } }).catch(() => null)
      : Promise.resolve(null),
    prisma.setting.findUnique({ where: { key: "exchange_window_days" } }).catch(() => null),
  ])
  const exchangeWindowDays = Number(windowSetting?.value) > 0 ? Number(windowSetting!.value) : 7

  // No automatic Steadfast check on page load -- it's a real network-fraud
  // API call, so it only ever runs when the admin clicks "Fraud Check" /
  // "Re-check Fraud Score" in OrderDetailsClient.
  return (
    <div className="mx-auto max-w-7xl w-full">
      <OrderDetailsClient initialOrder={serialize({ ...order, exchanges, parentOrder, exchangeWindowDays })} />
    </div>
  )
}
