"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.telegramEnabled = telegramEnabled;
exports.telegramConfigured = telegramConfigured;
exports.sendTelegramMessage = sendTelegramMessage;
exports.telegramApi = telegramApi;
exports.telegramFile = telegramFile;
// Owner alerts over Telegram. The bot token and chat ID come from the TELEGRAM_BOT_TOKEN and
// TELEGRAM_CHAT_ID parameters declared in index.ts, which Firebase exposes as environment variables.
function telegramEnabled() {
    return !process.env.FUNCTIONS_EMULATOR && process.env.ENABLE_TELEGRAM_NOTIFICATIONS !== "false";
}
function telegramConfigured() {
    const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const chat = process.env.TELEGRAM_CHAT_ID ?? "";
    return telegramEnabled() && !!token && token !== "disabled" && !!chat && chat !== "disabled";
}
async function sendTelegramMessage(text) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const chatId = process.env.TELEGRAM_CHAT_ID ?? "";
    if (!botToken || !chatId)
        throw new Error("Missing Telegram configuration");
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
        throw new Error(`Telegram request failed (${response.status})`);
    const result = await response.json();
    if (!result.ok)
        throw new Error("Telegram did not accept the message");
}
// Any Bot API call, for the expense bot's replies and webhook setup.
async function telegramApi(method, body, timeoutMs = 8000) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    if (!botToken || botToken === "disabled")
        throw new Error("Missing Telegram configuration");
    const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok)
        throw new Error(`Telegram ${method} failed: ${result.description ?? response.status}`);
    return result.result;
}
// Downloads a file someone sent the bot (Telegram allows bots up to 20 MB).
async function telegramFile(fileId) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const file = await telegramApi("getFile", { file_id: fileId });
    if (!file.file_path)
        throw new Error("Telegram file unavailable");
    const response = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok)
        throw new Error(`Telegram download failed (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
}
