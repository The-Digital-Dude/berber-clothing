import prisma from "@/lib/prisma"
import { serialize } from "@/lib/utils"
import { redirect } from "next/navigation"
import { auth } from "@/lib/auth"
import { Check, X, ShoppingBag, MapPin, CreditCard, Gift, Package, Truck, Home, Ban } from "lucide-react"
import Link from "next/link"
import Image from "next/image"
import { getBalance } from "@/lib/loyalty"
import OrderMessages from "@/components/store/OrderMessages"
import PostPurchaseUpsell from "@/components/store/PostPurchaseUpsell"
import PurchaseTracker from "@/components/store/PurchaseTracker"
import EditOrderItemButton from "@/components/store/EditOrderItemButton"

const EDITABLE_STATUSES = ["PENDING", "CONFIRMED"]

const STATUS_STEPS = ["PENDING", "CONFIRMED", "PACKED", "SHIPPED", "DELIVERED"] as const

const STATUS_META: Record<string, { label: string; icon: any }> = {
  PENDING: { label: "Order Placed", icon: ShoppingBag },
  CONFIRMED: { label: "Confirmed", icon: Check },
  PACKED: { label: "Packed", icon: Package },
  SHIPPED: { label: "Shipped", icon: Truck },
  DELIVERED: { label: "Delivered", icon: Home },
}

export const dynamic = "force-dynamic"

