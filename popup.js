const statusBadge = document.getElementById("status-badge");
const statusMessage = document.getElementById("status-message");
const playBtn = document.getElementById("play-btn");
const pauseBtn = document.getElementById("pause-btn");
const resumeBtn = document.getElementById("resume-btn");
const stopBtn = document.getElementById("stop-btn");
const voiceSelect = document.getElementById("voice-select");
const rateSlider = document.getElementById("rate-slider");
const rateValue = document.getElementById("rate-value");
const pitchSlider = document.getElementById("pitch-slider");
const pitchValue = document.getElementById("pitch-value");

let savedVoiceURI = "auto";
let statusPoller = null;

// 1. Load saved settings from chrome.storage.sync
chrome.storage.sync.get(["rate", "pitch", "voiceURI"], (stored) => {
  const rate = typeof stored.rate === "number" ? stored.rate : 1.0;
  const pitch = typeof stored.pitch === "number" ? stored.pitch : 1.0;
  savedVoiceURI = typeof stored.voiceURI === "string" ? stored.voiceURI : "auto";

  rateSlider.value = rate;
  rateValue.textContent = `${rate.toFixed(1)}x`;
  pitchSlider.value = pitch;
  pitchValue.textContent = pitch.toFixed(1);

  populateVoices();
});

// 2. Populate system voices (handles late-loading onvoiceschanged event)
function populateVoices() {
  const voices = window.speechSynthesis.getVoices() || [];
  voiceSelect.innerHTML = "";

  const autoOption = document.createElement("option");
  autoOption.value = "auto";
  autoOption.textContent = "Auto-detect (English / Hindi / Hinglish)";
  voiceSelect.appendChild(autoOption);

  // Sort voices alphabetically by language then name
  const sorted = [...voices].sort((a, b) => {
    const langCmp = a.lang.localeCompare(b.lang);
    return langCmp !== 0 ? langCmp : a.name.localeCompare(b.name);
  });

  for (const voice of sorted) {
    const option = document.createElement("option");
    option.value = voice.voiceURI;
    option.textContent = `${voice.name} (${voice.lang})`;
    voiceSelect.appendChild(option);
  }

  voiceSelect.value = savedVoiceURI;
  if (!voiceSelect.value) {
    voiceSelect.value = "auto";
  }
}

populateVoices();
window.speechSynthesis.onvoiceschanged = populateVoices;

// 3. Save settings when user changes controls
rateSlider.addEventListener("input", () => {
  const rate = parseFloat(rateSlider.value);
  rateValue.textContent = `${rate.toFixed(1)}x`;
  chrome.storage.sync.set({ rate });
});

pitchSlider.addEventListener("input", () => {
  const pitch = parseFloat(pitchSlider.value);
  pitchValue.textContent = pitch.toFixed(1);
  chrome.storage.sync.set({ pitch });
});

voiceSelect.addEventListener("change", () => {
  savedVoiceURI = voiceSelect.value;
  chrome.storage.sync.set({ voiceURI: savedVoiceURI });
});

// 4. Update UI state based on active tab status
function updateUI(status) {
  if (!status || status.restricted) {
    statusBadge.textContent = "Unavailable";
    statusBadge.className = "badge badge-idle";
    statusMessage.textContent =
      status?.error || "Open a normal webpage to use Read Aloud.";
    playBtn.disabled = true;
    pauseBtn.disabled = true;
    resumeBtn.disabled = true;
    stopBtn.disabled = true;
    return;
  }

  playBtn.disabled = false;

  if (status.state === "playing") {
    statusBadge.textContent = "Playing";
    statusBadge.className = "badge badge-playing";
    statusMessage.textContent = `Reading part ${status.currentChunk} of ${status.totalChunks} (${status.detectedLang})`;
    pauseBtn.disabled = false;
    resumeBtn.disabled = true;
    stopBtn.disabled = false;
  } else if (status.state === "paused") {
    statusBadge.textContent = "Paused";
    statusBadge.className = "badge badge-paused";
    statusMessage.textContent = `Paused at part ${status.currentChunk} of ${status.totalChunks}`;
    pauseBtn.disabled = true;
    resumeBtn.disabled = false;
    stopBtn.disabled = false;
  } else {
    statusBadge.textContent = "Idle";
    statusBadge.className = "badge badge-idle";
    statusMessage.textContent =
      "Select text on any page and press Play, or use Alt+Shift+R.";
    pauseBtn.disabled = true;
    resumeBtn.disabled = true;
    stopBtn.disabled = true;
  }
}

function refreshStatus() {
  chrome.runtime.sendMessage(
    { type: "POPUP_CONTROL", action: "GET_STATUS" },
    (res) => {
      if (chrome.runtime.lastError) return;
      updateUI(res);
    }
  );
}

// 5. Button handlers
playBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "POPUP_PLAY_SELECTION" }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && !res.ok && res.error) {
      statusMessage.textContent = res.error;
    } else {
      refreshStatus();
    }
  });
});

pauseBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_CONTROL", action: "PAUSE_SPEECH" },
    refreshStatus
  );
});

resumeBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_CONTROL", action: "RESUME_SPEECH" },
    refreshStatus
  );
});

stopBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_CONTROL", action: "STOP_SPEECH" },
    refreshStatus
  );
});

// Sync status on popup open and keep chunk progress live while popup stays open
refreshStatus();
statusPoller = setInterval(refreshStatus, 600);
window.addEventListener("unload", () => clearInterval(statusPoller));
