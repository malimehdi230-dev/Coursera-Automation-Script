# Coursera Automation Suite (Tampermonkey Userscripts)

A modular pair of browser automation userscripts built for **Tampermonkey** that demonstrate systematic DOM state machines, verified UI pipelines, Gemini API integration, and cross-domain userscript storage across Coursera and LinkedIn.

> **⚠️ IMPORTANT DISCLAIMER — EDUCATIONAL & RESEARCH PURPOSES ONLY**
>
> This repository and its scripts are provided **strictly for educational, research, and technical demonstration purposes** (such as studying SPA DOM automation, state-machine design, and LLM-assisted browser agents).
>
> * **Academic Integrity & Terms of Service:** Automating coursework, quizzes, or graded assignments violates the [Coursera Honor Code](https://www.coursera.support/s/article/209818863-Coursera-Honor-Code) and [Coursera Terms of Use](https://www.coursera.org/about/terms). Using automation on LinkedIn may also violate the [LinkedIn User Agreement](https://www.linkedin.com/legal/user-agreement).
> * **Use at Your Own Risk:** Account suspension, certificate revocation, or loss of access may result from running automation on live accounts. The author assumes **no liability** for any misuse, damages, or policy violations resulting from the use of this code.
> * **API Key Security:** **Never commit your personal Gemini API key or private account identifiers into a public repository.** Always leave `CONFIG.quiz.apiKey` empty in source code and enter your key at runtime through the script's control panel.

---

## Included Scripts

| Script | Version | Purpose |
| :--- | :---: | :--- |
| **`coursera-auto-advance.user.js`** | `v6.0` | Systematic course navigator: handles videos, lecture downloads, readings, ungraded plugins/widgets, quizzes (with Gemini API & Smart Submit), Coach Dialogues, progress ledger, catch-up, watchdog recovery, and CSV reporting. |
| **`coursera-linkedin-certifier.user.js`** | `v1.0` | Companion cross-domain script: detects Coursera certificate completion pages, downloads the certificate (PDF/image), opens LinkedIn's *Add license or certification* modal pre-filled, attaches the downloaded document as Media, and saves. |

---

## Key Features

### 1. Coursera Auto-Advance (`v6.0`)
* **Per-Item Pipeline:** Non-re-entrant loop that inspects each lesson type (`video`, `reading`, `quiz`, `smart`, `stop`, `idle`) and enforces settle delays after SPA navigation so stale DOM elements never trigger false skips.
* **Video & Numbered Lecture Downloads:** Detects fresh `<video>` elements, extracts direct `.mp4` URLs, triggers sequential numbered downloads (`001 - Title.mp4`) via `GM_download` (compatible with browser downloads and IDM), seeks to the end, and verifies completion.
* **Readings & Ungraded Plugins:** Scrolls nested containers to the bottom, clicks **Mark as completed** on readings, discussions, and ungraded widgets/plugins, and confirms completion before advancing.
* **Gemini API Quiz Solver & Smart Submit:**
  * Auto-starts or resumes assignments (`Start` / `Resume` / `Continue`).
  * Scrapes single-choice radios, multi-select checkboxes, and short-answer/numeric inputs.
  * Auto-routes API calls across Google AI Studio and Vertex AI Express endpoints with automatic model fallback and route caching.
  * Checks Honor Code checkboxes (and fills legal-name confirmation boxes when shown).
  * Uses topmost hit-testing (`document.elementFromPoint`) to reliably click both the page **Submit** button and the foreground **"Ready to submit?"** modal confirmation button, with Gemini AI escalation if an unexpected validation snag occurs.
  * Strictly waits for the **`Your grade: XX%`** result banner before clicking the blue **`Next item →`** button.
* **Smart Gemini Page Agent:** Handles **Coach Dialogues** (`/coach/`) and unrecognized interactive pages by taking structured DOM snapshots (visible text, buttons, inputs, choices) and iteratively reasoning through actions (`click`, `type_and_submit`, `select`, `scroll`, `wait`, `done`).
* **Progress Ledger, Catch-Up & Watchdog:** Persists per-course item states in `localStorage`, exports a CSV report (`📋 Report`), returns to earlier unfinished items (`↩ Catch-up`), and reloads hung pages via a heartbeat watchdog.

### 2. Coursera → LinkedIn Auto-Certifier (`v1.0`)
* **Automatic Detection:** Watches for Coursera's `Congratulations!` certificate modal and `/account/accomplishments/` pages.
* **Official File Download:** Attempts Coursera's PDF certificate endpoint first, falling back to high-resolution certificate images, and saves a local copy to your Downloads folder.
* **Cross-Domain LinkedIn Bridge:** Transfers the certificate metadata and file binary via Tampermonkey storage (`GM_setValue` / `GM_getValue`)—works even when your Coursera email and LinkedIn email are different, as long as both are signed in within the same browser profile.
* **Zero-Dialog Media Attachment:** Intercepts LinkedIn's file input before the OS file picker opens, injects the downloaded certificate `File` via `DataTransfer`, clicks **Apply**, and optionally clicks **Save**.

---

## How It Works

### Main Course Pipeline (`v6.0`)

```text
[URL / SPA Navigation]
        │
        ▼ (1.5s settle guard to unmount stale DOM)
[Classify Item Type]
   ├── video    ──► Acquire fresh player ─► Download MP4 ─► Seek to end ─► Verify complete ─► Next
   ├── reading  ──► Wait for heading ─► Scroll containers ─► Mark as completed ─► Verify ─► Next
   │                 (escalates to Smart AI if completion isn't confirmed)
   ├── quiz     ──► Wait for Start / Questions / Result
   │                 ├─ Start/Resume ─► Scrape MCQs & text ─► Gemini JSON ─► Fill answers
   │                 ├─ Check Honor Code ─► Click Submit ─► Topmost Modal Confirm
   │                 ├─ (Smart Gemini Submit fallback if blocked)
   │                 └─ Wait for "Your grade: XX%" ─► Click blue "Next item →"
   └── smart    ──► Snapshot main DOM ─► Gemini Action Loop (Coach Dialogues / unknown pages)
```

### Certificate Bridge (`v1.0`)

```text
[Coursera Certificate Page]
   ├─ Extract metadata (Name, Org, Date, Cert ID, Verify URL)
   ├─ Fetch PDF / high-res image via GM_xmlhttpRequest & download locally
   ├─ Save { meta, base64File } to Tampermonkey cross-site storage
   └─ Open LinkedIn /profile/add?... in new tab
            │
            ▼
[LinkedIn Profile Modal]
   ├─ Verify target profile slug safety guard
   ├─ Verify pre-filled fields (Name, Org, Issue Date, Credential ID/URL)
   ├─ Click "+ Add media" ─► Inject File via DataTransfer ─► Click "Apply"
   └─ Click "Save" & record Cert ID as completed
```

---

## Prerequisites

1. **Browser:** Google Chrome, Brave, Edge, or Firefox (desktop).
2. **Userscript Manager:** [Tampermonkey](https://www.tampermonkey.net/) browser extension.
3. **Gemini API Key:** A key from [Google AI Studio](https://aistudio.google.com/) or Vertex AI Express Mode (required for quiz solving and the Smart Page Agent).
4. *(Optional for Lecture Downloads)* In **Tampermonkey Settings → Downloads**, set Download Mode to **Browser API** and whitelist `*.mp4` if prompted.

---

## Installation & Setup

1. Install **Tampermonkey** in your browser.
2. Open the **Tampermonkey Dashboard** and click the **`+`** tab to create a new script.
3. Copy the contents of `coursera-auto-advance.user.js`, paste it into the editor, and press **`Ctrl + S`** to save.
4. *(Optional)* Repeat steps 2–3 for `coursera-linkedin-certifier.user.js`.
   * Inside `coursera-linkedin-certifier.user.js`, update `CONFIG.linkedinProfileSlug` to match the slug in your LinkedIn URL (`https://www.linkedin.com/in/<your-slug>/`), or set it to `''` to disable the profile safety check.
5. Open any Coursera course lesson (`https://www.coursera.org/learn/...`). The floating **`Coursera Auto v6.0`** panel will appear in the top-right corner.
6. Click **`🔑 Key`** on the panel, paste your Gemini API key, and click **`🧪 Test Key`**.
   * When Tampermonkey displays a cross-origin `@connect` prompt for `generativelanguage.googleapis.com` or `aiplatform.googleapis.com`, click **Always allow domain**.
   * Wait for the green confirmation banner: `✅ Key OK (...)`.

---

## Control Panel Reference

| Button | Function |
| :--- | :--- |
| **`⏸ Pause` / `▶ Resume`** | Pauses or resumes the main loop and watchdog (persisted across reloads). |
| **`⏭ Skip`** | Manually clicks Coursera's *Next item* button and marks current videos stale. |
| **`⬇ DL: ON` / `OFF`** | Toggles automatic numbered MP4 lecture downloading. |
| **`↩ Catch-up`** | Scans the course sidebar and navigates back to earlier unfinished items. |
| **`📋 Report`** | Exports the course progress ledger as `coursera-report-<course-slug>.csv`. |
| **`🤖 AI: ON` / `OFF`** | Toggles automatic Gemini quiz solving and Smart Page Agent handling. |
| **`🤖 Solve Now`** | Immediately runs the AI solver on the active quiz, confirm modal, result screen, or dialogue page. |
| **`🧪 Test Key`** | Probes AI Studio & Vertex Express endpoints and caches the fastest working route. |
| **`🔑 Key`** | Saves or clears your Gemini API key in browser `localStorage`. |

---

## Configuration Options

Both scripts expose a `CONFIG` object at the top of the file:

### `coursera-auto-advance.user.js`
* `CONFIG.strictCompletion` (`true`): Pauses instead of skipping when an item cannot be confirmed complete.
* `CONFIG.catchUp` (`true`): Automatically checks the sidebar on startup for earlier skipped items.
* `CONFIG.download.numbering` (`true`): Prefixes downloaded videos with a 3-digit sequence number (`001 - Title.mp4`).
* `CONFIG.quiz.autoStart` (`true`): Automatically clicks *Start* / *Resume assignment*.
* `CONFIG.quiz.autoSubmit` (`true`): Set to `false` if you want the script to fill answers and pause for manual review before submitting.
* `CONFIG.quiz.apiKey` (`''`): Leave empty in public repos; configure via the **`🔑 Key`** button instead.

### `coursera-linkedin-certifier.user.js`
* `CONFIG.linkedinProfileSlug`: Target LinkedIn profile slug safety check.
* `CONFIG.autoTriggerOnCoursera` (`true`): Automatically runs when a certificate completion screen appears (set to `false` to show a manual button instead).
* `CONFIG.autoSaveOnLinkedIn` (`true`): Set to `false` to attach the certificate and pause before clicking **Save**.

---

## Troubleshooting

* **Panel shows an older version number:** Open Tampermonkey Dashboard and ensure no duplicate/older copies of `Coursera Auto` are enabled. Both share the `window.__courseraAutoV5` guard, so an older script loading first will block the newer version.
* **API key test returns `Network error` or fails silently:** Check Tampermonkey's domain access settings for the script and ensure `generativelanguage.googleapis.com` and `aiplatform.googleapis.com` are allowed.
* **LinkedIn script doesn't trigger after Coursera opens the tab:** Make sure you are signed into LinkedIn inside the **same browser profile** where Tampermonkey is installed. Extensions cannot share storage or sessions across separate browser profiles.
* **Downloads are refused:** Open **Tampermonkey → Settings → General → Config mode: Advanced**, then under **Downloads BETA**, set Download Mode to **Browser API** and ensure `.mp4` is allowed.

---

## License

This project is released under the **MIT License** for educational and research reference.