export default async function OrderConfirmationPage({ 
  params, 
  searchParams 
}: { 
  params: Promise<{ id: string }>
  searchParams: Promise<{ payment?: string }> 
}) {
  const { id } = await params
  const { payment } = await searchParams

  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      items: {
        include: {
          product: {
            include: {
              images: { orderBy: { sortOrder: 'asc' }, take: 1 },
              variants: { select: { id: true, size: true, color: true, stock: true } },
            }
          }
        }
      },
      payment: true,
      delivery: true,
      statusLogs: { orderBy: { createdAt: "asc" } },
    }
  })

  if (!order) {
    redirect("/shop")
  }

  const session = await auth()
  const canEditItems = !!order.userId && session?.user?.id === order.userId && EDITABLE_STATUSES.includes(order.status)
  const allItemVariantIds = order.items.map((i) => i.variantId)

  const isExchange = order.orderType === "EXCHANGE"
  const [exchanges, parentOrder] = await Promise.all([
    isExchange
      ? Promise.resolve([])
      : prisma.order.findMany({
          where: { parentOrderId: order.id },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            orderNumber: true,
            status: true,
            total: true,
            exchangeRefundAmount: true,
            exchangeRefundPaidAt: true,
            exchangeRefundMethod: true,
            items: { select: { id: true, productName: true, size: true, color: true, quantity: true, exchangeReplacesItemId: true } },
            delivery: { select: { trackingCode: true } },
          },
        }),
    isExchange && order.parentOrderId
      ? prisma.order.findUnique({
          where: { id: order.parentOrderId },
          select: { id: true, orderNumber: true, items: { select: { id: true, productName: true, size: true } } },
        })
      : Promise.resolve(null),
  ])

  let pointsEarned = 0
  let currentBalance = 0
  if (order.userId) {
    const pointsEntry = await prisma.loyaltyPoint.findFirst({
      where: { orderId: id, type: "EARNED" }
    })
    pointsEarned = pointsEntry?.points || 0
    currentBalance = await getBalance(order.userId)
  }

  return (
    <div className="container mx-auto px-4 py-16 md:py-24 max-w-5xl animate-in fade-in duration-500">
      <div className="text-center mb-16">
        {payment === "failed" ? (
          <>
            <div className="w-24 h-24 mx-auto bg-berber-error/10 text-berber-error rounded-full flex items-center justify-center mb-6">
              <X className="w-12 h-12" />
            </div>
            <h1 className="text-4xl font-heading font-bold text-berber-black mb-4">Payment Failed</h1>
            <p className="text-berber-text-muted max-w-md mx-auto mb-8">We couldn't process your payment. Please try again with a different payment method.</p>
            <Link href="/checkout" className="inline-flex px-8 py-4 bg-berber-black text-white font-bold uppercase tracking-widest rounded-full hover:bg-berber-gold transition-colors">
              Retry Payment
            </Link>
          </>
        ) : (
          <>
            <div className="w-24 h-24 mx-auto bg-berber-success/10 text-berber-success rounded-full flex items-center justify-center mb-6 animate-bounce">
              <Check className="w-12 h-12" strokeWidth={3} />
            </div>
            <h1 className="text-4xl md:text-5xl font-heading font-bold text-berber-black mb-4">{isExchange ? "Exchange Booked" : "Order Confirmed"}</h1>
            <p className="text-berber-text-muted max-w-md mx-auto mb-6">
              {isExchange
                ? "We will deliver your new item(s) and collect the ones you are sending back during the same visit."
                : "Thank you for shopping with Berber. Your order is being processed."}
            </p>
            <div className="inline-flex items-center gap-2 bg-berber-surface border border-berber-border px-6 py-3 rounded-lg shadow-sm">
              <span className="text-xs uppercase tracking-widest text-berber-text-muted font-bold">{isExchange ? "Exchange #" : "Order #"}</span>
              <span className="font-mono font-bold text-lg">{order.orderNumber}</span>
            </div>
          </>
        )}
      </div>

      <div className="flex flex-col lg:flex-row gap-12">
        <div className="w-full lg:w-3/5 space-y-8">
          {/* Status Timeline */}
          {order.status === "CANCELLED" || order.status === "RETURNED" ? (
            <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8">
              <div className="flex items-center gap-3 text-berber-error">
                <Ban className="w-5 h-5" />
                <h2 className="text-lg font-heading font-bold">
                  Order {order.status === "CANCELLED" ? "Cancelled" : "Returned"}
                </h2>
              </div>
            </section>
          ) : (
            <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8">
              <h2 className="text-xl font-heading font-bold mb-8">Order Status</h2>
              <div className="flex items-start justify-between relative">
                <div className="absolute top-5 left-0 right-0 h-0.5 bg-berber-border" />
                {STATUS_STEPS.map((step, idx) => {
                  const currentIdx = STATUS_STEPS.indexOf((order.status === "PARTIALLY_DELIVERED" ? "DELIVERED" : order.status) as any)
                  const isDone = currentIdx >= idx
                  const log = order.statusLogs.find((l) => l.status === step)
                  const Icon = STATUS_META[step].icon
                  return (
                    <div key={step} className="relative flex flex-col items-center gap-2 flex-1 z-10">
                      <div
                        className={`w-10 h-10 rounded-full flex items-center justify-center border-2 transition-colors ${
                          isDone ? "bg-berber-gold border-berber-gold text-white" : "bg-white border-berber-border text-berber-text-muted"
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>
                      <p className={`text-[10px] font-bold uppercase tracking-widest text-center ${isDone ? "text-berber-black" : "text-berber-text-muted"}`}>
                        {STATUS_META[step].label}
                      </p>
                      {log && (
                        <p className="text-[10px] text-berber-text-muted text-center">
                          {new Date(log.createdAt).toLocaleDateString("en-BD", { timeZone: "Asia/Dhaka", day: "numeric", month: "short" })}
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {order.status === "PARTIALLY_DELIVERED" && (
            <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8 space-y-2">
              <h2 className="text-xl font-heading font-bold">Partially Delivered</h2>
              <p className="text-sm text-berber-text-muted">
                {order.partialItemsConfirmed
                  ? "Part of this order was delivered and the rest is coming back to us."
                  : "The courier delivered part of this order. We are confirming exactly which items arrived and will update you shortly."}
              </p>
              {order.partialItemsConfirmed && (
                <ul className="text-sm list-disc pl-5">
                  {order.items.map((i) => (
                    <li key={i.id}>
                      {i.productName} ({i.size}): delivered {i.deliveredQuantity ?? i.quantity} of {i.quantity}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Exchange details (on the exchange order itself) */}
          {isExchange && parentOrder && (
            <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8 space-y-3">
              <h2 className="text-xl font-heading font-bold">About This Exchange</h2>
              <p className="text-sm text-berber-text-muted">
                Exchange for order{" "}
                <Link href={`/order/${parentOrder.id}`} className="font-mono font-bold text-berber-black underline">{parentOrder.orderNumber}</Link>.
                Please have the item(s) you are returning ready for the rider:
              </p>
              <ul className="text-sm list-disc pl-5">
                {order.items
                  .filter((i) => i.exchangeReplacesItemId)
                  .map((i) => {
                    const src = parentOrder.items.find((x) => x.id === i.exchangeReplacesItemId)
                    return <li key={i.id}>{src ? `${src.productName} (size ${src.size})` : "Returned item"}</li>
                  })}
              </ul>
              {Number(order.exchangeRefundAmount) > 0 && (
                <p className="text-sm font-semibold text-berber-black">
                  {order.exchangeRefundPaidAt
                    ? `A refund of ৳${Math.round(Number(order.exchangeRefundAmount)).toLocaleString()} was sent to you.`
                    : `Your new item costs less, so we owe you a refund of ৳${Math.round(Number(order.exchangeRefundAmount)).toLocaleString()}. We will send it once we receive your returned item.`}
                </p>
              )}
            </section>
          )}

          {/* Exchanges started for this order */}
          {exchanges.length > 0 && (
            <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8 space-y-4">
              <h2 className="text-xl font-heading font-bold">Exchanges</h2>
              {exchanges.map((e) => (
                <div key={e.id} className="rounded-xl border border-berber-border p-4 text-sm space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/order/${e.id}`} className="font-mono font-bold underline">{e.orderNumber}</Link>
                    <span className="text-xs font-bold uppercase tracking-widest text-berber-text-muted">{e.status.replace("_", " ")}</span>
                  </div>
                  <p className="text-berber-text-muted">
                    Sending you: {e.items.map((i) => `${i.quantity}x ${i.productName} (${i.size}${i.color ? ` / ${i.color}` : ""})`).join(", ")}
                  </p>
                  {Number(e.exchangeRefundAmount) > 0 && (
                    <p className="font-semibold">
                      {e.exchangeRefundPaidAt
                        ? `Refund of ৳${Math.round(Number(e.exchangeRefundAmount)).toLocaleString()} sent via ${e.exchangeRefundMethod}.`
                        : `Refund of ৳${Math.round(Number(e.exchangeRefundAmount)).toLocaleString()} pending (sent after we receive your returned item).`}
                    </p>
                  )}
                  {e.delivery?.trackingCode && e.status !== "CANCELLED" && (
                    <Link href={`/track#${e.orderNumber}`} className="inline-block text-xs font-bold uppercase tracking-widest text-berber-gold underline">Track exchange parcel</Link>
                  )}
                </div>
              ))}
            </section>
          )}

          {/* Order Summary */}
          <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8">
            <h2 className="text-xl font-heading font-bold mb-6 flex items-center gap-3">
              <ShoppingBag className="w-5 h-5 text-berber-gold" /> Items Ordered
            </h2>
            <div className="space-y-6 mb-8 max-h-[400px] overflow-y-auto pr-2 custom-scrollbar">
              {order.items.map((item) => (
                <div key={item.id} className="flex gap-4">
                  <div className="relative h-20 w-16 bg-berber-muted shrink-0 rounded overflow-hidden">
                    <Image src={item.product.images[0]?.thumbnailUrl || item.product.images[0]?.url || "/placeholder.jpg"} alt={item.productName} fill sizes="64px" className="object-cover" />
                  </div>
                  <div className="flex-1 text-sm flex flex-col justify-center">
                    <h4 className="font-medium line-clamp-1">{item.productName}</h4>
                    <p className="text-berber-text-muted text-xs mt-0.5">{item.size} / {item.color}</p>
                    <div className="flex justify-between items-center mt-2">
                      <span className="text-xs text-berber-text-muted">Qty: {item.quantity}</span>
                      <span className="font-mono font-bold">৳{(Number(item.price) * item.quantity).toLocaleString()}</span>
                    </div>
                    {canEditItems && item.product.variants.length > 1 && (
                      <EditOrderItemButton
                        orderId={order.id}
                        itemId={item.id}
                        currentVariantId={item.variantId}
                        variants={item.product.variants}
                        otherItemVariantIds={allItemVariantIds.filter((v) => v !== item.variantId)}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="border-t border-berber-border pt-6 space-y-3 text-sm">
              <div className="flex justify-between text-berber-text-muted">
                <span>Subtotal</span>
                <span className="font-mono">৳{Number(order.subtotal).toLocaleString()}</span>
              </div>
              {Number(order.discount) > 0 && (
                <div className="flex justify-between text-berber-success">
                  <span>Discount</span>
                  <span className="font-mono">- ৳{Number(order.discount).toLocaleString()}</span>
                </div>
              )}
              <div className="flex justify-between text-berber-text-muted">
                <span>Shipping</span>
                <span className="font-mono">৳{Number(order.shippingCharge).toLocaleString()}</span>
              </div>
              <div className="flex justify-between pt-4 font-bold text-lg items-center">
                <span>Total Paid</span>
                <span className="font-mono text-2xl">৳{Number(order.total).toLocaleString()}</span>
              </div>
            </div>
          </section>
        </div>

        <div className="w-full lg:w-2/5 space-y-8">
          {/* Payment Info */}
          <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8">
            <h2 className="text-lg font-heading font-bold mb-4 flex items-center gap-3">
              <CreditCard className="w-5 h-5 text-berber-gold" /> Payment
            </h2>
            <div className="space-y-3 text-sm">
              <div className="flex justify-between pb-3 border-b border-berber-muted">
                <span className="text-berber-text-muted">Method</span>
                <span className="font-bold">{order.paymentMethod === 'COD' ? 'Cash on Delivery' : order.paymentMethod}</span>
              </div>
              <div className="flex justify-between pb-3 border-b border-berber-muted">
                <span className="text-berber-text-muted">Status</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-widest ${
                  order.paymentStatus === 'PAID' ? 'bg-berber-success/10 text-berber-success' : 'bg-orange-100 text-orange-800'
                }`}>
                  {order.paymentStatus}
                </span>
              </div>
              {order.payment?.transactionId && (
                <div className="flex justify-between">
                  <span className="text-berber-text-muted">Transaction ID</span>
                  <span className="font-mono">{order.payment.transactionId}</span>
                </div>
              )}
              {order.depositPaid && (
                <div className="mt-3 p-3 bg-berber-gold/10 rounded-lg text-xs space-y-1">
                  <div className="flex justify-between font-medium">
                    <span>Advance paid (bKash)</span>
                    <span className="font-mono">৳{Number(order.depositAmount).toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between text-berber-text-muted">
                    <span>Due on delivery</span>
                    <span className="font-mono">৳{(Number(order.total) - Number(order.depositAmount)).toLocaleString()}</span>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* Delivery Info */}
          <section className="bg-white border border-berber-border rounded-2xl p-6 md:p-8">
            <h2 className="text-lg font-heading font-bold mb-4 flex items-center gap-3">
              <MapPin className="w-5 h-5 text-berber-gold" /> Delivery
            </h2>
            <div className="text-sm space-y-1.5 text-berber-text-muted bg-berber-muted/30 p-4 rounded-lg">
              <p className="font-bold text-berber-black">{order.shippingName}</p>
              <p>{order.shippingPhone}</p>
              <p>{order.shippingAddress}</p>
              <p>{order.shippingArea}, {order.shippingDistrict}</p>
              <p>{order.shippingDivision}</p>
            </div>
            <div className="mt-4 p-4 border border-berber-border text-sm rounded-lg flex items-start gap-3">
              <div className="w-2 h-2 rounded-full bg-berber-gold mt-1.5 shrink-0" />
              <div>
                <p className="font-bold">Estimated Delivery</p>
                <p className="text-berber-text-muted">3-5 business days. You will receive tracking details via SMS.</p>
              </div>
            </div>
          </section>

          {/* Loyalty Points */}
          {order.userId && pointsEarned > 0 && (
            <section className="bg-berber-black text-white rounded-2xl p-6 md:p-8 relative overflow-hidden">
              <div className="absolute -right-4 -top-4 w-24 h-24 bg-berber-gold/20 rounded-full blur-xl" />
              <h2 className="text-lg font-heading font-bold mb-2 flex items-center gap-3">
                <Gift className="w-5 h-5 text-berber-gold" /> Berber Club
              </h2>
              <p className="text-gray-300 text-sm mb-4">
                You earned <span className="text-berber-gold font-bold">{pointsEarned} points</span> from this order!
              </p>
              <div className="bg-white/10 rounded-lg p-3 inline-block">
                <p className="text-xs text-gray-400">Current Balance</p>
                <p className="font-mono font-bold text-lg">{currentBalance} points</p>
              </div>
            </section>
          )}
        </div>
      </div>
      
      {/* Order Messages */}
      <div className="mt-12">
        <h2 className="text-lg font-heading font-bold mb-4">Messages & Order Support</h2>
        <OrderMessages orderId={order.id} />
      </div>

      {payment !== "failed" && !isExchange && <PostPurchaseUpsell orderId={order.id} />}
      {!isExchange && <PurchaseTracker order={serialize(order) as any} />}

      <div className="mt-16 text-center border-t border-berber-border pt-12 flex items-center justify-center gap-8">
        <Link href={`/order/${order.id}/invoice`} className="inline-block text-xs font-bold uppercase tracking-widest border-b border-berber-black pb-1 hover:text-berber-gold hover:border-berber-gold transition-colors">
          Download Invoice
        </Link>
        <Link href="/shop" className="inline-block text-xs font-bold uppercase tracking-widest border-b border-berber-black pb-1 hover:text-berber-gold hover:border-berber-gold transition-colors">
          Continue Shopping &rarr;
        </Link>
      </div>
    </div>
  )
}
