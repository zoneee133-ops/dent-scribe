// ДентСкрайб: запись приёма -> черновик протокола, зубная формула, план и сообщение пациенту.
// ИИ только оформляет сказанное врачом. Диагноз и решения ставит врач.

const TEETH_TOP = [18, 17, 16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26, 27, 28];
const TEETH_BOTTOM = [48, 47, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36, 37, 38];
const STATUS = {
  healthy: { label: "Здоров", code: "" },
  caries: { label: "Кариес", code: "C" },
  pulpitis: { label: "Пульпит", code: "P" },
  periodontitis: { label: "Периодонтит", code: "Pt" },
  filling: { label: "Пломба", code: "П" },
  crown: { label: "Коронка", code: "К" },
  root: { label: "Корень", code: "R" },
  missing: { label: "Отсутствует", code: "О" },
  implant: { label: "Имплант", code: "И" }
};
const DEFAULT_MODELS = "gemini-3.8-flash,gemini-3.5-flash-lite";
const SAMPLE_RATE = 16000;

const SYSTEM_PROMPT = `Ты помощник стоматолога. Ты получаешь запись или расшифровку приёма и заполняешь черновик протокола осмотра.
Правила:
- Записывай только то, что сказано на приёме. Ничего не придумывай и не додумывай.
- Диагноз записывай только если его назвал врач. Код МКБ-10 ставь только к диагнозу, который назвал врач. Свои диагнозы и советы не предлагай.
- Номера зубов по FDI (11-48). Числа словами переводи в номера ("сорок шестой" = 46).
- В teeth укажи каждый зуб, о котором сказал врач. Статус выбери из списка.
- В missing перечисли пункты обязательной части протокола, которые не прозвучали: жалобы, анамнез, аллергоанамнез, объективный осмотр, прикус и слизистая, диагноз, проведённое лечение, план, рекомендации, информированное согласие.
- patient_message: тёплое понятное сообщение пациенту без терминов. Перескажи только то, что сказал врач: что сделали, план по шагам с ценами (если звучали), рекомендации. В конце предложи записаться на следующий визит.
- transcript: расшифровка с метками "Врач:" и "Пациент:". Если на входе уже текст, верни его как есть.`;

const SCHEMA = {
  type: "object",
  properties: {
    transcript: { type: "string" },
    complaints: { type: "string" },
    anamnesis: { type: "string" },
    allergies: { type: "string" },
    objective: { type: "string" },
    teeth: {
      type: "array",
      items: {
        type: "object",
        properties: {
          tooth: { type: "integer" },
          status: { type: "string", enum: Object.keys(STATUS) },
          note: { type: "string" }
        },
        required: ["tooth", "status"]
      }
    },
    diagnoses: {
      type: "array",
      items: {
        type: "object",
        properties: { tooth: { type: "string" }, text: { type: "string" }, icd10: { type: "string" } },
        required: ["text"]
      }
    },
    done: { type: "array", items: { type: "string" } },
    plan: {
      type: "array",
      items: {
        type: "object",
        properties: { teeth: { type: "string" }, action: { type: "string" }, cost: { type: "string" } },
        required: ["action"]
      }
    },
    recommendations: { type: "array", items: { type: "string" } },
    missing: { type: "array", items: { type: "string" } },
    patient_message: { type: "string" }
  },
  required: ["transcript", "complaints", "objective", "teeth", "diagnoses", "done", "plan", "recommendations", "missing", "patient_message"]
};

const $ = (id) => document.getElementById(id);
let audio = null; // { base64, mime } последней записи или файла
let recorder = null;
let lastResult = null;

// ---------- хранение настроек (только в этом браузере) ----------
function load(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, value); } catch { /* приватный режим: просто не запоминаем */ }
}

// ---------- запись в WAV ----------
// ponytail: ScriptProcessorNode устарел, но работает везде без отдельного файла. AudioWorklet, если понадобится длинная запись.
async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(proc);
  proc.connect(ctx.destination);
  const startedAt = Date.now();
  return {
    startedAt,
    stop: async () => {
      proc.disconnect();
      source.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close();
      return encodeWav(chunks, SAMPLE_RATE);
    }
  };
}

function encodeWav(chunks, rate) {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new ArrayBuffer(44 + length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, length * 2, true);
  let offset = 44;
  chunks.forEach((c) => c.forEach((s) => {
    const x = Math.max(-1, Math.min(1, s));
    v.setInt16(offset, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    offset += 2;
  }));
  return new Blob([buf], { type: "audio/wav" });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(new Error("Не удалось прочитать аудио"));
    r.readAsDataURL(blob);
  });
}

