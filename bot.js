/**
 * BICF Seat Booker (UniMi) — Cloud Telegram Bot Edition
 * 
 * Exact port of your Chrome Extension (background.js + content.js + options.js)
 * into a 24/7 cloud-ready Node.js Telegram Bot using Puppeteer.
 * 
 * Dependencies required:
 * npm install node-telegram-bot-api node-cron puppeteer dotenv
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const puppeteer = require('puppeteer');

// Set process timezone to Italian time so all Date calculations match your extension
process.env.TZ = 'Europe/Rome';

// ============================================================================
// 0. CLOUD KEEP-ALIVE HTTP SERVER (For Render / Koyeb / Railway)
// ============================================================================
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('BICF Seat Booker Bot is awake and running!\n');
}).listen(PORT, () => {
    console.log(`🌐 Health-check server listening on port ${PORT}`);
});

// ============================================================================
// 1. CONFIGURATION & PERSISTENT STATE (Ported from background.js)
// ============================================================================

const PORTAL = 'https://prenotabiblio.sba.unimi.it/portalePlanning/biblio';
const CONFIG_FILE = path.join(__dirname, 'bicf-config.json');

const DEFAULTS = {
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    enabled: true,
    openAt: '06:55',          // open the tab and log in (Italian time)
    bookAt: '07:00',          // booking opens (Italian time)
    giveUpAfterMin: 20,       // stop retrying this many minutes after bookAt
    area: 25,                 // Biblioteca BICF
    service: 50,              // BICF- 1° Piano, Last Minute
    slots: [
        { start: '13:00', hours: 1 },
        { start: '14:00', hours: 6 }
    ],
    dryRun: false,            // true = stop at the "Insert your data" step, never hold or book
    user: process.env.UNIMI_USER || '',
    pass: process.env.UNIMI_PASS || '',
    logs: []
};

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            return { ...DEFAULTS, ...saved };
        }
    } catch (e) {
        console.error('Failed to read config file, using defaults:', e.message);
    }
    return { ...DEFAULTS };
}

function saveConfig(cfg) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to save config file:', e.message);
    }
}

let state = loadConfig();

function addLog(msg) {
    const entry = `${new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' })}  ${msg}`;
    console.log('[BICF booker]', entry);
    state.logs = [...(state.logs || []), entry].slice(-200);
    saveConfig(state);
}

const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const atTimeMs = (hmString) => {
    const [h, m] = hmString.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.getTime();
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ============================================================================
// 2. TELEGRAM BOT SETUP
// ============================================================================

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN';
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

async function notifyUser(text, screenshotBuffer = null) {
    addLog(text);
    if (!state.chatId) return;
    try {
        if (screenshotBuffer) {
            await bot.sendPhoto(state.chatId, screenshotBuffer, { caption: `🔔 ${text}` });
        } else {
            await bot.sendMessage(state.chatId, `🔔 *BICF Seat Booker*\n${text}`, { parse_mode: 'Markdown' });
        }
    } catch (err) {
        console.error('Telegram notification error:', err.message);
    }
}

// ============================================================================
// 3. CORE BOOKING ENGINE (Exact port of content.js state machine)
// ============================================================================

let isJobRunning = false;

/**
 * Runs the complete booking job across all configured slots.
 * @param {string} reason - 'scheduled' | 'manual'
 */
