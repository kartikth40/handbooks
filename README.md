# Handbooks

A static site that hosts several study handbooks behind one hub dashboard. The hub (`index.html`) lists every handbook registered in `handbooks.js` and shows progress for each: chapters completed, in progress and needing revision, Must-know coverage, a suggested next chapter, a continue link and recent activity across all handbooks.

There is no build step and no backend. Progress lives in the browser's localStorage.

## Structure

```
handbooks/                 ← deploy this folder as the site root
├── index.html             hub dashboard
├── handbooks.js           registry of handbooks shown on the hub
├── hub/                   hub styles, script and logo
├── .nojekyll              stops GitHub Pages from running Jekyll
└── backend-handbook/      a child handbook (self-contained)
    ├── index.html
    ├── data/manifest.js   chapters, priorities, storage prefix
    ├── content/           Markdown chapters
    ├── assets/
    └── tools/check-links.js
```

Each handbook links back to the hub with the **All handbooks** link in its top bar (`../`).

## Run locally

```bash
cd handbooks
python -m http.server 8080
# open http://localhost:8080
```

`file://` won't work because the handbooks load Markdown with `fetch`.

## Add a handbook

1. Copy `backend-handbook/` to a new folder, for example `frontend-handbook/`, and replace `content/` and the module list in `data/manifest.js`.
2. In the new `data/manifest.js`, set a **unique** id and storage prefix:
   ```js
   window.HB.id = 'frontend';
   window.HB.title = 'Frontend Engineering Handbook';
   window.HB.storagePrefix = 'hb.frontend.';
   ```
   All handbooks share one origin and one localStorage. Reusing `'hb.'` would mix the new handbook's progress with the backend handbook's.
3. Change the title, brand text and "All handbooks" link in the new `index.html` if needed.
4. Register it in `handbooks.js`:
   ```js
   { path: 'frontend-handbook/', title: 'Frontend Engineering', subtitle: '...',
     description: '...', tags: ['React', 'TypeScript'], accent: '#7c3aed' },
   ```
   Use `status: 'planned'` without a `path` to show a placeholder card.
5. Run the handbook's link checker: `node tools/check-links.js` from inside its folder.

The theme (`hb.theme`) and sidebar state (`hb.sidebar`) are shared across handbooks on purpose.

## Deploy to GitHub Pages

This folder is the repository root, and `.github/workflows/pages.yml` publishes it. On every push to `main`, the workflow runs each handbook's link checker and, if that passes, deploys the site. Broken internal links block the deploy.

### One-time setup

1. Create a **public** repository on GitHub (free GitHub Pages needs a public repo), without a README or license so the first push is clean. The name decides the URL:
   - `handbooks` → `https://<user>.github.io/handbooks/`
   - `<user>.github.io` → `https://<user>.github.io/` (one per account)
2. Commit and push from this folder:
   ```bash
   cd handbooks
   git commit -m "Initial handbooks site"
   git remote add origin https://github.com/<user>/<repo>.git
   git push -u origin main
   ```
3. In the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
4. Open the **Actions** tab. When "Deploy to GitHub Pages" finishes, the URL is shown on the deploy job and under Settings → Pages.

### Updating

Edit, commit, push to `main`. A deploy takes about a minute. Run a handbook's checker locally first to catch problems before CI does:

```bash
cd backend-handbook && node tools/check-links.js
```

### Notes

- All paths are relative, so the site works at a subpath (`/handbooks/`) or at the root without changes.
- GitHub Pages is case-sensitive (Linux), unlike Windows. Keep file names and links in the same case.
- Progress is stored per browser and per site. Progress from `localhost` doesn't appear on the deployed site: use **Export** on a handbook's dashboard locally and **Import** on the deployed one.
- A public repository and site are readable by anyone.
- **Custom domain (optional):** add it under Settings → Pages → Custom domain, then create a `CNAME` DNS record pointing to `<user>.github.io`. A free option is an is-a.dev subdomain (`yourname.is-a.dev`), requested by pull request to its GitHub registry. Check their current rules first.
- The handbooks load marked, highlight.js, Mermaid and Google Fonts from public CDNs.
