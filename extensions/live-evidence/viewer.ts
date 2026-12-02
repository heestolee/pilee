import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readEvidence, type EvidenceFrame } from "./evidence.ts";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function scriptJson(value: unknown) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function buildEvidencePage(title: string, frame: EvidenceFrame, live = false) {
  return String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#10141b;color:#e8edf4;font:15px -apple-system,BlinkMacSystemFont,sans-serif}main{max-width:1180px;margin:auto;padding:24px}h1{font-size:24px;margin:0 0 8px}.mode{color:#5ee2ae;font-size:12px;font-weight:700;letter-spacing:.08em}.note{color:#aebaca;font-size:12px;line-height:1.7}.grid{display:grid;grid-template-columns:310px minmax(0,1fr);gap:20px;margin-top:20px}.card{background:#1a212d;border:1px solid #354156;border-radius:12px;overflow:hidden}h2{font-size:15px;margin:0;padding:14px 16px;border-bottom:1px solid #354156}.screen{height:590px;display:flex;align-items:center;justify-content:center;background:#0c1016}img{display:block;max-width:100%;max-height:100%;object-fit:contain}pre{height:590px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:0;padding:16px;background:#0c1016;color:#bfe8d5;font:13px/1.65 ui-monospace,SFMono-Regular,monospace}.meta{padding:10px 14px;font-size:11px;line-height:1.7;color:#b2bdcb;min-height:54px}.error{color:#ffa7a7}.foot{margin-top:16px}#clock{font-variant-numeric:tabular-nums}
@media(max-width:720px){.grid{grid-template-columns:1fr}.screen,pre{height:480px}}
</style></head><body><main><div class="mode">${live ? "파일 연동 미리보기" : "관찰 시점 고정 캡처"}</div>
<h1>${escapeHtml(title)}</h1><div class="note">관찰 시각: <span id="clock"></span> · 화면과 로그는 서로 다른 원본의 최신 관찰값입니다. 같은 시각 생성이나 인과관계는 자동 보장하지 않습니다.</div>
<div class="grid"><section class="card"><h2>실제 화면 PNG</h2><div class="screen"><img id="screen" alt="지정된 화면 파일"><span id="imageError" class="error"></span></div><div id="imageMeta" class="meta"></div></section>
<section class="card"><h2>원본 파일의 최근 로그 · 표시 전 보조 마스킹</h2><pre id="logs"></pre><div id="logMeta" class="meta"></div></section></div>
<div class="note foot">로그는 최대 64KB / 200줄이며 시작 전 기록도 포함할 수 있습니다. 쓰는 중인 줄은 개행 후 표시합니다.<br>자격증명·이메일 마스킹은 보조 처리입니다. 화면과 자유 형식 개인정보는 자동 제거하지 않으므로 공유 전에 확인하세요. 원본 수집 프로세스는 이 창이 시작하거나 종료하지 않습니다.</div>
</main><script>
const initial=${scriptJson(frame)};
const live=${live};
let imageUrl='';
function render(f){
 document.getElementById('clock').textContent=f.observedAt;
 const img=document.getElementById('screen');
 if(imageUrl!==(f.image.dataUrl||'')){imageUrl=f.image.dataUrl||'';if(imageUrl)img.src=imageUrl;else img.removeAttribute('src');}
 img.style.display=imageUrl?'block':'none';
 document.getElementById('imageError').textContent=f.image.error||'';
 document.getElementById('imageMeta').textContent=f.image.path.split(/[\\/]/).pop()+' · 원본 갱신: '+(f.image.modifiedAt||'미확인')+' · '+(f.image.bytes||0)+' bytes';
 const logs=document.getElementById('logs');const follow=logs.scrollTop+logs.clientHeight>=logs.scrollHeight-32;
 const text=f.log.error||f.log.text||'완결된 로그 줄을 기다리는 중';
 if(logs.textContent!==text){logs.textContent=text;if(follow)logs.scrollTop=logs.scrollHeight;}
 logs.classList.toggle('error',!!f.log.error);
 document.getElementById('logMeta').textContent=f.log.path.split(/[\\/]/).pop()+' · 원본 갱신: '+(f.log.modifiedAt||'미확인')+(f.log.truncated?' · 최근 범위만 표시':'')+(f.log.pendingLine?' · 쓰는 중인 줄 대기':'')+(f.log.redacted?' · 알려진 민감값 가림':'');
}
function ready(){window.glimpse?.send({type:'tft-visual-ready',width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight});}
// 숨김 WKWebView에서는 requestAnimationFrame이 멈추므로 완료 신호는 타이머로 보낸다.
async function prepared(){await document.fonts.ready;const i=document.getElementById('screen');if(i.src){try{await i.decode();}catch{}}setTimeout(ready,50);}
render(initial);prepared();window.addEventListener('resize',()=>setTimeout(ready,50));
async function poll(){try{const r=await fetch('./state',{cache:'no-store'});if(!r.ok)throw new Error(String(r.status));render(await r.json());}catch{document.querySelector('.mode').textContent='파일 연동 종료 · 마지막 관찰 화면';}setTimeout(poll,1000);}
if(live)setTimeout(poll,1000);
</script></body></html>`;
}

export async function startEvidenceViewer(imagePath: string, logPath: string, title: string) {
  const token = randomBytes(24).toString("hex");
  const basePath = `/${token}/`;
  const read = () => readEvidence(imagePath, logPath);
  let port = 0;
  let stopped = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
      res.writeHead(403).end(); return;
    }
    if (req.method !== "GET") { res.writeHead(405).end(); return; }
    if (req.url !== basePath && req.url !== `${basePath}state`) { res.writeHead(404).end(); return; }
    try {
      const frame = await read();
      if (stopped || res.destroyed) return;
      if (req.url === `${basePath}state`) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify(frame));
      } else {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(buildEvidencePage(title, frame, true));
      }
    } catch {
      res.writeHead(500).end("선택한 원본을 읽지 못했습니다.");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { port = (server.address() as { port: number }).port; resolve(); });
  });
  return {
    url: `http://127.0.0.1:${port}${basePath}`,
    read,
    async close() {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}