async function startJob(reason = 'manual') {
    if (isJobRunning) {
        await notifyUser('⚠️ A booking job is already running.');
        return;
    }

    if (!state.user || !state.pass) {
        await notifyUser('⚠️ UniMi credentials are not set! Use `/setcreds <email> <password>` first.');
        return;
    }

    isJobRunning = true;
    const isManual = reason === 'manual';

    const job = {
        date: todayStr(),
        i: 0,
        phase: 'start',
        loginTried: false,
        loginWarned: false,
        captchaWarned: false,
        dryRun: state.dryRun,
        results: [],
        phaseSince: Date.now(),
        tries: 0
    };

    const setJob = (patch) => {
        if (patch.phase && patch.phase !== job.phase) {
            job.phaseSince = Date.now();
        }
        Object.assign(job, patch);
    };

    await notifyUser(`🚀 Run started (${reason})${job.dryRun ? ' [dry run]' : ''}`);

    let browser = null;
    try {
        browser = await puppeteer.launch({
            headless: 'new',
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--window-size=1280,900'
            ]
        });

        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 900 });
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
        );

        const calendarUrl = `${PORTAL}/prenota/calendario/${state.service}/${state.area}`;
        await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

        // Finish helper (mirrors finish() in content.js)
        const finishJob = async () => {
            const ok = job.results.filter(r => r.ok).map(r => r.label);
            const bad = job.results.filter(r => !r.ok).map(r => `${r.label} (${r.why})`);
            const summary =
                (job.dryRun ? '[Dry run] ' : '') +
                (ok.length ? `✅ Booked: ${ok.join(', ')}. ` : '') +
                (bad.length ? `❌ Not booked: ${bad.join(', ')}.` : '');

            let finalShot = null;
            try {
                finalShot = await page.screenshot({ fullPage: false });
            } catch (_) {}

            await notifyUser(`Run finished. ${summary || 'Done.'}`, finalShot);
            setJob({ phase: 'done' });
        };

        // Advance to next slot helper (mirrors nextSlot() in content.js)
        const nextSlot = async (result) => {
            job.results.push(result);
            const nextIndex = job.i + 1;
            setJob({ i: nextIndex, phase: 'start', captchaWarned: false });

            if (nextIndex >= state.slots.length) {
                await finishJob();
                return;
            }
            await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        };

        // Main 500ms polling loop (mirrors setInterval(tick, 500) in content.js)
        while (job.phase !== 'done') {
            await sleep(500);

            try {
                const slot = state.slots[job.i];
                if (!slot) {
                    await finishJob();
                    break;
                }

                const label = `${slot.start} for ${slot.hours}h`;
                // If triggered manually after deadline, give it giveUpAfterMin from now; otherwise use bookAt + giveUpAfterMin
                const baseBookTime = isManual ? Date.now() : atTimeMs(state.bookAt);
                const deadline = (isManual ? job.phaseSince : baseBookTime) + state.giveUpAfterMin * 60000;
                const url = page.url();

                // Inspect DOM state just like content.js
                const domState = await page.evaluate(() => {
                    const challenge = [...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"]')].some(
                        f => f.getBoundingClientRect().height > 100 &&
                            (typeof f.checkVisibility === 'function'
                                ? f.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                                : f.offsetParent !== null)
                    );
                    return { challenge };
                }).catch(() => ({ challenge: false }));

                // Check if Google is showing a picture challenge
                if (domState.challenge && !job.captchaWarned) {
                    setJob({ captchaWarned: true });
                    const shot = await page.screenshot().catch(() => null);
                    await notifyUser(
                        `⚠️ Google is showing a reCAPTCHA picture challenge during slot "${label}". Since CAPTCHA bypassing is disabled, aborting this slot.`,
                        shot
                    );
                    await nextSlot({ label, ok: false, why: 'captcha challenge shown' });
                    continue;
                }

                // Stuck too long in one phase (> 180s): reload calendar
                if (
                    !['waiting', 'done'].includes(job.phase) &&
                    !domState.challenge &&
                    Date.now() - (job.phaseSince || 0) > 180000 &&
                    !/cas\.unimi\.it/.test(url)
                ) {
                    if (Date.now() > deadline) {
                        await nextSlot({ label, ok: false, why: 'gave up' });
                        continue;
                    }
                    addLog(`Stuck in phase ${job.phase}, reloading calendar`);
                    setJob({ phase: 'start' });
                    await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    continue;
                }

                // ------------------------------------------------------------
                // 1. UniMi CAS Login Page (/cas.unimi.it/)
                // ------------------------------------------------------------
                if (/cas\.unimi\.it/.test(url)) {
                    const hasLoginInputs = await page.evaluate(() => {
                        return !!(document.querySelector('#username') && document.querySelector('#password'));
                    }).catch(() => false);

                    if (!hasLoginInputs) continue;

                    if (job.loginTried) {
                        if (Date.now() - job.phaseSince < 15000) continue;
                        if (!job.loginWarned) {
                            setJob({ loginWarned: true });
                            const shot = await page.screenshot().catch(() => null);
                            await notifyUser('❌ Automatic login to UniMi failed or was rejected. Check your credentials with `/setcreds`.', shot);
                            setJob({ phase: 'done' });
                            break;
                        }
                        continue;
                    }

                    // Only ever one automatic login attempt to avoid locking the account
                    setJob({ loginTried: true, phase: 'login' });
                    addLog('Logging in to UniMi');

                    await page.evaluate((uVal) => {
                        const fill = (el, v) => {
                            el.focus();
                            el.value = v;
                            el.dispatchEvent(new Event('input', { bubbles: true }));
                            el.dispatchEvent(new Event('change', { bubbles: true }));
                        };
                        const u = document.querySelector('#username');
                        fill(u, uVal);
                        u.blur();
                        u.dispatchEvent(new Event('blur', { bubbles: true }));
                    }, state.user);

                    await sleep(800);

                    await Promise.all([
                        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
                        page.evaluate((pVal) => {
                            const fill = (el, v) => {
                                el.focus();
                                el.value = v;
                                el.dispatchEvent(new Event('input', { bubbles: true }));
                                el.dispatchEvent(new Event('change', { bubbles: true }));
                            };
                            const p = document.querySelector('#password');
                            fill(p, pVal);
                            if (p.form && p.form.requestSubmit) {
                                p.form.requestSubmit();
                            } else if (p.form) {
                                p.form.submit();
                            }
                        }, state.pass)
                    ]);
                    continue;
                }

                // ------------------------------------------------------------
                // 2. Portal Home after login: Redirect to Calendar
                // ------------------------------------------------------------
                if (!/\/prenota\//.test(url)) {
                    await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    continue;
                }

                // ------------------------------------------------------------
                // 3. Calendar Page: Wait for 07:00, pick duration, day & slot
                // ------------------------------------------------------------
                if (/\/prenota\/calendario\//.test(url)) {
                    // Wait until 07:00 (unless triggered via /booknow after 07:00)
                    if (!isManual && Date.now() < atTimeMs(state.bookAt)) {
                        if (job.phase !== 'waiting') {
                            addLog(`Logged in, waiting for ${state.bookAt}`);
                            setJob({ phase: 'waiting' });
                        }
                        continue;
                    }

                    // Fresh reload right at 07:00:00
                    if (job.phase === 'waiting') {
                        setJob({ phase: 'start' });
                        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                        continue;
                    }

                    if (Date.now() > deadline) {
                        await nextSlot({ label, ok: false, why: 'no free seat before give-up time' });
                        continue;
                    }

                    const hasDurata = await page.evaluate(() => !!document.querySelector('#durata')).catch(() => false);
                    if (!hasDurata) continue;

                    const wantSeconds = String(slot.hours * 3600);

                    if (job.phase !== 'day') {
                        // Set #durata if needed
                        const changedDur = await page.evaluate((want) => {
                            const dur = document.querySelector('#durata');
                            if (dur && dur.value !== want) {
                                dur.value = want;
                                dur.dispatchEvent(new Event('change', { bubbles: true }));
                                return true;
                            }
                            return false;
                        }, wantSeconds).catch(() => false);

                        if (changedDur) {
                            await sleep(1500);
                        }

                        // Click today's day cell in the calendar
                        const dayNum = new Date().getDate();
                        const clickedDay = await page.evaluate((day) => {
                            const visible = el => !!(el && el.offsetParent !== null);
                            const cells = [...document.querySelectorAll('.calendar *')].filter(
                                e => e.children.length === 0 && (e.innerText || '').trim() === String(day) && visible(e)
                            );
                            if (!cells.length) return false;
                            (day <= 14 ? cells[0] : cells[cells.length - 1]).click();
                            return true;
                        }, dayNum).catch(() => false);

                        if (!clickedDay) continue; // Calendar still loading
                        setJob({ phase: 'day', tries: (job.tries || 0) + 1 });
                        continue;
                    }

                    if (job.phase === 'day') {
                        const chipAction = await page.evaluate((startStr) => {
                            const chips = [...document.querySelectorAll('.chip')].filter(
                                e => (e.getAttribute('aria-label') || '').startsWith(startStr)
                            );
                            if (!chips.length) return { status: 'missing' };
                            const chip = chips[0];
                            if (chip.classList.contains('reserved')) return { status: 'reserved' };
                            if (chip.classList.contains('not-available')) return { status: 'not-available' };
                            chip.click();
                            return { status: 'clicked' };
                        }, slot.start).catch(() => ({ status: 'missing' }));

                        if (chipAction.status === 'missing') {
                            if (Date.now() - job.phaseSince > 6000) {
                                setJob({ phase: 'start' });
                                await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                            }
                            continue;
                        }

                        if (chipAction.status === 'reserved') {
                            addLog(`You already have a booking at ${slot.start}, skipping`);
                            await nextSlot({ label: `${label} (already yours)`, ok: true });
                            continue;
                        }

                        if (chipAction.status === 'not-available') {
                            if (Date.now() - job.phaseSince > 4000) {
                                setJob({ phase: 'start' });
                                await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                            }
                            continue;
                        }

                        if (chipAction.status === 'clicked') {
                            addLog(`Selecting ${label}`);
                            setJob({ phase: 'slot' });
                            continue;
                        }
                    }
                    continue;
                }

                // ------------------------------------------------------------
                // 4. "Insert your data" (/prenota/dati)
                // ------------------------------------------------------------
                if (/\/prenota\/dati/.test(url)) {
                    if (job.dryRun) {
                        addLog(`[Dry run] reached the details step for ${label}; stopping before the seat is held`);
                        await nextSlot({ label, ok: true });
                        continue;
                    }

                    if (job.phase !== 'summary') {
                        const clickedNext = await page.evaluate(() => {
                            const byText = (sel, re) =>
                                [...document.querySelectorAll(sel)].filter(e => re.test((e.innerText || '').trim()));
                            const next = byText('a.btn, button', /^next$|^avanti$/i)[0];
                            if (next) {
                                next.click();
                                return true;
                            }
                            return false;
                        }).catch(() => false);

                        if (clickedNext) {
                            setJob({ phase: 'summary' });
                        }
                    }
                    continue;
                }

                // ------------------------------------------------------------
                // 5. Summary (/prenota/riepilogo) - Wait for hold & press Confirm
                // ------------------------------------------------------------
                if (/\/prenota\/riepilogo/i.test(url)) {
                    if (job.phase === 'confirming') continue;

                    const clickedConfirm = await page.evaluate(() => {
                        const visible = el => !!(el && el.offsetParent !== null);
                        const byText = (sel, re) =>
                            [...document.querySelectorAll(sel)].filter(e => re.test((e.innerText || '').trim()));
                        const btn = byText('button, a.btn', /^(confirm|conferma)/i).find(
                            b => visible(b) && !b.disabled && !b.classList.contains('disabled')
                        );
                        if (!btn) return false;
                        btn.click();
                        return true;
                    }).catch(() => false);

                    if (clickedConfirm) {
                        addLog(`Confirming ${label}`);
                        setJob({ phase: 'confirming' });
                    }
                    continue;
                }

                // ------------------------------------------------------------
                // 6. Done Page (/prenota/confirmed)
                // ------------------------------------------------------------
                if (/\/prenota\/confirmed/i.test(url)) {
                    addLog(`Booked ${label}`);
                    await nextSlot({ label, ok: true });
                    continue;
                }
            } catch (stepErr) {
                addLog(`Step warning: ${stepErr.message}`);
            }
        }
    } catch (err) {
        await notifyUser(`❌ Fatal error during job: ${err.message}`);
    } finally {
        isJobRunning = false;
        if (browser) {
            await browser.close().catch(() => {});
        }
    }
}

