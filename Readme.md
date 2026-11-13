# 📚 BICF Seat Booker (UniMi) — Telegram Cloud Bot Edition

An automated, 24/7 cloud-ready Telegram Bot powered by **Node.js** and **Puppeteer (Headless Chrome)** that books your daily study seat at **Biblioteca BICF (1° Piano, Last Minute)** on the University of Milan (`prenotabiblio.sba.unimi.it`) portal.

No need to leave your laptop open overnight—deploy this bot to a cloud server (like Render, Railway, or a VPS) and control your slots, schedule, dry-run tests, and credentials directly from Telegram using interactive buttons.

---

## ✨ Features

* **⏰ Two-Stage Morning Schedule (`Europe/Rome` Timezone):**
  * **Warm-up & Login (`06:55` default):** Opens a headless Chrome session, logs into UniMi CAS (`cas.unimi.it`), and waits on the booking calendar page.
  * **Instant Booking (`07:00` default):** Reloads the calendar at `07:00:00`, selects the duration, clicks today's date, picks your desired time slots, and confirms the reservation.
* **🔄 Smart Retry Loop:** If seats haven't been released yet or are temporarily unavailable, the bot reloads and retries for up to **20 minutes** (`giveUpAfterMin`).
* **🎛️ Full Interactive Telegram GUI:**
  * Persistent bottom keyboard and inline control panels—no need to memorize or type slash commands.
  * **Interactive Slot Picker:** Add or remove multiple booking slots (e.g., `13:00` for `1h`, `14:00` for `6h`) by tapping start times and durations from a button grid.
  * **Interactive Schedule Picker:** Change your warm-up login time and booking start time with one tap.
* **🧪 Dry-Run Mode:** Test your login, calendar navigation, and slot selection at any time without actually holding or booking a seat.
* **📸 Visual Proof:** Automatically sends a screenshot of the final confirmation (or error state) directly to your Telegram chat.
* **🔒 Privacy-First Credentials:** When you send your UniMi email and password via Telegram, the bot immediately deletes your message from the chat history.

---

## 📁 Repository Structure

```text
├── bot.js          # Main Telegram bot, Puppeteer booking engine, and HTTP health-check server
├── package.json    # Node.js dependencies and start script
├── Dockerfile      # Pre-configured Puppeteer + Chrome container for cloud deployment
└── README.md       # Project documentation and setup instructions
```

---

## 🤖 Step 1: Create Your Telegram Bot

