import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readEvidence, type EvidenceFrame } from "./evidence.ts";

export interface EvidenceHeader {
  title: string;
  heading?: string;
  source?: string;
  filter?: string;
}

export type PageMode = "live" | "capture" | "record";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function scriptJson(value: unknown) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

const MODE_LABEL: Record<PageMode, string> = { live: "● 실시간", capture: "고정 캡처", record: "● 녹화" };

export function buildEvidencePage(header: EvidenceHeader, frame: EvidenceFrame, mode: PageMode = "capture") {
  const fileName = (path: string) => path.split(/[\\/]/).pop() || path;
  const source = header.source || `${fileName(frame.log.path)} (파일)`;
  const filter = header.filter || "파일의 완결된 최근 줄";
  const meta = [["원본", source], ["표시", filter]]
    .map(([key, value]) => `<span class="key">${key}:</span><span>${escapeHtml(value)}</span>`).join("");
  return String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(header.title)}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;background:#1c1c1e}body{display:inline-block;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
.stage{display:flex;align-items:stretch;padding:22px}
.screen{height:860px;display:flex;align-items:center;justify-content:center}
.screen img{display:block;height:860px;width:auto}
.screen .error{color:#ffb4a8;font-size:15px;padding:24px;width:360px;line-height:1.6}
.screen .error:empty{display:none}
.term{width:960px;height:860px;background:#3c3f46;border-radius:12px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,.45)}
.bar{flex:none;height:44px;display:flex;align-items:center;gap:9px;padding:0 16px}
.dot{width:14px;height:14px;border-radius:50%;background:#5f626a}
.title{margin-left:10px;color:#a3a7ae;font-weight:700;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
.mode{color:#9ad8a5;font-size:12px;font-weight:700;letter-spacing:.04em}
.body{flex:1;min-height:0;display:flex;flex-direction:column;padding:4px 8px 0 8px;color:#eceef1;font:20px/1.62 "SF Mono",Menlo,"D2Coding",monospace}
.heading{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{display:grid;grid-template-columns:max-content 1fr;column-gap:.6em;color:#a9adb4;overflow-wrap:anywhere}
.meta .key{white-space:nowrap}.meta span{white-space:pre-wrap}
.rule{border-top:2px solid #d8d9db;margin:12px 6% 12px 0}
.logs{flex:1;min-height:0;overflow:hidden}
.rows{display:grid;grid-template-columns:max-content max-content 1fr;column-gap:1.1em;align-items:start}
.rows span{white-space:pre-wrap;overflow-wrap:anywhere}
.time{color:#eceef1}.label{color:#86c3c5}.text{color:#eceef1}
.label.highlight,.text.highlight{color:#d8e46c}
.label.muted,.text.muted{color:#a9adb4}
.label.error,.text.error{color:#ff9585}
.plain{grid-column:1 / -1}.wide{grid-column:2 / -1}
.cursor{display:inline-block;width:.62em;height:1.25em;border:2px solid #eceef1;vertical-align:-.25em}
.status{flex:none;display:flex;gap:14px;flex-wrap:wrap;padding:8px 16px;border-top:1px solid #4d5058;color:#9a9ea6;font-size:12.5px}
.status .warn{color:#ffc278}
</style></head><body><div class="stage">
<div class="screen"><img id="screen" alt="화면"><div id="imageError" class="error"></div></div>
<section class="term"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="title">${escapeHtml(header.title)}</span><span class="mode">${MODE_LABEL[mode]}</span></div>
<div class="body">${header.heading ? `<div class="heading">${escapeHtml(header.heading)}</div>` : ""}<div class="meta">${meta}</div><div class="rule"></div>
<div class="logs" id="logs"><div class="rows" id="rows"></div><span class="cursor"></span></div></div>
<div class="status" id="status"></div></section></div>
<script>
const initial=${scriptJson(frame)};
const live=${mode === "live"};
let imageUrl='';
const clock=(iso)=>{if(!iso)return '미확인';const d=new Date(iso);return [d.getHours(),d.getMinutes(),d.getSeconds()].map(n=>String(n).padStart(2,'0')).join(':');};
function cell(cls,text){const s=document.createElement('span');s.className=cls;s.textContent=text||'';return s;}
function render(f){
 const img=document.getElementById('screen');
 if(imageUrl!==(f.image.dataUrl||'')){imageUrl=f.image.dataUrl||'';if(imageUrl)img.src=imageUrl;else img.removeAttribute('src');}
 img.style.display=imageUrl?'block':'none';
 document.getElementById('imageError').textContent=imageUrl?'':(f.image.error||'화면 PNG를 기다리는 중');
 const rows=document.getElementById('rows');rows.replaceChildren();
 const lines=f.log.error?[{text:f.log.error,tone:'error'}]:f.log.lines;
 for(const line of lines){
  const tone=line.tone||'normal';
  if(line.time===undefined&&line.label===undefined){const p=cell('text plain '+tone,line.text);rows.append(p);continue;}
  // 라벨이 없는 줄은 라벨 칸부터 이어 쓴다. 긴 문장이 라벨 열을 넓히지 않게 한다.
  if(line.label===undefined){const t=cell('time',line.time),x=cell('text wide',line.text);for(const c of [t,x])c.classList.add(tone);rows.append(t,x);continue;}
  const t=cell('time',line.time),l=cell('label',line.label),x=cell('text',line.text);
  for(const c of [t,l,x])c.classList.add(tone);
  rows.append(t,l,x);
 }
 const logs=document.getElementById('logs');logs.scrollTop=logs.scrollHeight;
 const status=document.getElementById('status');status.replaceChildren();
 const add=(text,warn)=>{const s=document.createElement('span');s.textContent=text;if(warn)s.className='warn';status.append(s);};
 add('관찰 '+clock(f.observedAt));add('화면 갱신 '+clock(f.image.modifiedAt),!!f.image.error);add('로그 갱신 '+clock(f.log.modifiedAt),!!f.log.error);
 if(f.log.truncated)add('최근 범위만 표시');if(f.log.pendingLine)add('쓰는 중인 줄 대기');if(f.log.redacted)add('알려진 민감값 가림',true);
}
function ready(){window.glimpse?.send({type:'tft-visual-ready',width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight});}
// 숨김 WKWebView에서는 requestAnimationFrame이 멈추므로 완료 신호는 타이머로 보낸다.
async function prepared(){await document.fonts.ready;const i=document.getElementById('screen');if(i.src){try{await i.decode();}catch{}}setTimeout(ready,50);}
render(initial);prepared();window.addEventListener('resize',()=>setTimeout(ready,50));
async function poll(){try{const r=await fetch('./state',{cache:'no-store'});if(!r.ok)throw new Error(String(r.status));render(await r.json());}catch{document.querySelector('.mode').textContent='연결 종료 · 마지막 관찰';return;}setTimeout(poll,1000);}
if(live)setTimeout(poll,1000);
</script></body></html>`;
}

export async function startEvidenceViewer(imagePath: string, logPath: string, header: EvidenceHeader) {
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
        res.end(buildEvidencePage(header, frame, "live"));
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