// ============================================================================
// 4. CRON SCHEDULER (Checks every minute against state.openAt in Europe/Rome)
// ============================================================================

let lastTriggeredDate = '';

cron.schedule('* * * * *', () => {
    if (!state.enabled) return;

    const now = new Date();
    const currentHM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const today = todayStr();

    if (currentHM === state.openAt && lastTriggeredDate !== today) {
        lastTriggeredDate = today;
        startJob('scheduled');
    }
}, {
    scheduled: true,
    timezone: 'Europe/Rome'
});

// ============================================================================
// 5. TELEGRAM COMMAND HANDLERS (Mirrors options.html / options.js controls)
// ============================================================================

bot.onText(/\/start/, (msg) => {
    state.chatId = String(msg.chat.id);
    saveConfig(state);

    const text =
        `📚 *BICF Seat Booker (UniMi Cloud Bot)*\n` +
        `Books *Biblioteca BICF, 1° Piano Last Minute* automatically every morning.\n\n` +
        `✅ Your Telegram Chat ID (\`${state.chatId}\`) is linked!\n\n` +
        `*Commands:*\n` +
        `• \`/setcreds <email> <password>\` — Set your UniMi login\n` +
        `• \`/setslots 13:00 1, 14:00 6\` — Set slots (start & hours)\n` +
        `• \`/settimes <openAt> <bookAt>\` — e.g. \`/settimes 06:55 07:00\`\n` +
        `• \`/dryrun\` — Toggle dry-run mode on/off\n` +
        `• \`/toggle\` — Enable/disable daily automatic booking\n` +
        `• \`/booknow\` — Run the booking job right now\n` +
        `• \`/status\` — View current configuration\n` +
        `• \`/logs\` — View recent activity logs`;

    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
});

