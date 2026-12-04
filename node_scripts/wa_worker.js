const { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage, fetchLatestWaWebVersion, getDevice } = require('@whiskeysockets/baileys');
const express = require('express');
const axios = require('axios');
const path = require('path');
const pino = require('pino');
const fs = require('fs');

const AUTH_DIR = path.join(__dirname, '..', '.store', 'auth');
const FLASK_PORT = process.env.FLASK_PORT || 5000;
const FLASK_WEBHOOK_URL = `http://127.0.0.1:${FLASK_PORT}/api/webhook`;
const PORT = 3000;

let sock = null;
let ownJid = null;
let ownLid = null;
const botSentMsgIds = new Set();
const typingIntervals = {};
const typingTimeouts = {};

// ---- Retry support for other linked devices (e.g. WhatsApp Web) ----
// Every message the bot sends is encrypted per device. When another device of the
// same account (WhatsApp Web on the computer) fails to decrypt it, which is common in
// groups, it asks the sender to re-send. Baileys answers that request through the
// getMessage callback; without it the request is ignored and WhatsApp Web keeps
// showing "Waiting for this message" forever. So we keep the content of recently
// sent messages in memory, keyed by message id.
const SENT_MESSAGE_STORE_LIMIT = 2000;
const sentMessageStore = new Map();

function rememberSentMessage(sentMsg) {
    const id = sentMsg?.key?.id;
    if (!id || !sentMsg.message) return;
    sentMessageStore.delete(id);
    sentMessageStore.set(id, sentMsg.message);
    while (sentMessageStore.size > SENT_MESSAGE_STORE_LIMIT) {
        sentMessageStore.delete(sentMessageStore.keys().next().value);
    }
}

// Group participant lists, cached so group sends encrypt for an up-to-date set of
// devices without querying WhatsApp on every message.
const GROUP_METADATA_TTL_MS = 5 * 60 * 1000;
const groupMetadataCache = new Map();

async function getCachedGroupMetadata(jid) {
    const cached = groupMetadataCache.get(jid);
    if (cached && Date.now() - cached.ts < GROUP_METADATA_TTL_MS) {
        return cached.meta;
    }
    if (!sock) return undefined;
    try {
        const meta = await sock.groupMetadata(jid);
        groupMetadataCache.set(jid, { meta, ts: Date.now() });
        return meta;
    } catch (err) {
        console.warn(`[Baileys] Failed to fetch group metadata for ${jid}: ${err.message}`);
        // undefined lets Baileys fetch the metadata on its own
        return undefined;
    }
}

function ensureJidSuffix(jid) {
    if (!jid) return jid;
    if (jid.includes('@')) return jid;
    if (jid.includes('-') || jid.startsWith('120363')) {
        return `${jid}@g.us`;
    }
    return `${jid}@s.whatsapp.net`;
}

function clearTyping(jid) {
    if (typingIntervals[jid]) {
        clearInterval(typingIntervals[jid]);
        delete typingIntervals[jid];
        scheduleOffline();
    }
    if (typingTimeouts[jid]) {
        clearTimeout(typingTimeouts[jid]);
        delete typingTimeouts[jid];
    }
}

// A "composing" presence marks the whole account online, and WhatsApp mutes the
// phone's notifications while any device is online. Go back to "unavailable"
// a few seconds after the last typing indicator stops.
let offlineTimer = null;
function scheduleOffline() {
    if (offlineTimer) clearTimeout(offlineTimer);
    offlineTimer = setTimeout(async () => {
        offlineTimer = null;
        if (Object.keys(typingIntervals).length > 0 || !sock) return;
        try {
            await sock.sendPresenceUpdate('unavailable');
        } catch (e) {
            console.error('Offline presence error:', e.message);
        }
    }, 5000);
}

let currentAgentName = null;
let workerNames = [];
let allowMentions = true;
let allowAudioMentions = false;
let requireAtPrefix = true;
let lastAgentNameFetch = 0;

async function getAgentName() {
    const now = Date.now();
    if (now - lastAgentNameFetch > 60000) {
        try {
            const res = await axios.get(`http://127.0.0.1:${FLASK_PORT}/api/config/agent_name`, {
                headers: { 'X-Webhook-Secret': process.env.WEBHOOK_SECRET || '' }
            });
            if (res.data) {
                currentAgentName = res.data.agent_name ? res.data.agent_name.toLowerCase() : null;
                workerNames = res.data.worker_names ? res.data.worker_names.map(name => name.toLowerCase()) : [];
                allowMentions = res.data.allow_mentions !== false;
                allowAudioMentions = res.data.allow_audio_mentions === true;
                requireAtPrefix = res.data.require_at_prefix !== false;
            }
        } catch (e) {
            // Never swallow this silently: a failed fetch keeps the OLD worker
            // list in memory for up to 60s, so newly added workers (e.g. Mini,
            // Flint) would be ignored and their mentions silently dropped.
            console.error(`[Baileys Config] Failed to fetch agent/worker config from ${FLASK_PORT}: ${e.message}. Keeping cached config; retrying in 60s.`);
        }
        lastAgentNameFetch = now;
    }
    const names = workerNames.length > 0 ? workerNames : (currentAgentName ? [currentAgentName] : []);
    return { name: currentAgentName, workerNames: names, allowMentions: allowMentions, allowAudioMentions: allowAudioMentions, requireAtPrefix: requireAtPrefix };
}

// --- Modular Message Parsing Helpers ---
function extractMessageContent(msg) {
    if (!msg.message) return null;
    let content = msg.message;
    if (content?.ephemeralMessage?.message) return content.ephemeralMessage.message;
    if (content?.viewOnceMessage?.message) return content.viewOnceMessage.message;
    if (content?.documentWithCaptionMessage?.message) return content.documentWithCaptionMessage.message;
    if (content?.viewOnceMessageV2?.message) return content.viewOnceMessageV2.message;
    return content;
}

