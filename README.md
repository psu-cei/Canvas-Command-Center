# Canvas Command Center

A setup guide and Canvas course dashboard for pairing Hermes Agent with the Canvas REST API, running a local language model through Ollama.

Canvas Command Center is a single static web page with three jobs: it explains how an AI agent (Hermes Agent) can work with Canvas LMS and Google Docs to take repetitive work out of course management, it walks you through setting that up step by step, and it gives you a dashboard for browsing and comparing your own Canvas courses.

**Nothing in this project edits course content.** Browsing, reviewing, exporting, and comparing are all reads. There is exactly one write: the Compare tab can ask Canvas to build a course export file for you. See [What writes to Canvas](#what-writes-to-canvas).

<!-- TODO: add a screenshot of the Overview and Canvas dashboard tabs -->

## Features

- **Overview:** what the approach is, what you need, key cautions, and a diagram of how the pieces fit.
- **Setup guide:** phased, step-by-step instructions with copyable commands for Windows or macOS and a progress tracker saved in your browser.
- **Canvas dashboard:** search and filter your courses, then browse the syllabus, modules, pages, announcements, discussions, assignments, quizzes, and files for one course. Every item links to its Canvas edit screen. Page bodies open in a sandboxed preview.
- **Files:** filter by name and type, select individually or all at once, and download a selection as a zip.
- **Module export:** export a module's pages, assignments, and discussions as Markdown or `.docx` for review outside Canvas.
- **Issues:** flags unpublished items, assignments without due dates, empty modules, pages not linked from any module, and naming inconsistencies.
- **Compare:** diff two Canvas courses — content, settings, modules, files, and formatting-only changes — using Common Cartridge exports pulled from each. Comparison logic is vendored from the `cei-course-toolkit` project (`assets/js/vendor/`).
- **Hermes workflows:** example prompts and a Hermes skill (`hermes/skills/canvas-course-review`) for read-only course reviews.
- Light and dark color themes.

## Tech stack

| Part | Technology |
| --- | --- |
| Site | HTML, CSS, and plain JavaScript (no build step, no framework) |
| Local proxy | Node.js 18+ using only built-in modules and `fetch` (no npm packages) |
| AI agent | [Hermes Agent](https://hermes-agent.nousresearch.com/) (Nous Research, MIT) |
| Language model | [Ollama](https://ollama.com/) serving `qwen3:14b` locally |
| Vendored | JSZip 3.10.2 and the `cei-course-toolkit` compare engine, in `assets/js/vendor/` |
| Hosting | GitHub Pages (static files), or the local proxy itself |

## How it fits together

```text
Browser dashboard ──▶ Local proxy (127.0.0.1:8787) ──▶ Canvas REST API
Hermes Agent ───────▶   holds the token, GET + one export route
      │
      ▼
Ollama (127.0.0.1:11434) ──▶ qwen3:14b
```

- GitHub Pages serves only static files, and a Canvas token must never be in browser JavaScript. The dashboard therefore calls a **local proxy** (`proxy/server.js`) running on your computer. The proxy adds the token and forwards only allowlisted requests.
- **Hermes Agent** reads Canvas through the same proxy, so the agent never holds the token.
- **Ollama** runs the language model on your machine, so course content is not sent to a model vendor.

## What writes to Canvas

The proxy refuses every method except `GET`, with one deliberate exception:

| Route | Method | Effect |
| --- | --- | --- |
| `/create-export/:course_id` | `POST` | Asks Canvas to build a Common Cartridge export of the course |

The Compare tab needs an export from each course, and Canvas expires the download links on old exports, so an export often has to be created. The request body is fixed in `proxy/server.js` (`export_type=common_cartridge`, `skip_notifications=true`) and cannot be influenced by the caller.

An export is a **snapshot**: it adds a downloadable file to the course's export history and changes no pages, assignments, modules, files, or settings. Existing exports less than an hour old are reused rather than rebuilt.

Everything else — browsing, Issues, file downloads, module export, and the Hermes skill — is `GET` only.

## Getting started

### Prerequisites

- [Node.js](https://nodejs.org/) 18 or newer (for the proxy)
- [Ollama](https://ollama.com/download) with a tool-calling model pulled — `qwen3:14b` is what this project is built against
- [Hermes Agent](https://hermes-agent.nousresearch.com/docs/getting-started/installation), pointed at Ollama
- A Canvas Access Token. At Penn State, tokens have been issued through an IT Help Desk ticket since May 20, 2026 (KB0022890).

The in-app **Setup guide** tab walks through all of this in order, with per-platform commands. The short version follows.

### 1. Install Ollama and pull the model

```bash
# Windows
winget install --id Ollama.Ollama --source winget

# macOS
brew install --cask ollama-app
```

```bash
ollama pull qwen3:14b
```

Hermes needs at least a 64,000-token context for agentic work, and Ollama defaults to 2,048. Create a file called `Modelfile` containing:

```text
FROM qwen3:14b
PARAMETER num_ctx 64000
```

then register it:

```bash
ollama create qwen3:14b-64k -f Modelfile
```

Point Hermes at it with `hermes model` → *Custom endpoint*, base URL `http://localhost:11434/v1`, model `qwen3:14b-64k`. Or directly:

```bash
hermes config set model.provider custom
hermes config set model.base_url http://localhost:11434/v1
hermes config set model.default qwen3:14b-64k
```

> [!NOTE]
> Smaller models often chat fine but fail to call tools, which leaves the agent unable to touch Canvas at all. If you try `qwen3:8b` on a lighter machine, test a real Canvas task early.

### 2. Test your token (optional, read-only)

Load the token into the current terminal session only, then call `GET /api/v1/users/self`:

```powershell
# Windows — PowerShell
$env:CANVAS_BASE_URL = 'https://your-school.instructure.com'
$sec = Read-Host 'Canvas token' -AsSecureString
$env:CANVAS_TOKEN = [System.Net.NetworkCredential]::new('', $sec).Password
curl.exe -s -H "Authorization: Bearer $env:CANVAS_TOKEN" "$env:CANVAS_BASE_URL/api/v1/users/self"
```

```bash
# macOS — Terminal
export CANVAS_BASE_URL='https://your-school.instructure.com'
read -rs CANVAS_TOKEN && export CANVAS_TOKEN
curl -s -H "Authorization: Bearer $CANVAS_TOKEN" "$CANVAS_BASE_URL/api/v1/users/self"
```

> [!WARNING]
> On Windows, type `curl.exe`, not `curl`. In PowerShell, `curl` is an alias for `Invoke-WebRequest`, which rejects these options with a misleading error.

Your name and Canvas user ID should come back. A 401 means the token is wrong or expired; a 404 usually means the base URL is wrong.

### 3. Configure the proxy

```powershell
# Windows
Copy-Item ./proxy/.env.example ./proxy/.env
```

```bash
# macOS or Linux
cp proxy/.env.example proxy/.env
```

Then edit `proxy/.env`:

| Variable | Required | Purpose |
| --- | --- | --- |
| `CANVAS_BASE_URL` | Yes | Your Canvas address, no trailing slash |
| `CANVAS_TOKEN` | Yes | Your Canvas Access Token |
| `PORT` | No | Proxy port (default `8787`) |
| `ALLOWED_ORIGINS` | No | Comma-separated web origins allowed to call the proxy, for example your GitHub Pages origin |
| `MAX_PAGES` | No | Maximum pages of Canvas results to follow per request (default `20`) |

> [!WARNING]
> `proxy/.env` holds your token. It is listed in `.gitignore`. Never commit it.

### 4. Start the proxy

```bash
node proxy/server.js
```

Leave that terminal open. `proxy/Start-Proxy.ps1` is a PowerShell launcher that does the same thing with a few prerequisite checks, if you prefer it.

### 5. Open the dashboard

Go to <http://127.0.0.1:8787/> (served by the proxy), or open your GitHub Pages site, go to **Canvas dashboard**, and select **Connect**.

## Deploy to GitHub Pages

1. Run `git status` and confirm `proxy/.env` is **not** listed.
2. Push the repository to GitHub.
3. In the repository, go to **Settings > Pages > Deploy from a branch** and choose `main` and `/ (root)`.
4. Add your Pages origin (for example `https://your-username.github.io`) to `ALLOWED_ORIGINS` in `proxy/.env`, then restart the proxy.

The `.nojekyll` file tells GitHub Pages to serve the files as they are. Overview, Setup guide, and Resources work on Pages on their own; the Canvas dashboard and Compare also need the local proxy running on your own computer.

## Project structure

```text
Canvas-Command-Center/
├── index.html                     # The single-page site (all five tabs)
├── assets/
│   ├── css/styles.css             # Styles (light and dark themes, responsive)
│   └── js/
│       ├── guide-data.js          # All overview and guide text: edit here to update content
│       ├── canvas-client.js       # Data layer (proxy client)
│       ├── dashboard.js           # Dashboard UI, Issues, and Compare rendering
│       ├── compare.js             # Export fetching and polling for the Compare tab
│       ├── content-export.js      # Canvas HTML to Markdown
│       ├── docx-export.js         # Markdown to .docx
│       ├── zip.js                 # Store-only zip writer (shared, no dependencies)
│       ├── demo-data.js           # Unused: fictional data from the removed demo mode
│       ├── vendor/
│       │   ├── compare-core.js    # Course diff engine (from cei-course-toolkit)
│       │   ├── items.js           # Groups diff results into reviewable items
│       │   └── jszip.min.js       # JSZip 3.10.2, reads .imscc exports
│       └── app.js                 # Tabs, guide rendering, progress tracker, theme
├── proxy/
│   ├── server.js                  # Local Canvas proxy
│   ├── .env.example               # Template for your private settings
│   └── Start-Proxy.ps1            # Optional PowerShell launcher
├── scripts/
│   └── Test-CanvasConnection.ps1  # Optional PowerShell token test
└── hermes/skills/canvas-course-review/SKILL.md  # Hermes skill for course reviews
```

### Canvas API endpoints used

All are `GET` except where noted. The proxy rejects any path not on this list.

- `/api/v1/users/self`
- `/api/v1/courses` and `/api/v1/courses/:id`
- `/api/v1/courses/:id/modules` and `/modules/:id/items`
- `/api/v1/courses/:id/pages` and `/pages/:url_or_id`
- `/api/v1/courses/:id/assignments`
- `/api/v1/courses/:id/discussion_topics` (announcements use `only_announcements=true`)
- `/api/v1/courses/:id/quizzes` (Classic Quizzes)
- `/api/v1/courses/:id/files`
- `/api/v1/courses/:id/content_exports` and `/content_exports/:id`
- `/api/v1/courses/:id/content_exports` — **`POST`**, the one write; see [What writes to Canvas](#what-writes-to-canvas)

## Security

- The token lives only in `proxy/.env` or in your terminal session. The website never asks for it, and it never reaches browser JavaScript.
- The proxy listens on `127.0.0.1` only, allowlists specific endpoints, limits CORS to the origins you list, and refuses to serve the `proxy/` folder or any dot-file. Every method except `GET` is rejected apart from the single export route described above.
- Canvas file download URLs carry an access verifier, so file downloads are streamed through the proxy rather than handed to the browser.
- Canvas page bodies are previewed in a sandboxed iframe with scripts disabled.
- The language model runs locally through Ollama, so course content is not sent to a model vendor. Keep student names, grades, and submissions out of AI prompts and reports regardless.
- Before sending course content to any AI model, check your institution's policies on installing software and sharing data.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Known limitations

- No Canvas content editing yet. Writing course content (starting with page edits via `PUT /api/v1/courses/:id/pages/:url`, behind a preview, review, approve, execute flow), Google Docs sync, and bulk operations are not built. See **Resources > Roadmap** in the site.
- Compare needs a Common Cartridge export from each course. Building one takes Canvas anywhere from seconds to several minutes for a large course.
- New Quizzes are not listed; the quizzes view uses the Classic Quizzes endpoint.
- The progress tracker and theme choice are stored in your browser's local storage, so they do not follow you between browsers.
- There are no automated tests.

## License

License not yet chosen. See the project owner. Until a license is added, all rights are reserved.
