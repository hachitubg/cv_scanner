import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { memberWriteError, writeWorkspaceMember } from "@/lib/member-write";
import { WORKSPACE_ROLES } from "@/types";

type Context = { params: Promise<{ workspaceId: string; userId: string }> };

export async function PATCH(request: Request, { params }: Context) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Bạn chưa đăng nhập." }, { status: 401 });
  const parsed = z.object({ role: z.enum(WORKSPACE_ROLES) }).safeParse(await request.json());
  if (!parsed.success) return NextResponse.json({ error: "Vai trò không hợp lệ." }, { status: 400 });
  const { workspaceId, userId } = await params;
  try {
    return NextResponse.json(await writeWorkspaceMember(workspaceId, userId, session.user, parsed.data.role));
  } catch (error) {
    const result = memberWriteError(error);
    if (result) return NextResponse.json({ error: result.error }, { status: result.status });
    throw error;
  }
}

export async function DELETE(_: Request, { params }: Context) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Bạn chưa đăng nhập." }, { status: 401 });
  const { workspaceId, userId } = await params;
  try {
    return NextResponse.json(await writeWorkspaceMember(workspaceId, userId, session.user));
  } catch (error) {
    const result = memberWriteError(error);
    if (result) return NextResponse.json({ error: result.error }, { status: result.status });
    throw error;
  }
}