function getMessageType(msgContent) {
    if (!msgContent) return 'unknown';
    if (msgContent.audioMessage) return 'audio';
    if (msgContent.imageMessage) return 'image';
    if (msgContent.videoMessage) return 'video';
    if (msgContent.documentMessage) return 'document';
    if (msgContent.conversation || (msgContent.extendedTextMessage && msgContent.extendedTextMessage.text)) return 'text';
    if (msgContent.pollCreationMessage || msgContent.pollCreationMessageV2 || msgContent.pollCreationMessageV3) return 'text';
    return 'other';
}

function extractTextContent(msgContent) {
    if (!msgContent) return '';
    if (msgContent.conversation) return msgContent.conversation;
    if (msgContent.extendedTextMessage?.text) return msgContent.extendedTextMessage.text;
    if (msgContent.imageMessage?.caption) return msgContent.imageMessage.caption;
    if (msgContent.videoMessage?.caption) return msgContent.videoMessage.caption;
    if (msgContent.documentMessage?.caption) return msgContent.documentMessage.caption;
    const poll = msgContent.pollCreationMessage || msgContent.pollCreationMessageV2 || msgContent.pollCreationMessageV3;
    if (poll) {
        const title = poll.name || '';
        const opts = (poll.options || []).map(o => o.optionName || '').filter(Boolean);
        return `[Enquete: ${title} | Opções: ${opts.join(', ')}]`;
    }
    return '';
}

function extractQuotedInfo(msgContent) {
    if (!msgContent) return null;
    const contextInfo = msgContent.extendedTextMessage?.contextInfo ||
                        msgContent.imageMessage?.contextInfo ||
                        msgContent.videoMessage?.contextInfo ||
                        msgContent.audioMessage?.contextInfo ||
                        msgContent.documentMessage?.contextInfo;
    if (!contextInfo || !contextInfo.quotedMessage) return null;
    return contextInfo;
}

// Extracts the JIDs explicitly mentioned in the message (contextInfo.mentionedJid).
// WhatsApp's native "@" picker does NOT keep the worker name in the text: the
// text becomes "@<phone-number>" and the real target only exists here. Ignoring
// this field made every native mention in a group silently dropped.
function extractMentionedJids(msgContent) {
    if (!msgContent) return [];
    const contextInfo = msgContent.extendedTextMessage?.contextInfo ||
                        msgContent.imageMessage?.contextInfo ||
                        msgContent.videoMessage?.contextInfo ||
                        msgContent.audioMessage?.contextInfo ||
                        msgContent.documentMessage?.contextInfo ||
                        msgContent.contactMessage?.contextInfo;
    if (!contextInfo || !Array.isArray(contextInfo.mentionedJid)) return [];
    return contextInfo.mentionedJid.filter(jid => typeof jid === 'string' && jid);
}

// True when the message natively mentions OUR OWN account (PN or LID).
// The same account can be referenced in several ways: the full JID
// ("5511999999999@s.whatsapp.net"), the LID ("111222333@lid"), the bare
// number, or with a device suffix ("5511999999999:12@s.whatsapp.net").
// Normalize all of them so the comparison is reliable.
function mentionIdentityKeys(value) {
    if (!value || typeof value !== 'string') return [];
    const withoutDevice = value.split(':')[0];
    return [withoutDevice, withoutDevice.split('@')[0]];
}

function mentionsOwnAccount(mentionedJids) {
    if (!mentionedJids || mentionedJids.length === 0) return false;
    const ownIds = new Set();
    for (const own of [ownJid, ownLid]) {
        for (const key of mentionIdentityKeys(own)) {
            if (key) ownIds.add(key);
        }
    }
    if (ownIds.size === 0) return false;
    return mentionedJids.some(jid =>
        mentionIdentityKeys(jid).some(key => ownIds.has(key))
    );
}

function isGroupChat(remoteJid) {
    if (!remoteJid) return false;
    // Canonical group JIDs always carry the '@g.us' suffix. Keep this check
    // suffix-based (instead of guessing from the numeric format) so groups are
    // recognized regardless of the exact numeric prefix WhatsApp assigns.
    return remoteJid.endsWith('@g.us');
}

function isNoteToSelf(remoteJid, ownJid, ownLid) {
    return remoteJid === ownJid || remoteJid === ownLid;
}

