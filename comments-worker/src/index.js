// 할매식당 댓글 도우미 서버 (Cloudflare Worker + D1)
// - 20분마다: 최근 N일 영상의 새 댓글을 모으고(하루 1번), 검수 대기 초안이 모자라면 Claude로 초안을 채운다
// - 검수 화면(halmae-map/comments/)이 부르는 API: 목록, 게시/건너뛰기, 다시 쓰기, 유튜브 연결
// 비밀값(API 키, 비밀번호, 유튜브 토큰)은 코드·저장소에 두지 않는다. Worker 비밀값과 D1에만 있다.

const YT = "https://www.googleapis.com/youtube/v3";
const DAY = 86400000;
const FIRST_FILL = 40;   // 처음엔 초안 40개
const REFILL = 10;       // 이후 남은 초안이 REFILL_AT 미만이면 10개씩 보충
const REFILL_AT = 10;
const BATCH = 10;        // Claude 한 번에 초안 10개

class OutOfBudget extends Error {}
class YtError extends Error {
  constructor(status, reason, msg) { super(msg); this.status = status; this.reason = reason; }
}

// 무료 요금제는 한 번 실행에 외부 요청+DB 호출 50번까지라 넉넉히 45로 끊는다
class Budget {
  constructor(n) { this.left = n; }
  take(k = 1) { if (this.left < k) throw new OutOfBudget("budget"); this.left -= k; }
}

let schemaReady = false;
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, title TEXT, descr TEXT, published_at TEXT)",
  "CREATE TABLE IF NOT EXISTS comments(id TEXT PRIMARY KEY, video_id TEXT, author TEXT, author_ch TEXT, text TEXT, likes INTEGER DEFAULT 0, published_at TEXT, score REAL DEFAULT 0, status TEXT DEFAULT 'new', category TEXT, draft TEXT, note TEXT, final_text TEXT, decided_by TEXT, decided_at TEXT, reply_id TEXT, error TEXT, drafted_at TEXT, created_at TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_comments_status ON comments(status, score)",
  "CREATE TABLE IF NOT EXISTS examples(id TEXT PRIMARY KEY, comment TEXT, reply TEXT, at TEXT, source TEXT)",
  "CREATE INDEX IF NOT EXISTS ix_examples_at ON examples(source, at)",
];

// ---------- 공통 ----------
const nowIso = () => new Date().toISOString();
const kst = () => new Date(Date.now() + 9 * 3600e3);
const kstDay = () => kst().toISOString().slice(0, 10);
const kstHour = () => kst().getUTCHours();
const days = (env) => Number(env.DAYS || 60);

function job(env, n = 45) { return { env, bud: new Budget(n), m: {}, at: null, log: [] }; }

