import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ENV } from "./_core/env";

type CreateTicket = { kind: "create"; id: string; text: string; exp: number };
type PollTicket = { kind: "poll"; id: string; taskId: string; exp: number };
type Ticket = CreateTicket | PollTicket;

export type SpeechPollResult =
  | { status: "pending" }
  | { status: "unknown" }
  | { status: "failed" }
  | { status: "succeeded"; audioBase64: string; contentType: string };

export class DrugSpeechError extends Error {
  constructor(message: string, readonly code: "unavailable" | "balance" | "rate_limited" | "failed" | "ticket") {
    super(message);
    this.name = "DrugSpeechError";
  }
}

const MAX_TEXT_CHARACTERS = 500;
const TICKET_LIFETIME_MS = 30 * 60 * 1000;
const VOICE = "Charon";
const LANGUAGE = "ar-EG";
const STYLE = "clear, calm, steady";

function signingKey(): Buffer {
  if (!ENV.forgeApiKey) throw new DrugSpeechError("خدمة النطق السحابي غير مهيأة حاليًا. يمكنك قراءة الملخص المكتوب.", "unavailable");
  return createHmac("sha256", ENV.forgeApiKey).update("voiceeyes:medication-speech-ticket:v1").digest();
}

function sign(ticket: Ticket): string {
  const payload = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  const signature = createHmac("sha256", signingKey()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verify(token: string): Ticket | null {
  if (token.length > 2000) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  try {
    const expected = createHmac("sha256", signingKey()).update(payload).digest();
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Ticket;
    if (!value || (value.kind !== "create" && value.kind !== "poll") || typeof value.id !== "string" || !/^[0-9a-f-]{36}$/i.test(value.id) || typeof value.exp !== "number" || value.exp < Date.now()) return null;
    if (value.kind === "create" && (typeof value.text !== "string" || value.text.length < 1 || value.text.length > MAX_TEXT_CHARACTERS)) return null;
    if (value.kind === "poll" && (typeof value.taskId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value.taskId))) return null;
    return value;
  } catch {
    return null;
  }
}

export function issueMedicationSpeechTicket(text: string): string | null {
  const normalized = text.trim();
  if (!ENV.forgeApiKey || !normalized || normalized.length > MAX_TEXT_CHARACTERS) return null;
  return sign({ kind: "create", id: randomUUID(), text: normalized, exp: Date.now() + TICKET_LIFETIME_MS });
}

export function issueMedicationSpeechRetryTicket(token: string): string {
  const ticket = verify(token);
  if (!ticket || ticket.kind !== "create") throw new DrugSpeechError("انتهت صلاحية طلب الصوت. أعد البحث عن النتيجة ثم جرّب مرة أخرى.", "ticket");
  return sign({ kind: "create", id: randomUUID(), text: ticket.text, exp: Date.now() + TICKET_LIFETIME_MS });
}

function platformApi(): { base: string; headers: Record<string, string> } {
  if (!ENV.forgeApiUrl || !ENV.forgeApiKey) throw new DrugSpeechError("خدمة النطق السحابي غير متاحة الآن. يمكنك قراءة الملخص المكتوب.", "unavailable");
  return {
    base: ENV.forgeApiUrl.replace(/\/$/, ""),
    headers: { authorization: `Bearer ${ENV.forgeApiKey}` },
  };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    return {};
  }
}

function serviceError(status: number): DrugSpeechError {
  if (status === 402) return new DrugSpeechError("رصيد الذكاء الاصطناعي للموقع غير كافٍ لتجهيز الصوت. الملخص المكتوب ما زال متاحًا.", "balance");
  if (status === 429) return new DrugSpeechError("خدمة النطق مشغولة الآن. انتظر قليلًا ثم أعد المحاولة؛ الملخص المكتوب ما زال متاحًا.", "rate_limited");
  if (status === 503 || status === 404) return new DrugSpeechError("خدمة النطق السحابي غير متاحة مؤقتًا. يمكنك قراءة الملخص المكتوب.", "unavailable");
  return new DrugSpeechError("تعذر تجهيز الصوت الآن. الملخص المكتوب ما زال متاحًا.", "failed");
}