// Builds a matcher for a worker name. The "@" form is matched anywhere in the
// text but with a word boundary, so "@Mini" matches "Oi @Mini, tudo bem?" while
// NOT matching "@Miniflores". The bare (no "@") form stays anchored at the
// beginning, as before, to avoid matching common words mid-sentence.
function buildMentionRegex(name, requireAt) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (requireAt) {
        // The "@" is also excluded from the preceding character class, so a
        // doubled "@" (e.g. "@@Mini") is NOT treated as a mention. This keeps
        // the Node matcher aligned with the Python matcher.
        return new RegExp(`(?:^|[^\\p{L}\\p{N}_@])@${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    }
    // The bare form is anchored at the start of the message; leading
    // whitespace is tolerated (same as the Python matcher).
    return new RegExp(`^\\s*${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
}

function checkMentions(text, agentConfig, options = {}) {
    if (!agentConfig.allowMentions || !agentConfig.workerNames || agentConfig.workerNames.length === 0) {
        return false;
    }
    // A native WhatsApp mention (the "@" picker) does not carry the worker name
    // in the text at all — it is "@<phone>". The mention is proven by
    // contextInfo.mentionedJid instead, so accept it as a mention here.
    // The "allowMentions" switch still governs it, so the admin can turn
    // group responses off entirely.
    if (options.nativeMention) {
        return true;
    }
    if (!text) {
        return false;
    }
    const textLower = text.toLowerCase().trim();
    for (const name of agentConfig.workerNames) {
        const nameClean = name.trim();
        const nameNoSpaces = nameClean.replace(/\s+/g, '');
        if (!nameClean) continue;

        // The "@" mention always applies (anywhere in the text).
        if (buildMentionRegex(nameClean, true).test(textLower)) {
            return true;
        }
        if (nameNoSpaces !== nameClean && buildMentionRegex(nameNoSpaces, true).test(textLower)) {
            return true;
        }
        if (!agentConfig.requireAtPrefix) {
            if (buildMentionRegex(nameClean, false).test(textLower)) {
                return true;
            }
            if (nameNoSpaces !== nameClean && buildMentionRegex(nameNoSpaces, false).test(textLower)) {
                return true;
            }
        }
    }
    return false;
}

// Decides how a message flows to the Flask backend:
//   'process'      -> full pipeline (mention / note-to-self / allowed audio)
//   'history_only' -> recorded into message_history with metadata, never
//                     processed by the LLM (the worker keeps answering only
//                     when mentioned). No media is downloaded on this path.
//   false          -> dropped entirely (media without mention, audio without
//                     mention when allow_audio_mentions=false, etc.)
function messageFlow(context, agentConfig) {
    // A única exceção: chat com si mesmo
    if (context.isSelf) {
        return 'process';
    }
    
    // Se possui menção, passa (texto já tem a menção)
    if (context.hasMention) {
        return 'process';
    }
    
    // Se for áudio, permitimos o envio para o backend caso configurado,
    // para que a transcrição avalie a menção do lado de lá.
    if (context.isAudio && agentConfig.allowAudioMentions) {
        return 'process';
    }

    // Texto sem menção: vai apenas para o histórico (message_history). Em vez
    // de descartar mensagens de grupo que não mencionam o worker, elas são
    // salvas com metadados; o processamento continua apenas com menção.
    if (context.isText) {
        return 'history_only';
    }
    
    return false;
}
// ----------------------------------------

// --- Image batches ---
// WhatsApp delivers N photos sent together as N separate messages, usually with
// the caption (and the worker mention) on only one of them. Images are held per
// chat+sender until none arrives for IMAGE_BATCH_WINDOW_MS, then forwarded as
// ONE message carrying every image, so the caption applies to all of them.
// Without a worker mention in any caption the batch is dropped, as before.
const IMAGE_BATCH_WINDOW_MS = parseInt(process.env.IMAGE_BATCH_WINDOW_MS || '3000', 10);
const IMAGE_BATCH_MAX = parseInt(process.env.IMAGE_BATCH_MAX || '20', 10);
const imageBatches = new Map(); // key -> { entries: [...], timer }

function imageBatchKey(msg) {
    const sender = msg.key.fromMe ? 'me' : (msg.key.participant || msg.key.remoteJid);
    return `${msg.key.remoteJid}|${sender}`;
}

function queueImageForBatch(entry) {
    const key = imageBatchKey(entry.msg);
    let batch = imageBatches.get(key);
    if (!batch) {
        batch = { entries: [], timer: null };
        imageBatches.set(key, batch);
    }
    if (batch.timer) clearTimeout(batch.timer);
    batch.entries.push(entry);
    const flush = () => flushImageBatch(key).catch(err => {
        console.error('[Baileys Inbound] Failed to forward image batch:', err.message);
    });
    if (batch.entries.length >= IMAGE_BATCH_MAX) {
        flush();
        return;
    }
    batch.timer = setTimeout(flush, IMAGE_BATCH_WINDOW_MS);
}

async function flushImageBatch(key) {
    const batch = imageBatches.get(key);
    if (!batch) return;
    imageBatches.delete(key);
    if (batch.timer) clearTimeout(batch.timer);
    const entries = batch.entries;
    // The image whose caption mentions a worker (or any image in the
    // note-to-self chat) leads the batch: its id, mention and quote are used.
    const lead = entries.find(e => e.flow === 'process');
    if (!lead) {
        for (const e of entries) {
            const preview = (e.textContent || '').slice(0, 80).replace(/\n/g, ' ');
            console.error(`[Baileys Inbound] 📎 Dropped media message from ${e.msg.key.remoteJid} (not self, no worker mention; only text is kept in history). text="${preview}" nativeMention=${e.nativeMention} knownWorkers=[${e.agentConfig.workerNames.join(', ')}]`);
        }
        return;
    }
    if (entries.length > 1) {
        console.log(`[Baileys Inbound] 🖼️ ${entries.length} images sent together from ${lead.msg.key.remoteJid}: forwarding as one message`);
    }
    await forwardInbound(lead.msg, lead.msgContent, lead.flow, lead.mentionedJids, lead.nativeMention, entries);
}

// Downloads the images of a batch, in the order they arrived. Images that fail
// to download are skipped (and logged).
async function downloadBatchImages(entries) {
    const images = [];
    for (const e of entries) {
        try {
            const buffer = await downloadMediaMessage(
                e.msg,
                'buffer',
                { },
                {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );
            images.push({
                image_base64: buffer.toString('base64'),
                mimetype: e.msgContent.imageMessage.mimetype || 'image/jpeg'
            });
            console.log(`[Baileys Inbound] Image downloaded, size: ${buffer.length} bytes`);
        } catch (err) {
            console.error('Failed to download image:', err.message);
        }
    }
    return images;
}

// The text of a batch: its captions, in order. A single image without a
// caption keeps the old '[Image received]' text.
function imageBatchText(entries) {
    const captions = entries
        .map(e => (e.msgContent.imageMessage.caption || '').trim())
        .filter(Boolean);
    if (captions.length > 0) return captions.join('\n\n');
    return entries.length === 1 ? '[Image received]' : `[${entries.length} images received]`;
}

// Downloads the media of one inbound message (or of an image batch) and
// forwards it to the Flask webhook. imageBatch is the list of queued image
// entries when msg leads a batch (see flushImageBatch), else null.
async function forwardInbound(msg, msgContent, flow, mentionedJids, nativeMention, imageBatch) {
    const remoteJid = msg.key.remoteJid;
    const msgTimestamp = msg.messageTimestamp;

    // In personal chat, msg.key.fromMe might be true for messages we send,
    // or if we use WhatsApp Web, we can just treat the personal chat as the channel.
    
    // Extract text or audio
    let text = '';
    let audioBase64 = null;
    let imageBase64 = null;
    let mimeType = null;
    let extraImages = [];

    if (msgContent.conversation) {
        text = msgContent.conversation;
    } else if (msgContent.extendedTextMessage && msgContent.extendedTextMessage.text) {
        text = msgContent.extendedTextMessage.text;
    } else if (msgContent.audioMessage) {
        text = '[Audio received, waiting for transcription...]';
        mimeType = msgContent.audioMessage.mimetype || 'audio/ogg';
        try {
            const buffer = await downloadMediaMessage(
                msg,
                'buffer',
                { },
                { 
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );
            audioBase64 = buffer.toString('base64');
            console.log(`[Baileys Inbound] Audio downloaded, size: ${buffer.length} bytes`);
        } catch (err) {
            console.error('Failed to download audio:', err.message);
            text = '[Error downloading received audio]';
        }
    } else if (msgContent.imageMessage) {
        // A single image is a batch of one: same text and payload as before.
        const batch = imageBatch || [{ msg, msgContent }];
        const images = await downloadBatchImages(batch);
        text = imageBatchText(batch);
        if (images.length === 0) {
            text = '[Error downloading received image]';
        } else {
            imageBase64 = images[0].image_base64;
            mimeType = images[0].mimetype;
            extraImages = images.slice(1);
        }
    }

    if (!text) return;

    // Extract Quoted Message Information if present
    const quotedInfo = extractQuotedInfo(msgContent);
    let quotedText = null;
    let quotedSender = null;
    let quotedMsgId = null;
    let quotedAudioBase64 = null;
    let quotedImageBase64 = null;
    let quotedMimeType = null;

    if (quotedInfo && quotedInfo.quotedMessage) {
        const qMsg = quotedInfo.quotedMessage;
        quotedMsgId = quotedInfo.stanzaId || null;
        quotedSender = quotedInfo.participant ? quotedInfo.participant.split('@')[0].split(':')[0] : null;
        
        quotedText = extractTextContent(qMsg);

        // Check for media in quoted message
        const qMsgWrapper = {
            key: {
                remoteJid: remoteJid,
                id: quotedMsgId,
                participant: quotedInfo.participant
            },
            message: qMsg
        };

        if (qMsg.audioMessage) {
            quotedMimeType = qMsg.audioMessage.mimetype || 'audio/ogg';
            try {
                const buffer = await downloadMediaMessage(
                    qMsgWrapper,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                quotedAudioBase64 = buffer.toString('base64');
                console.log(`[Baileys Inbound] Quoted audio downloaded, size: ${buffer.length} bytes`);
            } catch (err) {
                console.error('Failed to download quoted audio:', err.message);
                // Explicit marker so the backend/model knows the quoted media is
                // unavailable instead of silently forwarding an empty quoted
                // message (which made small models hallucinate an open() call
                // trying to "read" the audio they could not see).
                quotedText = '[Quoted audio - transcription unavailable: media download failed]';
            }
        } else if (qMsg.imageMessage) {
            quotedMimeType = qMsg.imageMessage.mimetype || 'image/jpeg';
            try {
                const buffer = await downloadMediaMessage(
                    qMsgWrapper,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                quotedImageBase64 = buffer.toString('base64');
                console.log(`[Baileys Inbound] Quoted image downloaded, size: ${buffer.length} bytes`);
            } catch (err) {
                console.error('Failed to download quoted image:', err.message);
            }
        } else if (qMsg.videoMessage) {
            quotedMimeType = qMsg.videoMessage.mimetype || 'video/mp4';
            try {
                const buffer = await downloadMediaMessage(
                    qMsgWrapper,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                quotedImageBase64 = buffer.toString('base64');
                console.log(`[Baileys Inbound] Quoted video downloaded, size: ${buffer.length} bytes`);
            } catch (err) {
                console.error('Failed to download quoted video:', err.message);
            }
        } else if (qMsg.documentMessage) {
            quotedMimeType = qMsg.documentMessage.mimetype || 'application/octet-stream';
            try {
                const buffer = await downloadMediaMessage(
                    qMsgWrapper,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                quotedImageBase64 = buffer.toString('base64');
                console.log(`[Baileys Inbound] Quoted document downloaded, size: ${buffer.length} bytes`);
            } catch (err) {
                console.error('Failed to download quoted document:', err.message);
            }
        }
    }

    // Use the FULL remoteJid (including the '@lid' / '@g.us' / '@s.whatsapp.net' suffix)
    // as the channel ID. This preserves the correct addressing mode so the agent can
    // later reply to the exact chat (group vs private LID chat vs note-to-self).
    // Only the device suffix (e.g. ':3' in multi-device sessions) is stripped.
    const channelIdBase = remoteJid.split(':')[0];
    let actualSenderJid = msg.key.participant || msg.key.remoteJid;
    if (msg.key.fromMe && ownJid) {
        actualSenderJid = ownJid;
    }
    const senderId = actualSenderJid.split('@')[0].split(':')[0];

    // Extract alt identifier (LID↔PN mapping) when available
    let altSenderJid = null;
    if (msg.key.fromMe && ownJid) {
        // For own messages, use ownLid as the alt identifier
        altSenderJid = ownLid || null;
    } else if (msg.key.participant) {
        altSenderJid = msg.key.participantAlt || null;
    } else {
        altSenderJid = msg.key.remoteJidAlt || null;
    }
    const senderIdAlt = altSenderJid ? altSenderJid.split('@')[0].split(':')[0] : null;

    console.log(`[Baileys Inbound] ${senderId} (alt: ${senderIdAlt || 'none'}) (in ${channelIdBase}): ${text}`);

    try {
        const payload = {
            channel_id: `wa_web:${channelIdBase}`,
            sender_id: senderId,
            sender_id_alt: senderIdAlt,
            sender_name: msg.pushName || '',
            sender_jid: actualSenderJid,
            sender_jid_alt: altSenderJid,
            remote_jid: remoteJid,
            content: text,
            message_id: msg.key.id,
            // Sender's device, inferred by Baileys from the message id format
            // ('android' | 'ios' | 'web' | 'desktop' | 'unknown'). Heuristic.
            sender_device: msg.key.id ? getDevice(msg.key.id) : null,
            // Original WhatsApp epoch (falls back to now) so the backend
            // can store real date/hour/minute/second metadata.
            msg_timestamp: msgTimestamp || Math.floor(Date.now() / 1000),
            from_me: msg.key.fromMe === true
        };
        // Text without a worker mention: the backend only records it
        // into message_history and must NOT run the agent pipeline.
        if (flow === 'history_only') {
            payload.history_only = true;
        }
        // Forward the native mention info so the backend can also decide
        // that a worker was mentioned (the text alone does not contain
        // the worker name when the user picks it from the "@" list).
        if (mentionedJids.length > 0) {
            payload.mentioned_jid = mentionedJids;
            payload.native_mention = nativeMention;
        }
        if (audioBase64) {
            payload.audio_base64 = audioBase64;
            payload.mimetype = mimeType;
        }
        if (imageBase64) {
            payload.image_base64 = imageBase64;
            payload.mimetype = mimeType;
        }
        // The other images of the batch: the caption applies to all of them.
        if (extraImages.length > 0) {
            payload.extra_images = extraImages;
        }
        if (quotedText) {
            payload.quoted_text = quotedText;
        }
        if (quotedSender) {
            payload.quoted_sender = quotedSender;
        }
        if (quotedMsgId) {
            payload.quoted_msg_id = quotedMsgId;
        }
        if (quotedAudioBase64) {
            payload.quoted_audio_base64 = quotedAudioBase64;
            payload.quoted_mimetype = quotedMimeType;
        }
        if (quotedImageBase64) {
            payload.quoted_image_base64 = quotedImageBase64;
            payload.quoted_mimetype = quotedMimeType;
        }
        await axios.post(FLASK_WEBHOOK_URL, payload, {
            headers: {
                'X-Webhook-Secret': process.env.WEBHOOK_SECRET || ''
            },
            // A rejected secret makes Flask answer 302 -> /login. Following
            // it hid the failure (the login page returns 200), so treat any
            // redirect as an error and let the catch below log it.
            maxRedirects: 0
        });
    } catch (err) {
        console.error('Failed to forward message to Flask:', err.message);
    }
}

async function connectToWhatsApp() {
    // Set WA_LOG_LEVEL=debug to see Baileys' own logs (retries, decryption, receipts).
    const logLevel = process.env.WA_LOG_LEVEL || 'silent';
    console.log(`[Baileys] Log level: ${logLevel}`);
    const logger = pino({ level: logLevel });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
        const waVersion = await fetchLatestWaWebVersion();
        version = waVersion.version;
        console.log(`[Baileys] Using WhatsApp Web version: ${version.join('.')}, isLatest: ${waVersion.isLatest}`);
    } catch (err) {
        console.warn('[Baileys] Failed to fetch latest WA Web version, falling back to default:', err.message);
    }

    sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: logger,
        browser: Browsers.macOS('Chrome'),
        // Keeps the account "offline" so the phone keeps receiving notifications
        // and messages remain unread. Reading/routing messages locally never
        // sends a read receipt — only explicit readMessages() calls would.
        markOnlineOnConnect: false,
        // Answers re-send requests from the account's other devices (see sentMessageStore).
        getMessage: async (key) => {
            const stored = sentMessageStore.get(key.id);
            console.log(`[Baileys Retry] Another device asked to re-send ${key.id} in ${key.remoteJid}: ${stored ? 'found, re-sending' : 'NOT in store'}`);
            return stored;
        },
        cachedGroupMetadata: getCachedGroupMetadata
    });

    // Diagnostic: log every receipt for a message the bot sent (delivered, read,
    // retry requests...) and which device it came from. Our own other devices
    // (e.g. WhatsApp Web) show up with our own number/LID and a device suffix.
    sock.ws.on('CB:receipt', (node) => {
        try {
            const attrs = node.attrs || {};
            const ids = [attrs.id];
            if (Array.isArray(node.content)) {
                for (const child of node.content) {
                    if (child.tag === 'list' && Array.isArray(child.content)) {
                        for (const item of child.content) {
                            if (item.tag === 'item' && item.attrs?.id) ids.push(item.attrs.id);
                        }
                    }
                }
            }
            const ours = ids.filter(id => id && botSentMsgIds.has(id));
            if (!ours.length) return;
            console.log(`[Baileys Receipt] ${ours.join(',')} type=${attrs.type || 'delivery'} from=${attrs.from} participant=${attrs.participant || '-'} recipient=${attrs.recipient || '-'}`);
        } catch (err) {
            console.warn('[Baileys Receipt] Failed to log receipt:', err.message);
        }
    });

    // Drop cached group metadata when the group changes so the next send re-fetches it.
    sock.ev.on('groups.update', (updates) => {
        for (const update of updates) {
            if (update.id) groupMetadataCache.delete(update.id);
        }
    });
    sock.ev.on('group-participants.update', (update) => {
        if (update.id) groupMetadataCache.delete(update.id);
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'close') {
            const statusCode = (lastDisconnect.error)?.output?.statusCode;
            
            // 440 / 409 indicate a session conflict (another instance using the same credentials)
            if (statusCode === 440 || statusCode === 409) {
                console.error(`❌ Session conflict detected (status ${statusCode}). Another instance is likely running.`);
                console.error('Terminating this orphaned instance to resolve the conflict.');
                process.exit(1);
            }
            
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log('WhatsApp connection closed. Reconnecting:', shouldReconnect, 'Reason:', statusCode, lastDisconnect.error?.message);
            if (shouldReconnect) {
                setTimeout(connectToWhatsApp, 2000);
            }
        } else if (connection === 'open') {
            sock.sendPresenceUpdate('unavailable').catch(() => {});
            console.log('✅ WhatsApp Worker connected successfully!');
            // Extract the user's own JID and LID base
            if (sock.user) {
                if (sock.user.id) {
                    const userNumber = sock.user.id.split(':')[0];
                    ownJid = `${userNumber}@s.whatsapp.net`;
                }
                if (sock.user.lid) {
                    const lidNumber = sock.user.lid.split(':')[0];
                    ownLid = `${lidNumber}@lid`;
                }
                console.log(`📡 Monitoring exclusively for own number: ${ownJid} / ${ownLid}`);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (m) => {
        // Messages sent by the user on their phone to themselves might come as 'append' instead of 'notify'
        if (m.type !== 'notify' && m.type !== 'append') return;
        
        for (const msg of m.messages) {
            if (!msg.message) continue;

            const msgContent = extractMessageContent(msg);
            if (!msgContent) continue;

            const remoteJid = msg.key.remoteJid;
            console.log(`[DEBUG] Received message from remoteJid: ${remoteJid}, type: ${m.type}, fromMe: ${msg.key.fromMe}`);
            
            // Ignore messages older than 10 minutes (600 seconds)
            const now = Math.floor(Date.now() / 1000);
            const msgTimestamp = msg.messageTimestamp;
            if (msgTimestamp && (now - msgTimestamp > 600)) {
                console.log(`[DEBUG] Ignored old message from ${remoteJid} (age: ${now - msgTimestamp}s)`);
                continue;
            }

            // Prevent infinite loop by ignoring messages we just sent via the bot
            if (msg.key.id && botSentMsgIds.has(msg.key.id)) {
                continue;
            }

            const agentConfig = await getAgentName();
            const textContent = extractTextContent(msgContent);
            const msgType = getMessageType(msgContent);

            const mentionedJids = extractMentionedJids(msgContent);
            const nativeMention = mentionsOwnAccount(mentionedJids);

            const context = {
                isGroup: isGroupChat(remoteJid),
                isSelf: isNoteToSelf(remoteJid, ownJid, ownLid),
                isAudio: msgType === 'audio',
                isText: msgType === 'text',
                hasMention: checkMentions(textContent, agentConfig, { nativeMention })
            };

            const flow = messageFlow(context, agentConfig);

            // Images are grouped per chat+sender: several photos sent together
            // with the caption on one of them reach the worker as ONE message
            // carrying all the images (see queueImageForBatch).
            if (msgType === 'image') {
                queueImageForBatch({ msg, msgContent, flow, mentionedJids, nativeMention, textContent, agentConfig });
                continue;
            }
            // Any other message from the same sender in the same chat flushes
            // its pending images first, so the order of messages is kept.
            await flushImageBatch(imageBatchKey(msg));

            if (!flow) {
                // Log dropped messages explicitly so silent filtering is observable
                // instead of disappearing without a trace. Text drops used to be
                // completely silent, which made "works in note-to-self but not in
                // the group" impossible to diagnose. Plain text is no longer
                // dropped: it flows as 'history_only' below.
                if (context.isAudio) {
                    console.error(`[Baileys Inbound] 🔊 Dropped audio from ${remoteJid} (not self, no text mention). Set allow_audio_mentions=true in WhatsApp settings to process received audios.`);
                } else {
                    const preview = (textContent || '').slice(0, 80).replace(/\n/g, ' ');
                    console.error(`[Baileys Inbound] 📎 Dropped media message from ${remoteJid} (not self, no worker mention; only text is kept in history). text="${preview}" nativeMention=${nativeMention} knownWorkers=[${agentConfig.workerNames.join(', ')}]`);
                }
                continue;
            }

            await forwardInbound(msg, msgContent, flow, mentionedJids, nativeMention, null);
        }
    });
}

// Set up the Express server for outbound messages
const app = express();
app.use(express.json());

app.get('/me', (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }
    const number = ownJid.split('@')[0];
    const lid_number = ownLid ? ownLid.split('@')[0] : null;
    res.json({ number: number, jid: ownJid, lid_number: lid_number, lid: ownLid });
});

app.post('/send', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { text, jid, quoted_msg_id, edit_msg_id } = req.body;
    if (!text) {
        return res.status(400).json({ error: 'Missing text parameter' });
    }

    // Use provided jid or fallback to ownJid
    const targetJid = ensureJidSuffix(jid || ownJid);

    clearTyping(targetJid);

    try {
        console.log(`[Baileys Outbound] to ${targetJid} (edit: ${edit_msg_id || 'none'}): ${text}`);
        let sentMsg;
        let edited = false;

        if (edit_msg_id) {
            try {
                sentMsg = await sock.sendMessage(targetJid, {
                    text: text,
                    edit: {
                        remoteJid: targetJid,
                        id: edit_msg_id,
                        fromMe: true
                    }
                });
                edited = Boolean(sentMsg);
            } catch (editErr) {
                console.warn(`[Baileys Outbound] Failed to edit message ${edit_msg_id} (${editErr.message}), sending new message instead...`);
            }
        }

        if (!sentMsg) {
            const sendOptions = {};
            if (quoted_msg_id) {
                sendOptions.quoted = {
                    key: {
                        remoteJid: targetJid,
                        id: quoted_msg_id
                    },
                    message: {}
                };
            }
            try {
                sentMsg = await sock.sendMessage(targetJid, { text: text }, sendOptions);
            } catch (quotedErr) {
                if (quoted_msg_id) {
                    console.warn(`[Baileys Outbound] Failed to send with quoted message (${quotedErr.message}), retrying without quoted...`);
                    sentMsg = await sock.sendMessage(targetJid, { text: text });
                } else {
                    throw quotedErr;
                }
            }
        }

        rememberSentMessage(sentMsg);
        // An edited message keeps its original id; report that one so the
        // caller can keep editing the same message.
        const msgId = edited ? edit_msg_id : (sentMsg?.key?.id || edit_msg_id || null);
        if (msgId) {
            botSentMsgIds.add(msgId);
            // Optional: prevent the Set from growing indefinitely
            if (botSentMsgIds.size > 1000) botSentMsgIds.clear();
        }
        res.json({ status: 'sent', target: targetJid, message_id: msgId, edited });
    } catch (err) {
        console.error('Failed to send message via Baileys:', err);
        res.status(500).json({ error: 'Failed to send message' });
    }
});

const bareNumber = (value) => String(value || '').split('@')[0].split(':')[0];

// Full JID of a group member from a bare number (LID or phone): the
// participant of a message key must be a JID, and the wrong one makes
// WhatsApp ignore a revoke without any error.
async function resolveGroupParticipant(groupJid, participant, participantAlt) {
    if (String(participant).includes('@')) {
        return participant;
    }
    const wanted = new Set([bareNumber(participant), bareNumber(participantAlt)].filter(Boolean));
    let metadata = null;
    try {
        metadata = await sock.groupMetadata(groupJid);
    } catch (err) {
        console.warn(`[Baileys Outbound] Could not read group ${groupJid} metadata: ${err.message}`);
    }
    for (const member of (metadata && metadata.participants) || []) {
        const ids = [member.id, member.lid, member.phoneNumber].filter(Boolean);
        if (ids.some((id) => wanted.has(bareNumber(id)))) {
            return member.id;
        }
    }
    const suffix = metadata && metadata.addressingMode === 'pn' ? 's.whatsapp.net' : 'lid';
    return `${bareNumber(participant)}@${suffix}`;
}

app.post('/delete', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    // from_me=false + participant (the sender) deletes someone else's message
    // in a group, which only works when this account is a group admin.
    // participant/participant_alt may be bare numbers (as message_history
    // stores them): they are resolved to the member's JID in the group.
    const { message_id, jid, from_me, participant, participant_alt } = req.body;
    if (!message_id) {
        return res.status(400).json({ error: 'Missing message_id parameter' });
    }

    const targetJid = ensureJidSuffix(jid || ownJid);

    try {
        console.log(`[Baileys Outbound] Deleting message ${message_id} in ${targetJid}`);
        const key = {
            remoteJid: targetJid,
            id: message_id,
            fromMe: from_me !== false
        };
        if (participant) {
            key.participant = await resolveGroupParticipant(targetJid, participant, participant_alt);
        }
        await sock.sendMessage(targetJid, { delete: key });
        res.json({ status: 'deleted', target: targetJid, message_id });
    } catch (err) {
        console.error(`Failed to delete message ${message_id} via Baileys:`, err);
        res.status(500).json({ error: 'Failed to delete message', details: err.message || err.toString() });
    }
});

// Groups the account participates in: [{ jid, subject }]. Read-only; used by
// the voice agent channel to find a group by name.
app.get('/groups', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }
    try {
        const groups = await sock.groupFetchAllParticipating();
        const list = Object.values(groups || {}).map(g => ({ jid: g.id, subject: g.subject || '' }));
        res.json({ groups: list });
    } catch (err) {
        console.error('Failed to list groups via Baileys:', err);
        res.status(500).json({ error: 'Failed to list groups', details: err.message || err.toString() });
    }
});

app.post('/group_subject', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { jid, subject } = req.body;
    if (!jid || !subject) {
        return res.status(400).json({ error: 'Missing jid or subject parameter' });
    }

    try {
        console.log(`[Baileys Outbound] Renaming group ${jid} to: ${subject}`);
        await sock.groupUpdateSubject(jid, subject);
        res.json({ status: 'renamed', target: jid, subject });
    } catch (err) {
        console.error(`Failed to rename group ${jid} via Baileys:`, err);
        res.status(500).json({ error: 'Failed to rename group', details: err.message || err.toString() });
    }
});

app.post('/send_file', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { file_path, mimetype, file_name, caption, jid } = req.body;
    if (!file_path) {
        return res.status(400).json({ error: 'Missing file_path parameter' });
    }

    const targetJid = ensureJidSuffix(jid || ownJid);

    clearTyping(targetJid);

    try {
        console.log(`[Baileys Outbound File] to ${targetJid}: ${file_path}`);
        
        const fileBuffer = await fs.promises.readFile(file_path);
        let messagePayload = {};
        
        if (mimetype && mimetype.startsWith('image/')) {
            messagePayload = {
                image: fileBuffer,
                mimetype: mimetype,
                fileName: file_name || 'image'
            };
        } else if (mimetype && mimetype.startsWith('video/')) {
            messagePayload = {
                video: fileBuffer,
                mimetype: mimetype,
                fileName: file_name || 'video'
            };
        } else if ((mimetype && mimetype.startsWith('audio/')) || /\.(ogg|opus|mp3|m4a|aac|wav)$/i.test(file_path)) {
            // .ogg/.opus go as a voice note (PTT); other audio as a playable audio message
            const isVoice = /\.(ogg|opus)$/i.test(file_path) || (mimetype || '').includes('ogg') || (mimetype || '').includes('opus');
            messagePayload = isVoice
                ? { audio: fileBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }
                : { audio: fileBuffer, mimetype: mimetype && mimetype.startsWith('audio/') ? mimetype : 'audio/mpeg' };
        } else {
            messagePayload = {
                document: fileBuffer,
                mimetype: mimetype || 'application/octet-stream',
                fileName: file_name || 'file'
            };
        }

        if (caption && !messagePayload.audio) {
            messagePayload.caption = caption;
        }

        const sentMsg = await sock.sendMessage(targetJid, messagePayload);
        rememberSentMessage(sentMsg);
        const msgKey = sentMsg && sentMsg.key ? sentMsg.key.id : null;
        if (msgKey) {
            botSentMsgIds.add(msgKey);
            if (botSentMsgIds.size > 1000) botSentMsgIds.clear();
        }
        if (!msgKey) {
            // No message id returned -> the message was NOT actually accepted/delivered
            // by the WhatsApp servers (e.g. the bot is no longer a member of the group,
            // or the group session keys are not loaded). Surface it as a failure so the
            // agent never reports a false "sent successfully".
            console.error(`[Baileys Outbound File] No message id returned for ${targetJid} -> delivery NOT confirmed`);
            return res.status(502).json({ error: 'Message not accepted by WhatsApp (no message id returned)', target: targetJid });
        }
        console.log(`[Baileys Outbound File] Delivered to ${targetJid} (${targetJid.endsWith('@g.us') ? 'group' : 'chat'}) msgId=${msgKey}`);
        res.json({ status: 'sent', target: targetJid, message_id: msgKey });
    } catch (err) {
        console.error('Failed to send file via Baileys:', err);
        res.status(500).json({ error: 'Failed to send file', details: err.message || err.toString() });
    }
});

