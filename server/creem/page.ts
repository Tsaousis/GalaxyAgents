import { PRODUCT_NAME } from "../brand";

export interface ReturnView {
  state: "paid" | "pending" | "error";
  title: string;
  detail: string;
  rows: [string, string][];
  signature: "valid" | "invalid" | "absent";
  refresh?: boolean;
  homeUrl: string;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function returnPage(v: ReturnView): Response {
  const badge =
    v.signature === "valid"
      ? `<span class="chip ok">Redirect signed by Creem</span>`
      : v.signature === "invalid"
        ? `<span class="chip bad">Redirect signature mismatch, verified via API instead</span>`
        : `<span class="chip">Verified via Creem API</span>`;
  const icon = v.state === "paid" ? `<div class="icon paid"></div>` : v.state === "pending" ? `<div class="icon pending"></div>` : `<div class="icon error"></div>`;
  const rows = v.rows.map(([k, val]) => `<div class="row"><span>${esc(k)}</span><code>${esc(val)}</code></div>`).join("");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${v.refresh ? `<meta http-equiv="refresh" content="2">` : ""}
<title>${esc(PRODUCT_NAME)} billing</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#0f1115;--mute:#5b6270;--line:#e6e8ec;--ok:#0f9d58;--warn:#c98a00;--bad:#d93025;--accent:#5b5bd6}
@media (prefers-color-scheme:dark){:root{--bg:#0d0f13;--card:#161920;--fg:#eef0f4;--mute:#9aa1ad;--line:#262a33;--ok:#3ecf8e;--warn:#f0b429;--bad:#ff6b5e;--accent:#8b8bff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px}
.brand{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--mute);margin-bottom:18px}
.icon{width:44px;height:44px;border-radius:50%;margin-bottom:14px;position:relative}
.icon.paid{background:var(--ok)}
.icon.paid:after{content:"";position:absolute;left:16px;top:10px;width:9px;height:18px;border:solid #fff;border-width:0 3px 3px 0;transform:rotate(45deg)}
.icon.pending{border:3px solid var(--line);border-top-color:var(--accent);animation:spin 1s linear infinite}
.icon.error{background:var(--bad)}
.icon.error:after{content:"!";position:absolute;inset:0;display:grid;place-items:center;color:#fff;font-weight:700;font-size:22px}
@keyframes spin{to{transform:rotate(360deg)}}
h1{font-size:22px;margin:0 0 6px}
p{margin:0 0 18px;color:var(--mute)}
.rows{border-top:1px solid var(--line);margin:0 0 18px}
.row{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid var(--line)}
.row span{color:var(--mute)}
.row code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;text-align:right;word-break:break-all}
.chip{display:inline-block;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);color:var(--mute)}
.chip.ok{color:var(--ok);border-color:currentColor}
.chip.bad{color:var(--warn);border-color:currentColor}
.foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
a.btn{background:var(--accent);color:#fff;text-decoration:none;padding:8px 14px;border-radius:10px;font-weight:600}
</style>
</head>
<body>
<main class="card">
<div class="brand">${esc(PRODUCT_NAME)} &middot; paid with Creem</div>
${icon}
<h1>${esc(v.title)}</h1>
<p>${esc(v.detail)}</p>
${rows ? `<div class="rows">${rows}</div>` : ""}
<div class="foot">${badge}<a class="btn" href="${esc(v.homeUrl)}">Back to ${esc(PRODUCT_NAME)}</a></div>
</main>
</body>
</html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}
