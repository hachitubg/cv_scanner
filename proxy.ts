import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { getWorkspaceMembership } from "@/lib/permissions";
import type { RoleType } from "@/types";
import { getActiveUser } from "@/lib/active-user";

const PUBLIC_ROUTES = ["/login", "/register", "/verify-email"];
const REDIRECT_IF_AUTHENTICATED_ROUTES = ["/login", "/register"];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (
    pathname === "/api/auth" || pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/_next") ||
    pathname === "/favicon.ico"
  ) {
    return NextResponse.next();
  }

  // API handlers own authentication and return JSON errors, never login HTML.
  if (pathname === "/api" || pathname.startsWith("/api/")) return NextResponse.next();

  let token = await getToken({
    req: request,
    secret: process.env.NEXTAUTH_SECRET,
  });
  if (token) {
    const user = await getActiveUser(token.sub);
    if (!user || token.credentialVersion !== user.credentialVersion) token = null;
    else token.role = user.role as RoleType;
  }

  // Legacy files in public/uploads also pass through this gate.
  if (pathname === "/uploads" || pathname.startsWith("/uploads/")) {
    if (!token?.sub) return new NextResponse("Unauthorized", { status: 401 });
    const workspaceId = pathname.split("/")[2];
    if (!workspaceId || !await getWorkspaceMembership(workspaceId, token.sub, token.role as RoleType)) {
      return new NextResponse("Forbidden", { status: 403 });
    }
    return NextResponse.next();
  }

  const isPublicRoute = PUBLIC_ROUTES.some((route) => pathname.startsWith(route));
  const shouldRedirectAuthenticatedUser = REDIRECT_IF_AUTHENTICATED_ROUTES.some((route) =>
    pathname.startsWith(route),
  );

  if (!token && !isPublicRoute) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("callbackUrl", `${pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(loginUrl);
  }

  if (token && shouldRedirectAuthenticatedUser) {
    return NextResponse.redirect(new URL("/workspaces", request.url));
  }

  if (pathname.startsWith("/admin") && token?.role !== "ADMIN") {
    return NextResponse.redirect(new URL("/workspaces", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
