"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { ArrowLeftRight, Plus, Search, X } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"

const RETURN_LABEL: Record<string, string> = {
  PENDING_PICKUP: "Waiting for the worn item(s) to come back",
  RECEIVED: "All worn items received",
  RECEIVED_RESTOCKED: "Received and restocked",
  RECEIVED_DAMAGED: "Received, not restocked",
}

type Picked = { variantId: string; label: string; unit: number; stock: number }

const unitOf = (v: any, product: any) => Number(v.price ?? product.price ?? 0)
const variantLabel = (p: any, v: any) => `${p.name} · size ${v.size || "OS"}${v.color ? ` · ${v.color}` : ""}`

/** Pick any product + size/color. `base` (optional) offers that product's own sizes first. */
function VariantPicker({ base, exclude, onPick }: { base?: any; exclude?: string; onPick: (p: Picked) => void }) {
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<any[]>([])
  const [product, setProduct] = useState<any>(base ?? null)
  const [variantId, setVariantId] = useState("")

  useEffect(() => {
    if (query.trim().length < 2) { setResults([]); return }
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/products?search=${encodeURIComponent(query)}`)
        if (res.ok) setResults(await res.json())
      } catch { setResults([]) }
    }, 250)
    return () => clearTimeout(t)
  }, [query])

  const variants: any[] = (product?.variants ?? []).filter((v: any) => v.id !== exclude)

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={base ? "Or search a different product…" : "Search a product…"}
          className="w-full rounded-lg border border-zinc-200 pl-8 pr-2 py-1.5 text-xs"
        />
      </div>
      {results.length > 0 && (
        <div className="max-h-40 overflow-y-auto rounded-lg border border-zinc-200 divide-y divide-zinc-100 bg-white">
          {results.map((p) => (
            <button
              type="button"
              key={p.id}
              onClick={() => { setProduct(p); setVariantId(""); setResults([]); setQuery("") }}
              className="w-full flex justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-zinc-50"
            >
              <span className="truncate font-semibold">{p.name}</span>
              <span className="font-mono shrink-0">৳{Number(p.price).toLocaleString()}</span>
            </button>
          ))}
        </div>
      )}
      {product && (
        <div className="flex gap-2">
          <select
            value={variantId}
            onChange={(e) => setVariantId(e.target.value)}
            className="flex-1 min-w-0 rounded-lg border border-zinc-200 px-2 py-1.5 text-xs"
          >
            <option value="">{product.name}: choose size…</option>
            {variants.map((v: any) => (
              <option key={v.id} value={v.id} disabled={v.stock < 1}>
                Size {v.size || "OS"}{v.color ? ` · ${v.color}` : ""} · ৳{unitOf(v, product).toLocaleString()} · {v.stock > 0 ? `${v.stock} in stock` : "out of stock"}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!variantId}
            onClick={() => {
              const v = variants.find((x: any) => x.id === variantId)
              if (v) onPick({ variantId: v.id, label: variantLabel(product, v), unit: unitOf(v, product), stock: v.stock })
            }}
            className="px-2.5 rounded-lg bg-violet-600 text-white text-xs font-bold disabled:opacity-40"
          >
            Use
          </button>
        </div>
      )}
    </div>
  )
}

type Props = {
  order: any // serialized order incl. items[].product.variants, exchanges[], parentOrder
  windowDays: number
}

export default function ExchangePanel({ order, windowDays }: Props) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  // returned items: orderItemId -> { replacement, quantity }
  const [returns, setReturns] = useState<Record<string, { rep?: Picked; quantity: number }>>({})
  const [extras, setExtras] = useState<{ pick: Picked; quantity: number }[]>([])
  const [addingExtra, setAddingExtra] = useState(false)
  const [deliveryCharge, setDeliveryCharge] = useState("0")
  const [note, setNote] = useState("")
  const [refundMethod, setRefundMethod] = useState("BKASH")

  const isExchange = order.orderType === "EXCHANGE"
  const exchanges: any[] = order.exchanges ?? []
  const inExchange = new Set(
    exchanges.filter((e) => e.status !== "CANCELLED").flatMap((e) => (e.items ?? []).map((i: any) => i.exchangeReplacesItemId))
  )

  const selected = Object.entries(returns)
  const credit = selected.reduce((s, [id, r]) => {
    const it = order.items.find((i: any) => i.id === id)
    return s + Number(it?.price ?? 0) * r.quantity
  }, 0)
  const outgoing =
    selected.reduce((s, [, r]) => s + (r.rep ? r.rep.unit * r.quantity : 0), 0) +
    extras.reduce((s, x) => s + x.pick.unit * x.quantity, 0)
  const diff = outgoing - credit
  const delivery = Math.max(0, Number(deliveryCharge) || 0)
  const collect = Math.max(0, diff) + delivery
  const ready = selected.length > 0 && selected.every(([, r]) => r.rep)

  async function call(url: string, method: string, body: any, ok: string) {
    setBusy(true)
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(data.error || "Something went wrong"); return null }
      toast.success(data.message || ok)
      router.refresh()
      return data
    } finally {
      setBusy(false)
    }
  }

  async function submit() {
    if (!ready) return toast.error("Choose a replacement for every returned item")
    const data = await call(
      `/api/admin/orders/${order.id}/exchange`,
      "POST",
      {
        returns: selected.map(([orderItemId, r]) => ({ orderItemId, newVariantId: r.rep!.variantId, quantity: r.quantity })),
        extras: extras.map((x) => ({ variantId: x.pick.variantId, quantity: x.quantity })),
        deliveryCharge: delivery,
        note,
      },
      "Exchange created"
    )
    if (data) {
      setOpen(false)
      if (data.exchange?.id) router.push(`/admin/orders/${data.exchange.id}`)
    }
  }

  // ---------- Exchange order: banner ----------
  if (isExchange) {
    const status = order.exchangeReturnStatus as string | null
    const sourceById = new Map<string, any>((order.parentOrder?.items ?? []).map((i: any) => [i.id, i]))
    const returnLines = (order.items ?? []).filter((i: any) => i.exchangeReplacesItemId)
    const extraLines = (order.items ?? []).filter((i: any) => !i.exchangeReplacesItemId)
    return (
      <div className="rounded-2xl border border-violet-200 bg-violet-50/70 p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-600 text-white text-xs font-bold px-2.5 py-1">
            <ArrowLeftRight className="w-3.5 h-3.5" /> EXCHANGE
          </span>
          {order.parentOrder && (
            <span className="text-sm text-violet-900">
              exchange for{" "}
              <Link href={`/admin/orders/${order.parentOrder.id}`} className="font-mono font-bold underline">
                {order.parentOrder.orderNumber}
              </Link>
            </span>
          )}
        </div>
        <p className="text-xs text-violet-900/80">
          {status ? RETURN_LABEL[status] : "No returned item expected"}. Cash to collect on delivery: Tk {Math.round(Number(order.total))}.
        </p>

        {Number(order.exchangeRefundAmount) > 0 && (
          <div className="rounded-xl bg-white/80 border border-amber-200 p-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
            {order.exchangeRefundPaidAt ? (
              <span className="text-emerald-700 font-semibold">
                Refund of ৳{Math.round(Number(order.exchangeRefundAmount)).toLocaleString()} paid via {order.exchangeRefundMethod}
              </span>
            ) : (
              <>
                <span className="text-amber-800 font-semibold">
                  Refund owed to customer: ৳{Math.round(Number(order.exchangeRefundAmount)).toLocaleString()} (new items cost less)
                </span>
                <span className="flex items-center gap-1.5">
                  <select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)} className="rounded-lg border border-zinc-200 px-2 py-1">
                    <option value="BKASH">bKash</option>
                    <option value="NAGAD">Nagad</option>
                    <option value="BANK">Bank</option>
                    <option value="CASH">Cash</option>
                    <option value="OTHER">Other</option>
                  </select>
                  <button
                    disabled={busy}
                    onClick={() => call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "refund_paid", method: refundMethod }, "Refund marked as paid")}
                    className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-bold hover:bg-amber-700 disabled:opacity-50"
                  >
                    Mark refunded
                  </button>
                </span>
              </>
            )}
          </div>
        )}

        {returnLines.length > 0 && (
          <ul className="space-y-2">
            {returnLines.map((line: any) => {
              const src = sourceById.get(line.exchangeReplacesItemId)
              const st = line.exchangeReturnStatus as string | null
              return (
                <li key={line.id} className="rounded-xl bg-white/80 border border-violet-100 p-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <b>{src ? `${src.productName} size ${src.size}` : "Worn item"}</b> back, replaced by{" "}
                    <b>{line.productName} size {line.size}{line.color ? ` ${line.color}` : ""}</b>
                  </span>
                  {st === "PENDING_PICKUP" ? (
                    <span className="flex gap-1.5">
                      <button
                        disabled={busy}
                        onClick={() => call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "received", itemId: line.id, resellable: true }, "Restocked")}
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700 disabled:opacity-50"
                      >
                        Received, restock
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "received", itemId: line.id, resellable: false }, "Marked received, not restocked")}
                        className="px-2.5 py-1 rounded-lg border border-zinc-300 bg-white font-bold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                      >
                        Received, no restock
                      </button>
                    </span>
                  ) : (
                    <span className="text-zinc-500">{st ? RETURN_LABEL[st] : ""}</span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {extraLines.length > 0 && (
          <p className="text-xs text-violet-900/80">
            Extra items in this parcel: {extraLines.map((l: any) => `${l.quantity}x ${l.productName} size ${l.size}`).join(", ")}
          </p>
        )}

        {["PENDING", "CONFIRMED", "PACKED"].includes(order.status) && (
          <div>
            <button
              disabled={busy}
              onClick={() => confirm("Cancel this exchange and release the held stock?") && call(`/api/admin/orders/${order.id}/exchange`, "PATCH", { action: "cancel" }, "Exchange cancelled")}
              className="px-3 py-1.5 rounded-xl border border-rose-200 bg-white text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
            >
              Cancel exchange
            </button>
          </div>
        )}
      </div>
    )
  }

  // ---------- Regular order ----------
  const canExchange = order.status === "DELIVERED" || (order.status === "PARTIALLY_DELIVERED" && order.partialItemsConfirmed)
  if (!canExchange && exchanges.length === 0) return null

  return (
    <>
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-sm font-bold text-zinc-900">
            <ArrowLeftRight className="w-4 h-4 text-violet-600" /> Exchanges
          </div>
          {canExchange && (
            <button onClick={() => setOpen(true)} className="px-3.5 py-1.5 rounded-xl bg-violet-600 text-white text-xs font-bold hover:bg-violet-700">
              Start exchange
            </button>
          )}
        </div>
        {exchanges.length === 0 ? (
          <p className="text-xs text-zinc-500">No exchanges yet. Window: {windowDays} days after delivery.</p>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {exchanges.map((e) => (
              <li key={e.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                <Link href={`/admin/orders/${e.id}`} className="font-mono font-bold text-violet-700 underline">{e.orderNumber}</Link>
                <span className="text-xs text-zinc-500">
                  {e.status}{e.exchangeReturnStatus ? ` · ${RETURN_LABEL[e.exchangeReturnStatus]}` : ""}
                  {Number(e.exchangeRefundAmount) > 0 && (e.exchangeRefundPaidAt ? " · refund paid" : ` · refund owed ৳${Math.round(Number(e.exchangeRefundAmount))}`)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {open && (
        <div className="fixed inset-0 z-[100] bg-black/40 flex items-center justify-center p-4" onClick={() => !busy && setOpen(false)}>
          <div className="bg-white rounded-2xl w-full max-w-lg p-5 space-y-4 max-h-[92vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="font-black text-lg text-zinc-900">Start exchange</h2>
              <button onClick={() => setOpen(false)} className="p-1 rounded-lg hover:bg-zinc-100"><X className="w-4 h-4" /></button>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-bold text-zinc-700">1. Items coming back (tick each one) and what replaces it</p>
              {order.items.filter((it: any) => (it.deliveredQuantity ?? it.quantity) > 0).map((it: any) => {
                const row = returns[it.id]
                const blocked = inExchange.has(it.id)
                return (
                  <div key={it.id} className={cn("rounded-xl border p-3 space-y-2", row ? "border-violet-300 bg-violet-50/40" : "border-zinc-200", blocked && "opacity-50")}>
                    <label className="flex items-start gap-2 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={blocked}
                        checked={!!row}
                        onChange={(e) =>
                          setReturns((prev) => {
                            const next = { ...prev }
                            if (e.target.checked) next[it.id] = { quantity: 1 }
                            else delete next[it.id]
                            return next
                          })
                        }
                        className="mt-0.5"
                      />
                      <span>
                        <b>{it.productName}</b> · size {it.size}{it.color ? ` · ${it.color}` : ""} · ৳{Number(it.price).toLocaleString()} × {it.quantity}
                        {blocked && " (already in an exchange)"}
                      </span>
                    </label>
                    {row && (
                      <div className="pl-6 space-y-2">
                        {it.quantity > 1 && (
                          <label className="text-[11px] text-zinc-600 flex items-center gap-2">
                            Quantity
                            <input
                              type="number" min={1} max={it.quantity} value={row.quantity}
                              onChange={(e) => setReturns((p) => ({ ...p, [it.id]: { ...p[it.id], quantity: Math.max(1, Math.min(it.quantity, Number(e.target.value) || 1)) } }))}
                              className="w-16 rounded-md border border-zinc-200 px-2 py-1"
                            />
                          </label>
                        )}
                        {row.rep ? (
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-white border border-violet-200 px-2.5 py-1.5 text-xs">
                            <span>Replace with <b>{row.rep.label}</b> · ৳{row.rep.unit.toLocaleString()}</span>
                            <button type="button" className="text-violet-700 font-bold" onClick={() => setReturns((p) => ({ ...p, [it.id]: { ...p[it.id], rep: undefined } }))}>Change</button>
                          </div>
                        ) : (
                          <VariantPicker
                            base={it.product}
                            exclude={it.variantId}
                            onPick={(pick) => setReturns((p) => ({ ...p, [it.id]: { ...p[it.id], rep: pick } }))}
                          />
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="space-y-2">
              <p className="text-xs font-bold text-zinc-700">2. Extra products to add to the parcel (optional, customer pays)</p>
              {extras.map((x, i) => (
                <div key={i} className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs">
                  <span className="min-w-0 truncate">{x.pick.label} · ৳{x.pick.unit.toLocaleString()}</span>
                  <span className="flex items-center gap-2 shrink-0">
                    ×
                    <input
                      type="number" min={1} max={x.pick.stock} value={x.quantity}
                      onChange={(e) => setExtras((p) => p.map((y, j) => (j === i ? { ...y, quantity: Math.max(1, Math.min(y.pick.stock, Number(e.target.value) || 1)) } : y)))}
                      className="w-14 rounded-md border border-zinc-200 px-1.5 py-0.5"
                    />
                    <button type="button" onClick={() => setExtras((p) => p.filter((_, j) => j !== i))} className="text-rose-600 font-bold">Remove</button>
                  </span>
                </div>
              ))}
              {addingExtra ? (
                <div className="rounded-xl border border-dashed border-zinc-300 p-2.5">
                  <VariantPicker onPick={(pick) => { setExtras((p) => [...p, { pick, quantity: 1 }]); setAddingExtra(false) }} />
                  <button type="button" onClick={() => setAddingExtra(false)} className="mt-2 text-[11px] text-zinc-500 underline">Cancel</button>
                </div>
              ) : (
                <button type="button" onClick={() => setAddingExtra(true)} className="inline-flex items-center gap-1 text-xs font-bold text-violet-700">
                  <Plus className="w-3.5 h-3.5" /> Add a product
                </button>
              )}
            </div>

            <label className="block text-xs font-semibold text-zinc-600">
              Delivery charge for the exchange parcel (Tk), you decide each time
              <input type="number" min={0} value={deliveryCharge} onChange={(e) => setDeliveryCharge(e.target.value)} className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm" />
            </label>
            <label className="block text-xs font-semibold text-zinc-600">
              Note for the rider (optional)
              <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} className="mt-1 w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm" />
            </label>

            {selected.length > 0 && (
              <div className="rounded-xl bg-zinc-50 border border-zinc-200 p-3 text-xs space-y-1">
                <div className="flex justify-between"><span>Credit for returned items</span><b>৳{Math.round(credit).toLocaleString()}</b></div>
                <div className="flex justify-between"><span>New items going out</span><b>৳{Math.round(outgoing).toLocaleString()}</b></div>
                <div className="flex justify-between"><span>Price difference</span><b>{diff > 0 ? `+৳${Math.round(diff)}` : diff < 0 ? `-৳${Math.round(-diff)}` : "none"}</b></div>
                <div className="flex justify-between"><span>Delivery charge</span><b>৳{Math.round(delivery)}</b></div>
                <div className="flex justify-between border-t border-zinc-200 pt-1"><span>Rider collects (COD)</span><b>৳{Math.round(collect).toLocaleString()}</b></div>
                {diff < 0 && <p className="text-amber-700 pt-1">New items cost less: ৳{Math.round(-diff)} will be tracked as a refund owed to the customer.</p>}
              </div>
            )}

            <p className="text-[11px] text-zinc-500">
              New items are held in stock immediately. Each worn item goes back to stock only when you mark it received. The parcel is booked with Steadfast as an exchange, so the rider delivers the new items and brings back the worn ones.
            </p>

            <button
              disabled={busy || !ready}
              onClick={submit}
              className={cn("w-full rounded-xl bg-violet-600 text-white font-bold py-2.5 text-sm hover:bg-violet-700", (busy || !ready) && "opacity-50")}
            >
              {busy ? "Creating…" : "Create exchange order"}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
