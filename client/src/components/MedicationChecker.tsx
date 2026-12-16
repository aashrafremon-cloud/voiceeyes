import { useEffect, useRef, useState } from "react";
import { Camera, CameraOff, Check, LoaderCircle, ScanLine, Search, Volume2, VolumeX } from "lucide-react";
import { createWorker, OEM } from "tesseract.js";
import { trpc } from "@/lib/trpc";

type GuidedStage = "idle" | "first" | "second" | "review";
type DrugResult = { summary: string; sources: { name: string; url: string; activeIngredient: string; interactionText: string }[]; note: string };

const pause = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

function sayArabic(text: string): Promise<void> {
  if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) {
    return Promise.reject(new Error("الصوت الإرشادي غير مدعوم هنا. اتبع التعليمات المكتوبة أو افتح الموقع بمتصفح Chromium حديث."));
  }
  const synth = window.speechSynthesis;
  synth.cancel();
  const voices = synth.getVoices();
  const voice = voices.filter(item => item.lang.toLowerCase().startsWith("ar"))
    .sort((a, b) => Number(b.lang.toLowerCase().startsWith("ar-eg")) - Number(a.lang.toLowerCase().startsWith("ar-eg")))[0];
  const utterance = new SpeechSynthesisUtterance(text);
  // Chromium may not expose an Arabic voice immediately (especially on Pi).
  // Still ask the system speech engine for Arabic and use its default voice.
  utterance.lang = voice?.lang ?? "ar-EG";
  if (voice) utterance.voice = voice;
  utterance.rate = 0.92;
  return new Promise((resolve, reject) => {
    utterance.onend = () => resolve();
    utterance.onerror = event => reject(new Error(event.error === "canceled" ? "" : "تعذر تشغيل الإرشاد الصوتي. يمكنك متابعة الخطوات من الشاشة."));
    synth.speak(utterance);
  });
}

function sayFullDrugResult(result: DrugResult): Promise<void> {
  if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) {
    return Promise.reject(new Error("الصوت غير مدعوم في هذا المتصفح. اقرأ النتيجة المكتوبة الظاهرة على الشاشة."));
  }
  const parts = [
    `ملخص النتيجة: ${result.summary}`,
    ...result.sources.flatMap(source => [
      `اسم الدواء: ${source.name}`,
      `المادة الفعالة: ${source.activeIngredient || "غير محددة"}`,
      `قسم التداخلات: ${source.interactionText || "لا يوجد نص منشور لقسم التداخلات"}`,
    ]),
    `ملاحظة مهمة: ${result.note}`,
  ].filter(Boolean);
  const synth = window.speechSynthesis;
  synth.cancel();
  const voices = synth.getVoices();
  const readPart = (text: string) => new Promise<void>((resolve, reject) => {
    const hasArabic = /[\u0600-\u06FF]/.test(text);
    const prefix = hasArabic ? "ar" : "en";
    const voice = voices.find(item => item.lang.toLowerCase().startsWith(prefix));
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = voice?.lang ?? (hasArabic ? "ar-EG" : "en-US");
    if (voice) utterance.voice = voice;
    utterance.rate = hasArabic ? 0.91 : 0.94;
    utterance.onend = () => resolve();
    utterance.onerror = event => reject(new Error(event.error === "canceled" ? "" : "تعذر إكمال قراءة النتيجة."));
    synth.speak(utterance);
  });
  return parts.reduce((chain, part) => chain.then(() => readPart(part)), Promise.resolve());
}