app.post('/send_audio', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { file_path, jid } = req.body;
    if (!file_path) {
        return res.status(400).json({ error: 'Missing file_path parameter' });
    }

    const targetJid = ensureJidSuffix(jid || ownJid);

    clearTyping(targetJid);

    try {
        console.log(`[Baileys Outbound Audio] to ${targetJid}: ${file_path}`);
        const messagePayload = {
            audio: { url: file_path },
            mimetype: 'audio/ogg; codecs=opus', // Correct mimetype for ogg/opus PTT
            ptt: true
        };

        const sentMsg = await sock.sendMessage(targetJid, messagePayload);
        rememberSentMessage(sentMsg);
        if (sentMsg && sentMsg.key && sentMsg.key.id) {
            botSentMsgIds.add(sentMsg.key.id);
            if (botSentMsgIds.size > 1000) botSentMsgIds.clear();
        }
        
        try {
            fs.unlinkSync(file_path);
        } catch(e) {
            console.error(`Failed to delete temp audio file: ${file_path}`, e);
        }

        res.json({ status: 'sent', target: targetJid });
    } catch (err) {
        console.error('Failed to send audio via Baileys:', err);
        res.status(500).json({ error: 'Failed to send audio' });
    }
});

app.post('/send_poll', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { question, options, selectable_count, jid } = req.body;
    if (!question || typeof question !== 'string' || !question.trim()) {
        return res.status(400).json({ error: 'Missing or invalid question parameter' });
    }

    if (!Array.isArray(options) || options.length < 2) {
        return res.status(400).json({ error: 'options must be an array with at least 2 items' });
    }

    const cleanedOptions = options.map(opt => String(opt).trim()).filter(Boolean);
    if (cleanedOptions.length < 2) {
        return res.status(400).json({ error: 'options must contain at least 2 non-empty choices' });
    }

    const targetJid = ensureJidSuffix(jid || ownJid);
    clearTyping(targetJid);

    try {
        console.log(`[Baileys Outbound Poll] to ${targetJid}: "${question}" with ${cleanedOptions.length} options`);
        const pollPayload = {
            poll: {
                name: question.trim(),
                values: cleanedOptions,
                selectableCount: Number(selectable_count) || 1
            }
        };

        const sentMsg = await sock.sendMessage(targetJid, pollPayload);
        rememberSentMessage(sentMsg);
        const msgKey = sentMsg && sentMsg.key ? sentMsg.key.id : null;
        if (msgKey) {
            botSentMsgIds.add(msgKey);
            if (botSentMsgIds.size > 1000) botSentMsgIds.clear();
        }

        if (!msgKey) {
            console.error(`[Baileys Outbound Poll] No message id returned for ${targetJid} -> delivery NOT confirmed`);
            return res.status(502).json({ error: 'Message not accepted by WhatsApp (no message id returned)', target: targetJid });
        }

        console.log(`[Baileys Outbound Poll] Delivered to ${targetJid} msgId=${msgKey}`);
        res.json({ status: 'sent', target: targetJid, message_id: msgKey });
    } catch (err) {
        console.error('Failed to send poll via Baileys:', err);
        res.status(500).json({ error: 'Failed to send poll', details: err.message || err.toString() });
    }
});

