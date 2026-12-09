import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { raiseExchangeReminders } from "@/lib/exchangeReminders"
import { reconcilePartialDeliveries } from "@/lib/partialDelivery"
import { sweepMetaPurchases } from "@/lib/metaPurchase"

export async function GET() {
  const { session, error } = await requireAdmin()
  if (error) return error

  await raiseExchangeReminders()
  await reconcilePartialDeliveries()
  await sweepMetaPurchases()

  const notifications = await prisma.adminNotification.findMany({
    orderBy: { createdAt: "desc" },
    take: 30,
  })

  const unreadCount = notifications.filter((n) => !n.readBy.includes(session!.user.id)).length

  return NextResponse.json({
    notifications: notifications.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      link: n.link,
      createdAt: n.createdAt,
      read: n.readBy.includes(session!.user.id),
    })),
    unreadCount,
  })
}
