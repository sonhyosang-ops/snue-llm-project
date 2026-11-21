// ─────────────────────────────────────────────────────────────────────────────
// ask-graph.ts — 질문 처리 흐름을 랭그래프(StateGraph)로 선언한 모듈
//
// 예전에는 api/ask/route.ts가 검색 → 장 안내 → 생성을 위에서 아래로 직접 호출했다.
// 지금은 같은 일을 상태(State)·노드(Node)·엣지(Edge)로 선언하고, 라우트는 그래프를 실행만 한다.
//
//   START → rewrite → retrieve ──(근거 있음)──→ [생성 직전 멈춤] → generate → END
//                        │
//                        └─(근거 없음)→ findOther ──(안내·찾지 못함: result 확정)──→ END
//                                           │
//                                           └─(동의한 장에서 근거 찾음)→ [생성 직전 멈춤] → generate → END
//
// 교안(12주차)의 에이전트 그래프와 다른 점 — 할루시네이션을 구조로 막는다.
//   1) 모델이 도구를 부를지 스스로 판단하는 자율 루프(5절)를 쓰지 않는다.
//      검색은 항상 실행되고, 갈림길(조건부 엣지)은 모델이 아니라 유사도 점수(코드)가 결정한다.
//   2) 도구는 Supabase 편람 벡터 검색 하나뿐이다. 외부 웹 검색이 없으므로
//      블로그·기사 같은 출처가 답변 근거에 들어올 경로 자체가 없다.
//   3) 생성(generate) 직전에 그래프를 멈춘다(interruptBefore). 멈춘 시점에 result가 이미
//      확정됐으면(장 안내·찾지 못함) 모델을 부르지 않고 끝낸다. 사용자가 장 이동에 동의해야만
//      같은 질문이 approvedChapterId와 함께 다시 들어와 생성까지 진행된다(사람 확인 단계).
//   4) 체크포인터(MemorySaver)는 한 요청 안에서만 쓴다(멈춤 → 재개). 서버리스(Vercel)는 요청마다
//      프로세스가 다를 수 있어 요청 사이의 기억은 교안 3절의 한계 그대로 메모리에 둘 수 없고,
//      기존처럼 DB(messages)에서 최근 30분 문답을 불러와 멀티턴을 잇는다.
// ─────────────────────────────────────────────────────────────────────────────
import { Annotation, END, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { groupByCitation } from "@/lib/answer-format";
import { cleanChunk, questionKeywords } from "@/lib/text";
import type { serviceSupabase } from "@/lib/supabase";
import { answerWithSources, embed, rewriteQuestion } from "@/lib/upstage";
import type { AskResult, ChapterRef, Citation } from "@/lib/types";

type Supabase = ReturnType<typeof serviceSupabase>;
type KeywordRow = { chapter_id: string; term: string; score: number };
// DB 함수 match_chapter_chunks가 돌려주는 검색 결과 한 행(청크 + 질문과의 유사도)
type SourceRow = { id: string; heading: string; content: string; page_from: number; page_to: number; similarity: number };
// DB 함수 match_document_chunks가 돌려주는 한 행(청크가 어느 장에 있는지 + 유사도). 본문은 없다.
type DocumentHit = { id: string; chapter_id: string; similarity: number };

// ── 상태: 노드들이 함께 보는 작업 일지 ────────────────────────────────────────
// 교안 2절의 State(TypedDict)에 해당한다. 교안은 messages 하나였지만, 이 흐름은 대화가 아니라
// 검색 파이프라인이므로 단계마다 만들어지는 값을 칸으로 나눠 둔다(기본 동작: 돌려준 칸만 덮어씀).
const AskState = Annotation.Root({
  // 입력(라우트가 채움)
  question: Annotation<string>,                 // 사용자가 입력한 원문 질문
  approvedChapterId: Annotation<string | undefined>, // "해당 장에서 답변받기"에 동의했을 때 그 장 id
  userId: Annotation<string>,                   // 질문 기록 저장용
  selected: Annotation<ChapterRef>,             // 사용자가 선택한 장(운영 중인지 라우트가 먼저 확인)
  floor: Annotation<number>,                    // 유사도 기준점(RETRIEVAL_SCORE_FLOOR)
  // 중간 결과(노드들이 채움)
  keywords: Annotation<string[]>,               // 질문 핵심어(화면 표시·사전 보조 신호)
  turns: Annotation<{ question: string; answer: string }[]>, // 최근 30분 문답(질문 보강·멀티턴 맥락)
  rewritten: Annotation<string>,                // 최근 문답을 참고해 고쳐 쓴 질문(대화가 없으면 원문 그대로)
  queryVector: Annotation<number[]>,            // 검색 문장의 임베딩(모든 검색에 재사용)
  target: Annotation<ChapterRef>,               // 실제로 근거를 가져온 장(기본은 selected)
  sources: Annotation<SourceRow[]>,             // 유사도 기준을 넘긴 근거 청크(답변의 [번호] 순서)
  // 출력: 셋 중 하나로 끝난다. generate 전에 확정되면 모델을 부르지 않는다.
  result: Annotation<AskResult | undefined>,
});
export type AskStateType = typeof AskState.State;

// 노드가 config.configurable로 받는 것들. supabase는 라우트가 요청마다 만들어 넣고,
// onDelta는 생성 단계를 재개할 때만 넣는다(모델이 쓰는 본문 조각을 NDJSON으로 흘려보내는 콜백).
type AskConfigurable = { supabase: Supabase; onDelta?: (text: string) => void };
function configurable(config: LangGraphRunnableConfig) {
  const value = config.configurable as AskConfigurable | undefined;
  if (!value?.supabase) throw new Error("ask 그래프에 supabase 연결이 전달되지 않았습니다.");
  return value;
}

// ── DB 도우미(예전 route.ts에서 그대로 옮김) ─────────────────────────────────

// 핵심어 사전에서 질문과 관련된 낱말을 찾는다. 다음 중 하나라도 맞으면 "관련 있음"이다.
//   ① 사전 낱말이 질문 문장 안에 그대로 들어 있다.        예) 질문 "육아휴직 기간은?" ↔ 사전 "육아휴직"
//   ② 질문 핵심어와 사전 낱말이 서로를 포함한다(부분 일치). 예) 핵심어 "휴직기간" ↔ 사전 "휴직"
function matchingRows(question: string, keywords: string[], rows: KeywordRow[]) {
  const normalizedQuestion = question.toLowerCase();
  return rows.filter((row) => normalizedQuestion.includes(row.term) || keywords.some((keyword) => row.term.includes(keyword) || keyword.includes(row.term)));
}

// 장 정보와 그 장이 속한 매뉴얼 이름, 운영 중 여부를 함께 불러온다.
// 라우트(선택한 장 확인)와 findOther 노드(안내할 장 정보)가 함께 쓴다.
export async function loadChapterRef(supabase: Supabase, chapterId: string) {
  const { data, error } = await supabase.from("chapters")
    .select("id, title, chapter_number, document:documents(is_active, status, manual:manuals(title))")
    .eq("id", chapterId).single();
  if (error) throw error;
  const document = data.document as unknown as { is_active: boolean; status: string; manual: { title: string } | null } | null;
  const chapter: ChapterRef = { id: data.id, title: data.title, chapter_number: data.chapter_number, manualTitle: document?.manual?.title ?? "" };
  return { chapter, active: Boolean(document?.is_active && document.status === "ready") };
}

// 운영 중인 판(매뉴얼마다 하나, is_active이고 처리가 끝난 문서)의 id 목록.
async function loadActiveDocumentIds(supabase: Supabase) {
  const { data, error } = await supabase.from("documents").select("id").eq("is_active", true).eq("status", "ready");
  if (error) throw error;
  return (data ?? []).map((document) => document.id);
}

// 운영 중인 문서들의 장 핵심어 사전을 1,000행씩 나눠 끝까지 읽는다(PostgREST 요청당 한도).
async function loadActiveKeywordRows(supabase: Supabase, documentIds: string[]) {
  const { data: chapters, error: chaptersError } = await supabase.from("chapters").select("id").in("document_id", documentIds);
  if (chaptersError) throw chaptersError;
  const rows: KeywordRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("chapter_keywords").select("chapter_id, term, score")
      .in("chapter_id", (chapters ?? []).map((chapter) => chapter.id)).order("id").range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

// 같은 사용자의 최근 질문·답변을 오래된 것부터 최대 3개 불러온다(30분이 지나면 "지금 대화"가 아니라고 본다).
async function loadRecentTurns(supabase: Supabase, userId: string) {
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data, error } = await supabase.from("messages").select("question, answer")
    .eq("user_id", userId).gte("created_at", since).order("created_at", { ascending: false }).limit(3);
  if (error) throw error;
  return (data ?? []).reverse();
}

// 한 장 안에서 근거 청크를 찾는다(match_chapter_chunks). 상위 2개 중 유사도가 기준점(floor)을
// 넘는 것만 남기고 cleanChunk로 정리한다. 기준 미달이면 억지 답변 대신 "찾지 못함"으로 가기 위함이다.
async function searchChapter(supabase: Supabase, queryVector: number[], chapterId: string, floor: number) {
  const { data, error } = await supabase.rpc("match_chapter_chunks", { query_embedding: queryVector, target_chapter: chapterId, match_count: 2 });
  if (error) throw error;
  return ((data ?? []) as SourceRow[])
    .filter((source) => source.similarity >= floor)
    .map((source) => ({ ...source, content: cleanChunk(source.content) }));
}

// 선택한 장에서 근거를 못 찾았을 때, 질문과 가장 어울리는 "다른 장"의 id를 찾는다. 없으면 undefined.
//   ① 벡터: 운영 중인 문서 전체에서 기준점을 넘기면서 선택한 장이 아닌 첫 청크의 장
//   ② 사전: ①이 없을 때, 다른 장 사전에서 질문 낱말과 맞는 것 중 TF-IDF 점수가 가장 높은 낱말의 장
async function findOtherChapterId(supabase: Supabase, queryVector: number[], question: string, keywords: string[], selectedId: string, documentIds: string[], floor: number) {
  const { data: hits, error } = await supabase.rpc("match_document_chunks", { query_embedding: queryVector, target_documents: documentIds, match_count: 5 });
  if (error) throw error;
  const hit = ((hits ?? []) as DocumentHit[]).find((row) => row.similarity >= floor && row.chapter_id !== selectedId);
  if (hit) return hit.chapter_id;
  const rows = await loadActiveKeywordRows(supabase, documentIds);
  const alternative = matchingRows(question, keywords, rows.filter((row) => row.chapter_id !== selectedId)).sort((a, b) => b.score - a.score)[0];
  return alternative?.chapter_id;
}

// ── 노드: 상태를 받아 바뀐 칸만 돌려주는 함수 ─────────────────────────────────

// [rewrite] 질문 보강 + 임베딩. 최근 대화가 있으면 생략된 주어·대명사를 채운 문장으로 고쳐 쓰고,
// 검색 문장(원문 + 고쳐 쓴 문장)을 한 번만 임베딩해 이후 모든 검색에 재사용한다.
async function rewrite(state: AskStateType, config: LangGraphRunnableConfig) {
  const { supabase } = configurable(config);
  const turns = await loadRecentTurns(supabase, state.userId);
  const rewritten = await rewriteQuestion(state.question, turns);
  const searchText = rewritten === state.question ? state.question : `${state.question}\n${rewritten}`;
  const [queryVector] = await embed([searchText], process.env.UPSTAGE_QUERY_MODEL ?? "embedding-query");
  return { turns, rewritten, queryVector, keywords: questionKeywords(state.question) };
}

// [retrieve] 선택한 장을 항상 먼저 벡터 검색한다(핵심어 사전과 맞든 안 맞든).
async function retrieve(state: AskStateType, config: LangGraphRunnableConfig) {
  const { supabase } = configurable(config);
  const sources = await searchChapter(supabase, state.queryVector, state.selected.id, state.floor);
  return { sources, target: state.selected };
}

// [findOther] 선택한 장에서 근거를 못 찾았을 때만 들어오는 노드. 세 갈래로 끝난다.
//   - 다른 장도 없음           → result: not_found (모델을 부르지 않고 끝)
//   - 다른 장을 찾았지만 미동의 → result: suggestion (사용자에게 묻고 끝. 동의하면 같은 질문이 다시 들어온다)
//   - 동의한 장에서 근거 찾음   → target·sources 교체 후 생성으로 진행
async function findOther(state: AskStateType, config: LangGraphRunnableConfig) {
  const { supabase } = configurable(config);
  const documentIds = await loadActiveDocumentIds(supabase);
  const otherChapterId = await findOtherChapterId(supabase, state.queryVector, state.question, state.keywords, state.selected.id, documentIds, state.floor);
  if (!otherChapterId) {
    return { result: { type: "not_found", keywords: state.keywords, message: "선택한 장과 다른 장에서 답변할 만큼 가까운 근거를 찾지 못했습니다." } satisfies AskResult };
  }
  const { chapter: suggestion } = await loadChapterRef(supabase, otherChapterId);
  if (state.approvedChapterId !== suggestion.id) {
    return { result: { type: "suggestion", keywords: state.keywords, chapter: suggestion } satisfies AskResult };
  }
  const sources = await searchChapter(supabase, state.queryVector, suggestion.id, state.floor);
  if (!sources.length) {
    // 사전(②)으로 안내한 장은 낱말은 있어도 벡터 유사도가 기준점을 못 넘길 수 있다.
    return { result: { type: "not_found", keywords: state.keywords, message: "안내한 장에서도 답변할 만큼 가까운 근거를 찾지 못했습니다." } satisfies AskResult };
  }
  return { target: suggestion, sources };
}

// [generate] 남은 근거만으로 답변을 만든다. 근거 순서가 곧 답변 속 [1], [2] 번호다.
// 모델 출력은 코드가 한 번 더 검증한다: 없는 근거 번호 제거 → 근거별 문단 묶기 →
// 모델 스스로 "근거 부족"이라 판단하면(enough_evidence=false) 답변 대신 "확인할 수 없습니다"로 바꾸고 기록하지 않는다.
async function generate(state: AskStateType, config: LangGraphRunnableConfig) {
  const { supabase, onDelta } = configurable(config);
  const generated = await answerWithSources(state.rewritten, state.sources, state.target.manualTitle, { history: state.turns, onAnswerDelta: onDelta });
  const answer = groupByCitation(generated.answer.replace(/\s*\[(\d+)\]/g, (mark, n) => (Number(n) >= 1 && Number(n) <= state.sources.length ? mark : "")));
  if (!generated.enoughEvidence) {
    return { result: { type: "not_found", keywords: state.keywords, message: answer.replace(/\s*\[\d+\]/g, "") } satisfies AskResult };
  }
  const citations: Citation[] = state.sources.map((source) => ({
    chunkId: source.id,
    heading: source.heading,
    pageFrom: source.page_from,
    pageTo: source.page_to,
    excerpt: source.content,
    score: source.similarity,
  }));
  // 질문·답변·근거를 기록해 둔다. 기록에는 고쳐 쓴 문장이 아니라 원문을 남긴다.
  await supabase.from("messages").insert({ user_id: state.userId, chapter_id: state.target.id, question: state.question, answer, citations });
  return {
    result: {
      type: "answer", answer, citations, keywords: state.keywords,
      ...(state.rewritten !== state.question ? { rewrittenQuestion: state.rewritten } : {}),
    } satisfies AskResult,
  };
}

// ── 엣지: 갈림길은 모델이 아니라 코드가 결정한다 ──────────────────────────────

// retrieve 뒤: 기준을 넘긴 근거가 있으면 생성으로, 없으면 다른 장 찾기로.
function routeAfterRetrieve(state: AskStateType) {
  return state.sources.length ? "generate" : "findOther";
}

// findOther 뒤: result가 이미 확정됐으면(안내·찾지 못함) 끝, 동의한 장에서 근거를 찾았으면 생성으로.
function routeAfterFindOther(state: AskStateType) {
  return state.result ? END : "generate";
}

// ── 그래프 조립 ──────────────────────────────────────────────────────────────
// interruptBefore: ["generate"] — 모델을 부르기 직전에 멈춘다. 라우트는 멈춘 상태를 보고
//   - result가 확정됐으면 JSON 한 덩어리로 응답(모델 호출 없음)
//   - 생성이 남았으면 NDJSON 스트림을 열고 onDelta를 끼워 재개(invoke(null, …))
// 체크포인터는 멈춤 → 재개가 한 요청 안에서 일어나므로 MemorySaver(메모리)로 충분하다.
export function buildAskGraph() {
  const builder = new StateGraph(AskState)
    .addNode("rewrite", rewrite)
    .addNode("retrieve", retrieve)
    .addNode("findOther", findOther)
    .addNode("generate", generate)
    .addEdge(START, "rewrite")
    .addEdge("rewrite", "retrieve")
    .addConditionalEdges("retrieve", routeAfterRetrieve, { generate: "generate", findOther: "findOther" })
    .addConditionalEdges("findOther", routeAfterFindOther, { generate: "generate", [END]: END })
    .addEdge("generate", END);
  return builder.compile({ checkpointer: new MemorySaver(), interruptBefore: ["generate"] });
}
