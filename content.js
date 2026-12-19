(() => {
  // Prevent duplicate initialization if dynamically injected into an already-loaded page
  if (window.__READ_ALOUD_EXT_LOADED__) return;
  window.__READ_ALOUD_EXT_LOADED__ = true;

  const IS_TOP_FRAME = window === window.top;

  // =========================================================
  // 1. STATE & SETTINGS
  // =========================================================
  let settings = {
    rate: 1.0,
    pitch: 1.0,
    voiceURI: "auto"
  };

  let availableVoices = [];
  let chunks = [];
  let currentChunkIndex = 0;
  let playbackState = "idle"; // "idle" | "playing" | "paused"
  let detectedLang = "en";
  let currentSessionId = 0; // Prevents stale onend/onerror events from old speech
  let pauseTimer = null;

  // Load saved settings from chrome.storage.sync
  chrome.storage.sync.get(["rate", "pitch", "voiceURI"], (stored) => {
    if (typeof stored.rate === "number") settings.rate = stored.rate;
    if (typeof stored.pitch === "number") settings.pitch = stored.pitch;
    if (typeof stored.voiceURI === "string") settings.voiceURI = stored.voiceURI;
  });

  // Live-update settings when changed in the popup
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (changes.rate) settings.rate = changes.rate.newValue;
    if (changes.pitch) settings.pitch = changes.pitch.newValue;
    if (changes.voiceURI) settings.voiceURI = changes.voiceURI.newValue;
  });

  // Handle late-loading system voices (Chrome/Brave quirk)
  function loadVoices() {
    availableVoices = window.speechSynthesis.getVoices() || [];
  }
  if (IS_TOP_FRAME && "speechSynthesis" in window) {
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
  }

  // =========================================================
  // 2. SELECTION HELPERS (Works on normal text, inputs, textareas, SPAs)
  // =========================================================
  function isTextInput(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      return /^(text|search|url|tel|email)$/i.test(el.type);
    }
    return false;
  }

  function getSelectedText() {
    const activeEl = document.activeElement;
    if (isTextInput(activeEl)) {
      const start = activeEl.selectionStart;
      const end = activeEl.selectionEnd;
      if (typeof start === "number" && typeof end === "number" && end > start) {
        return activeEl.value.substring(start, end).trim();
      }
    }
    const sel = window.getSelection();
    return sel ? sel.toString().trim() : "";
  }

  // =========================================================
  // 3. FLOATING "🔊 Listen" BUTTON
  // =========================================================
  let floatingBtn = null;
  let lastMousePos = { x: 0, y: 0 };
  let selectionDebounce = null;

  function createFloatingButton() {
    if (floatingBtn) return floatingBtn;
    const btn = document.createElement("button");
    btn.id = "read-aloud-floating-btn";
    btn.type = "button";
    btn.textContent = "🔊 Listen";
    btn.setAttribute("aria-label", "Read selected text aloud");

    // Prevent clicking the button from clearing the user's text selection
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = getSelectedText();
      hideFloatingButton();

      if (!text) {
        showToast("Please select some text first.");
        return;
      }

      if (IS_TOP_FRAME) {
        speakText(text);
      } else {
        // Send iframe text to background -> top frame so speech stays centralized
        chrome.runtime.sendMessage({
          type: "REQUEST_SPEAK_FROM_FRAME",
          text
        });
      }
    });

    document.documentElement.appendChild(btn);
    floatingBtn = btn;
    return btn;
  }

  function hideFloatingButton() {
    if (floatingBtn) {
      floatingBtn.style.display = "none";
    }
  }

  function showFloatingButtonAt(x, y) {
    const btn = createFloatingButton();
    btn.style.display = "inline-flex";

    // Measure and clamp inside viewport so it never clips off-screen
    const rect = btn.getBoundingClientRect();
    const margin = 10;
    const left = Math.min(
      Math.max(margin, x),
      window.innerWidth - rect.width - margin
    );
    const top = Math.min(
      Math.max(margin, y),
      window.innerHeight - rect.height - margin
    );

    btn.style.left = `${left}px`;
    btn.style.top = `${top}px`;
  }

  function handleSelectionCheck() {
    const text = getSelectedText();
    if (!text) {
      hideFloatingButton();
      return;
    }

    const activeEl = document.activeElement;
    if (isTextInput(activeEl)) {
      // Inputs/textareas don't expose selection range rects, so use mouse position
      showFloatingButtonAt(lastMousePos.x + 8, lastMousePos.y - 42);
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      hideFloatingButton();
      return;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    if (rect.width === 0 && rect.height === 0) {
      showFloatingButtonAt(lastMousePos.x + 8, lastMousePos.y - 42);
    } else {
      // Position slightly above the selection; flip below if near top edge
      const preferredTop = rect.top > 48 ? rect.top - 40 : rect.bottom + 8;
      showFloatingButtonAt(rect.left, preferredTop);
    }
  }

  document.addEventListener("mouseup", (e) => {
    if (floatingBtn && floatingBtn.contains(e.target)) return;
    lastMousePos = { x: e.clientX, y: e.clientY };
    clearTimeout(selectionDebounce);
    selectionDebounce = setTimeout(handleSelectionCheck, 80);
  });

  document.addEventListener("keyup", (e) => {
    if (e.key === "Escape") {
      hideFloatingButton();
      return;
    }
    if (e.shiftKey || e.key.startsWith("Arrow") || (e.ctrlKey && e.key === "a")) {
      clearTimeout(selectionDebounce);
      selectionDebounce = setTimeout(handleSelectionCheck, 120);
    }
  });

  document.addEventListener("mousedown", (e) => {
    if (floatingBtn && !floatingBtn.contains(e.target)) {
      hideFloatingButton();
    }
  });

  window.addEventListener("scroll", hideFloatingButton, { passive: true });

  // =========================================================
  // 4. TOAST NOTIFICATION
  // =========================================================
  let toastTimeout = null;

  function showToast(message) {
    let toast = document.getElementById("read-aloud-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "read-aloud-toast";
      document.documentElement.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("read-aloud-toast-visible");

    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      toast.classList.remove("read-aloud-toast-visible");
    }, 2800);
  }

  // =========================================================
  // 5. TEXT CLEANING, LANGUAGE DETECTION & CHUNKING
  // =========================================================
  function cleanText(rawText) {
    return rawText
      // Remove fenced code block markers
      .replace(/```[\s\S]*?```/g, (match) => match.replace(/```[a-zA-Z0-9_-]*\n?/g, " ").replace(/```/g, " "))
      // Remove URLs
      .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
      // Convert markdown links [label](url) -> label
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      // Remove markdown symbols (*, _, ~, #, `, >)
      .replace(/[*_~`#>]+/g, " ")
      // Remove emojis & pictographs
      .replace(/\p{Extended_Pictographic}/gu, "")
      // Normalize line breaks into sentence pauses
      .replace(/\r?\n+/g, ". ")
      // Collapse repeated punctuation like "..." or "!!!"
      .replace(/([.!?।])\s*[.!?।]+/g, "$1 ")
      // Collapse extra spaces
      .replace(/\s+/g, " ")
      .trim();
  }

  const HINGLISH_WORDS = new Set([
    "hai", "hain", "kya", "nahi", "nhi", "mein", "aur", "karna", "kar", "karo",
    "bhai", "yaar", "acha", "accha", "theek", "thik", "kaise", "kyu", "kyunki",
    "lekin", "bahut", "bohot", "mera", "meri", "mere", "tum", "aap", "yeh",
    "woh", "hota", "hoti", "chahiye", "samajh", "baat", "bhi", "abhi", "phir",
    "fir", "wala", "wali", "wale", "sirf", "toh", "mat", "sab", "kuch", "dekho",
    "bolo", "suno", "chalo", "raha", "rahi", "rahe", "tha", "thi", "the", "ho"
  ]);

  function detectLanguage(text) {
    // 1. Check for Devanagari characters (Hindi)
    const devanagariMatches = text.match(/[\u0900-\u097F]/g);
    if (devanagariMatches && devanagariMatches.length >= 3) {
      return "hi-IN";
    }

    // 2. Check for Hinglish (Romanized Hindi words)
    const words = text.toLowerCase().match(/[a-z]+/g) || [];
    if (words.length > 0) {
      let hits = 0;
      for (const w of words) {
        if (HINGLISH_WORDS.has(w)) hits++;
      }
      if (hits >= 2 && hits / words.length >= 0.12) {
        return "hinglish";
      }
    }

    // 3. Default to English
    return "en";
  }

   function pickVoice(langType) {
    if (!availableVoices.length) loadVoices();
    if (!availableVoices.length) return null;

    // Respect manually chosen voice from popup
    if (settings.voiceURI && settings.voiceURI !== "auto") {
      const manual = availableVoices.find((v) => v.voiceURI === settings.voiceURI);
      if (manual) return manual;
    }

    // Rank voices so human-like voices always beat robotic defaults
    const scoreVoice = (v) => {
      const name = v.name.toLowerCase();
      if (name.includes("premium")) return 5;
      if (name.includes("natural") || name.includes("neural")) return 4;
      if (name.includes("enhanced")) return 3;
      if (name.includes("google")) return 2;
      if (name.includes("siri")) return 1;
      return 0;
    };

    const findBest = (matcher) => {
      const matches = availableVoices.filter(matcher);
      if (!matches.length) return null;
      return matches.sort((a, b) => scoreVoice(b) - scoreVoice(a))[0];
    };

    if (langType === "hi-IN") {
      return (
        findBest((v) => v.lang.toLowerCase().startsWith("hi")) ||
        findBest((v) => v.lang.toLowerCase() === "en-in") ||
        availableVoices[0]
      );
    }

    if (langType === "hinglish") {
      return (
        findBest((v) => v.lang.toLowerCase() === "en-in") ||
        findBest((v) => v.lang.toLowerCase().startsWith("hi")) ||
        findBest((v) => v.lang.toLowerCase().startsWith("en")) ||
        availableVoices[0]
      );
    }

    return (
      findBest((v) => v.lang.toLowerCase() === "en-us") ||
      findBest((v) => v.lang.toLowerCase().startsWith("en")) ||
      availableVoices[0]
    );
  }


  function splitIntoChunks(text, maxLength = 180) {
    // Split at sentence endings (., !, ?, Hindi danda ।) while keeping punctuation
    const sentences = text.match(/[^.!?।]+[.!?।]*/g) || [text];
    const result = [];
    let buffer = "";

    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;

      // If a single sentence is longer than maxLength, split it on commas or spaces
      if (sentence.length > maxLength) {
        if (buffer) {
          result.push(buffer.trim());
          buffer = "";
        }
        const subParts = splitLongSentence(sentence, maxLength);
        result.push(...subParts);
        continue;
      }

      if ((buffer + " " + sentence).trim().length <= maxLength) {
        buffer = (buffer + " " + sentence).trim();
      } else {
        if (buffer) result.push(buffer.trim());
        buffer = sentence;
      }
    }

    if (buffer) result.push(buffer.trim());
    return result;
  }

  function splitLongSentence(sentence, maxLength) {
    const parts = [];
    let remaining = sentence.trim();

    while (remaining.length > maxLength) {
      // Try splitting at a comma or semicolon first for a natural breath
      let splitAt = remaining.lastIndexOf(",", maxLength);
      if (splitAt < maxLength * 0.4) {
        splitAt = remaining.lastIndexOf(";", maxLength);
      }
      if (splitAt < maxLength * 0.4) {
        splitAt = remaining.lastIndexOf(" ", maxLength);
      }
      if (splitAt <= 0) {
        splitAt = maxLength;
      }

      parts.push(remaining.slice(0, splitAt + 1).trim());
      remaining = remaining.slice(splitAt + 1).trim();
    }

    if (remaining) parts.push(remaining);
    return parts;
  }

  // =========================================================
  // 6. SPEECH ENGINE (Top Frame Only)
  // =========================================================
  function speakText(rawText) {
    if (!("speechSynthesis" in window)) {
      showToast("Text-to-speech is not supported in this browser.");
      return;
    }

    const cleaned = cleanText(rawText);
    if (!cleaned) {
      showToast("Selected text has nothing readable to speak.");
      return;
    }

    // Stop any currently playing speech cleanly
    stopSpeech();

    detectedLang = detectLanguage(cleaned);
    chunks = splitIntoChunks(cleaned, 180);
    currentChunkIndex = 0;
    playbackState = "playing";
    currentSessionId++;

    speakChunk(currentChunkIndex, currentSessionId);
  }

  function speakChunk(index, sessionId) {
    if (sessionId !== currentSessionId || playbackState !== "playing") return;

    if (index >= chunks.length) {
      playbackState = "idle";
      currentChunkIndex = 0;
      return;
    }

    const chunkText = chunks[index];
    const utterance = new SpeechSynthesisUtterance(chunkText);
    const voice = pickVoice(detectedLang);

    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = detectedLang === "hi-IN" ? "hi-IN" : "en-US";
    }

    utterance.rate = settings.rate;
    utterance.pitch = settings.pitch;

    utterance.onend = () => {
      if (sessionId !== currentSessionId || playbackState !== "playing") return;

      currentChunkIndex = index + 1;
      // Add a natural pause at sentence endings, shorter pause for mid-sentence splits
      const endsSentence = /[.!?।]$/.test(chunkText);
      const delayMs = endsSentence ? 200 : 75;

      clearTimeout(pauseTimer);
      pauseTimer = setTimeout(() => {
        speakChunk(currentChunkIndex, sessionId);
      }, delayMs);
    };

    utterance.onerror = (event) => {
      // Ignore expected errors caused by stop/pause/new selection
      if (event.error === "canceled" || event.error === "interrupted") return;
      console.warn("Read Aloud speech error:", event.error);
      stopSpeech();
      showToast("Speech stopped due to a browser audio error.");
    };

    window.speechSynthesis.speak(utterance);
  }

  // Reliable Pause/Resume Workaround for Chrome's speechSynthesis bug:
  // Instead of relying on Chrome's buggy speechSynthesis.pause()/resume(),
  // we cancel the active utterance while keeping currentChunkIndex intact,
  // then restart cleanly from that exact chunk when the user clicks Resume.
  function pauseSpeech() {
    if (playbackState !== "playing") return;
    playbackState = "paused";
    currentSessionId++;
    clearTimeout(pauseTimer);
    window.speechSynthesis.cancel();
  }

  function resumeSpeech() {
    if (playbackState !== "paused" || !chunks.length) return;
    playbackState = "playing";
    currentSessionId++;
    speakChunk(currentChunkIndex, currentSessionId);
  }

  function stopSpeech() {
    playbackState = "idle";
    currentSessionId++;
    clearTimeout(pauseTimer);
    chunks = [];
    currentChunkIndex = 0;
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }

  // Stop audio if the user navigates away or closes the tab
  if (IS_TOP_FRAME) {
    window.addEventListener("beforeunload", stopSpeech);
  }

  // =========================================================
  // 7. MESSAGE LISTENER (From Background & Popup)
  // =========================================================
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "PING") {
      sendResponse({ ok: true });
      return;
    }

    if (!IS_TOP_FRAME) return;

    switch (message.type) {
      case "SPEAK_TEXT":
        speakText(message.text || "");
        sendResponse({ ok: true, state: playbackState, totalChunks: chunks.length });
        break;

      case "PAUSE_SPEECH":
        pauseSpeech();
        sendResponse({ ok: true, state: playbackState });
        break;

      case "RESUME_SPEECH":
        resumeSpeech();
        sendResponse({ ok: true, state: playbackState });
        break;

      case "STOP_SPEECH":
        stopSpeech();
        sendResponse({ ok: true, state: playbackState });
        break;

      case "SHOW_TOAST":
        showToast(message.message || "");
        sendResponse({ ok: true });
        break;

      case "GET_STATUS":
        sendResponse({
          ok: true,
          state: playbackState,
          currentChunk: playbackState === "idle" ? 0 : Math.min(currentChunkIndex + 1, chunks.length),
          totalChunks: chunks.length,
          detectedLang
        });
        break;
    }
  });
})();
