import { FormEvent, useEffect, useRef, useState } from "react";
import { Eye, Mic, MicOff, Send, Sparkles, Volume2, VolumeX } from "lucide-react";
import { trpc } from "@/lib/trpc";
import MedicationChecker from "@/components/MedicationChecker";

type Turn = { role: "user" | "assistant"; content: string };
type RecognitionResult = { isFinal: boolean; 0: { transcript: string } };
type RecognitionEvent = { resultIndex: number; results: ArrayLike<RecognitionResult> };
type RecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
type RecognitionConstructor = new () => RecognitionLike;

const welcomeText = "أهلاً بيك في فويس آيز. تقدر تتكلم مع المساعد أو تكتب له. ولو عايز تراجع تداخل دوائين، افتح فحص العبوات واضغط ابدأ المسح الصوتي. اسمح للكاميرا، ووجّه كل علبة لما أطلب منك. الصور بتتقرأ على جهازك، وبعدها راجع الاسمين قبل البحث. النتيجة معلوماتية، واسأل الصيدلي عن أي قرار يخص الدواء. لو ما سمعتش الترحيب، اضغط زر اسمع الترحيب.";

declare global {
  interface Window {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  }
}

export default function Home() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [interim, setInterim] = useState("");
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [status, setStatus] = useState("جاهز لسماعك");
  const [error, setError] = useState("");
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<RecognitionLike | null>(null);
  const sessionTextRef = useRef("");
  const sessionActiveRef = useRef(false);
  const deadlineRef = useRef(0);
  const timeoutRef = useRef<number | null>(null);
  const restartRef = useRef<number | null>(null);
  const countdownRef = useRef<number | null>(null);
  const welcomeTimerRef = useRef<number | null>(null);
  const reply = trpc.assistant.reply.useMutation();

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [turns, interim]);

  useEffect(() => () => {
    sessionActiveRef.current = false;
    recognitionRef.current?.stop();
    window.speechSynthesis?.cancel();
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    if (restartRef.current !== null) window.clearTimeout(restartRef.current);
    if (countdownRef.current !== null) window.clearInterval(countdownRef.current);
    if (welcomeTimerRef.current !== null) window.clearTimeout(welcomeTimerRef.current);
  }, []);

  const speak = (text: string) => {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const hasArabic = /[\u0600-\u06FF]/.test(text);
    const voices = window.speechSynthesis.getVoices();
    const arabicVoice = voices
      .filter(voice => voice.lang.toLowerCase().startsWith("ar"))
      .sort((a, b) => Number(b.lang.toLowerCase().startsWith("ar-eg")) - Number(a.lang.toLowerCase().startsWith("ar-eg")))[0];
    if (hasArabic && !arabicVoice) {
      setSpeaking(false);
      setError("لا يوجد صوت عربي مثبت في هذا المتصفح/الجهاز؛ الرد مكتوب بالعربية. ثبّت صوتًا عربيًا من إعدادات النظام ثم أعد فتح الصفحة.");
      return;
    }
    utterance.lang = hasArabic ? (arabicVoice?.lang ?? "ar-EG") : "en-US";
    if (hasArabic && arabicVoice) utterance.voice = arabicVoice;
    utterance.rate = 0.96;
    utterance.onstart = () => setSpeaking(true);
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utterance);
  };

  useEffect(() => {
    // Attempt the greeting on every page opening. Browsers may block unprompted
    // audio; the visible button remains a reliable user-gesture fallback.
    welcomeTimerRef.current = window.setTimeout(() => speak(welcomeText), 650);
    return () => { if (welcomeTimerRef.current !== null) window.clearTimeout(welcomeTimerRef.current); };
  }, []);

  const sendMessage = async (raw: string) => {
    const content = raw.trim();
    if (!content || reply.isPending) return;
    setError("");
    setDraft("");
    setInterim("");
    const next = [...turns, { role: "user" as const, content }];
    setTurns(next);
    setStatus("أفكر في رد مناسب…");
    try {
      const response = await reply.mutateAsync({ messages: next.slice(-8) });
      const assistantTurn: Turn = { role: "assistant", content: response.text };
      setTurns(current => [...current, assistantTurn]);
      setStatus("وصل الرد — يمكنك الاستماع أو متابعة الحديث");
      speak(response.text);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "حدث خطأ أثناء الاتصال بالمساعد.";
      setError(message);
      setStatus("تعذر الحصول على الرد");
    }
  };

  const startListening = () => {
    setError("");
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      setError("التعرف على الكلام غير متاح في هذا المتصفح. اكتب رسالتك في مربع النص بالأسفل.");
      return;
    }
    window.speechSynthesis?.cancel();
    const recognition = new Recognition();
    recognition.lang = "ar-EG";
    recognition.continuous = true;
    recognition.interimResults = true;
    sessionTextRef.current = "";
    sessionActiveRef.current = true;
    deadlineRef.current = Date.now() + 10_000;
    recognition.onresult = event => {
      let interimText = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result.isFinal) sessionTextRef.current += `${result[0].transcript} `;
        else interimText += result[0].transcript;
      }
      setInterim(interimText);
    };
    recognition.onerror = event => {
      if (event.error !== "no-speech" && event.error !== "aborted") {
        finishListening(false);
        setError(event.error === "not-allowed" ? "لم تسمح للمتصفح باستخدام الميكروفون. يمكنك الكتابة بدلًا من ذلك." : `مشكلة في الميكروفون: ${event.error}`);
      }
    };
    recognition.onend = () => {
      if (!sessionActiveRef.current) return;
      if (Date.now() >= deadlineRef.current) {
        finishListening(true);
        return;
      }
      restartRef.current = window.setTimeout(() => {
        if (!sessionActiveRef.current) return;
        try { recognition.start(); } catch { finishListening(true); }
      }, 180);
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
      setRemainingSeconds(10);
      setStatus("أستمع إليك — 10 ثوانٍ كحد أقصى");
      timeoutRef.current = window.setTimeout(() => finishListening(true), 10_000);
      countdownRef.current = window.setInterval(() => {
        setRemainingSeconds(Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000)));
      }, 200);
    } catch {
      sessionActiveRef.current = false;
      setListening(false);
      setError("تعذر تشغيل الميكروفون. تحقق من إذن المتصفح وحاول مرة أخرى.");
    }
  };

  const finishListening = (submitCaptured: boolean) => {
    sessionActiveRef.current = false;
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    if (restartRef.current !== null) window.clearTimeout(restartRef.current);
    if (countdownRef.current !== null) window.clearInterval(countdownRef.current);
    timeoutRef.current = restartRef.current = countdownRef.current = null;
    recognitionRef.current?.stop();
    setListening(false);
    setRemainingSeconds(0);
    setInterim("");
    const captured = sessionTextRef.current.trim();
    sessionTextRef.current = "";
    if (submitCaptured && captured) void sendMessage(captured);
    else if (submitCaptured) setStatus("لم ألتقط كلامًا واضحًا — حاول مرة أخرى");
    else setStatus("تم إيقاف الاستماع");
  };

  const stopListening = () => {
    finishListening(true);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage(draft);
  };

  return (
    <main className="stage" dir="rtl">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Voice Eyes — الرئيسية">
          <span className="brand-mark"><Eye size={20} strokeWidth={1.7} /></span>
          <span className="brand-name">VOICE <b>EYES</b></span>
        </a>
        <div className="privacy"><span className="live-dot" /> جلسة صوتية مباشرة <span className="privacy-divider">·</span> لا نحفظ المحادثة
        </div>
      </header>

      <section className="hero" id="top">
        <div className="intro">
          <div className="eyebrow"><span /> مساحة للصوت والحكاية</div>
          <h1>أنا هنا،<br /><em>أسمعك.</em></h1>
          <p>خذ نفسًا… وقل ما يدور في بالك.<br />سأرد عليك بصوتٍ هادئ.</p>
          <button className="welcome-replay" onClick={() => speak(welcomeText)}><Volume2 size={15} /> اسمع الترحيب وطريقة الاستخدام</button>
        </div>
        <div className="eye-stage">
          <div className="stage-corner corner-tl" /><div className="stage-corner corner-tr" />
          <video className="eyes-video" src="/animated_eyes.mp4" autoPlay loop muted playsInline aria-label="عيون متحركة" />
          <div className="video-caption"><span className="caption-line" /> نظرةٌ لا تستعجل الإجابة</div>
          <div className="stage-corner corner-bl" /><div className="stage-corner corner-br" />
        </div>
      </section>

      <MedicationChecker />

      <section className="conversation" aria-label="المحادثة">
        <div className="conversation-heading">
          <div><div className="section-kicker">المحادثة</div><h2>مساحتك للكلام</h2></div>
          <div className={`status-pill ${listening ? "is-listening" : ""}`}><span className="status-indicator" />{listening ? `أستمع إليك — ${remainingSeconds} ث` : status}</div>
        </div>
        <div className="transcript" ref={listRef} aria-live="polite">
          {turns.length === 0 && !interim ? (
            <div className="empty-state"><span className="quote-mark">“</span><p>ابدأ بكلمة… والباقي يأتي وحده.</p><span className="empty-hint">اضغط على الميكروفون أو اكتب رسالتك</span></div>
          ) : (
            <div className="messages">
              {turns.map((turn, index) => <article className={`message ${turn.role}`} key={`${index}-${turn.role}`}><div className="message-label">{turn.role === "user" ? "أنت" : "صوت من الظل"}</div><p>{turn.content}</p>{turn.role === "assistant" && <button className="play-reply" onClick={() => speak(turn.content)} aria-label="استمع إلى الرد"><Volume2 size={15} /> استمع</button>}</article>)}
              {interim && <article className="message user interim"><div className="message-label">أنت · أسمعك</div><p>{interim}</p></article>}
            </div>
          )}
          {reply.isPending && <div className="thinking"><span /><span /><span /> أبحث عن الكلمات المناسبة…</div>}
        </div>
        {error && <div className="error-note" role="alert">{error}</div>}
        <div className="controls">
          <button className={`mic-button ${listening ? "active" : ""}`} onClick={listening ? stopListening : startListening} disabled={reply.isPending} aria-label={listening ? "إيقاف الاستماع" : "ابدأ الكلام"}>
            {listening ? <MicOff size={20} /> : <Mic size={20} />}
            <span>{listening ? "إيقاف الاستماع" : "تحدث الآن"}</span>
          </button>
          <form className="message-form" onSubmit={submit}>
            <input value={draft} onChange={event => setDraft(event.target.value)} placeholder="أو اكتب ما تريد قوله…" maxLength={2000} aria-label="اكتب رسالتك" />
            <button className="send-button" type="submit" disabled={!draft.trim() || reply.isPending} aria-label="إرسال الرسالة"><Send size={17} /></button>
          </form>
          <button className={`sound-button ${speaking ? "playing" : ""}`} onClick={() => { window.speechSynthesis?.cancel(); setSpeaking(false); }} disabled={!speaking} aria-label="إيقاف الصوت"><VolumeX size={18} /></button>
        </div>
        <div className="cost-note"><Sparkles size={13} /> ردود المساعد تستخدم ذكاء Manus وقد تستهلك مخصصات الذكاء الاصطناعي الخاصة بالمشروع.</div>
      </section>
      <footer className="footer"><span>VOICE EYES</span><span>صوتك هو بداية الحكاية</span></footer>
    </main>
  );
}
