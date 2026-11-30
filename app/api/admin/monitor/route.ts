import { NextResponse } from "next/server";

import { adminAccess } from "@/lib/admin-access";
import { getAdminMonitor } from "@/lib/system-admin";

export async function GET() {
  const access = await adminAccess();
  if (access instanceof NextResponse) return access;
  const payload = await getAdminMonitor();
  return NextResponse.json(payload);
}
