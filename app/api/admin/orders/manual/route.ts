import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { requireAdmin } from "@/lib/adminAuth"
import { dhakaYear } from "@/lib/dhaka"
import { sendPurchaseEvent } from "@/lib/metaConversionsApi"

// Lets staff create an order on a customer's behalf — for orders taken over
// phone, Facebook Messenger, or WhatsApp, which is how most small BD sellers
// actually operate. Mirrors /api/store/checkout's validation but skips the
// deposit requirement since the admin is directly vouching for the order.
export async function POST(req: Request) {
  const { error } = await requireAdmin()
  if (error) return error

  try {
    const body = await req.json()
    const { items, address, paymentMethod, shippingCharge, note, markPaid } = body

    if (!items?.length || !address?.name || !address?.phone) {
      return NextResponse.json({ error: "Items and customer name/phone are required" }, { status: 400 })
    }

    const variantIds = items.map((i: any) => i.variantId)
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: { product: { select: { price: true, isActive: true } } },
    })
    const variantMap = Object.fromEntries(variants.map((v) => [v.id, v]))

    for (const item of items) {
      const variant = variantMap[item.variantId]
      if (!variant) {
        return NextResponse.json({ error: `Variant not found for "${item.name}"` }, { status: 400 })
      }
      if (variant.stock < item.quantity) {
        return NextResponse.json({
          error: `Only ${variant.stock} unit(s) of "${item.name}" (${item.size}) left in stock`,
        }, { status: 400 })
      }
    }

    const subtotal = items.reduce((sum: number, item: any) => {
      const variant = variantMap[item.variantId]
      return sum + Number(variant.price ?? variant.product.price) * item.quantity
    }, 0)
    const shipping = Number(shippingCharge) || 0
    const total = subtotal + shipping

    const order = await prisma.$transaction(async (tx) => {
      for (const item of items) {
        const variant = await tx.productVariant.findUnique({ where: { id: item.variantId } })
        if (!variant || variant.stock < item.quantity) {
          throw new Error(`Insufficient stock for item: ${item.name} (${item.size})`)
        }
        await tx.productVariant.update({
          where: { id: item.variantId },
          data: { stock: { decrement: item.quantity } },
        })
      }

      const orderCount = await tx.order.count()
      const orderNumber = `ORD-${dhakaYear()}-${String(orderCount + 1).padStart(4, "0")}`

      const customerEmail = address.email?.trim() || null
      let matchedUserId: string | null = null
      if (customerEmail) {
        const matchedUser = await tx.user.findUnique({
          where: { email: customerEmail },
          select: { id: true },
        })
        if (matchedUser) {
          matchedUserId = matchedUser.id
        }
      }

      const created = await tx.order.create({
        data: {
          orderNumber,
          userId: matchedUserId,
          isGuest: !matchedUserId,
          guestEmail: customerEmail,
          status: "CONFIRMED", // admin already confirmed this with the customer directly
          paymentStatus: markPaid ? "PAID" : "UNPAID",
          paymentMethod: paymentMethod || "COD",
          total,
          subtotal,
          shippingCharge: shipping,
          discount: 0,
          note: note || "Manual order (phone/Messenger/WhatsApp)",
          shippingName: address.name,
          shippingPhone: address.phone,
          shippingAddress: address.fullAddress || "",
          shippingArea: address.area || "",
          shippingDistrict: address.district || "",
          shippingDivision: address.division || "",
          items: {
            create: items.map((item: any) => ({
              productId: item.productId,
              productName: item.name,
              variantId: item.variantId,
              quantity: item.quantity,
              price: Number(variantMap[item.variantId].price ?? variantMap[item.variantId].product.price),
              size: item.size || "Default",
              color: item.color || "Default",
            })),
          },
        },
      })

      await tx.orderStatusLog.create({
        data: { orderId: created.id, status: "CONFIRMED", note: "Created manually by admin" },
      })

      return created
    }, {
      maxWait: 10000,
      timeout: 30000,
    })

    // Phone / Messenger / WhatsApp orders are real sales Meta never sees through
    // the browser Pixel. Send them server-side once, at creation (fire-and-forget).
    ;(async () => {
      const pixelSetting = await prisma.setting.findUnique({ where: { key: "meta_pixel_id" } }).catch(() => null)
      await sendPurchaseEvent({
        eventId: order.id,
        value: Number(order.total),
        email: order.guestEmail,
        phone: address.phone,
        eventSourceUrl: `${process.env.NEXT_PUBLIC_SITE_URL || "https://www.berber.clothing"}/order/${order.orderNumber}`,
        datasetId: pixelSetting?.value || null,
        contentIds: items.map((i: any) => i.productId),
        externalId: order.userId || order.guestEmail || address.phone || null,
        fullName: address.name || null,
        city: address.district || null,
        state: address.division || null,
        actionSource: "chat",
      })
    })().catch(() => {})

    return NextResponse.json({ orderId: order.id })
  } catch (error: any) {
    console.error("Manual order error", error)
    const isStockError = error.message?.includes("stock")
    return NextResponse.json({ error: error.message }, { status: isStockError ? 400 : 500 })
  }
}
