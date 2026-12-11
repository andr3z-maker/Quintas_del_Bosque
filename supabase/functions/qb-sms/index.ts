// ============================================================================
// Quintas del Bosque · Edge Function qb-sms (solo el consorcio)
//   POST { movimiento_id, dry_run? }
//   Avisa por SMS al vecino que se registró el pago de su cuota.
//   El teléfono, el texto y la clave del servicio de SMS se resuelven acá,
//   del lado del servidor: el navegador solo manda el id del movimiento.
//   Cada movimiento se avisa una sola vez (movimientos_qb.sms_enviado_at).
//   dry_run: true devuelve el mensaje sin enviarlo (para pruebas).
// Secretos: QB_SMS_API_KEY (obligatorio), QB_SMS_ENDPOINT (opcional).
// ============================================================================
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const ENDPOINT_DEFAULT = "https://v0lxf4hk4l.execute-api.us-east-1.amazonaws.com/default/quintas-sms";
const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto",
  "Septiembre", "Octubre", "Noviembre", "Diciembre"];

const fmtMonto = (n: number) =>
  Math.abs(n).toLocaleString("es-AR", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const enmascarar = (tel: string) => tel.replace(/\d(?=\d{3})/g, "•");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "Método no permitido" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    auth: { persistSession: false },
  });
  const { data: rol } = await caller.rpc("qb_rol");
  if (rol !== "admin") return json(403, { error: "Solo el consorcio puede enviar avisos." });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(400, { error: "JSON inválido" }); }
  const movId = typeof body.movimiento_id === "string" ? body.movimiento_id : "";
  const dryRun = body.dry_run === true;
  if (!/^[0-9a-f-]{36}$/i.test(movId)) return json(400, { error: "movimiento_id inválido" });

  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: mov, error: movErr } = await admin
    .from("movimientos_qb")
    .select("id, tipo, cat, monto, fecha, periodo, sms_enviado_at, vecino:vecinos_qb(nombre, telefono)")
    .eq("id", movId)
    .maybeSingle();
  if (movErr) return json(500, { error: movErr.message });
  if (!mov) return json(404, { error: "Movimiento no encontrado." });
  if (mov.tipo !== "ingreso" || mov.cat !== "Cuota") return json(400, { error: "Solo se avisan pagos de cuotas." });
  if (mov.sms_enviado_at) return json(409, { error: "Este pago ya fue avisado por SMS." });

  // deno-lint-ignore no-explicit-any
  const vecino = (mov as any).vecino as { nombre: string; telefono: string | null } | null;
  const telefono = vecino?.telefono?.trim();
  if (!telefono) return json(200, { ok: true, enviado: false, motivo: "El vecino no tiene teléfono cargado." });

  const periodo = (mov.periodo || String(mov.fecha).slice(0, 7)) as string;
  const [py, pm] = periodo.split("-").map(Number);
  const mensaje = `Quintas del Bosque: Pago $${fmtMonto(Number(mov.monto))} - ${MESES[pm - 1]} ${py} registrado. Gracias!`;

  if (dryRun) return json(200, { ok: true, enviado: false, dry_run: true, mensaje, telefono: enmascarar(telefono) });

  const apiKey = Deno.env.get("QB_SMS_API_KEY");
  if (!apiKey) return json(500, { error: "Falta configurar el secreto QB_SMS_API_KEY." });
  const endpoint = Deno.env.get("QB_SMS_ENDPOINT") || ENDPOINT_DEFAULT;

  // Marcar antes de enviar: si dos pedidos llegan juntos, solo uno gana
  const { data: marcado } = await admin
    .from("movimientos_qb")
    .update({ sms_enviado_at: new Date().toISOString() })
    .eq("id", movId)
    .is("sms_enviado_at", null)
    .select("id");
  if (!marcado?.length) return json(409, { error: "Este pago ya fue avisado por SMS." });

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ telefono, mensaje, api_key: apiKey }),
    });
    if (!res.ok) throw new Error(`El servicio de SMS respondió ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return json(200, { ok: true, enviado: true });
  } catch (e) {
    // Si falló el envío, se libera la marca para poder reintentar
    await admin.from("movimientos_qb").update({ sms_enviado_at: null }).eq("id", movId);
    return json(502, { error: (e as Error)?.message ?? String(e) });
  }
});