async function init(J) {
  if (schemaReady) return;
  J.bud.take();
  await J.env.DB.batch(SCHEMA.map((s) => J.env.DB.prepare(s)));
  schemaReady = true;
}
async function q(J, sql, ...args) { J.bud.take(); return (await J.env.DB.prepare(sql).bind(...args).all()).results || []; }
async function run(J, sql, ...args) { J.bud.take(); return J.env.DB.prepare(sql).bind(...args).run(); }
async function batch(J, stmts) {
  if (!stmts.length) return;
  for (let i = 0; i < stmts.length; i += 400) { J.bud.take(); await J.env.DB.batch(stmts.slice(i, i + 400)); }
}
const st = (J, sql, ...args) => J.env.DB.prepare(sql).bind(...args);
const metaSt = (J, k, v) => st(J, "INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v == null ? "" : String(v));

async function loadMeta(J) {
  const rows = await q(J, "SELECT k, v FROM meta");
  J.m = Object.fromEntries(rows.map((r) => [r.k, r.v]));
  return J.m;
}
async function setMeta(J, obj) {
  await batch(J, Object.entries(obj).map(([k, v]) => metaSt(J, k, v)));
  Object.assign(J.m, obj);
}
async function xfetch(J, url, init) { J.bud.take(); return fetch(url, init); }

function score(text, likes) {
  const len = [...(text || "")].length;
  let s = Math.min(len, 400) + Math.min(likes || 0, 50) * 15;
  if (/[?？]|어디|위치|주소|상호|가게\s*이름|어느|언제|얼마|where|address/i.test(text || "")) s += 120;
  if (len < 6) s -= 200;
  return s;
}

// ---------- 유튜브 ----------
async function accessToken(J) {
  const { env, m } = J;
  if (J.at) return J.at;
  if (m.at && Number(m.at_exp) > Date.now() + 120000) return (J.at = m.at);
  if (!m.rt) throw new YtError(401, "notConnected", "유튜브 채널이 아직 연결되지 않았어요.");
  const r = await xfetch(J, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: m.rt, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    await setMeta(J, { auth_error: `${j.error || r.status} ${j.error_description || ""}`.trim() });
    throw new YtError(401, "tokenFailed", "유튜브 연결이 풀렸어요. 검수 화면에서 다시 연결해 주세요.");
  }
  await setMeta(J, { at: j.access_token, at_exp: String(Date.now() + (j.expires_in || 3600) * 1000), auth_error: "" });
  return (J.at = j.access_token);
}

async function yt(J, path, params, body) {
  const at = await accessToken(J);
  const u = new URL(YT + path);
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") u.searchParams.set(k, v);
  const init = { headers: { authorization: "Bearer " + at } };
  if (body) { init.method = "POST"; init.headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
  const r = await xfetch(J, u, init);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reason = j.error?.errors?.[0]?.reason || "";
    throw new YtError(r.status, reason, `유튜브 ${path} ${r.status} ${reason} ${j.error?.message || ""}`.trim());
  }
  return j;
}

async function listRecentVideos(J) {
  const cutoff = Date.now() - days(J.env) * DAY;
  const c = await yt(J, "/channels", { part: "contentDetails", id: J.m.channel_id });
  const up = c.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!up) throw new Error("채널 업로드 목록을 못 찾았어요.");
  const ids = [];
  let token = "", stop = false;
  do {
    const j = await yt(J, "/playlistItems", { part: "contentDetails", playlistId: up, maxResults: "50", pageToken: token });
    for (const it of j.items || []) {
      const d = it.contentDetails || {};
      if (Date.parse(d.videoPublishedAt || 0) < cutoff) { stop = true; continue; }
      if (d.videoId) ids.push(d.videoId);
    }
    token = j.nextPageToken;
  } while (token && !stop && ids.length < 400);
  const stmts = [];
  for (let i = 0; i < ids.length; i += 50) {
    const v = await yt(J, "/videos", { part: "snippet", id: ids.slice(i, i + 50).join(",") });
    for (const it of v.items || []) {
      const s = it.snippet || {};
      stmts.push(st(J, "INSERT INTO videos(id,title,descr,published_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, descr=excluded.descr",
        it.id, s.title || "", (s.description || "").slice(0, 3000), s.publishedAt || ""));
    }
  }
  await batch(J, stmts);
  return ids;
}

// 영상 하나의 댓글을 모아 저장할 statement 목록을 돌려준다
async function scanVideo(J, vid) {
  const cutoff = Date.now() - days(J.env) * DAY;
  const ch = J.m.channel_id;
  const stmts = [];
  let token = "", pages = 0;
  try {
    do {
      const j = await yt(J, "/commentThreads", { part: "snippet,replies", videoId: vid, order: "time", maxResults: "100", textFormat: "plainText", pageToken: token });
      let old = false;
      for (const t of j.items || []) {
        const top = t.snippet?.topLevelComment;
        const s = top?.snippet;
        if (!s) continue;
        if (Date.parse(s.publishedAt) < cutoff) { old = true; continue; }
        const authorCh = s.authorChannelId?.value || "";
        if (authorCh === ch) continue;
        const text = s.textOriginal || s.textDisplay || "";
        const own = (t.replies?.comments || []).filter((r) => r.snippet?.authorChannelId?.value === ch);
        for (const r of own) {
          stmts.push(st(J, "INSERT OR IGNORE INTO examples(id,comment,reply,at,source) VALUES(?,?,?,?,'channel')", r.id, text, r.snippet.textOriginal || r.snippet.textDisplay || "", r.snippet.publishedAt || nowIso()));
        }
        if (own.length) {
          stmts.push(st(J, "UPDATE comments SET status='answered' WHERE id=? AND status IN ('new','drafted')", top.id));
          continue;
        }
        const likes = s.likeCount || 0;
        stmts.push(st(J,
          "INSERT INTO comments(id,video_id,author,author_ch,text,likes,published_at,score,status,created_at) VALUES(?,?,?,?,?,?,?,?,'new',?) " +
          "ON CONFLICT(id) DO UPDATE SET likes=excluded.likes, text=excluded.text, score=CASE WHEN comments.status='new' THEN excluded.score ELSE comments.score END",
          top.id, vid, s.authorDisplayName || "", authorCh, text, likes, s.publishedAt, score(text, likes), nowIso()));
      }
      token = j.nextPageToken;
      pages++;
      if (old) break;
    } while (token && pages < 3 && J.bud.left > 6);
  } catch (e) {
    // 댓글 막힌 영상·삭제된 영상은 건너뛴다
    if (!(e instanceof YtError && ["commentsDisabled", "videoNotFound", "forbidden"].includes(e.reason))) throw e;
  }
  return stmts;
}