1. Open Telegram and search for [**@BotFather**](https://t.me/BotFather).
2. Send `/newbot` and follow the prompts to choose a display name and username (ending in `bot`).
3. Copy the **HTTP API Token** provided by `@BotFather`.
4. *(Optional)* To manually configure the slash command menu in `@BotFather`, send `/setcommands`, select your bot, and paste:
   ```text
   status - ⚙️ View current settings & control panel
   booknow - 🚀 Run the booking job right now
   setslots - 🕒 Manage slots interactively with buttons
   settimes - ⏰ Choose login & booking times with buttons
   toggle - 📅 Enable/disable daily 07:00 auto-booking
   dryrun - 🧪 Toggle dry-run test mode ON/OFF
   logs - 📋 View recent activity logs
   setcreds - 🔐 Set UniMi login
   ```
   *(Note: `bot.js` also registers this menu automatically on startup via `bot.setMyCommands()`).*

---

## 💻 Step 2: Run & Test Locally (Optional)

If you want to test the bot on your computer before deploying to the cloud:

1. **Install Node.js** (v18+ recommended).
2. **Clone this repository and install dependencies:**
   ```bash
   git clone https://github.com/mehranyom/bicfbot.git
   cd bicfbot
   npm install
   ```
3. **Start the bot with your Telegram token:**
   * **macOS / Linux:**
     ```bash
     TELEGRAM_TOKEN="your_telegram_bot_token" npm start
     ```
   * **Windows (PowerShell):**
     ```powershell
     $env:TELEGRAM_TOKEN="your_telegram_bot_token"; npm start
     ```
4. Open your bot in Telegram, send `/start`, configure your credentials via **🔐 Set Credentials**, turn on **🧪 Toggle Dry Run**, and tap **🚀 Book Now** to watch it test-run!
5. **Important:** Press `Ctrl + C` in your terminal to stop the local bot before deploying to the cloud so both instances don't poll Telegram at the same time (`409 Conflict`).

---

## ☁️ Step 3: Deploy 24/7 to Render.com (Free Tier)

### 1. Create the Web Service on Render
1. Push `bot.js`, `package.json`, and `Dockerfile` to your GitHub repository (keep the repository **Private**).
2. Log in to [**Render.com**](https://render.com/) and click **New +** $\rightarrow$ **Web Service**.
3. Connect your GitHub repository (`bicfbot`).
4. Configure the service settings:
   * **Name:** `bicfbot`
   * **Runtime / Environment:** `Docker`
   * **Instance Type:** `Free` (or `Starter` if you want dedicated 24/7 uptime without an external pinger)

### 2. Add Environment Variables
In your Render service dashboard, go to the **Environment** tab and add:

| Key | Value | Description |
| :--- | :--- | :--- |
| `TELEGRAM_TOKEN` | `123456:ABC-DEF...` | **(Required)** Your bot token from `@BotFather`. |
| `UNIMI_USER` | `name.surname@studenti.unimi.it` | *(Recommended)* Your UniMi email so it persists across container restarts. |
| `UNIMI_PASS` | `your_password` | *(Recommended)* Your UniMi password. |
| `TELEGRAM_CHAT_ID` | `123456789` | *(Recommended)* Your numeric Telegram Chat ID (shown when you send `/start` to the bot). |

Click **Save Changes** and wait ~2 minutes for Render to build the Docker image and show `==> Your service is live 🎉`.

---

## ⚡ Step 4: Keep Your Free Cloud Server Awake at 06:50 AM

Render's free tier spins down web services after 15 minutes of inactivity. Because `bot.js` includes a built-in HTTP health-check server on `PORT` (`10000`), you can keep it awake for free using [**cron-job.org**](https://cron-job.org/):

1. Create a free account at [**cron-job.org**](https://cron-job.org/).
2. Click **Create Cronjob**:
   * **Title:** `BICF Bot Keep-Alive`
   * **URL:** `https://bicfbot.onrender.com` *(use your actual Render URL)*
   * **Execution Schedule:** Every **10 minutes** (or daily at `06:50` `Europe/Rome` time).
3. Save the cronjob. Your bot will now be guaranteed awake every morning before `06:55 AM`.

---

## 📱 Step 5: Using the Telegram Bot Interface

Once deployed, open your bot in Telegram and send `/start`. You can control everything using the buttons at the bottom of your screen or on the status message:

| Button / Command | What It Does |
| :--- | :--- |
| **⚙️ Status** (`/status`) | Displays your current configuration, active mode, credentials status, and inline control buttons. |
| **🚀 Book Now** (`/booknow`) | Immediately launches Headless Chrome and runs the booking workflow for your configured slots. |
| **🕒 Manage Slots** (`/setslots`) | Opens an interactive menu to remove existing slots or add new slots by tapping a start time (`08:30`–`20:00`) and duration (`1h`–`10h`). You can also type `/setslots 13:00 1, 14:00 6`. |
| **⏰ Schedule Times** (`/settimes`) | Opens an interactive button grid to pick your daily **Warm-up & Login Time** (`openAt`, default `06:55`) and **Start Booking Time** (`bookAt`, default `07:00`). |
| **📅 Toggle Auto-Book** (`/toggle`) | Enables (`🟢 ON`) or disables (`🔴 OFF`) the automatic daily morning run. |
| **🧪 Toggle Dry Run** (`/dryrun`) | Switches between **🧪 DRY RUN** (stops at the `/prenota/dati` step before holding a seat) and **🚀 LIVE** (confirms and books the seat). |
| **🔐 Set Credentials** (`/setcreds`) | Prompts you to reply with `email password` (or send `/setcreds email password`). Automatically deletes your message from the chat after saving. |
| **📋 View Logs** (`/logs`) | Shows the last 15 timestamped actions from the bot's internal activity log. |

---

## 🛠️ Troubleshooting

* **`ETELEGRAM: 409 Conflict: terminated by other getUpdates request`**
  * **Cause:** Two instances of your bot are running with the same `TELEGRAM_TOKEN` at the same time (e.g., your laptop terminal is still running `node bot.js` while Render is also running it, or Render is briefly transitioning between an old and new container during deployment).
  * **Fix:** Stop any local terminal instance (`Ctrl + C`). If it happens during a Render deploy, it resolves automatically within 30–60 seconds once the old container shuts down.
* **`Could not find Chrome` Error**
  * **Cause:** Puppeteer's cache path didn't match the container user.
  * **Fix:** Use the included `Dockerfile`, which switches to `USER pptruser` prior to running `npm install && npx puppeteer browsers install chrome`.
* **Settings Reset After Render Redeploy**
  * **Cause:** Free cloud containers have an ephemeral filesystem, so `bicf-config.json` resets when a new image is deployed.
  * **Fix:** Set `UNIMI_USER`, `UNIMI_PASS`, and `TELEGRAM_CHAT_ID` in Render's **Environment Variables** tab so your credentials and chat link are loaded automatically on every boot.