app.post('/presence', async (req, res) => {
    if (!sock || !ownJid) {
        return res.status(503).json({ error: 'WhatsApp client is not ready' });
    }

    const { state, jid } = req.body;
    if (!state) {
        return res.status(400).json({ error: 'Missing state parameter' });
    }

    const targetJid = ensureJidSuffix(jid || ownJid);

    try {
        console.log(`[Baileys Presence] Sending ${state} to ${targetJid}`);
        
        if (state === 'composing' || state === 'recording') {
            clearTyping(targetJid);
            
            const sendUpdate = async () => {
                try {
                    await sock.presenceSubscribe(targetJid);
                    await sock.sendPresenceUpdate(state, targetJid);
                } catch (e) {
                    console.error('Interval presence error:', e.message);
                }
            };
            
            await sendUpdate();
            typingIntervals[targetJid] = setInterval(sendUpdate, 10000);
            typingTimeouts[targetJid] = setTimeout(() => {
                clearTyping(targetJid);
            }, 3 * 60 * 1000);
        } else {
            clearTyping(targetJid);
            await sock.presenceSubscribe(targetJid);
            await sock.sendPresenceUpdate(state, targetJid);
        }

        res.json({ status: 'sent', target: targetJid, state: state });
    } catch (err) {
        console.error('Failed to send presence via Baileys:', err);
        res.status(500).json({ error: 'Failed to send presence' });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Baileys Outbound Bridge listening on port ${PORT}`);
});

connectToWhatsApp();