export default function MedicationChecker() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workerRef = useRef<Awaited<ReturnType<typeof createWorker>> | null>(null);
  const workerPromiseRef = useRef<Promise<Awaited<ReturnType<typeof createWorker>>> | null>(null);
  const speechRunRef = useRef(0);
  const guidedRunRef = useRef(0);
  const [cameraOn, setCameraOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [speaking, setSpeaking] = useState(false);
  const [speechPending, setSpeechPending] = useState(false);
  const [speechReady, setSpeechReady] = useState(false);
  const [speechFailed, setSpeechFailed] = useState(false);
  const [speechTicket, setSpeechTicket] = useState("");
  const [speechPollTicket, setSpeechPollTicket] = useState("");
  const [speechAudioUrl, setSpeechAudioUrl] = useState("");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [guidedStage, setGuidedStage] = useState<GuidedStage>("idle");
  const [countdown, setCountdown] = useState(0);
  const [guidedBusy, setGuidedBusy] = useState(false);
  const [result, setResult] = useState<DrugResult | null>(null);
  const [detectedText, setDetectedText] = useState("");
  const check = trpc.assistant.drugCheck.useMutation();
  const startSpeech = trpc.assistant.speechStart.useMutation();
  const pollSpeech = trpc.assistant.speechPoll.useMutation();
  const retrySpeechTicket = trpc.assistant.speechRetryTicket.useMutation();

  useEffect(() => () => {
    guidedRunRef.current += 1;
    streamRef.current?.getTracks().forEach(track => track.stop());
    void workerRef.current?.terminate();
    workerPromiseRef.current = null;
    speechRunRef.current += 1;
    audioRef.current?.pause();
    window.speechSynthesis?.cancel();
    if (speechAudioUrl) URL.revokeObjectURL(speechAudioUrl);
  }, []);
  useEffect(() => () => { if (speechAudioUrl) URL.revokeObjectURL(speechAudioUrl); }, [speechAudioUrl]);

  useEffect(() => {
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!cameraOn || !video || !stream) return;
    video.srcObject = stream;
    void video.play().catch(() => setError("الكاميرا اتصلت لكن المتصفح لم يبدأ عرض الصورة. أعد تحميل الصفحة وتأكد من إذن الكاميرا."));
    return () => { video.pause(); video.srcObject = null; };
  }, [cameraOn]);

  const prepareOcr = () => {
    if (workerRef.current) return Promise.resolve(workerRef.current);
    if (!workerPromiseRef.current) {
      workerPromiseRef.current = createWorker("ara+eng", OEM.LSTM_ONLY, {
        logger: message => { if (message.status === "recognizing text") setProgress(Math.round(message.progress * 100)); },
      }).then(worker => {
        workerRef.current = worker;
        return worker;
      }).catch(error => {
        workerPromiseRef.current = null;
        throw error;
      });
    }
    return workerPromiseRef.current;
  };

  const startCamera = async () => {
    setError("");
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("المتصفح لا يدعم الكاميرا. افتح الموقع على Raspberry Pi باستخدام Chromium وحدّث الصفحة.");
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      } catch {
        // Keep rear-camera preference, but allow CSI/browser stacks that do not expose facingMode.
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      streamRef.current?.getTracks().forEach(track => track.stop());
      streamRef.current = stream;
      setCameraOn(true);
      // Download OCR models while the user positions the package.
      void prepareOcr();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تشغيل الكاميرا. تأكد من توصيل كاميرا CSI ومنح المتصفح الإذن.");
      return false;
    }
  };

  const stopCamera = () => {
    guidedRunRef.current += 1;
    window.speechSynthesis?.cancel();
    setGuidedBusy(false); setCountdown(0); setGuidedStage("idle");
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    setCameraOn(false);
  };

  const captureFrame = () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) throw new Error("شغّل الكاميرا وانتظر حتى تظهر صورة واضحة للعبوة.");
    // Crop the reticle area instead of sending the whole background to OCR.
    const cropX = Math.round(video.videoWidth * 0.08);
    const cropY = Math.round(video.videoHeight * 0.27);
    const cropWidth = Math.round(video.videoWidth * 0.84);
    const cropHeight = Math.round(video.videoHeight * 0.46);
    const scale = Math.min(1.8, 1400 / cropWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(cropWidth * scale); canvas.height = Math.round(cropHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("تعذر التقاط الصورة من الكاميرا.");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    // Capture the unmirrored source; only the live preview is mirrored for the user.
    context.drawImage(video, cropX, cropY, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < pixels.data.length; index += 4) {
      const gray = pixels.data[index] * 0.299 + pixels.data[index + 1] * 0.587 + pixels.data[index + 2] * 0.114;
      const contrasted = Math.max(0, Math.min(255, (gray - 128) * 1.55 + 128));
      pixels.data[index] = contrasted;
      pixels.data[index + 1] = contrasted;
      pixels.data[index + 2] = contrasted;
    }
    context.putImageData(pixels, 0, 0);
    return canvas;
  };

  const scan = async (which: 1 | 2, frame?: HTMLCanvasElement) => {
    setBusy(true); setError(""); setProgress(0); setStatus("جاري تجهيز قارئ العربية والإنجليزية محليًا…");
    try {
      const worker = await prepareOcr();
      const canvas = frame ?? captureFrame();
      setStatus("أقرأ الكتابة على العبوة محليًا — الصورة لا تُرسل إلى الإنترنت…");
      const { data } = await worker.recognize(canvas);
      const text = data.text.trim();
      if (!text) throw new Error("لم أتمكن من قراءة النص. قرّب اسم الدواء، حسّن الإضاءة، ثم جرّب مرة أخرى.");
      if (typeof data.confidence === "number" && data.confidence < 40) throw new Error("القراءة غير واضحة بما يكفي. قرّب اسم الدواء ووجّه الكاميرا مباشرة إلى الكتابة ثم التقط الصورة مرة أخرى.");
      const cleanText = text.replace(/\s+/g, " ").slice(0, 120);
      setDetectedText(cleanText);
      if (which === 1) setFirst(cleanText); else setSecond(cleanText);
      setStatus("تمت القراءة مبدئيًا. راجع الاسم حرفًا حرفًا؛ لو ظهر كلام غير مفهوم امسحه واكتب الاسم الإنجليزي من العبوة.");
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تحليل الصورة."); setStatus(""); return false;
    } finally { setBusy(false); }
  };

  const runGuidedScan = async () => {
    const run = ++guidedRunRef.current;
    setError(""); setFirst(""); setSecond(""); setResult(null); setGuidedBusy(true);
    try {
      if (!cameraOn && !await startCamera()) return;
      // Wait for React to mount the video and for the camera to deliver its first frame.
      for (let attempt = 0; attempt < 30 && (!videoRef.current || videoRef.current.readyState < 2); attempt += 1) await pause(100);
      if (guidedRunRef.current !== run) return;
      for (const which of [1, 2] as const) {
        setGuidedStage(which === 1 ? "first" : "second");
        await sayArabic(which === 1
          ? "هنبدأ تصوير الدواء الأول. حط واجهة العلبة قدام الكاميرا وخلي الاسم واضح. هلتقط الصورة بعد ما أقول لك دلوقتي."
          : "تمام، ننتقل للدواء الثاني. بدّل العلبة وخلي الاسم واضح قدام الكاميرا. هلتقط الصورة بعد ما أقول لك دلوقتي.");
        if (guidedRunRef.current !== run) return;
        await sayArabic("دلوقتي، تم التقاط الصورة. انتظر خمس ثواني لقراءة النص.");
        const frame = captureFrame();
        for (let seconds = 5; seconds > 0; seconds -= 1) {
          if (guidedRunRef.current !== run) return;
          setCountdown(seconds);
          setStatus(`الصورة محفوظة داخل الجهاز — بدء القراءة بعد ${seconds} ثوانٍ…`);
          await pause(1000);
        }
        setCountdown(0);
        if (guidedRunRef.current !== run) return;
        const ok = await scan(which, frame);
        if (!ok || guidedRunRef.current !== run) return;
      }
      setGuidedStage("review");
      setStatus("اكتملت الصورتان. راجع الاسمين وعدّلهما، ثم اضغط متابعة البحث.");
      try { await sayArabic("اكتملت قراءة الصورتين. راجع الاسمين الظاهرين على الشاشة، وصحح أي خطأ. بعد ذلك اضغط متابعة البحث."); }
      catch (cause) { if (cause instanceof Error && cause.message) setError(cause.message); }
    } catch (cause) {
      if (guidedRunRef.current === run && cause instanceof Error && cause.message) setError(cause.message);
      if (guidedRunRef.current === run) setGuidedStage("idle");
    } finally {
      if (guidedRunRef.current === run) { setGuidedBusy(false); setCountdown(0); }
    }
  };

  const compare = async () => {
    if (!first.trim() || !second.trim()) { setError("أدخل/امسح اسمَي الدواءين أولًا."); return; }
    const wasGuided = guidedStage === "review";
    speechRunRef.current += 1;
    audioRef.current?.pause();
    if (speechAudioUrl) URL.revokeObjectURL(speechAudioUrl);
    setSpeechAudioUrl(""); setSpeechPending(false); setSpeaking(false);
    setError(""); setResult(null); setSpeechTicket(""); setSpeechPollTicket(""); setSpeechReady(false); setSpeechFailed(false); setStatus("أبحث في نشرات الأدوية الرسمية…");
    try {
      const response = await check.mutateAsync({ first: first.trim(), second: second.trim() });
      setResult(response); setSpeechTicket(response.speechTicket ?? "");
      setStatus("اكتمل البحث. اقرأ النتيجة والمصادر بعناية.");
      if (wasGuided) {
        try { await sayArabic(response.summary); }
        catch (cause) { if (cause instanceof Error && cause.message) setError(`${cause.message} يمكنك تشغيل الملخص العربي من الزر الموجود أسفل النتيجة.`); }
      }
      setGuidedStage("idle");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إجراء البحث. حاول لاحقًا."); setStatus("");
    }
  };

  const stopSpeech = () => {
    speechRunRef.current += 1; audioRef.current?.pause();
    if (audioRef.current) audioRef.current.currentTime = 0;
    setSpeaking(false); setSpeechPending(false);
  };

  const readSummary = async () => {
    if (speaking || speechPending) { stopSpeech(); return; }
    setError("");
    if (result) {
      setSpeaking(true);
      try {
        await sayFullDrugResult(result);
        setStatus("اكتملت قراءة النتيجة كاملة بالعربية والإنجليزية.");
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : "تعذر تشغيل صوت النتيجة. اقرأ الملخص المكتوب الظاهر على الشاشة.");
      } finally {
        setSpeaking(false);
      }
      return;
    }
    if (speechReady && speechAudioUrl) {
      try {
        const audio = new Audio(speechAudioUrl); audioRef.current = audio;
        audio.onplay = () => setSpeaking(true); audio.onended = () => setSpeaking(false);
        audio.onerror = () => { setSpeaking(false); setError("تعذر تشغيل الصوت على هذا المتصفح. اضغط تشغيل مرة أخرى، أو اقرأ الملخص المكتوب."); };
        await audio.play();
      } catch { setSpeaking(false); setError("المتصفح منع تشغيل الصوت. اضغط زر التشغيل مرة أخرى؛ الملخص المكتوب ما زال متاحًا."); }
      return;
    }
    if (!result || !speechTicket) {
      try {
        await sayArabic("لا توجد نتيجة صوتية متاحة الآن.");
        setStatus("تتم قراءة الملخص بصوت الجهاز.");
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : "تعذر تشغيل الصوت. اقرأ الملخص المكتوب الظاهر على الشاشة.");
      }
      return;
    }
    const run = ++speechRunRef.current; setSpeechPending(true);
    try {
      let pollTicket = speechPollTicket; let createTicket = speechTicket;
      if (speechFailed) {
        const retried = await retrySpeechTicket.mutateAsync({ ticket: speechTicket });
        if (speechRunRef.current !== run) return;
        createTicket = retried.ticket; setSpeechTicket(createTicket); setSpeechPollTicket(""); setSpeechFailed(false); pollTicket = "";
      }
      if (!pollTicket) {
        const started = await startSpeech.mutateAsync({ ticket: createTicket });
        if (speechRunRef.current !== run) return;
        pollTicket = started.pollTicket; setSpeechPollTicket(pollTicket);
      }
      let delay = 700; const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && speechRunRef.current === run) {
        const response = await pollSpeech.mutateAsync({ ticket: pollTicket });
        if (speechRunRef.current !== run) return;
        if (response.status === "succeeded") {
          const binary = atob(response.audioBase64);
          const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], { type: response.contentType || "audio/wav" }));
          setSpeechAudioUrl(url); setSpeechReady(true); setSpeechPending(false); setStatus("بدأت قراءة ملخص النتيجة بالعربية.");
          const audio = new Audio(url);
          audioRef.current = audio;
          audio.onplay = () => setSpeaking(true);
          audio.onended = () => setSpeaking(false);
          audio.onerror = () => { setSpeaking(false); setError("تعذر تشغيل الصوت على هذا المتصفح. الملخص المكتوب ما زال متاحًا."); };
          try { await audio.play(); } catch { setError("تم تجهيز الصوت، لكن المتصفح يحتاج ضغطة على زر الصوت لبدء القراءة."); }
          return;
        }
        if (response.status === "failed") { setSpeechFailed(true); setSpeechPollTicket(""); throw new Error("تعذر إنشاء الصوت هذه المرة. اضغط لإعادة المحاولة؛ سيبقى الملخص مكتوبًا."); }
        if (response.status === "unknown") throw new Error("لم تؤكد خدمة النطق حالة المهمة. أوقفنا المحاولة التلقائية؛ اضغط لاحقًا لمتابعة المهمة نفسها.");
        await new Promise(resolve => window.setTimeout(resolve, delay)); delay = Math.min(Math.round(delay * 1.45), 2500);
      }
      if (speechRunRef.current === run) setError("ما زال تجهيز الصوت يستغرق وقتًا. اضغط مرة أخرى لمتابعة المهمة نفسها دون إنشاء مهمة جديدة.");
    } catch (cause) {
      if (speechRunRef.current === run) {
        try {
          await sayArabic(result.summary);
          setStatus("الخدمة السحابية غير متاحة، فتم تشغيل الصوت من الجهاز.");
        } catch {
          setError(cause instanceof Error ? `${cause.message} يمكنك قراءة الملخص المكتوب.` : "تعذر تجهيز الصوت. الملخص المكتوب ما زال متاحًا.");
        }
      }
    } finally { if (speechRunRef.current === run) setSpeechPending(false); }
  };

  const stepLabel = guidedStage === "first" ? "وجّه العبوة الأولى أمام الكاميرا" : guidedStage === "second" ? "بدّل إلى العبوة الثانية" : guidedStage === "review" ? "راجع الاسمين قبل البحث" : "المعاينة مرآة؛ النص يُقرأ من الصورة الأصلية";
  return <section className="medicine-checker" aria-label="قراءة عبوات الأدوية ومراجعة النشرات">
    <div className="medicine-head"><div><span className="section-kicker">فحص العبوات</span><h2>اقرأ الاسم… ثم راجع التداخلات</h2><p>الصورة تُعالج داخل المتصفح ولا تُرفع. عند البحث، يُرسل نص الأسماء ومقتطفات النشرات المطلوبة إلى الخدمات عبر الإنترنت.</p></div><span className="local-badge"><span /> قراءة محلية</span></div>
    <div className="scanner-layout">
      <div className={`camera-panel ${guidedBusy ? "is-guided" : ""}`}>
        {cameraOn ? <video className="scanner-video" ref={videoRef} autoPlay playsInline muted /> : <div className="camera-placeholder"><Camera size={30}/><span>الكاميرا متوقفة</span><small>تفضيل الكاميرا الخلفية — يتطلب الإذن بعد الضغط</small></div>}
        {cameraOn && <div className="lens-reticle" aria-hidden="true"><span className="reticle-corner top-start"/><span className="reticle-corner top-end"/><span className="reticle-corner bottom-start"/><span className="reticle-corner bottom-end"/><span className="reticle-line"/></div>}
        {cameraOn && !guidedBusy && <div className="lens-hint">ضع اسم الدواء داخل الإطار</div>}
        {detectedText && <div className="detected-preview" aria-live="polite"><span>النص المكتشف</span><strong>{detectedText}</strong></div>}
        <div className="camera-actions">{cameraOn ? <button className="camera-action secondary" onClick={stopCamera}><CameraOff size={16}/> إيقاف الكاميرا</button> : <button className="camera-action" onClick={() => void startCamera()}><Camera size={16}/> تشغيل كاميرا الراسبيري</button>}</div>
        {guidedBusy && <div className="guided-overlay" aria-live="polite"><span className="guided-eye"><span/></span><strong>{countdown ? `انتظر ${countdown} ثوانٍ…` : stepLabel}</strong></div>}
        {busy && <div className="ocr-progress"><span style={{ width: `${progress}%` }} /></div>}
      </div>
      <div className="medicine-fields">
        <label><span>الدواء الأول — الاسم التجاري أو العلمي</span><textarea value={first} onChange={event => setFirst(event.target.value)} placeholder="امسح العلبة ثم احتفظ بالاسم الإنجليزي فقط" maxLength={120} /></label>
        <button className="scan-label" disabled={!cameraOn || busy || guidedBusy} onClick={() => void scan(1)}><ScanLine size={16}/> {busy ? "جارٍ القراءة…" : "التقط العلبة الأولى يدويًا"}</button>
        <label><span>الدواء الثاني — الاسم التجاري أو العلمي</span><textarea value={second} onChange={event => setSecond(event.target.value)} placeholder="امسح العلبة ثم احتفظ بالاسم الإنجليزي فقط" maxLength={120} /></label>
        <button className="scan-label" disabled={!cameraOn || busy || guidedBusy} onClick={() => void scan(2)}><ScanLine size={16}/> التقط العلبة الثانية يدويًا</button>
      </div>
    </div>
    <div className="guided-controls"><button className="guided-start" disabled={guidedBusy || busy || check.isPending} onClick={() => void runGuidedScan()}><ScanLine size={17}/>{guidedBusy ? countdown ? `انتظر ${countdown} ثوانٍ` : "المسح الإرشادي جارٍ…" : "ابدأ المسح الصوتي للعبوتين"}</button><span>بعد الضغط، اتبع الصوت وبدّل العبوة عند الطلب. كل صورة تنتظر خمس ثوانٍ قبل OCR.</span></div>
    <p className="medicine-status">{stepLabel}. التعرّف يدعم العربية والإنجليزية، لكن مطابقة نشرات FDA تتطلب اسمًا إنجليزيًا مطابقًا. راجع الاسمين وصححهما قبل البحث.</p>
    {status && <div className="medicine-status" aria-live="polite">{busy || check.isPending ? <LoaderCircle size={15} className="spin"/> : <Check size={15}/>} {status}</div>}
    {error && <div className="error-note" role="alert">{error}</div>}
    {guidedStage === "review" && <button className="compare-button guided-continue" disabled={check.isPending || busy || !first.trim() || !second.trim()} onClick={() => void compare()}><Check size={17}/> {check.isPending ? "جاري البحث…" : "راجعت الاسمين — تابع البحث"}</button>}
    <button className="compare-button" disabled={check.isPending || busy || guidedBusy} onClick={() => void compare()}><Search size={17}/> {check.isPending ? "جاري البحث…" : "ابحث في نشرات الدواء الرسمية"}</button>
    {result && <div className="medicine-result"><h3>ملخص معلومات النشرات</h3><p className="result-summary">{result.summary}</p><button className="play-reply" onClick={() => void readSummary()}>{speaking ? <VolumeX size={15}/> : <Volume2 size={15}/>} {speaking ? "إيقاف قراءة النتيجة" : "استمع للنتيجة كاملة"}</button><p className="speech-credit-note">سيقرأ الجهاز الملخص وأسماء الأدوية والمواد الفعالة والتداخلات والملاحظة النهائية، ويختار العربية أو الإنجليزية تلقائيًا لكل جزء.</p>
      <div className="label-results">{result.sources.map((source, i) => <article className="label-card" key={`${source.name}-${i}`}><h4>{source.name}</h4><p><b>المادة الفعالة في النشرة:</b> {source.activeIngredient || "غير محددة بوضوح في النتيجة"}</p><p><b>قسم التداخلات:</b> {source.interactionText || "لا يوجد نص لقسم التداخلات في النشرة التي عُثر عليها."}</p><a href={source.url} target="_blank" rel="noreferrer">فتح مصدر FDA ↗</a></article>)}</div>
      <p className="result-limit">{result.note}</p></div>}
    <p className="medicine-disclaimer">تنبيه مهم: قراءة OCR قد تخطئ، وقاعدة FDA الأمريكية قد لا تحتوي الأدوية المحلية أو كل التداخلات. عدم ظهور تداخل في النشرة لا يعني أن الجمع آمن. أكّد المادة الفعالة والتركيز مع صيدلي، ولا تغيّر جرعتك بناءً على الموقع.</p>
  </section>;
}