export async function startMedicationSpeech(token: string): Promise<{ pollTicket: string }> {
  const ticket = verify(token);
  if (!ticket || ticket.kind !== "create") throw new DrugSpeechError("انتهت صلاحية طلب الصوت أو لم يعد صالحًا. أعد البحث ثم جرّب مرة أخرى.", "ticket");
  const api = platformApi();
  let response: Response;
  try {
    response = await fetch(`${api.base}/v1/audio/speech/tasks`, {
      method: "POST",
      headers: { ...api.headers, "content-type": "application/json", "Idempotency-Key": ticket.id },
      body: JSON.stringify({ text: ticket.text, voice: VOICE, language: LANGUAGE, style: STYLE }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new DrugSpeechError("انقطع الاتصال أثناء تجهيز الصوت. اضغط مرة أخرى لإعادة المحاولة دون إنشاء مهمة مكررة.", "unavailable");
  }
  const body = await readJson(response);
  if (!response.ok || body.error) throw serviceError(response.status);
  const taskId = typeof body.id === "string" ? body.id : "";
  if (!taskId || !/^[A-Za-z0-9_-]{1,200}$/.test(taskId)) throw new DrugSpeechError("لم تُرجع خدمة النطق رقم مهمة صالحًا. النص المكتوب ما زال متاحًا.", "failed");
  return { pollTicket: sign({ kind: "poll", id: ticket.id, taskId, exp: ticket.exp }) };
}

export async function pollMedicationSpeech(token: string): Promise<SpeechPollResult> {
  const ticket = verify(token);
  if (!ticket || ticket.kind !== "poll") throw new DrugSpeechError("انتهت صلاحية مهمة الصوت. أعد البحث ثم جرّب مرة أخرى.", "ticket");
  const api = platformApi();
  let response: Response;
  try {
    response = await fetch(`${api.base}/v1/audio/speech/tasks/${encodeURIComponent(ticket.taskId)}`, {
      headers: api.headers,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new DrugSpeechError("تعذر متابعة تجهيز الصوت بسبب انقطاع الاتصال. أعد المحاولة بعد قليل.", "unavailable");
  }
  const body = await readJson(response);
  if (!response.ok || body.error) throw serviceError(response.status);
  if (body.status === "pending") return { status: "pending" };
  if (body.status === "unknown") return { status: "unknown" };
  if (body.status === "failed") return { status: "failed" };
  if (body.status !== "succeeded") throw new DrugSpeechError("وصلت حالة غير معروفة من خدمة النطق. أعد المحاولة لاحقًا.", "failed");

  const audioPath = typeof body.audio_path === "string" ? body.audio_path : "";
  if (!audioPath || audioPath.startsWith("//") || /^https?:\/\//i.test(audioPath)) throw new DrugSpeechError("لم يصل ملف الصوت من خدمة النطق. يمكنك قراءة الملخص المكتوب.", "failed");
  const baseUrl = new URL(`${api.base}/`);
  const audioUrl = new URL(audioPath.replace(/^\/+/, ""), baseUrl);
  if (audioUrl.origin !== baseUrl.origin) throw new DrugSpeechError("رابط الصوت غير صالح. يمكنك قراءة الملخص المكتوب.", "failed");
  let audio: Response;
  try {
    audio = await fetch(audioUrl, { headers: api.headers, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new DrugSpeechError("تعذر تنزيل الصوت من خدمة النطق. أعد المحاولة لاحقًا.", "unavailable");
  }
  if (!audio.ok) throw serviceError(audio.status);
  const bytes = Buffer.from(await audio.arrayBuffer());
  if (bytes.length === 0 || bytes.length > 12 * 1024 * 1024) throw new DrugSpeechError("ملف الصوت غير صالح أو كبير جدًا. يمكنك قراءة الملخص المكتوب.", "failed");
  return {
    status: "succeeded",
    audioBase64: bytes.toString("base64"),
    contentType: audio.headers.get("content-type")?.split(";")[0] || "audio/wav",
  };
}
