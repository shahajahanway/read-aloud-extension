// Service Worker (Manifest V3)
// Note: Service workers do not have access to window.speechSynthesis,
// so this file coordinates triggers (context menu, shortcuts, popup, iframes)
// and sends the text to the top frame's content.js to speak.

const MENU_ID = "read-selected-text";

// 1. Create right-click context menu on install/update
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Read selected text aloud",
      contexts: ["selection"]
    });
  });
});

// Helper: Check if a URL can be scripted (blocks chrome://, brave://, edge://, webstore)
function isRestrictedUrl(url = "") {
  return (
    !url ||
    url.startsWith("chrome://") ||
    url.startsWith("brave://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("chrome-extension://") ||
    url.includes("chrome.google.com/webstore") ||
    url.includes("chromewebstore.google.com")
  );
}

// Helper: Ensure content.js & content.css are injected in the top frame of a tab
async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId: 0 });
    return true;
  } catch {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId, allFrames: true },
        files: ["content.css"]
      });
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ["content.js"]
      });
      return true;
    } catch (err) {
      console.warn("Could not inject content script:", err.message);
      return false;
    }
  }
}

// Helper: Grab selected text from any frame (including iframes, inputs, textareas)
async function getSelectionFromAnyFrame(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const el = document.activeElement;
        if (
          el &&
          (el.tagName === "TEXTAREA" ||
            (el.tagName === "INPUT" &&
              /^(text|search|url|tel|email|password)$/i.test(el.type)))
        ) {
          const start = el.selectionStart;
          const end = el.selectionEnd;
          if (typeof start === "number" && typeof end === "number" && end > start) {
            return el.value.substring(start, end).trim();
          }
        }
        const sel = window.getSelection();
        return sel ? sel.toString().trim() : "";
      }
    });

    for (const frameResult of results) {
      if (frameResult.result && frameResult.result.length > 0) {
        return frameResult.result;
      }
    }
    return "";
  } catch (err) {
    console.warn("Failed to read selection from frames:", err.message);
    return "";
  }
}

// Helper: Send a message safely to the top frame (frameId: 0)
async function sendToTopFrame(tabId, message) {
  const ready = await ensureContentScript(tabId);
  if (!ready) return { ok: false, error: "Restricted page" };
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
}

// 2. Context Menu Trigger
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab?.id || isRestrictedUrl(tab.url)) return;

  const text = (info.selectionText || "").trim();
  if (!text) {
    await sendToTopFrame(tab.id, {
      type: "SHOW_TOAST",
      message: "Please select some text first."
    });
    return;
  }

  await sendToTopFrame(tab.id, { type: "SPEAK_TEXT", text });
});

// 3. Keyboard Shortcut Trigger (Alt+Shift+R and Alt+Shift+S)
chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || isRestrictedUrl(tab.url)) return;

  if (command === "stop-reading") {
    await sendToTopFrame(tab.id, { type: "STOP_SPEECH" });
    return;
  }

  if (command === "read-selection") {
    const selectedText = await getSelectionFromAnyFrame(tab.id);
    if (!selectedText) {
      await sendToTopFrame(tab.id, {
        type: "SHOW_TOAST",
        message: "No text selected. Highlight some text and press Alt+Shift+R."
      });
      return;
    }
    await sendToTopFrame(tab.id, { type: "SPEAK_TEXT", text: selectedText });
  }
});

// 4. Messages from iframes (floating button) and Popup UI
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Iframe floating button clicked -> forward text to top frame to speak
  if (message.type === "REQUEST_SPEAK_FROM_FRAME" && sender.tab?.id) {
    sendToTopFrame(sender.tab.id, {
      type: "SPEAK_TEXT",
      text: message.text
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Popup clicked "Play" -> grab selection from any frame and speak in top frame
  if (message.type === "POPUP_PLAY_SELECTION") {
    (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || isRestrictedUrl(tab.url)) {
        sendResponse({
          ok: false,
          error: "Cannot read aloud on browser system pages (chrome:// or brave://)."
        });
        return;
      }

      const selectedText = await getSelectionFromAnyFrame(tab.id);
      if (!selectedText) {
        await sendToTopFrame(tab.id, {
          type: "SHOW_TOAST",
          message: "No text selected. Highlight text on the page first."
        });
        sendResponse({ ok: false, error: "No text selected on this page." });
        return;
      }

      const res = await sendToTopFrame(tab.id, {
        type: "SPEAK_TEXT",
        text: selectedText
      });
      sendResponse(res || { ok: true });
    })();
    return true;
  }

  // Popup control actions (PAUSE, RESUME, STOP, GET_STATUS)
  if (message.type === "POPUP_CONTROL") {
    (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || isRestrictedUrl(tab.url)) {
        sendResponse({
          ok: false,
          restricted: true,
          error: "Browser system pages are not supported."
        });
        return;
      }

      const res = await sendToTopFrame(tab.id, { type: message.action });
      sendResponse(res || { ok: true });
    })();
    return true;
  }
});
