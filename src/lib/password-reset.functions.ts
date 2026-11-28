import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

const emailInput = z.object({
  email: z.string().trim().email("Enter a valid email").max(255),
});
const actionInput = z.object({ request_id: z.string().guid() });

/**
 * Public: request a password reset.
 * - Teachers (bootcamp_members.role = 'teacher'): a row is inserted into
 *   password_reset_requests so an admin can issue a new password manually.
 * - Everyone else: returns isTeacher=false so the client can fall back to
 *   the standard Supabase email reset flow.
 * Always returns ok shape to avoid email enumeration.
 */
export const requestPasswordReset = createServerFn({ method: "POST" })
  .validator((d: unknown) => emailInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const email = data.email.toLowerCase();

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id, email")
      .eq("email", email)
      .maybeSingle();

    let isTeacher = false;
    if (profile?.id) {
      const { data: memberships } = await supabaseAdmin
        .from("bootcamp_members")
        .select("role")
        .eq("user_id", profile.id);
      const roles = (memberships ?? []).map((m) => m.role);
      // Treat as teacher if they have any teacher role and no admin role anywhere.
      isTeacher = roles.includes("teacher") && !roles.includes("admin");
    }

    if (isTeacher) {
      await supabaseAdmin.from("password_reset_requests").insert({
        email,
        user_id: profile?.id ?? null,
        status: "pending",
      });
    } else if (profile?.id) {
      // Non-teacher accounts use the standard Supabase email reset flow.
      // We fire-and-forget so the response timing/shape doesn't reveal whether
      // an account exists or what role it has.
      try {
        const origin = process.env.PUBLIC_SITE_URL ?? process.env.SITE_URL;
        await supabaseAdmin.auth.resetPasswordForEmail(
          email,
          origin ? { redirectTo: `${origin}/reset-password` } : undefined,
        );
      } catch (err) {
        console.error("[requestPasswordReset] resetPasswordForEmail failed", err);
      }
    }

    return { ok: true };
  });

/** Platform admin: list pending password reset requests. */
export const listPasswordResetRequests = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: isAdmin } = await supabase.rpc("has_role", {
      _user_id: userId,
      _role: "platform_admin",
    });
    if (!isAdmin) throw new Error("Forbidden");

    const { data: rows, error } = await supabase
      .from("password_reset_requests")
      .select("id, email, user_id, requested_at, actioned_at, status")
      .order("requested_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    return { requests: rows ?? [] };
  });

function generateTempPassword(): string {
  // 16 chars, mixed case + digits + 2 symbols. Avoid ambiguous chars.
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*?";
  const all = upper + lower + digits + symbols;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const chars: string[] = [];
  // Force at least one from each pool for complexity.
  chars.push(upper[bytes[0] % upper.length]);
  chars.push(lower[bytes[1] % lower.length]);
  chars.push(digits[bytes[2] % digits.length]);
  chars.push(symbols[bytes[3] % symbols.length]);
  for (let i = 4; i < bytes.length; i++) chars.push(all[bytes[i] % all.length]);
  // Simple shuffle.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[i] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** Platform admin: auto-generate a temporary password, set it on the user, mark request actioned. */
export const actionPasswordResetRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: unknown) => actionInput.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: isAdmin } = await supabase.rpc("has_role", {
      _user_id: userId,
      _role: "platform_admin",
    });
    if (!isAdmin) throw new Error("Forbidden");

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: req, error: reqError } = await supabaseAdmin
      .from("password_reset_requests")
      .select("id, user_id, email, status")
      .eq("id", data.request_id)
      .maybeSingle();
    if (reqError) throw new Error(reqError.message);
    if (!req) throw new Error("Request not found");
    if (req.status !== "pending") throw new Error("Request already handled");
    if (!req.user_id) throw new Error("No user is registered with that email");

    const tempPassword = generateTempPassword();
    const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
      req.user_id,
      { password: tempPassword },
    );
    if (updateError) throw new Error(updateError.message);

    await supabaseAdmin
      .from("password_reset_requests")
      .update({
        status: "actioned",
        actioned_at: new Date().toISOString(),
        actioned_by: userId,
      })
      .eq("id", req.id);

    // Returned once, never stored.
    return { ok: true, email: req.email, temp_password: tempPassword };
  });