// /setcreds name.surname@studenti.unimi.it password
bot.onText(/\/setcreds (\S+)\s+(.+)/, (msg, match) => {
    state.chatId = String(msg.chat.id);
    state.user = match[1].trim();
    state.pass = match[2].trim();
    saveConfig(state);

    // Delete message containing password for security
    bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});

    bot.sendMessage(
        msg.chat.id,
        `✅ UniMi credentials saved for \`${state.user}\`.\n_(Your password message was deleted for privacy)_`,
        { parse_mode: 'Markdown' }
    );
});

// /setslots 13:00 1, 14:00 6
bot.onText(/\/setslots (.+)/, (msg, match) => {
    const raw = match[1];
    const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
    const parsedSlots = [];

    for (const part of parts) {
        const m = part.match(/^(\d{2}:\d{2})\s+(\d+)$/);
        if (m) {
            parsedSlots.push({ start: m[1], hours: Number(m[2]) });
        }
    }

    if (!parsedSlots.length) {
        bot.sendMessage(
            msg.chat.id,
            `⚠️ Invalid format. Use:\n\`/setslots 13:00 1, 14:00 6\``,
            { parse_mode: 'Markdown' }
        );
        return;
    }

    state.slots = parsedSlots;
    saveConfig(state);

    const formatted = state.slots.map(s => `${s.start} for ${s.hours}h`).join(', ');
    bot.sendMessage(msg.chat.id, `✅ Slots updated:\n\`${formatted}\``, { parse_mode: 'Markdown' });
});