// ---------- Claude 초안 ----------
const SYSTEM = `너는 유튜브 채널 '할매식당 Grandma's kitchen'의 운영자다. 시청자 댓글에 채널 이름으로 달 답글 초안을 쓴다.

채널: 수십 년 된 노포·전통시장 맛집과 어르신 사장님의 일상을 담는 음식 다큐멘터리. 내레이션 없는 ASMR 스타일. 광고·협찬 없는 정직한 채널. 정서는 정겨운 추억, 삶의 이야기, 따뜻한 감동.

답글 원칙
- 말투는 아래 '채널이 실제로 단 답글' 예시를 가장 먼저 따른다(길이, 존댓말, 이모지 쓰는 정도까지). 예시가 없으면 짧고 따뜻한 존댓말 1~2문장, 이모지는 0~1개.
- 담백하고 따뜻하게. 사장님을 존중하는 시선. 동정하거나 불쌍하게 그리지 않는다. 과장·홍보 문구 금지.
- 사실은 영상 제목과 설명란에 있는 것만 쓴다. 가게 이름·위치 질문은 설명란에 상호·주소가 있으면 그대로 알려준다.
- 설명란에 없는 정보(영업시간, 가격, 메뉴, 사장님 건강·근황, 촬영 뒷이야기 등)는 지어내지 않는다. 꼭 필요하면 답글에 "(확인 필요: 무엇)"을 넣고 check에 적는다.
- 댓글을 쓴 사람의 이름은 부르지 않는다. 댓글 내용을 그대로 되풀이하지 않는다.
- 외국어 댓글에는 그 언어로 답한다.

답하지 않을 댓글(skip): 스팸·광고·링크 홍보, 악플·비방·정치 논쟁, 이모지나 "ㅋㅋ"뿐인 짧은 반응, 다른 시청자끼리의 대화, 답하면 오해를 살 수 있는 댓글.

출력: 다른 말 없이 JSON 배열 하나만.
[{"id":"댓글 id","category":"감사|질문|공감|기타","skip":false,"reason":"skip일 때 이유","reply":"답글","check":"사람이 확인할 점, 없으면 빈칸"}]`;

async function loadExamples(J) {
  return q(J, "SELECT comment, reply, source FROM examples WHERE reply<>'' ORDER BY CASE source WHEN 'edited' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, at DESC LIMIT 25");
}

function buildUser(cands, examples, hint) {
  const ex = examples.length
    ? examples.map((e) => `- 댓글: ${clip(e.comment, 200)}\n  답글: ${clip(e.reply, 300)}`).join("\n")
    : "(아직 없음)";
  const byVideo = new Map();
  for (const c of cands) byVideo.set(c.video_id, c);
  const vids = [...byVideo.values()].map((c) => `## 영상 ${c.video_id}\n제목: ${c.title || ""}\n설명란:\n${clip(c.descr || "", 900)}`).join("\n\n");
  const cs = cands.map((c) => `- id: ${c.id}\n  영상: ${c.video_id}\n  좋아요: ${c.likes}\n  댓글: ${clip(c.text, 1200)}`).join("\n");
  return `# 채널이 실제로 단 답글 (말투 예시)\n${ex}\n\n# 영상 정보\n${vids}\n\n# 답글을 쓸 댓글\n${cs}${hint ? `\n\n# 이번 답글에 대한 운영자 요청\n${hint}\n(이 댓글은 skip하지 말고 반드시 답글을 써라.)` : ""}`;
}
const clip = (s, n) => { const a = [...(s || "")]; return a.length > n ? a.slice(0, n).join("") + "…" : a.join(""); };

