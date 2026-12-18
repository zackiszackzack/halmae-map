#!/usr/bin/env python3
"""가게 한 곳마다 '어르신이 지금 직접 운영하는지'와 섭외추천 판단 자료를 모은다 (2026-12-19).

  NAVER_ID=.. NAVER_SECRET=.. KAKAO_KEY=.. python3 tools/elder_check.py rows.json out.json [--data-go-key KEY]

rows.json = update_rows.py --dump 형식의 행 목록(또는 그 일부). 판정은 하지 않는다 — 자료만 모으고 판단은 Claude가 한다.

모으는 것
  1. 카카오맵 방문자 후기(최신순 최대 60개) — 장소 id 기준이라 다른 가게 글이 섞이지 않는다. 문장 단위로
     어르신 신호(ELDER), 반대 신호(COUNTER: 자녀가 이어받음·사장님 바뀜·폐업), 섭외추천 신호(rec_research.SIG)를 뽑는다.
  2. 카카오맵에 연결된 블로그 리뷰(최대 20개) — 역시 그 장소에 묶인 글. 제목·요약에서 같은 신호.
  3. 네이버 블로그 검색 "상호 동"(rec_research.research) — 요약 6개 + 상위 2개 글 본문 신호.
  4. (선택) 공공데이터포털 '행정안전부_식품_일반음식점/휴게음식점 조회서비스' — 인허가일자(업력)·영업상태.
     --data-go-key 또는 DATA_GO_KEY 가 있고 apis.data.go.kr 에 닿을 때만. 없으면 license: null.
장소 id: 행의 카카오맵 링크(place.map.kakao.com/<id>). 없으면 카카오 키워드 검색으로 상호+주소가 맞는 곳.
"""
import sys, os, re, json, time, argparse, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scout import norm, sentences
from rec_research import research, SIG

H = {"pf": "PC", "User-Agent": "Mozilla/5.0"}
ELDER = re.compile(r"(할머니|할머님|할매|할아버지|할아버님|할배|노부부|어르신|노모|연세|나이 드신|나이가 많|[6-9]0\s?대|[6-9]\d\s?세|여든|일흔|아흔|팔순|구순|어머님(?:이|께서| 혼자)|아버님(?:이|께서| 혼자)|사장님 부부|노사장|혼자 (?:하시|운영|장사|일하))")
COUNTER = re.compile(r"(아드님|아들(?:이|분|내외)|따님|딸(?:이|분)|며느리|사위|손자|손녀|[2-4]대(?:째| 사장| 운영)|대를 이어|물려받|이어받|젊은 사장|사장님(?:이)? 바뀌|주인(?:이)? 바뀌|인수|폐업|문(?:을)? 닫|영업 ?종료|휴업|이전했)")


def get(u, h=None, t=15):
    return json.load(urllib.request.urlopen(urllib.request.Request(u, headers=h or H), timeout=t))


def kakao_id(r):
    m = re.search(r"place\.map\.kakao\.com/(\d+)", str(r[10] or ""))
    if m:
        return m.group(1)
    key = os.environ.get("KAKAO_KEY")
    if not key:
        return ""
    q = f"{re.sub(r'[(].*?[)]', '', r[0]).strip()} {(r[4] or r[3] or r[2] or '').split()[-1] if (r[4] or r[3] or r[2]) else ''}".strip()
    try:
        j = get("https://dapi.kakao.com/v2/local/search/keyword.json?" + urllib.parse.urlencode({"query": q, "size": 15}),
                {"Authorization": "KakaoAK " + key})
    except Exception:
        return ""
    n = norm(r[0])
    for d in j.get("documents", []):
        if n and (n in norm(d["place_name"]) or norm(d["place_name"]) in n):
            if not r[8] or abs(float(d["y"]) - float(r[8])) < 0.003 and abs(float(d["x"]) - float(r[9])) < 0.004:
                return d["id"]
    return ""


def hits(text, src, date="", link=""):
    out = {"elder": [], "counter": [], "rec": []}
    for s in sentences(text) if len(text) > 120 else [text]:
        s = s.strip()
        if not s:
            continue
        item = {"s": s[:220], "src": src, "date": date, "link": link}
        if ELDER.search(s):
            out["elder"].append(item)
        if COUNTER.search(s):
            out["counter"].append(item)
        if SIG.search(s) and not ELDER.search(s):
            out["rec"].append(item)
    return out


