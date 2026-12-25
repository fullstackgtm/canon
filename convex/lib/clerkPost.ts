import { twinFetch } from "./twins";

/** One Clerk Backend API call; a failure comes back as words for the person who asked. */
export async function clerkPost(path: string, body?: object): Promise<{ id: string } | { problem: string }> {
  const key = process.env.CLERK_SECRET_KEY;
  if (!key) return { problem: "Clerk isn't set up on this deployment (CLERK_SECRET_KEY)." };
  try {
    const res = await twinFetch(`https://api.clerk.com/v1${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => null)) as { id?: string; errors?: { long_message?: string; message?: string }[] } | null;
    if (res.ok && data?.id) return { id: data.id };
    if (res.status === 429) return { problem: "Clerk is limiting requests. Try again in an hour." };
    return { problem: `Clerk said: ${data?.errors?.[0]?.long_message ?? data?.errors?.[0]?.message ?? `HTTP ${res.status}`}` };
  } catch {
    return { problem: "Clerk didn't answer." };
  }
}