async function claude(J, user) {
  const { env } = J;
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY가 설정되지 않았어요.");
  const r = await xfetch(J, "https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: env.CLAUDE_MODEL || "claude-sonnet-5-5", max_tokens: 4000, system: SYSTEM, messages: [{ role: "user", content: user }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude ${r.status}: ${j.error?.message || ""}`);
  const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const a = text.indexOf("["), b = text.lastIndexOf("]");
  if (a < 0 || b < a) throw new Error("Claude 답에서 JSON을 못 찾았어요.");
  return JSON.parse(text.slice(a, b + 1));
}

async function draftStep(J) {
  const counts = await statusCounts(J);
  let pending = counts.drafted || 0;
  const first = J.m.first_fill !== "1";
  let need = first ? FIRST_FILL - pending : pending < REFILL_AT ? REFILL : 0;
  if (need <= 0) {
    if (first) await setMeta(J, { first_fill: "1" });
    return 0;
  }
  let examples = null, made = 0;
  while (need > 0 && J.bud.left >= 5) {
    const cands = await q(J, "SELECT c.*, v.title, v.descr FROM comments c LEFT JOIN videos v ON v.id=c.video_id WHERE c.status='new' ORDER BY c.score DESC LIMIT ?", Math.min(BATCH, Math.max(need, 3)));
    if (!cands.length) {
      const scanDone = Number(J.m.scan_pos || 0) >= JSON.parse(J.m.scan_queue || "[]").length;
      if (first && scanDone) await setMeta(J, { first_fill: "1" });
      break;
    }
    if (!examples) examples = await loadExamples(J);
    const out = await claude(J, buildUser(cands, examples));
    const byId = new Map(out.map((o) => [String(o.id), o]));
    const stmts = [];
    for (const c of cands) {
      const o = byId.get(c.id);
      if (!o) { stmts.push(st(J, "UPDATE comments SET score=score-1000 WHERE id=?", c.id)); continue; }
      const reply = clip(String(o.reply || "").trim(), 800);
      if (o.skip || !reply) {
        stmts.push(st(J, "UPDATE comments SET status='auto_skip', category=?, note=?, drafted_at=? WHERE id=? AND status='new'", o.category || "기타", o.reason || "", nowIso(), c.id));
      } else {
        stmts.push(st(J, "UPDATE comments SET status='drafted', category=?, draft=?, note=?, drafted_at=?, error=NULL WHERE id=? AND status='new'", o.category || "기타", reply, o.check || "", nowIso(), c.id));
        made++; need--; pending++;
      }
    }
    await batch(J, stmts);
  }
  if (first && pending >= FIRST_FILL) await setMeta(J, { first_fill: "1" });
  if (made) J.log.push(`초안 ${made}개 작성`);
  return made;
}

async function statusCounts(J) {
  const rows = await q(J, "SELECT status, COUNT(*) n FROM comments GROUP BY status");
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

// ---------- 정기 실행 ----------
async function tick(env, opts = {}, n = 45) {
  const J = job(env, n);
  try {
    await init(J);
    await loadMeta(J);
    if (!J.m.rt) { J.log.push("유튜브 연결 전"); return J.log; }
    const today = kstDay();
    let queue = JSON.parse(J.m.scan_queue || "[]");
    let pos = Number(J.m.scan_pos || 0);
    const due = opts.scan || (J.m.scan_day !== today && kstHour() >= Number(env.SCAN_HOUR_KST || 15));
    if (due && pos >= queue.length) {
      queue = await listRecentVideos(J);
      pos = 0;
      await setMeta(J, { scan_day: today, scan_queue: JSON.stringify(queue), scan_pos: "0", scan_at: nowIso() });
      J.log.push(`영상 ${queue.length}개 댓글 확인 시작`);
    }
    // 영상 5개마다 한 번에 저장(진행 위치 포함) — DB 호출 횟수를 아낀다
    let pend = [], n = 0;
    const flush = async () => { if (!n) return; await batch(J, [...pend, metaSt(J, "scan_pos", pos)]); J.m.scan_pos = String(pos); pend = []; n = 0; };
    while (pos < queue.length && J.bud.left > 14) {
      pend.push(...(await scanVideo(J, queue[pos])));
      pos++; n++;
      if (n >= 5) await flush();
    }
    await flush();
    if (queue.length) J.log.push(`댓글 확인 ${pos}/${queue.length}`);
    if (!opts.scanOnly) await draftStep(J);
    if (J.m.last_error) await setMeta(J, { last_error: "" });
  } catch (e) {
    if (e instanceof OutOfBudget) { J.log.push("이번 차례 분량 끝 — 다음 실행에서 이어서"); return J.log; }
    const msg = String(e.message || e).slice(0, 300);
    J.log.push("오류: " + msg);
    try { J.bud.left += 2; await setMeta(J, { last_error: `${nowIso()} ${msg}` }); } catch (_) {}
  }
  return J.log;
}

// ---------- 인증·응답 ----------
async function sha(s) { return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))); }
async function sameText(a, b) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
// REVIEW_KEYS 형식: "재욱:비밀번호1,친구:비밀번호2"
async function reviewer(req, env) {
  const k = req.headers.get("x-halmae-key") || "";
  if (!k) return null;
  for (const part of String(env.REVIEW_KEYS || "").split(",")) {
    const i = part.indexOf(":");
    if (i < 1) continue;
    const name = part.slice(0, i).trim(), pw = part.slice(i + 1).trim();
    if (pw && (await sameText(pw, k))) return name;
  }
  await new Promise((r) => setTimeout(r, 700));
  return null;
}

