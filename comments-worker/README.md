# 댓글 도우미 서버

할매식당 유튜브 댓글에 답글 초안을 만들고, 검수 화면(`/comments/`)에서 OK한 답글만 유튜브에 올리는 Cloudflare Worker.

- 매일 오후 3시(KST) 이후: 최근 60일 영상의 새 댓글 확인 (20분마다 조금씩 이어서)
- 검수 대기 초안: 처음 40개, 이후 10개 아래로 줄면 10개씩 Claude로 보충 (정성 들인 댓글부터)
- 말투: 채널이 실제로 단 답글 + 검수 때 고쳐서 올린 답글을 예시로 학습
- 같은 댓글을 두 사람이 동시에 OK해도 한 번만 올라감
- `/api/summary`: 저녁 텔레그램 요약용 숫자(검수 대기, 오늘 게시)

## 비밀값 (GitHub 저장소 Settings > Secrets and variables > Actions)

| 이름 | 내용 |
|---|---|
| CLOUDFLARE_API_TOKEN | Cloudflare API 토큰 (Workers 편집 + D1 편집) |
| CLOUDFLARE_ACCOUNT_ID | Cloudflare 계정 ID |
| ANTHROPIC_API_KEY | Claude API 키 |
| GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET | 구글 OAuth 클라이언트 (웹 애플리케이션) |
| REVIEW_KEYS | 검수 비밀번호. `재욱:비번1,친구:비번2` 형식 |

비밀값을 넣거나 바꾼 뒤 Actions > "댓글 도우미 서버 배포" > Run workflow.
구글 OAuth 리디렉션 URI: `https://halmae-comments.<서브도메인>.workers.dev/auth/callback`

설정값(기간, 확인 시각, 모델)은 `wrangler.toml`의 `[vars]`.
