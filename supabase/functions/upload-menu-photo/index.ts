// Uploads a menu photo to the public "menu-photos" bucket.
// The browser sends the image bytes as the body and the staff session token in "x-pos-token".
// Only a signed-in admin may upload (the database calls this role "manager"). Returns { url } — the public URL to store on the product.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-pos-token, x-client-info",
};
const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX_BYTES = 2 * 1024 * 1024;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const token = req.headers.get("x-pos-token") ?? "";
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!/^[0-9a-f-]{36}$/i.test(token)) return json({ error: "Sign in again." }, 401);
  if (!TYPES[type]) return json({ error: "Use a JPG, PNG or WebP photo." }, 415);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { error: authError } = await admin.rpc("pos_auth", { p_token: token, p_roles: ["manager"] });
  if (authError) {
    const expired = authError.message.includes("SESSION_EXPIRED");
    return json({ error: expired ? "Sign in again." : "Only an admin can change menu photos." }, expired ? 401 : 403);
  }

  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length === 0) return json({ error: "The photo is empty." }, 400);
  if (bytes.length > MAX_BYTES) return json({ error: "The photo is larger than 2 MB." }, 413);

  const path = `products/${crypto.randomUUID()}.${TYPES[type]}`;
  const { error } = await admin.storage.from("menu-photos").upload(path, bytes, {
    contentType: type,
    cacheControl: "31536000",
    upsert: false,
  });
  if (error) return json({ error: error.message }, 500);

  const { data } = admin.storage.from("menu-photos").getPublicUrl(path);
  return json({ url: data.publicUrl });
});
