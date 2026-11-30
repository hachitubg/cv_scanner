import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import {
  canAssignCandidateToHr,
  requireWorkspaceAccess,
  requireWorkspaceHrActor,
} from "@/lib/permissions";
import { extractTextFromFile } from "@/lib/parser/extract-text";
import { saveUploadedFile, deleteUploadedFile } from "@/lib/files";
import { readScanReceipt } from "@/lib/scan-receipt";
import { extractionErrorResponse } from "@/lib/parser/errors";
import { prisma } from "@/lib/prisma";
import { publicUserSelect } from "@/lib/public-user";
import { stringifySkills, toBirthYear } from "@/lib/utils";
import { formExperienceYearsSchema } from "@/lib/input-validation";

async function ensureProjectInWorkspace(
  projectId: string | null,
  workspaceId: string,
) {
  if (!projectId) return null;

  const project = await prisma.project.findFirst({
    where: {
      id: projectId,
      workspaceId,
    },
  });

  if (!project) {
    throw new Error("PROJECT_NOT_FOUND");
  }

  return project.id;
}

async function ensureAssignableHr(workspaceId: string, hrId: string) {
  const membership = await prisma.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId,
        userId: hrId,
      },
    },
    select: {
      userId: true,
      role: true,
    },
  });

  if (!membership || !["HR", "HR_ADMIN"].includes(membership.role)) {
    throw new Error("INVALID_HR");
  }

  return membership.userId;
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Bạn chưa đăng nhập." }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const workspaceId = searchParams.get("workspaceId");

  if (!workspaceId) {
    return NextResponse.json(
      { error: "`workspaceId` là bắt buộc." },
      { status: 400 },
    );
  }

  try {
    await requireWorkspaceAccess(
      workspaceId,
      session.user.id,
      session.user.role,
    );
  } catch {
    return NextResponse.json(
      { error: "Bạn không có quyền truy cập workspace này." },
      { status: 403 },
    );
  }

  const search = searchParams.get("search")?.trim();
  const status = searchParams.get("status")?.trim();
  const hrId = searchParams.get("hrId")?.trim();
  const position = searchParams.get("position")?.trim();
  const projectId = searchParams.get("projectId")?.trim();

  const candidates = await prisma.candidate.findMany({
    where: {
      workspaceId,
      ...(search
        ? {
            OR: [
              { fullName: { contains: search } },
              { position: { contains: search } },
              { email: { contains: search } },
            ],
          }
        : {}),
      ...(status ? { status } : {}),
      ...(hrId ? { hrId } : {}),
      ...(position ? { position: { contains: position } } : {}),
      ...(projectId ? { projectId } : {}),
    },
    include: {
      hr: { select: publicUserSelect },
      project: true,
      managerReviewedBy: { select: publicUserSelect },
      cvFile: true,
      statusHistory: {
        orderBy: { changedAt: "desc" },
        take: 1,
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json(candidates);
}

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Bạn chưa đăng nhập." }, { status: 401 });
  }

  const formData = await request.formData();
  const workspaceId = String(formData.get("workspaceId") ?? "");

  if (!workspaceId) {
    return NextResponse.json(
      { error: "`workspaceId` là bắt buộc." },
      { status: 400 },
    );
  }

  let membership;
  try {
    membership = await requireWorkspaceHrActor(
      workspaceId,
      session.user.id,
      session.user.role,
    );
  } catch {
    return NextResponse.json(
      { error: "Bạn không có quyền tạo hồ sơ trong workspace này." },
      { status: 403 },
    );
  }

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return NextResponse.json({ error: "Vui lòng chọn file CV có nội dung." }, { status: 400 });
  const experience = formExperienceYearsSchema.safeParse(formData.get("yearsOfExperience"));
  if (!experience.success) return NextResponse.json({ error: experience.error.issues[0].message }, { status: 400 });
  const candidateEmail = String(formData.get("email") ?? "").trim();
  if (candidateEmail) {
    const duplicateEmail = await prisma.$queryRaw<
      Array<{ id: string; fullName: string | null }>
    >`
      SELECT id, fullName
      FROM Candidate
      WHERE email IS NOT NULL
        AND lower(trim(email)) = lower(${candidateEmail})
      LIMIT 1
    `;

    if (duplicateEmail.length) {
      return NextResponse.json(
        {
          error: `Email ${candidateEmail} đã tồn tại trong database${duplicateEmail[0].fullName ? ` cho ứng viên ${duplicateEmail[0].fullName}` : ""}. Không thể thêm mới CV này.`,
        },
        { status: 409 },
      );
    }
  }

  let pendingFile: { buffer: Buffer; rawText: string; file: File } | null = null;

  if (file instanceof File) {
    if (file.size > 10 * 1024 * 1024) {
      return NextResponse.json(
        { error: "File vượt quá giới hạn 10MB." },
        { status: 400 },
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    let rawText: string;
    try {
      rawText = readScanReceipt(String(formData.get("scanReceipt") ?? ""), session.user.id, buffer)
        ?? await extractTextFromFile(file.name, buffer, file.type);
    } catch (error) {
      const extractionError = extractionErrorResponse(error);
      if (extractionError) return NextResponse.json({ error: extractionError.error }, { status: extractionError.status });
      const code = error instanceof Error ? error.message : "";
      const message = code === "PDF_PASSWORD_REQUIRED"
        ? "Vui lòng bỏ mật khẩu PDF trước khi tải lên."
        : code === "UNSUPPORTED_FILE_TYPE"
          ? "Chỉ hỗ trợ PDF, DOCX, TXT và ảnh."
          : "Không thể đọc nội dung CV. Vui lòng kiểm tra file hoặc dùng bản scan rõ hơn.";
      return NextResponse.json({ error: message }, { status: 422 });
    }
    pendingFile = { buffer, rawText, file };
  }

  const skills = String(formData.get("skills") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const status = "NEW";
  const requestedHrId =
    String(formData.get("hrId") ?? session.user.id).trim() || session.user.id;
  const interviewDate = String(formData.get("interviewDate") ?? "").trim();
  const interviewerName = String(formData.get("interviewerName") ?? "").trim();
  const projectIdRaw = String(formData.get("projectId") ?? "").trim();

  if (
    !canAssignCandidateToHr(
      requestedHrId,
      session.user.id,
      membership.membershipRole,
      session.user.role,
    )
  ) {
    return NextResponse.json(
      { error: "HR chỉ được tạo và nhận CV của chính mình." },
      { status: 403 },
    );
  }

  let hrId: string;
  try {
    hrId = await ensureAssignableHr(workspaceId, requestedHrId);
  } catch {
    return NextResponse.json(
      { error: "Người phụ trách phải là HR hoặc HR Admin trong workspace." },
      { status: 400 },
    );
  }

  let projectId: string | null = null;
  try {
    projectId = await ensureProjectInWorkspace(
      projectIdRaw || null,
      workspaceId,
    );
  } catch (error) {
    if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
      return NextResponse.json(
        { error: "Dự án đã chọn không thuộc workspace này." },
        { status: 400 },
      );
    }
    throw error;
  }

  let savedPath: string | null = null;
  try {
  if (pendingFile) savedPath = await saveUploadedFile(workspaceId, pendingFile.file.name, pendingFile.buffer);
  const candidate = await prisma.$transaction(async (tx) => {
    const cvFile = pendingFile && savedPath ? await tx.cVFile.create({ data: {
      workspaceId, uploadedBy: session.user.id, fileName: pendingFile.file.name,
      filePath: savedPath, mimeType: pendingFile.file.type, fileSize: pendingFile.file.size,
      rawText: pendingFile.rawText,
    } }) : null;
    return tx.candidate.create({
    data: {
      workspaceId,
      hrId,
      cvFileId: cvFile?.id,
      projectId,
      fullName: String(formData.get("fullName") ?? "") || null,
      email: candidateEmail || null,
      phone: String(formData.get("phone") ?? "") || null,
      dateOfBirth: toBirthYear(String(formData.get("dateOfBirth") ?? "")) || null,
      address: String(formData.get("address") ?? "") || null,
      hometown: String(formData.get("hometown") ?? "") || null,
      school: String(formData.get("school") ?? "") || null,
      graduationYear: String(formData.get("graduationYear") ?? "") || null,
      yearsOfExperience: experience.data,
      skillsJson: stringifySkills(skills),
      summary: String(formData.get("summary") ?? "") || null,
      position: String(formData.get("position") ?? "") || null,
      source: String(formData.get("source") ?? "") || null,
      expectedSalary: String(formData.get("expectedSalary") ?? "") || null,
      offerSalary: String(formData.get("offerSalary") ?? "") || null,
      notes: String(formData.get("notes") ?? "") || null,
      interviewDate: interviewDate || null,
      interviewerName: interviewerName || null,
      interviewFeedback:
        String(formData.get("interviewFeedback") ?? "") || null,
      managerDecision: "PENDING",
      status,
      statusHistory: {
        create: {
          fromStatus: null,
          toStatus: status,
          changedBy: session.user.id,
          note: "Tạo hồ sơ ứng viên",
        },
      },
    },
  });
  });

  return NextResponse.json(candidate, { status: 201 });
  } catch (error) {
    if (savedPath) await deleteUploadedFile(savedPath);
    throw error;
  }
}
