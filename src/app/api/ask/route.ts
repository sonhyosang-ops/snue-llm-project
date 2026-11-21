// ─────────────────────────────────────────────────────────────────────────────
// POST /api/ask — 질문 처리: RAG의 "검색(Retrieval) → 생성(Generation)" 단계
//
// (2026-11-21 변경) 처리 흐름 자체를 랭그래프(StateGraph)로 옮겼다(src/lib/ask-graph.ts).
// 예전에는 이 파일이 검색 → 장 안내 → 생성을 위에서 아래로 직접 호출했지만,
// 지금은 그래프가 흐름을 선언하고 이 라우트는 다음 세 가지만 한다.
//   1) 문지기: 로그인·허용 사용자 확인, 선택한 장이 운영 중인 판의 장인지 확인
//   2) 실행: 그래프를 생성 직전까지 돌린다(interruptBefore: ["generate"]).
//      - 멈춘 시점에 result가 확정됐으면(장 안내 suggestion / 찾지 못함 not_found)
//        모델을 부르지 않고 JSON 한 덩어리로 응답한다.
//   3) 재개: 생성이 남았으면 NDJSON 스트림을 열고, 본문 조각을 흘려보내는 onDelta 콜백을
//      끼워 그래프를 재개한다. 마지막 줄에 AskResult가 온다. 화면(page.tsx)의 응답 처리 방식은
//      예전과 완전히 같다(Content-Type으로 한 덩어리 JSON과 스트림을 구분).
//
// 왜 생성 직전에 멈추나: 할루시네이션을 구조로 막기 위해서다. 근거가 약하거나 장 이동 동의가
// 필요한 경우가 "생성보다 먼저" 확정되므로, 그 경우 모델 호출 자체가 일어나지 않는다.
// 장 이동은 사용자가 동의해 approvedChapterId와 함께 다시 들어와야만 생성까지 진행된다.
//
// 검색·안내·생성 각 단계의 규칙과 설계 이유는 src/lib/ask-graph.ts의 노드 주석에 있다.
// 응답은 세 가지 중 하나다(src/lib/types.ts의 AskResult): answer / suggestion / not_found
// ─────────────────────────────────────────────────────────────────────────────
import { randomUUID } from "node:crypto";
import { buildAskGraph, loadChapterRef } from "@/lib/ask-graph";
import { errorResponse, requireUser } from "@/lib/auth";
import { serviceSupabase } from "@/lib/supabase";
import type { AskResult } from "@/lib/types";

// 답변 생성 단계의 스트리밍 응답. 줄마다 JSON 하나(NDJSON)를 보낸다.
//   {"type":"delta","text":"…"}    : 모델이 만든 본문 조각. 화면이 받는 대로 이어 붙여 그린다.
//   {"type":"result","result":…}   : 마지막 줄. 지금까지와 같은 AskResult(answer 또는 not_found)
//   {"type":"error","error":"…"}   : 생성 도중 실패. 헤더를 이미 보낸 뒤라 HTTP 상태 코드를 바꿀 수 없어 오류도 줄로 보낸다.
function ndjsonStream(run: (send: (event: object) => void) => Promise<void>) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: object) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      try {
        await run(send);
      } catch (error) {
        send({ type: "error", error: error instanceof Error ? error.message : "답변을 만들지 못했습니다." });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache" } });
}

export async function POST(request: Request) {
  try {
    // [문지기] 허용된 사용자만 질문할 수 있다(src/lib/auth.ts).
    const user = await requireUser(request);
    // approvedChapterId: 사용자가 "해당 장에서 답변받기"를 눌러 다른 장 안내를 받아들였을 때 그 장의 id
    const { chapterId, question, approvedChapterId } = await request.json() as { chapterId?: string; question?: string; approvedChapterId?: string };
    if (!chapterId || !question?.trim()) throw new Error("장과 질문을 입력하세요.");
    const supabase = serviceSupabase();
    // 예전 판(운영 중이 아닌 문서)의 장 id로 질문하는 것을 막는다. 검색은 항상 운영 중인 판 안에서만 한다.
    const { chapter: selected, active } = await loadChapterRef(supabase, chapterId);
    if (!active) throw new Error("현재 운영 중인 매뉴얼의 장만 검색할 수 있습니다.");

    // [실행] 그래프를 생성 직전까지 돌린다. thread_id는 요청마다 새로 만든다.
    // 멈춤(interrupt) → 재개가 한 요청 안에서 끝나므로 요청 사이에 공유할 기억은 없다
    // (멀티턴 맥락은 그래프의 rewrite 노드가 DB에서 최근 30분 문답을 불러와 잇는다).
    const graph = buildAskGraph();
    const thread = { thread_id: randomUUID() };
    const paused = await graph.invoke({
      question,
      approvedChapterId,
      userId: user.id,
      selected,
      floor: Number(process.env.RETRIEVAL_SCORE_FLOOR ?? 0.35),
    }, { configurable: { ...thread, supabase } });

    // 생성 전에 result가 확정된 경우(장 안내, 찾지 못함): 모델을 부르지 않고 한 덩어리 JSON으로 응답한다.
    if (paused.result) return Response.json(paused.result as AskResult);

    // [재개] 생성이 남았다. 스트림을 열고 onDelta를 끼워 멈춘 지점부터 이어 돌린다(invoke(null, …)).
    return ndjsonStream(async (send) => {
      const finished = await graph.invoke(null, {
        configurable: { ...thread, supabase, onDelta: (text: string) => send({ type: "delta", text }) },
      });
      if (!finished.result) throw new Error("답변을 만들지 못했습니다.");
      send({ type: "result", result: finished.result as AskResult });
    });
  } catch (error) {
    return errorResponse(error);
  }
}
