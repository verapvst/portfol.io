# Post-deploy test (about 10 minutes, signed-in session)

Nothing here needs anything but the browser console (Cmd+Option+J / F12).
**Do step 0 BEFORE pushing**, on the currently live site.

## 0. Baseline on the OLD site (before push), signed in
Open Overview, wait for it to load, paste:
```js
(async()=>{const d=await getPortfolioDataAuto();const c=JSON.parse(JSON.stringify(d));delete c.metadata;const s=JSON.stringify(c);const h=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,16);console.log('HASH',h,s.length)})()
```
Write down the HASH and the length. Also note the headline numbers (total value, return, XIRR).
(Do the same on the new site the same day: the hash must be identical, because no calculation changed.)

## 1. Deploy
```bash
node scripts/stamp-version.cjs   # only if you changed js/css since the last stamp
git push
```
Wait ~1 minute for GitHub Pages, then hard-refresh (Cmd+Shift+R).

## 2. Same build everywhere
```js
[window.APP_BUILD, document.querySelector('meta[name=app-build]').content]
```
The two values must be equal. If a "new version was just published" banner appears, refresh once more; if it persists after a minute, tell me.

## 3. Numbers unchanged
Signed in, Overview loaded, paste the step-0 snippet again. Same HASH and length as before = every calculation is identical.

## 4. Request counts (signed in)
```js
performance.getEntriesByType('resource').filter(r=>r.name.includes('supabase.co/rest')).length
```
Run it on each page right after a fresh load (not after clicking around). I could not measure the signed-in path, so I have no expected number: send me what you get per page. What matters is that it is one load, not three (compare with the old site's count, measured the same way before you push).

## 5. Tab focus does not reload
Load Overview, run the count (step 4), switch to another browser tab for 1-2 minutes, come back, run the count again. It must be the same number.

## 6. Log out clears private data
Click the account button, log out. Then:
```js
Object.keys(sessionStorage)
```
Expected: only `pf:cache:public` (percentages-only data) - nothing containing `private`. The page must show only percentages, no euro amounts.

## 7. Log in again / switch user
Log in. Values reappear after one load. (If you ever use a second account: log in as it and check you see only its own data.)

## 8. Failure behaviour
DevTools -> Network -> tick "Offline" -> reload.
- Signed out with a recent visit: banner "Live data unavailable - showing the last verified data, loaded <time>".
- Otherwise: banner "Portfolio data unavailable" and no numbers.
Never old euro figures presented as current. Untick Offline afterwards.

## 9. Pages still work
Click through Holdings, Performance, Activity, Capital, Transactions, Costs, Simulator, Data Hub, Securities. Console should show no red errors. In Data Hub, pick a PDF: it should still read it (pdf.js now loads on first use).

Anything that fails: send me the step number and the console output.
