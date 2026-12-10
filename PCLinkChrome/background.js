// PC Link background service worker.
// Relays messages from the content script to the native-messaging host and back.
// Using sendNativeMessage (one spawn per request) keeps this robust under MV3's
// ephemeral service-worker lifecycle — no long-lived port to keep alive.

const HOST = 'com.pclink.host';

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.channel !== 'pclink') return false;
  try {
    chrome.runtime.sendNativeMessage(HOST, msg.payload || {}, (resp) => {
      if (chrome.runtime.lastError) {
        sendResponse({ error: 'native host: ' + chrome.runtime.lastError.message });
      } else {
        sendResponse(resp || {});
      }
    });
  } catch (e) {
    sendResponse({ error: 'sendNativeMessage failed: ' + (e && e.message) });
  }
  return true;   // keep the message channel open for the async sendResponse
});
