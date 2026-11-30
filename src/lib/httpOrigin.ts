export function publicOrigin(request: Request): string {
  const configured = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || process.env.APP_URL;
  return new URL(configured || request.url).origin;
}

export function isAllowedOrigin(request: Request, expected = publicOrigin(request)): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin.replace(/\/+$/, "") === new URL(expected).origin;
}

export function isJsonContentType(request: Request): boolean {
  return request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json";
}