// ---------- Gemini ----------
async function callGemini({ key, models, text, audioPart }) {
  const parts = audioPart
    ? [{ inline_data: { mime_type: audioPart.mime, data: audioPart.base64 } }, { text: "Запись приёма стоматолога. Заполни протокол." }]
    : [{ text: "Расшифровка приёма стоматолога:\n\n" + text }];
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts }],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA, temperature: 0.2 }
  };
  const errors = [];
  for (const model of models) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        errors.push(`${model}: ${res.status} ${(await res.text()).slice(0, 160)}`);
        continue;
      }
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      return JSON.parse(raw);
    } catch (e) {
      errors.push(`${model}: ${e.message}`);
    }
  }
  throw new Error("Модели не ответили. " + errors.join(" | "));
}

// ---------- отрисовка ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const filled = (s) => Boolean(s && String(s).trim());
const orDash = (s) => (filled(s) ? s : "не указано");

function setField(id, value) {
  const el = $(id);
  el.textContent = filled(value) ? value : "Не прозвучало";
  el.classList.toggle("empty", !filled(value));
}

function renderChart(teeth) {
  const byTooth = new Map((teeth || []).map((t) => [Number(t.tooth), t]));
  const cell = (n) => {
    const t = byTooth.get(n);
    const st = t ? STATUS[t.status] : null;
    const title = t ? `${n}: ${st?.label || t.status}${t.note ? ". " + t.note : ""}` : `${n}: не описан`;
    return `<div class="tooth ${t ? "st-" + t.status : ""}" title="${esc(title)}"><b>${esc(st?.code || "")}</b>${n}</div>`;
  };
  const half = (row) => row.slice(0, 8).map(cell).join("") + '<div class="midline"></div>' + row.slice(8).map(cell).join("");
  $("chart").innerHTML = half(TEETH_TOP) + '<div class="row-gap"></div>' + half(TEETH_BOTTOM);
  $("legend").innerHTML = Object.entries(STATUS)
    .filter(([k]) => k !== "healthy")
    .map(([k, s]) => `<span><i class="st-${k}"></i>${esc(s.code)} ${esc(s.label)}</span>`)
    .join("");
}

const listHtml = (items) => (items?.length ? items.map((x) => `<li>${esc(x)}</li>`).join("") : '<li class="empty">Не прозвучало</li>');

