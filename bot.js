/**
 * BICF Seat Booker (UniMi) — Cloud Telegram Bot Edition (with Interactive GUI Buttons)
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
// 2. TELEGRAM BOT SETUP & AUTOMATIC GUI MENU REGISTRATION
// ============================================================================

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN';
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

// Automatically register the slash command menu in Telegram on startup
bot.setMyCommands([
    { command: 'status', description: '⚙️ View current settings & control panel' },
    { command: 'booknow', description: '🚀 Run the booking job right now' },
    { command: 'setslots', description: '🕒 Manage slots interactively with buttons' },
    { command: 'settimes', description: '⏰ Choose login & booking times with buttons' },
    { command: 'toggle', description: '📅 Enable/disable daily 07:00 auto-booking' },
    { command: 'dryrun', description: '🧪 Toggle dry-run test mode ON/OFF' },
    { command: 'logs', description: '📋 View recent activity logs' },
    { command: 'setcreds', description: '🔐 Set UniMi login' }
]).catch(err => console.error('Failed to set bot commands:', err.message));

// Track interactive wizard state per chat (e.g., pending slot start time or credential input)
const userSession = {};

// Persistent bottom reply keyboard so you can tap buttons instead of typing
const MAIN_REPLY_KEYBOARD = {
    keyboard: [
        [{ text: '🚀 Book Now' }, { text: '⚙️ Status' }],
        [{ text: '🕒 Manage Slots' }, { text: '⏰ Schedule Times' }],
        [{ text: '📅 Toggle Auto-Book' }, { text: '🧪 Toggle Dry Run' }],
        [{ text: '🔐 Set Credentials' }, { text: '📋 View Logs' }]
    ],
    resize_keyboard: true,
    is_persistent: true
};

// Inline buttons attached to the Status card
function getInlineControlKeyboard() {
    return {
        inline_keyboard: [
            [
                { text: '🚀 Run Booking Now', callback_data: 'cmd_booknow' },
                { text: '🔄 Refresh Status', callback_data: 'cmd_status' }
            ],
            [
                { text: '🕒 Manage Slots', callback_data: 'menu_slots' },
                { text: '⏰ Schedule Times', callback_data: 'menu_times' }
            ],
            [
                { text: state.enabled ? '🟢 Auto-Book: ON' : '🔴 Auto-Book: OFF', callback_data: 'cmd_toggle' },
                { text: state.dryRun ? '🧪 Dry Run: ON' : '🚀 Mode: LIVE', callback_data: 'cmd_dryrun' }
            ],
            [
                { text: '🔐 Set Credentials', callback_data: 'menu_creds' },
                { text: '📋 Activity Logs', callback_data: 'cmd_logs' }
            ]
        ]
    };
}

// Interactive Slot Manager Keyboard
function buildSlotsMenuPayload() {
    const slotLines = state.slots.length
        ? state.slots.map((s, idx) => `${idx + 1}. 🕒 *${s.start}* for *${s.hours}h*`).join('\n')
        : '_No slots configured! Add one below._';

    const text =
        `🕒 *Interactive Slot Manager*\n\n` +
        `*Current Slots to Book:*\n${slotLines}\n\n` +
        `Tap a ❌ button below to remove a slot, or tap *➕ Add New Slot* to pick a start time and duration:`;

    const rows = state.slots.map((s, idx) => ([
        { text: `❌ Remove #${idx + 1}: ${s.start} (${s.hours}h)`, callback_data: `slot_del_${idx}` }
    ]));

    rows.push([
        { text: '➕ Add New Slot', callback_data: 'slot_add_start' },
        { text: '🔄 Reset to Default', callback_data: 'slot_reset' }
    ]);
    rows.push([
        { text: '⬅️ Back to Control Panel', callback_data: 'cmd_status' }
    ]);

    return { text, reply_markup: { inline_keyboard: rows } };
}

// Grid of library start times (08:30 to 19:30)
function buildSlotStartPickerPayload() {
    const times = [
        '08:30', '09:00', '09:30', '10:00',
        '10:30', '11:00', '11:30', '12:00',
        '12:30', '13:00', '13:30', '14:00',
        '14:30', '15:00', '15:30', '16:00',
        '16:30', '17:00', '17:30', '18:00',
        '18:30', '19:00', '19:30', '20:00'
    ];

    const rows = [];
    for (let i = 0; i < times.length; i += 4) {
        rows.push(
            times.slice(i, i + 4).map(t => ({
                text: `🕒 ${t}`,
                callback_data: `slot_pick_time_${t}`
            }))
        );
    }
    rows.push([{ text: '⬅️ Cancel', callback_data: 'menu_slots' }]);

    return {
        text: `🕒 *Step 1 of 2: Choose Slot Start Time*\n\nTap the time you want your reservation to start:`,
        reply_markup: { inline_keyboard: rows }
    };
}

// Grid of durations (1h to 10h)
function buildSlotHoursPickerPayload(chosenStart) {
    const hours = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const rows = [];
    for (let i = 0; i < hours.length; i += 5) {
        rows.push(
            hours.slice(i, i + 5).map(h => ({
                text: `⏳ ${h}h`,
                callback_data: `slot_pick_hr_${h}`
            }))
        );
    }
    rows.push([{ text: '⬅️ Back to Start Times', callback_data: 'slot_add_start' }]);

    return {
        text: `⏳ *Step 2 of 2: Choose Duration*\n\nStart time selected: *${chosenStart}*\nHow many hours do you want to book?`,
        reply_markup: { inline_keyboard: rows }
    };
}

// Interactive Schedule Times Menu (OpenAt & BookAt)
function buildTimesMenuPayload() {
    const text =
        `⏰ *Schedule Times Manager (Italian Time)*\n\n` +
        `• *1. Warm-up & Login Time:* \`${state.openAt}\`\n` +
        `  _(When the bot opens Chrome and logs in to UniMi)_\n\n` +
        `• *2. Start Booking Time:* \`${state.bookAt}\`\n` +
        `  _(When the bot reloads the calendar & grabs your seat)_\n\n` +
        `Tap a button below to choose a new time from a list:`;

    const openOptions = ['06:50', '06:55', '06:58', '06:59'];
    const bookOptions = ['07:00', '07:01', '07:05', '07:15'];

    const rows = [
        openOptions.map(t => ({
            text: `${state.openAt === t ? '✅ ' : ''}Login ${t}`,
            callback_data: `time_set_open_${t}`
        })),
        bookOptions.map(t => ({
            text: `${state.bookAt === t ? '✅ ' : ''}Book ${t}`,
            callback_data: `time_set_book_${t}`
        })),
        [
            { text: '🔍 More Login Times...', callback_data: 'time_more_open' },
            { text: '🔍 More Book Times...', callback_data: 'time_more_book' }
        ],
        [
            { text: '🔄 Reset to 06:55 & 07:00', callback_data: 'time_reset' }
        ],
        [
            { text: '⬅️ Back to Control Panel', callback_data: 'cmd_status' }
        ]
    ];

    return { text, reply_markup: { inline_keyboard: rows } };
}

function buildExtendedTimePicker(type) {
    const isLogin = type === 'open';
    const presets = isLogin
        ? [
            '06:30', '06:40', '06:45', '06:50',
            '06:52', '06:54', '06:55', '06:56',
            '06:57', '06:58', '06:59', '07:00',
            '07:25', '07:55', '08:25', '08:55'
        ]
        : [
            '06:59', '07:00', '07:01', '07:02',
            '07:03', '07:05', '07:10', '07:15',
            '07:30', '08:00', '08:30', '09:00'
        ];

    const currentVal = isLogin ? state.openAt : state.bookAt;
    const rows = [];
    for (let i = 0; i < presets.length; i += 4) {
        rows.push(
            presets.slice(i, i + 4).map(t => ({
                text: `${currentVal === t ? '✅ ' : ''}${t}`,
                callback_data: `time_set_${isLogin ? 'open' : 'book'}_${t}`
            }))
        );
    }
    rows.push([{ text: '⬅️ Back to Schedule Menu', callback_data: 'menu_times' }]);

    return {
        text: isLogin
            ? `⏰ *Choose Warm-up & Login Time*\nCurrent: \`${state.openAt}\``
            : `⏰ *Choose Start Booking Time*\nCurrent: \`${state.bookAt}\``,
        reply_markup: { inline_keyboard: rows }
    };
}

async function notifyUser(text, screenshotBuffer = null) {
    addLog(text);
    if (!state.chatId) return;
    try {
        if (screenshotBuffer) {
            await bot.sendPhoto(state.chatId, screenshotBuffer, { caption: `🔔 ${text}` });
        } else {
            await bot.sendMessage(state.chatId, `🔔 *BICF Seat Booker*\n${text}`, {
                parse_mode: 'Markdown',
                reply_markup: MAIN_REPLY_KEYBOARD
            });
        }
    } catch (err) {
        console.error('Telegram notification error:', err.message);
    }
}

// ============================================================================
// 3. CORE BOOKING ENGINE (Exact port of content.js state machine)
// ============================================================================

let isJobRunning = false;

async function startJob(reason = 'manual') {
    if (isJobRunning) {
        await notifyUser('⚠️ A booking job is already running.');
        return;
    }

    if (!state.user || !state.pass) {
        await notifyUser('⚠️ UniMi credentials are not set! Send:\n`/setcreds name.surname@studenti.unimi.it yourpassword`');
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

        while (job.phase !== 'done') {
            await sleep(500);

            try {
                const slot = state.slots[job.i];
                if (!slot) {
                    await finishJob();
                    break;
                }

                const label = `${slot.start} for ${slot.hours}h`;
                const baseBookTime = isManual ? Date.now() : atTimeMs(state.bookAt);
                const deadline = (isManual ? job.phaseSince : baseBookTime) + state.giveUpAfterMin * 60000;
                const url = page.url();

                const domState = await page.evaluate(() => {
                    const challenge = [...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"]')].some(
                        f => f.getBoundingClientRect().height > 100 &&
                            (typeof f.checkVisibility === 'function'
                                ? f.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                                : f.offsetParent !== null)
                    );
                    return { challenge };
                }).catch(() => ({ challenge: false }));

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

                // 1. UniMi CAS Login Page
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

                // 2. Portal Home after login: Redirect to Calendar
                if (!/\/prenota\//.test(url)) {
                    await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    continue;
                }

                // 3. Calendar Page: Wait for 07:00, pick duration, day & slot
                if (/\/prenota\/calendario\//.test(url)) {
                    if (!isManual && Date.now() < atTimeMs(state.bookAt)) {
                        if (job.phase !== 'waiting') {
                            addLog(`Logged in, waiting for ${state.bookAt}`);
                            setJob({ phase: 'waiting' });
                        }
                        continue;
                    }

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

                        if (!clickedDay) continue;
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

                // 4. "Insert your data" (/prenota/dati)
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

                // 5. Summary (/prenota/riepilogo)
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

                // 6. Done Page (/prenota/confirmed)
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
// 5. HELPER FUNCTIONS FOR GUI RESPONSES
// ============================================================================

function parseAndSaveSlots(chatId, raw) {
    const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
    const parsedSlots = [];

    for (const part of parts) {
        const m = part.match(/^(\d{1,2}:\d{2})\s+(\d+)$/);
        if (m) {
            const [h, min] = m[1].split(':');
            parsedSlots.push({ start: `${h.padStart(2, '0')}:${min}`, hours: Number(m[2]) });
        }
    }

    if (!parsedSlots.length) {
        bot.sendMessage(
            chatId,
            `⚠️ Invalid format. Please send your slots like this:\n\`13:00 1, 14:00 6\``,
            { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
        );
        return false;
    }

    state.slots = parsedSlots;
    saveConfig(state);

    const formatted = state.slots.map(s => `${s.start} for ${s.hours}h`).join(', ');
    bot.sendMessage(chatId, `✅ Slots updated:\n\`${formatted}\``, {
        parse_mode: 'Markdown',
        reply_markup: MAIN_REPLY_KEYBOARD
    });
    return true;
}

function parseAndSaveTimes(chatId, raw) {
    const m = raw.trim().match(/^(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})$/);
    if (!m) {
        bot.sendMessage(
            chatId,
            `⚠️ Invalid format. Please send OpenTime and BookTime separated by a space, like this:\n\`06:55 07:00\``,
            { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
        );
        return false;
    }
    const fmt = (t) => {
        const [h, min] = t.split(':');
        return `${h.padStart(2, '0')}:${min}`;
    };
    state.openAt = fmt(m[1]);
    state.bookAt = fmt(m[2]);
    saveConfig(state);
    bot.sendMessage(
        chatId,
        `⏰ Schedule updated:\n• Open & Log in at: \`${state.openAt}\`\n• Book at: \`${state.bookAt}\` (Europe/Rome)`,
        { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
    );
    return true;
}

function parseAndSaveCreds(chatId, messageId, raw) {
    const m = raw.trim().match(/^(\S+)\s+(.+)$/);
    if (!m) {
        bot.sendMessage(
            chatId,
            `⚠️ Invalid format. Please send your UniMi email and password separated by a space:\n\`name.surname@studenti.unimi.it yourpassword\``,
            { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
        );
        return false;
    }
    state.chatId = String(chatId);
    state.user = m[1].trim();
    state.pass = m[2].trim();
    saveConfig(state);

    if (messageId) {
        bot.deleteMessage(chatId, messageId).catch(() => {});
    }

    bot.sendMessage(
        chatId,
        `✅ UniMi credentials saved for \`${state.user}\`.\n_(Your password message was deleted for privacy)_`,
        { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
    );
    return true;
}

function promptForSlots(chatId) {
    pendingInput[chatId] = 'slots';
    const current = state.slots.map(s => `${s.start} ${s.hours}`).join(', ');
    bot.sendMessage(
        chatId,
        `🕒 *Change Booking Slots*\n\nCurrent slots: \`${current}\`\n\nReply with your new slots in the format \`HH:MM hours\` (separated by commas if multiple).\nExample:\n\`13:00 1, 14:00 6\`\n\n_(Or send /cancel to abort)_`,
        { parse_mode: 'Markdown' }
    );
}

function promptForTimes(chatId) {
    pendingInput[chatId] = 'times';
    bot.sendMessage(
        chatId,
        `⏰ *Change Daily Schedule*\n\nCurrent schedule: Open at \`${state.openAt}\`, Book at \`${state.bookAt}\`\n\nReply with the new *Open Time* and *Book Time* separated by a space.\nExample:\n\`06:55 07:00\`\n\n_(Or send /cancel to abort)_`,
        { parse_mode: 'Markdown' }
    );
}

function promptForCreds(chatId) {
    pendingInput[chatId] = 'creds';
    bot.sendMessage(
        chatId,
        `🔐 *Set UniMi Credentials*\n\nReply with your UniMi email and password separated by a space.\nExample:\n\`name.surname@studenti.unimi.it mypassword123\`\n\n_(Your message will be automatically deleted right after saving, or send /cancel to abort)_`,
        { parse_mode: 'Markdown' }
    );
}

function buildStatusText() {
    const slotList = state.slots.map(s => `• \`${s.start}\` for \`${s.hours}h\``).join('\n');
    return (
        `⚙️ *BICF Seat Booker Control Panel*\n\n` +
        `• *Auto-Book Enabled:* ${state.enabled ? '🟢 Yes' : '🔴 No'}\n` +
        `• *Open & Login At:* \`${state.openAt}\` (Italian time)\n` +
        `• *Booking Opens At:* \`${state.bookAt}\` (Italian time)\n` +
        `• *Give Up After:* \`${state.giveUpAfterMin} min\`\n` +
        `• *Area / Service:* \`Area ${state.area} / Service ${state.service} (BICF 1° Piano)\`\n` +
        `• *Booking Mode:* ${state.dryRun ? '🧪 DRY RUN (Test only)' : '🚀 LIVE (Books real seat)'}\n` +
        `• *UniMi User:* \`${state.user || 'Not set'}\`\n` +
        `• *UniMi Pass:* \`${state.pass ? '••••••••' : 'Not set'}\`\n\n` +
        `*Configured Slots:*\n${slotList}`
    );
}

function sendStatusPanel(chatId) {
    state.chatId = String(chatId);
    saveConfig(state);
    bot.sendMessage(chatId, buildStatusText(), {
        parse_mode: 'Markdown',
        reply_markup: getInlineControlKeyboard()
    });
}

function sendLogs(chatId) {
    const recent = (state.logs || []).slice(-15).reverse().join('\n') || 'No activity yet.';
    bot.sendMessage(chatId, `📋 *Recent Activity Logs:*\n\`\`\`\n${recent}\n\`\`\``, {
        parse_mode: 'Markdown',
        reply_markup: MAIN_REPLY_KEYBOARD
    });
}

// ============================================================================
// 6. TELEGRAM COMMANDS & GUI BUTTON HANDLERS
// ============================================================================

bot.onText(/^\/start/, (msg) => {
    delete pendingInput[msg.chat.id];
    state.chatId = String(msg.chat.id);
    saveConfig(state);

    const welcomeText =
        `📚 *BICF Seat Booker (UniMi Cloud Bot)*\n` +
        `Books *Biblioteca BICF, 1° Piano Last Minute* automatically every morning.\n\n` +
        `✅ Your Telegram Chat ID (\`${state.chatId}\`) is linked!\n` +
        `👇 Use the *Menu button* or the *clickable buttons below* to control your bot without typing!`;

    bot.sendMessage(msg.chat.id, welcomeText, {
        parse_mode: 'Markdown',
        reply_markup: MAIN_REPLY_KEYBOARD
    }).then(() => {
        sendStatusPanel(msg.chat.id);
    });
});

// Handle bottom Reply Keyboard button taps & interactive credential reply
bot.on('message', (msg) => {
    if (!msg.text || msg.text.startsWith('/')) return;

    const chatId = msg.chat.id;
    state.chatId = String(chatId);
    const text = msg.text.trim();

    // Check if the user is replying with credentials after tapping "🔐 Set Credentials"
    if (userSession[chatId]?.awaitingCreds && !['🚀 Book Now', '⚙️ Status', '🕒 Manage Slots', '⏰ Schedule Times', '📅 Toggle Auto-Book', '🧪 Toggle Dry Run', '🔐 Set Credentials', '📋 View Logs'].includes(text)) {
        const parts = text.split(/\s+/);
        if (parts.length >= 2 && parts[0].includes('@')) {
            state.user = parts[0].trim();
            state.pass = parts.slice(1).join(' ').trim();
            saveConfig(state);
            delete userSession[chatId].awaitingCreds;
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            bot.sendMessage(
                chatId,
                `✅ UniMi credentials saved for \`${state.user}\`!\n_(Your message was automatically deleted for privacy)_`,
                { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
            );
            return;
        } else {
            bot.sendMessage(
                chatId,
                `⚠️ Please send your email and password separated by a space, like this:\n\`name.surname@studenti.unimi.it mypassword\``,
                { parse_mode: 'Markdown' }
            );
            return;
        }
    }

    switch (text) {
        case '🚀 Book Now':
            saveConfig(state);
            startJob('manual');
            break;
        case '⚙️ Status':
            sendStatusPanel(chatId);
            break;
        case '🕒 Manage Slots': {
            const payload = buildSlotsMenuPayload();
            bot.sendMessage(chatId, payload.text, {
                parse_mode: 'Markdown',
                reply_markup: payload.reply_markup
            });
            break;
        }
        case '⏰ Schedule Times': {
            const payload = buildTimesMenuPayload();
            bot.sendMessage(chatId, payload.text, {
                parse_mode: 'Markdown',
                reply_markup: payload.reply_markup
            });
            break;
        }
        case '📅 Toggle Auto-Book':
            state.enabled = !state.enabled;
            saveConfig(state);
            bot.sendMessage(
                chatId,
                `📅 Daily automatic booking is now *${state.enabled ? '🟢 ENABLED' : '🔴 DISABLED'}*.`,
                { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
            );
            break;
        case '🧪 Toggle Dry Run':
            state.dryRun = !state.dryRun;
            saveConfig(state);
            bot.sendMessage(
                chatId,
                `🧪 Dry run mode is now *${state.dryRun ? 'ON (stops before holding seat)' : 'OFF (books for real)'}*.`,
                { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
            );
            break;
        case '🔐 Set Credentials':
            userSession[chatId] = { ...userSession[chatId], awaitingCreds: true };
            bot.sendMessage(
                chatId,
                `🔐 *Set UniMi Credentials*\n\nReply to this message with your UniMi email and password separated by a space:\n\`name.surname@studenti.unimi.it yourpassword\`\n\n_(Your message will be deleted immediately after saving)_`,
                { parse_mode: 'Markdown' }
            );
            break;
        case '📋 View Logs':
            sendLogs(chatId);
            break;
    }
});

// Handle Inline Button clicks (Status card, Slot Picker, and Schedule Time Picker)
bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    const data = query.data;
    state.chatId = String(chatId);

    const editPanel = (payload) => {
        bot.editMessageText(payload.text, {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: 'Markdown',
            reply_markup: payload.reply_markup
        }).catch(() => {});
    };

    // --- Main Control Actions ---
    if (data === 'cmd_booknow') {
        await bot.answerCallbackQuery(query.id, { text: '🚀 Starting booking job...' });
        startJob('manual');
        return;
    }
    if (data === 'cmd_logs') {
        await bot.answerCallbackQuery(query.id);
        sendLogs(chatId);
        return;
    }
    if (data === 'menu_creds') {
        userSession[chatId] = { ...userSession[chatId], awaitingCreds: true };
        await bot.answerCallbackQuery(query.id);
        bot.sendMessage(
            chatId,
            `🔐 *Set UniMi Credentials*\n\nSend your UniMi email and password separated by a space:\n\`name.surname@studenti.unimi.it yourpassword\``,
            { parse_mode: 'Markdown' }
        );
        return;
    }

    // --- Interactive Slot Manager ---
    if (data === 'menu_slots') {
        await bot.answerCallbackQuery(query.id);
        editPanel(buildSlotsMenuPayload());
        return;
    }
    if (data.startsWith('slot_del_')) {
        const idx = Number(data.replace('slot_del_', ''));
        if (!Number.isNaN(idx) && state.slots[idx]) {
            const removed = state.slots.splice(idx, 1)[0];
            saveConfig(state);
            await bot.answerCallbackQuery(query.id, { text: `Removed ${removed.start} (${removed.hours}h)` });
        }
        editPanel(buildSlotsMenuPayload());
        return;
    }
    if (data === 'slot_reset') {
        state.slots = [
            { start: '13:00', hours: 1 },
            { start: '14:00', hours: 6 }
        ];
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, { text: 'Slots reset to defaults!' });
        editPanel(buildSlotsMenuPayload());
        return;
    }
    if (data === 'slot_add_start') {
        await bot.answerCallbackQuery(query.id);
        editPanel(buildSlotStartPickerPayload());
        return;
    }
    if (data.startsWith('slot_pick_time_')) {
        const chosenStart = data.replace('slot_pick_time_', '');
        userSession[chatId] = { ...userSession[chatId], pendingSlotStart: chosenStart };
        await bot.answerCallbackQuery(query.id, { text: `Start time: ${chosenStart}` });
        editPanel(buildSlotHoursPickerPayload(chosenStart));
        return;
    }
    if (data.startsWith('slot_pick_hr_')) {
        const hours = Number(data.replace('slot_pick_hr_', ''));
        const start = userSession[chatId]?.pendingSlotStart || '14:00';
        state.slots.push({ start, hours });
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, { text: `✅ Added ${start} for ${hours}h!` });
        editPanel(buildSlotsMenuPayload());
        return;
    }

    // --- Interactive Schedule Times Manager ---
    if (data === 'menu_times') {
        await bot.answerCallbackQuery(query.id);
        editPanel(buildTimesMenuPayload());
        return;
    }
    if (data === 'time_more_open') {
        await bot.answerCallbackQuery(query.id);
        editPanel(buildExtendedTimePicker('open'));
        return;
    }
    if (data === 'time_more_book') {
        await bot.answerCallbackQuery(query.id);
        editPanel(buildExtendedTimePicker('book'));
        return;
    }
    if (data.startsWith('time_set_open_')) {
        state.openAt = data.replace('time_set_open_', '');
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, { text: `⏰ Login time set to ${state.openAt}` });
        editPanel(buildTimesMenuPayload());
        return;
    }
    if (data.startsWith('time_set_book_')) {
        state.bookAt = data.replace('time_set_book_', '');
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, { text: `⏰ Booking time set to ${state.bookAt}` });
        editPanel(buildTimesMenuPayload());
        return;
    }
    if (data === 'time_reset') {
        state.openAt = '06:55';
        state.bookAt = '07:00';
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, { text: 'Reset to 06:55 & 07:00!' });
        editPanel(buildTimesMenuPayload());
        return;
    }

    // --- Status Toggles ---
    if (data === 'cmd_toggle') {
        state.enabled = !state.enabled;
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, {
            text: `Auto-Book: ${state.enabled ? 'ENABLED' : 'DISABLED'}`
        });
    } else if (data === 'cmd_dryrun') {
        state.dryRun = !state.dryRun;
        saveConfig(state);
        await bot.answerCallbackQuery(query.id, {
            text: `Dry Run: ${state.dryRun ? 'ON' : 'OFF (Live)'}`
        });
    } else if (data === 'cmd_status') {
        await bot.answerCallbackQuery(query.id, { text: 'Control Panel updated!' });
    }

    // Update the inline status message in-place
    editPanel({
        text: buildStatusText(),
        reply_markup: getInlineControlKeyboard()
    });
});

// /setcreds (works both when tapped bare from the Menu or with arguments)
bot.onText(/^\/setcreds(?:\s+(\S+)\s+(.+))?$/, (msg, match) => {
    const chatId = msg.chat.id;
    state.chatId = String(chatId);

    if (!match[1] || !match[2]) {
        userSession[chatId] = { ...userSession[chatId], awaitingCreds: true };
        bot.sendMessage(
            chatId,
            `🔐 *Set UniMi Credentials*\n\nReply with your UniMi email and password separated by a space:\n\`name.surname@studenti.unimi.it yourpassword\``,
            { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
        );
        return;
    }

    state.user = match[1].trim();
    state.pass = match[2].trim();
    saveConfig(state);

    bot.deleteMessage(chatId, msg.message_id).catch(() => {});

    bot.sendMessage(
        chatId,
        `✅ UniMi credentials saved for \`${state.user}\`.\n_(Your password message was deleted for privacy)_`,
        { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
    );
});

// /setslots (opens interactive button picker when tapped from Menu, or parses text if provided)
bot.onText(/^\/setslots(?:\s+(.+))?$/, (msg, match) => {
    const chatId = msg.chat.id;
    state.chatId = String(chatId);

    if (!match[1]) {
        const payload = buildSlotsMenuPayload();
        bot.sendMessage(chatId, payload.text, {
            parse_mode: 'Markdown',
            reply_markup: payload.reply_markup
        });
        return;
    }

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
        const payload = buildSlotsMenuPayload();
        bot.sendMessage(chatId, payload.text, {
            parse_mode: 'Markdown',
            reply_markup: payload.reply_markup
        });
        return;
    }

    state.slots = parsedSlots;
    saveConfig(state);

    const payload = buildSlotsMenuPayload();
    bot.sendMessage(chatId, `✅ *Slots Updated!*\n\n` + payload.text, {
        parse_mode: 'Markdown',
        reply_markup: payload.reply_markup
    });
});

// /settimes (opens interactive button picker when tapped from Menu, or parses text if provided)
bot.onText(/^\/settimes(?:\s+(\d{2}:\d{2})\s+(\d{2}:\d{2}))?$/, (msg, match) => {
    const chatId = msg.chat.id;
    state.chatId = String(chatId);

    if (!match[1] || !match[2]) {
        const payload = buildTimesMenuPayload();
        bot.sendMessage(chatId, payload.text, {
            parse_mode: 'Markdown',
            reply_markup: payload.reply_markup
        });
        return;
    }

    state.openAt = match[1];
    state.bookAt = match[2];
    saveConfig(state);

    const payload = buildTimesMenuPayload();
    bot.sendMessage(chatId, `✅ *Schedule Updated!*\n\n` + payload.text, {
        parse_mode: 'Markdown',
        reply_markup: payload.reply_markup
    });
});

// /dryrun
bot.onText(/\/dryrun/, (msg) => {
    state.dryRun = !state.dryRun;
    saveConfig(state);
    bot.sendMessage(
        msg.chat.id,
        `🧪 Dry run mode is now *${state.dryRun ? 'ON (stops before holding seat)' : 'OFF (books for real)'}*.`,
        { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
    );
});

// /toggle
bot.onText(/\/toggle/, (msg) => {
    state.enabled = !state.enabled;
    saveConfig(state);
    bot.sendMessage(
        msg.chat.id,
        `📅 Daily automatic booking is now *${state.enabled ? '🟢 ENABLED' : '🔴 DISABLED'}*.`,
        { parse_mode: 'Markdown', reply_markup: MAIN_REPLY_KEYBOARD }
    );
});

// /status
bot.onText(/\/status/, (msg) => {
    sendStatusPanel(msg.chat.id);
});

// /logs
bot.onText(/\/logs/, (msg) => {
    sendLogs(msg.chat.id);
});

// /booknow
bot.onText(/\/booknow/, (msg) => {
    state.chatId = String(msg.chat.id);
    saveConfig(state);
    startJob('manual');
});

console.log('🤖 BICF Seat Booker (UniMi) Telegram Bot is running (Timezone: Europe/Rome)...');
