import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { logAudit } from "@/lib/auditLog"
import { revalidatePath } from "next/cache"
import { confirmPartialDelivery, lookupCollectedFromPayouts, suggestForOrder, PARTIAL_STATUS } from "@/lib/partialDelivery"

// POST /api/admin/orders/[id]/partial-delivery
//   { action: "lookup" }                                  -> find the collected cash in Steadfast payouts (by consignment id)
//   { action: "suggest", collectedAmount }                -> match items from the cash Steadfast collected
//   { action: "confirm", collectedAmount?, quantities }   -> quantities: { [orderItemId]: unitsDelivered }
// Settles a PARTIALLY_DELIVERED order: records delivered units, restocks the rest.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, session } = await requireAdmin()
  if (error) return error
  const { id } = await params

  try {
    const body = await req.json()
    const order = await prisma.order.findUnique({ where: { id }, include: { items: true } })
    if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 })
    if (order.status !== PARTIAL_STATUS) {
      return NextResponse.json({ error: "Order is not marked as partially delivered" }, { status: 400 })
    }
    if (order.partialItemsConfirmed) {
      return NextResponse.json({ error: "This partial delivery was already settled" }, { status: 400 })
    }

    if (body.action === "lookup") {
      const amount = await lookupCollectedFromPayouts(id)
      if (amount == null) {
        return NextResponse.json({
          found: false,
          message: "Steadfast hasn't listed this parcel in a payout yet. The collected amount appears once the payout is created. You can also enter it by hand.",
        })
      }
      return NextResponse.json({ found: true, amount, match: suggestForOrder(order, amount) })
    }

    const amount = body.collectedAmount === "" || body.collectedAmount == null ? null : Number(body.collectedAmount)
    if (amount != null && (!Number.isFinite(amount) || amount < 0)) {
      return NextResponse.json({ error: "Collected amount must be a number" }, { status: 400 })
    }

    if (body.action === "suggest") {
      if (amount == null) return NextResponse.json({ error: "Enter the cash Steadfast collected" }, { status: 400 })
      return NextResponse.json({ match: suggestForOrder(order, amount) })
    }

    if (body.action === "confirm") {
      const quantities: Record<string, number> = body.quantities && typeof body.quantities === "object" ? body.quantities : {}
      const cash = amount ?? (order.partialCollectedAmount != null ? Number(order.partialCollectedAmount) : null)
      const result = await confirmPartialDelivery(id, quantities, cash, "admin")
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 })

      await logAudit({
        actorId: session.user.id,
        actorEmail: session.user.email,
        actorRole: session.user.role,
        action: "order.partial_delivery_settled",
        entityType: "Order",
        entityId: id,
        after: { quantities, collectedAmount: cash },
      })
      revalidatePath("/shop", "layout")
      revalidatePath(`/order/${id}`)
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e.message || "Failed" }, { status: 400 })
  }
}