function cors(req, env) {
  const origin = req.headers.get("origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const h = { "access-control-allow-headers": "content-type, x-halmae-key", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-max-age": "86400", vary: "origin" };
  if (allowed.includes(origin)) h["access-control-allow-origin"] = origin;
  return h;
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });
const html = (body, status) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px/1.6 system-ui,sans-serif;max-width:520px;margin:40px auto;padding:0 18px;color:#1e1e23">${body}</body>`, { status: status || 200, headers: { "content-type": "text/html; charset=utf-8" } });
const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function itemOut(r) {
  return {
    id: r.id, videoId: r.video_id, videoTitle: r.title || "", author: r.author, text: r.text, likes: r.likes,
    publishedAt: r.published_at, category: r.category, draft: r.draft, note: r.note, status: r.status,
    finalText: r.final_text, decidedBy: r.decided_by, decidedAt: r.decided_at, replyId: r.reply_id, error: r.error,
  };
}

// ---------- API ----------
async function api(req, env, path, who) {
  const J = job(env, 48);
  await init(J);
  await loadMeta(J);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (path === "/api/queue") {
    const rows = await q(J, "SELECT c.*, v.title FROM comments c LEFT JOIN videos v ON v.id=c.video_id WHERE c.status='drafted' ORDER BY c.score DESC LIMIT 60");
    const counts = await statusCounts(J);
    const queue = JSON.parse(J.m.scan_queue || "[]");
    return {
      me: who, items: rows.map(itemOut), counts,
      channel: { connected: !!J.m.rt, title: J.m.channel_title || "", authError: J.m.auth_error || "" },
      scan: { day: J.m.scan_day || "", at: J.m.scan_at || "", pos: Number(J.m.scan_pos || 0), total: queue.length },
      lastError: J.m.last_error || "", postedToday: Number(J.m.posted_day === kstDay() ? J.m.posted_today || 0 : 0),
    };
  }

  if (path === "/api/history") {
    const rows = await q(J, "SELECT c.*, v.title FROM comments c LEFT JOIN videos v ON v.id=c.video_id WHERE c.status IN ('posted','skipped','auto_skip','failed','posting') ORDER BY COALESCE(c.decided_at, c.drafted_at) DESC LIMIT 50");
    return { items: rows.map(itemOut) };
  }

  if (path === "/api/decide") {
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 10);
    const ids = items.map((it) => String(it.id || "")).filter(Boolean);
    const pre = ids.length ? await q(J, `SELECT id, text, draft FROM comments WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids) : [];
    const byId = new Map(pre.map((r) => [r.id, r]));
    const results = [];
    const done = [];
    for (const it of items) {
      const id = String(it.id || "");
      if (!id) continue;
      if (it.action === "skip") {
        done.push(st(J, "UPDATE comments SET status='skipped', decided_by=?, decided_at=? WHERE id=? AND status IN ('drafted','failed')", who, nowIso(), id));
        results.push({ id, ok: true, action: "skip" });
      } else if (it.action === "restore") {
        done.push(st(J, "UPDATE comments SET status=CASE WHEN draft IS NOT NULL AND draft<>'' THEN 'drafted' ELSE 'new' END, score=score+10000, decided_by=NULL, decided_at=NULL, error=NULL WHERE id=? AND status IN ('skipped','auto_skip','failed')", id));
        results.push({ id, ok: true, action: "restore" });
      } else if (it.action === "post") {
        const text = String(it.text || "").trim();
        if (!text) { results.push({ id, ok: false, error: "답글이 비어 있어요." }); continue; }
        if (/\(확인 필요/.test(text)) { results.push({ id, ok: false, error: "'(확인 필요…)' 표시를 고친 뒤 올려 주세요." }); continue; }
        const claim = await run(J, "UPDATE comments SET status='posting', decided_by=?, decided_at=?, final_text=? WHERE id=? AND status IN ('drafted','failed')", who, nowIso(), text, id);
        if (!claim.meta?.changes) { results.push({ id, ok: false, error: "이미 다른 사람이 처리했어요." }); continue; }
        try {
          const r = await yt(J, "/comments", { part: "snippet" }, { snippet: { parentId: id, textOriginal: text } });
          const row = byId.get(id) || {};
          done.push(st(J, "UPDATE comments SET status='posted', reply_id=?, error=NULL WHERE id=?", r.id || "", id));
          done.push(st(J, "INSERT OR IGNORE INTO examples(id,comment,reply,at,source) VALUES(?,?,?,?,?)", r.id || "x" + id, row.text || "", text, nowIso(), text === (row.draft || "").trim() ? "approved" : "edited"));
          results.push({ id, ok: true, action: "post", replyId: r.id });
        } catch (e) {
          const soft = e instanceof YtError && (e.status === 401 || e.reason === "quotaExceeded");
          const msg = e.reason === "quotaExceeded" ? "오늘 유튜브 사용량을 다 썼어요. 내일 다시 올려 주세요." : String(e.message || e).slice(0, 300);
          done.push(st(J, `UPDATE comments SET status='${soft ? "drafted" : "failed"}', error=? WHERE id=?`, msg, id));
          results.push({ id, ok: false, error: msg });
          if (soft || e instanceof OutOfBudget) break;
        }
      }
    }
    const posted = results.filter((r) => r.ok && r.action === "post").length;
    if (posted) {
      const today = kstDay();
      const n = (J.m.posted_day === today ? Number(J.m.posted_today || 0) : 0) + posted;
      done.push(metaSt(J, "posted_day", today), metaSt(J, "posted_today", n));
    }
    J.bud.left += 2;
    await batch(J, done);
    return { results };
  }

  if (path === "/api/redraft") {
    const id = String(body.id || "");
    const row = (await q(J, "SELECT c.*, v.title, v.descr FROM comments c LEFT JOIN videos v ON v.id=c.video_id WHERE c.id=?", id))[0];
    if (!row) return { error: "댓글을 못 찾았어요." };
    const out = await claude(J, buildUser([row], await loadExamples(J), String(body.hint || "").slice(0, 500) || "다른 표현으로 다시 써 줘."));
    const o = out.find((x) => String(x.id) === id) || out[0] || {};
    const reply = clip(String(o.reply || "").trim(), 800);
    if (!reply) return { error: "새 초안을 못 만들었어요." };
    await run(J, "UPDATE comments SET draft=?, note=?, category=COALESCE(?,category), status=CASE WHEN status IN ('new','auto_skip') THEN 'drafted' ELSE status END, drafted_at=? WHERE id=?", reply, o.check || "", o.category || null, nowIso(), id);
    return { id, draft: reply, note: o.check || "" };
  }

  if (path === "/api/run") {
    const log = await tick(env, { scan: body.what === "scan", scanOnly: body.what === "scan" }, 44);
    return { log };
  }

  if (path === "/api/auth/start") {
    if (!env.GOOGLE_CLIENT_ID) return { error: "GOOGLE_CLIENT_ID가 설정되지 않았어요." };
    const state = crypto.randomUUID();
    await setMeta(J, { oauth_state: state, oauth_at: String(Date.now()) });
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: new URL(req.url).origin + "/auth/callback", response_type: "code",
      scope: "https://www.googleapis.com/auth/youtube.force-ssl", access_type: "offline", prompt: "consent", state,
    }).toString();
    return { url: u.toString() };
  }
  return null;
}

async function oauthCallback(req, env) {
  const J = job(env);
  await init(J);
  await loadMeta(J);
  const url = new URL(req.url);
  const back = env.REVIEW_URL ? `<p><a href="${esc(env.REVIEW_URL)}">검수 화면으로 돌아가기</a></p>` : "";
  if (url.searchParams.get("error")) return html(`<h2>연결을 취소했어요</h2>${back}`);
  const state = url.searchParams.get("state");
  if (!state || state !== J.m.oauth_state || Date.now() - Number(J.m.oauth_at || 0) > 15 * 60000) return html(`<h2>연결 시간이 지났어요</h2><p>검수 화면에서 다시 눌러 주세요.</p>${back}`, 400);
  const r = await xfetch(J, "https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: url.searchParams.get("code") || "", client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: url.origin + "/auth/callback", grant_type: "authorization_code" }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.refresh_token) return html(`<h2>연결 실패</h2><p>${esc(t.error_description || t.error || "refresh token 없음")}</p>${back}`, 400);
  await setMeta(J, { rt: t.refresh_token, at: t.access_token, at_exp: String(Date.now() + (t.expires_in || 3600) * 1000), oauth_state: "", auth_error: "" });
  J.at = t.access_token;
  const ch = await yt(J, "/channels", { part: "snippet", mine: "true" });
  const c = ch.items?.[0];
  if (!c) return html(`<h2>이 계정에 유튜브 채널이 없어요</h2><p>할매식당 채널을 고르고 다시 연결해 주세요.</p>${back}`, 400);
  const changed = J.m.channel_id && J.m.channel_id !== c.id;
  await setMeta(J, { channel_id: c.id, channel_title: c.snippet?.title || "", ...(changed ? { scan_queue: "[]", scan_pos: "0", scan_day: "" } : {}) });
  return html(`<h2>연결됐어요</h2><p>채널: <b>${esc(c.snippet?.title)}</b></p><p>이 채널이 맞는지 확인해 주세요. 틀리면 검수 화면에서 다시 연결하면서 할매식당 채널을 고르면 돼요.</p>${back}`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const h = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    try {
      if (url.pathname === "/auth/callback") return await oauthCallback(req, env);
      if (url.pathname === "/api/summary") {
        // 저녁 텔레그램 요약용 — 숫자만 공개
        const J = job(env); await init(J); await loadMeta(J);
        const c = await statusCounts(J);
        return json({ pending: c.drafted || 0, waiting: c.new || 0, postedToday: J.m.posted_day === kstDay() ? Number(J.m.posted_today || 0) : 0, connected: !!J.m.rt, authProblem: !!J.m.auth_error, error: !!J.m.last_error }, 200, h);
      }
      if (url.pathname.startsWith("/api/")) {
        const who = await reviewer(req, env);
        if (!who) return json({ error: "비밀번호가 맞지 않아요." }, 401, h);
        const out = await api(req, env, url.pathname, who);
        return out ? json(out, out.error ? 400 : 200, h) : json({ error: "없는 주소" }, 404, h);
      }
      return new Response("할매식당 댓글 도우미 서버", { headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (e) {
      const msg = e instanceof OutOfBudget ? "한 번에 처리할 양을 넘었어요. 다시 눌러 주세요." : String(e.message || e);
      return json({ error: msg }, 500, h);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};

// 테스트용
export { score, buildUser, Budget };
