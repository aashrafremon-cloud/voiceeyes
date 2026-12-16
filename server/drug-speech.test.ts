import { afterEach, describe, expect, it, vi } from "vitest";
import { issueMedicationSpeechRetryTicket, issueMedicationSpeechTicket, pollMedicationSpeech, startMedicationSpeech } from "./drug-speech";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("medication speech tickets", () => {
  it("binds speech creation to a server-issued summary and keeps project credentials out of the ticket", async () => {
    vi.stubEnv("MANUS_API_URL", "https://api.example");
    vi.stubEnv("MANUS_API_KEY", "server-secret-for-test");
    const ticket = issueMedicationSpeechTicket("ملخص عربي للتجربة.");
    expect(ticket).toBeTruthy();
    expect(ticket).not.toContain("server-secret-for-test");
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "task_123", status: "pending" }), { status: 202 }));
    vi.stubGlobal("fetch", request);
    const result = await startMedicationSpeech(ticket!);
    expect(result.pollTicket).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("https://api.example/v1/audio/speech/tasks");
    expect(init.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.parse(init.body)).toMatchObject({ text: "ملخص عربي للتجربة.", voice: "Charon", language: "ar-EG" });
    expect(JSON.stringify(result)).not.toContain("server-secret-for-test");
  });

  it("rejects modified tickets without calling the paid speech endpoint", async () => {
    vi.stubEnv("MANUS_API_URL", "https://api.example");
    vi.stubEnv("MANUS_API_KEY", "test-secret");
    const ticket = issueMedicationSpeechTicket("ملخص عربي.")!;
    const request = vi.fn(); vi.stubGlobal("fetch", request);
    await expect(startMedicationSpeech(`${ticket}x`)).rejects.toThrow("انتهت صلاحية");
    expect(request).not.toHaveBeenCalled();
  });

  it("creates a new idempotency key only for explicit retry and retrieves completed audio through the server", async () => {
    vi.stubEnv("MANUS_API_URL", "https://api.example/root");
    vi.stubEnv("MANUS_API_KEY", "test-secret");
    const original = issueMedicationSpeechTicket("ملخص دوائي قصير.")!;
    const retry = issueMedicationSpeechRetryTicket(original);
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "task_456", status: "pending" }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "task_789", status: "pending" }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "task_456", status: "succeeded", audio_path: "/v1/audio/speech/tasks/task_456/audio" })))
      .mockResolvedValueOnce(new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "content-type": "audio/wav" } }));
    vi.stubGlobal("fetch", request);
    const firstTask = await startMedicationSpeech(original);
    const retryTask = await startMedicationSpeech(retry);
    expect(request.mock.calls[0][1].headers["Idempotency-Key"]).not.toBe(request.mock.calls[1][1].headers["Idempotency-Key"]);
    const result = await pollMedicationSpeech(firstTask.pollTicket);
    expect(result).toMatchObject({ status: "succeeded", contentType: "audio/wav", audioBase64: "UklGRg==" });
    expect(String(request.mock.calls[3][0])).toBe("https://api.example/root/v1/audio/speech/tasks/task_456/audio");
    expect(firstTask.pollTicket).not.toBe(retryTask.pollTicket);
  });

  it("keeps long text in the UI by declining to issue an oversized speech ticket", () => {
    vi.stubEnv("MANUS_API_KEY", "test-secret");
    expect(issueMedicationSpeechTicket("ع".repeat(501))).toBeNull();
  });
});
