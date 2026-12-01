import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { revalidateStoreData } from "@/lib/revalidateStore"
import { requireAdmin } from "@/lib/adminAuth"
import { parseDateInput } from "@/lib/dhaka"

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error } = await requireAdmin()
  if (error) return error
  try {
    const { id } = await params
    const body = await req.json()
    const sale = await prisma.flashSale.update({
      where: { id },
      data: {
        ...(body.name !== undefined && { name: body.name }),
        ...(body.isActive !== undefined && { isActive: body.isActive }),
        ...(body.endsAt !== undefined && { endsAt: parseDateInput(body.endsAt) }),
      },
    })
    revalidateStoreData("sitewide-sale")
    return NextResponse.json({ sale })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error } = await requireAdmin()
  if (error) return error
  try {
    const { id } = await params
    await prisma.flashSale.delete({ where: { id } })
    revalidateStoreData("sitewide-sale")
    return NextResponse.json({ success: true })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