function render(r) {
  lastResult = r;
  $("emptyState").hidden = true;
  $("output").hidden = false;
  $("patientCard").hidden = !filled(r.patient_message);
  setField("f-complaints", r.complaints);
  setField("f-anamnesis", r.anamnesis);
  setField("f-allergies", r.allergies);
  setField("f-objective", r.objective);
  renderChart(r.teeth);
  $("f-diagnoses").innerHTML = r.diagnoses?.length
    ? r.diagnoses.map((d) => `<li><span class="code">${esc(d.icd10 || "")}</span><span class="tooth-ref">${esc(d.tooth || "")}</span><span>${esc(d.text)}</span></li>`).join("")
    : '<li class="empty">Врач не назвал диагноз</li>';
  $("f-done").innerHTML = listHtml(r.done);
  $("f-plan").innerHTML = r.plan?.length
    ? r.plan.map((p) => `<tr><td>${esc(p.teeth || "")}</td><td>${esc(p.action)}</td><td class="num">${esc(p.cost || "")}</td></tr>`).join("")
    : '<tr><td colspan="3" class="empty">Не прозвучало</td></tr>';
  $("f-recs").innerHTML = listHtml(r.recommendations);
  $("f-message").textContent = r.patient_message || "";
  const missing = $("missing");
  missing.hidden = !r.missing?.length;
  missing.innerHTML = r.missing?.length ? `<b>Не прозвучало на приёме</b><ul>${r.missing.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "";
  if (r.transcript && !$("transcript").value.trim()) $("transcript").value = r.transcript;
  $("output").scrollIntoView({ behavior: "smooth", block: "start" });
}

function protocolText(r) {
  const lines = [
    "ПРОТОКОЛ ОСМОТРА (черновик)",
    "Жалобы: " + orDash(r.complaints),
    "Анамнез: " + orDash(r.anamnesis),
    "Аллергоанамнез: " + orDash(r.allergies),
    "Объективно: " + orDash(r.objective),
    "Зубная формула: " + ((r.teeth || []).map((t) => `${t.tooth} ${STATUS[t.status]?.code || t.status}`).join(", ") || "—"),
    "Диагноз: " + ((r.diagnoses || []).map((d) => `${d.tooth ? d.tooth + " " : ""}${d.text}${d.icd10 ? " (" + d.icd10 + ")" : ""}`).join("; ") || "—"),
    "Проведено: " + ((r.done || []).join("; ") || "—"),
    "План: " + ((r.plan || []).map((p) => `${p.teeth ? p.teeth + ": " : ""}${p.action}${p.cost ? " (" + p.cost + ")" : ""}`).join("; ") || "—"),
    "Рекомендации: " + ((r.recommendations || []).join("; ") || "—")
  ];
  return lines.join("\n");
}

async function copy(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = "Скопировано";
    setTimeout(() => { btn.textContent = old; }, 1500);
  } catch {
    window.prompt("Скопируйте вручную:", text);
  }
}

function setStatus(msg, isError = false) {
  $("status").textContent = msg;
  $("status").classList.toggle("error", isError);
}

// ---------- действия ----------
async function onRun() {
  const text = $("transcript").value.trim();
  const key = $("apiKey").value.trim();
  if (!audio && !text) return setStatus("Запишите приём, загрузите аудио или вставьте текст.", true);
  if (!key) {
    if (!audio && text === DEMO_TRANSCRIPT.trim()) {
      render(DEMO_RESULT);
      return setStatus("Показан готовый пример (без ключа API).");
    }
    return setStatus("Вставьте ключ Gemini в «Настройках».", true);
  }
  const models = $("models").value.split(",").map((m) => m.trim()).filter(Boolean);
  $("runBtn").disabled = true;
  const started = Date.now();
  setStatus(audio ? "Распознаю речь и заполняю протокол…" : "Заполняю протокол…");
  try {
    const result = await callGemini({ key, models, text, audioPart: audio });
    render(result);
    setStatus(`Готово за ${((Date.now() - started) / 1000).toFixed(1)} с. Проверьте черновик.`);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    $("runBtn").disabled = false;
  }
}

async function onRecord() {
  const btn = $("recBtn");
  if (recorder) {
    const r = recorder;
    recorder = null;
    btn.classList.remove("on");
    btn.querySelector(".rec-label").textContent = "Начать запись";
    const blob = await r.stop();
    audio = { base64: await blobToBase64(blob), mime: "audio/wav" };
    $("audioInfo").textContent = `Запись ${Math.round((Date.now() - r.startedAt) / 1000)} с готова. Нажмите «Заполнить протокол».`;
    $("transcript").value = "";
    return;
  }
  try {
    recorder = await startRecording();
    btn.classList.add("on");
    btn.querySelector(".rec-label").textContent = "Остановить";
    const tick = () => {
      if (!recorder) return ($("recTime").textContent = "");
      const s = Math.floor((Date.now() - recorder.startedAt) / 1000);
      $("recTime").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      setTimeout(tick, 500);
    };
    tick();
  } catch (e) {
    recorder = null;
    setStatus("Нет доступа к микрофону: " + e.message, true);
  }
}

async function onFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 18 * 1024 * 1024) return setStatus("Файл больше 18 МБ. Возьмите запись короче.", true);
  audio = { base64: await blobToBase64(file), mime: file.type || "audio/mpeg" };
  $("audioInfo").textContent = `Файл «${file.name}» загружен.`;
  $("transcript").value = "";
}

function init() {
  $("apiKey").value = load("ds_key", "");
  $("models").value = load("ds_models", DEFAULT_MODELS);
  $("apiKey").addEventListener("change", (e) => save("ds_key", e.target.value.trim()));
  $("models").addEventListener("change", (e) => save("ds_models", e.target.value.trim()));
  $("recBtn").addEventListener("click", onRecord);
  $("fileInput").addEventListener("change", onFile);
  $("runBtn").addEventListener("click", onRun);
  $("sampleBtn").addEventListener("click", () => {
    audio = null;
    $("audioInfo").textContent = "";
    $("transcript").value = DEMO_TRANSCRIPT;
    setStatus("Пример загружен. Нажмите «Заполнить протокол».");
  });
  $("transcript").addEventListener("input", () => {
    if (audio) { audio = null; $("audioInfo").textContent = ""; }
  });
  $("copyBtn").addEventListener("click", (e) => lastResult && copy(protocolText(lastResult), e.target));
  $("copyMsgBtn").addEventListener("click", (e) => lastResult && copy(lastResult.patient_message || "", e.target));
}

init();
