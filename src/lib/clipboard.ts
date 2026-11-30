import { toast } from "@/lib/toast";

/**
 * Copy text to the clipboard. Resolves true when it was copied; false when the browser has no clipboard (an insecure
 * origin, an old browser) or refused, after telling the user. It never throws, so a click handler can `void` it.
 */
export async function copyText(text: string, { success = "Copied", failure = "Couldn't copy. Select the text and copy it by hand." }: { success?: string | null; failure?: string | null } = {}): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    if (success) void toast.success(success);
    return true;
  } catch {
    if (failure) void toast.error(failure);
    return false;
  }
}