// /settimes 06:55 07:00
bot.onText(/\/settimes (\d{2}:\d{2})\s+(\d{2}:\d{2})/, (msg, match) => {
    state.openAt = match[1];
    state.bookAt = match[2];
    saveConfig(state);
    bot.sendMessage(
        msg.chat.id,
        `⏰ Schedule updated:\n• Open & Log in at: \`${state.openAt}\`\n• Book at: \`${state.bookAt}\` (Europe/Rome)`,
        { parse_mode: 'Markdown' }
    );
});

// /dryrun
bot.onText(/\/dryrun/, (msg) => {
    state.dryRun = !state.dryRun;
    saveConfig(state);
    bot.sendMessage(
        msg.chat.id,
        `🧪 Dry run mode is now *${state.dryRun ? 'ON (stops before holding seat)' : 'OFF (books for real)'}*.`,
        { parse_mode: 'Markdown' }
    );
});

// /toggle
bot.onText(/\/toggle/, (msg) => {
    state.enabled = !state.enabled;
    saveConfig(state);
    bot.sendMessage(
        msg.chat.id,
        `📅 Daily automatic booking is now *${state.enabled ? '🟢 ENABLED' : '🔴 DISABLED'}*.`,
        { parse_mode: 'Markdown' }
    );
});

// /status
bot.onText(/\/status/, (msg) => {
    state.chatId = String(msg.chat.id);
    saveConfig(state);

    const slotList = state.slots.map(s => `• \`${s.start}\` for \`${s.hours}h\``).join('\n');
    const statusText =
        `⚙️ *BICF Seat Booker Status*\n\n` +
        `• *Auto-Book Enabled:* ${state.enabled ? '🟢 Yes' : '🔴 No'}\n` +
        `• *Open & Login At:* \`${state.openAt}\` (Italian time)\n` +
        `• *Booking Opens At:* \`${state.bookAt}\` (Italian time)\n` +
        `• *Give Up After:* \`${state.giveUpAfterMin} min\`\n` +
        `• *Area / Service:* \`Area ${state.area} / Service ${state.service} (BICF 1° Piano)\`\n` +
        `• *Dry Run Mode:* ${state.dryRun ? '🧪 ON' : '🚀 OFF (Live)'}\n` +
        `• *UniMi User:* \`${state.user || 'Not set'}\`\n` +
        `• *UniMi Pass:* \`${state.pass ? '••••••••' : 'Not set'}\`\n\n` +
        `*Configured Slots:*\n${slotList}`;

    bot.sendMessage(msg.chat.id, statusText, { parse_mode: 'Markdown' });
});

// /logs
bot.onText(/\/logs/, (msg) => {
    const recent = (state.logs || []).slice(-15).reverse().join('\n') || 'No activity yet.';
    bot.sendMessage(msg.chat.id, `📋 *Recent Activity Logs:*\n\`\`\`\n${recent}\n\`\`\``, { parse_mode: 'Markdown' });
});

// /booknow
bot.onText(/\/booknow/, (msg) => {
    state.chatId = String(msg.chat.id);
    saveConfig(state);
    startJob('manual');
});

console.log('🤖 BICF Seat Booker (UniMi) Telegram Bot is running (Timezone: Europe/Rome)...');