def kakao(kid):
    res = {"kid": kid, "place": None, "review_count": 0, "blog_count": 0, "elder": [], "counter": [], "rec": [], "blog_posts": []}
    try:
        p = get(f"https://place.map.kakao.com/places/panel3/{kid}")
        s = p.get("summary") or {}
        res["place"] = {"name": s.get("name"), "status": s.get("status"), "addr": (s.get("address") or {}).get("disp"),
                        "category": (s.get("category") or {}).get("name")}
    except Exception as e:
        res["error"] = f"panel {e}"
        return res
    last = None
    for _ in range(3):
        u = f"https://place.map.kakao.com/places/tab/reviews/kakaomap/{kid}?order=LATEST" + (f"&previous_last_review_id={last}" if last else "")
        try:
            j = get(u)
        except Exception:
            break
        res["review_count"] = (j.get("score_set") or {}).get("review_count", 0)
        for rv in j.get("reviews") or []:
            h = hits(rv.get("contents") or "", "카카오 후기", (rv.get("registered_at") or "")[:10])
            for k in h:
                res[k] += h[k]
        if not j.get("has_next") or not j.get("reviews"):
            break
        last = j["reviews"][-1]["review_id"]
        time.sleep(0.3)
    for page in (1, 2):
        try:
            b = get(f"https://place.map.kakao.com/places/tab/reviews/blog/{kid}?page={page}")
        except Exception:
            break
        res["blog_count"] = b.get("review_count", 0)
        for rv in b.get("reviews") or []:
            date, link = (rv.get("registered_at") or "")[:10], rv.get("origin_url") or ""
            res["blog_posts"].append({"title": (rv.get("title") or "")[:80], "date": date, "link": link})
            h = hits(f"{rv.get('title') or ''}. {rv.get('contents') or ''}", "카카오 연결 블로그", date, link)
            for k in h:
                res[k] += h[k]
        if len(b.get("reviews") or []) < 10:
            break
        time.sleep(0.3)
    for k in ("elder", "counter", "rec"):
        seen, keep = set(), []
        for it in res[k]:
            if it["s"] not in seen:
                seen.add(it["s"]); keep.append(it)
        res[k] = keep[:12]
    res["blog_posts"] = res["blog_posts"][:8]
    return res


def license_info(r, key):
    """공공데이터포털 일반음식점·휴게음식점 인허가 — 키와 접속이 될 때만. 요청 변수는 실제 응답을 보고 맞춘다(2026-12-19 아직 키 없음)."""
    if not key:
        return None
    out = []
    for svc in ("general_restaurants", "rest_cafes"):
        q = {"serviceKey": key, "pageNo": 1, "numOfRows": 20, "type": "json", "BPLC_NM": re.sub(r"[(].*?[)]", "", r[0]).strip()}
        try:
            j = get(f"https://apis.data.go.kr/1741000/{svc}?" + urllib.parse.urlencode(q), {"User-Agent": "Mozilla/5.0"})
        except Exception as e:
            out.append({"svc": svc, "error": str(e)[:120]})
            continue
        out.append({"svc": svc, "raw": j})
    return out


def check(r, key=None):
    kid = kakao_id(r)
    o = {"name": r[0], "status": r[1], "dong": r[4], "addr": r[5], "memo": (r[7] or "")[:500], "reel": r[12] or "",
         "pid": r[14] if len(r) > 14 else "", "kakao": kakao(kid) if kid else None}
    try:
        nv = research(r)
        o["naver"] = {"query": nv["query"], "posts": nv["posts"], "signals": nv["signals"]}
        for s in nv["signals"]:
            if ELDER.search(s["s"]):
                o.setdefault("naver_elder", []).append(s)
            if COUNTER.search(s["s"]):
                o.setdefault("naver_counter", []).append(s)
    except Exception as e:
        o["naver"] = {"error": str(e)[:120]}
    o["license"] = license_info(r, key)
    return o


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("rows"); ap.add_argument("out")
    ap.add_argument("--data-go-key", default=os.environ.get("DATA_GO_KEY", ""))
    a = ap.parse_args()
    rows = json.load(open(a.rows, encoding="utf-8"))
    with ThreadPoolExecutor(4) as ex:
        res = list(ex.map(lambda r: check(r, a.data_go_key), rows))
    json.dump(res, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("rows", len(res), "kakao", sum(1 for x in res if x["kakao"]), "elder",
          sum(1 for x in res if (x["kakao"] or {}).get("elder") or x.get("naver_elder")), file=sys.stderr)
