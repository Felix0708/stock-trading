"use strict";

const TOPIC_KEYWORDS = {
  druckenmiller: ["시장", "거시", "금리", "환율", "유동성", "채권", "지수", "달러", "원유", "정책"],
  oneil: ["실적", "매출", "이익", "eps", "성장", "기관", "베이스", "캔슬림", "canslim"],
  minervini: ["손절", "리스크", "포지션", "변동성", "진입점", "vcp", "수축"],
  livermore: ["심리", "인내", "추세", "피라미딩", "불타기", "물타기", "전환점"],
  qullamaggie: ["모멘텀", "돌파", "갭", "에피소딕", "파라볼릭", "강한종목"],
};

function normalize(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, "").replace(/[.!?。！？]+$/g, "");
}

function isStopRequest(content) {
  return ["그만", "그만해", "멈춰", "대화그만", "토론그만", "여기까지", "!stop", "!중지"].includes(normalize(content));
}

function isGroupDiscussionRequest(content) {
  const text = String(content || "").trim();
  return /(?:같이\s*)?토론(?:해\s*(?:줘|봐)|하자)[.!?]*$/i.test(text)
    || isGroupOpinionRequest(content);
}

function isGroupOpinionRequest(content) {
  const text = normalize(content);
  if (/(?:다|모두|전부)(?:말(?:해|하(?:라|렴|세요|자))|답해|얘기해|한마디)/.test(text)) return true;
  if (/^(?:다른|나머지)(?:사람|분|애)들?(?:은|는|도)?$/.test(text)) return true;
  return /(?:모두(?:들)?|다들|여러분|전부|전원|각자|(?:다른|나머지)(?:사람|분|애)들?|의견안(?:낸|말한|준)(?:사람|분))/.test(text)
    && /(?:의견|생각|답|말|얘기|한마디|들어보|어때)/.test(text);
}

function isRemainingGroupRequest(content) {
  return /(?:(?:다른|나머지)(?:사람|분|애)들?|의견안(?:낸|말한|준)(?:사람|분))/.test(normalize(content));
}

function extractGroupDiscussionTopic(content) {
  return String(content || "")
    .trim()
    .replace(/(?:같이\s*)?토론(?:해\s*(?:줘|봐)|하자)[.!?]*$/i, "")
    .trim();
}

function resolveGroupDiscussionTopic(content, recentContext = "") {
  const topic = isGroupDiscussionRequest(content)
    ? extractGroupDiscussionTopic(content)
    : String(content || "").trim();
  const contextualFollowUp = isGroupOpinionRequest(content);
  if (!contextualFollowUp || !String(recentContext).trim()) return topic;
  return `최근 Discord 채널 대화:\n${String(recentContext).trim()}\n\n현재 요청:\n${topic}\n\n직전 대화의 주제를 이어서 답하세요. 새 주제로 바꾸지 마세요.`;
}

function isResetRequest(content) {
  return ["!reset", "대화새로시작", "대화초기화", "기억초기화"].includes(normalize(content));
}

function isHelpRequest(content) {
  return ["도움말", "도움말보여줘", "사용법", "사용법알려줘", "명령어", "명령어알려줘"].includes(normalize(content));
}

function isAccountExecutorRequest(content) {
  const text = normalize(content);
  return text.startsWith("!account")
    || text.startsWith("!계좌")
    || /^(?:[가-힣a-z0-9_-]+)?계좌(?:명령어|도움말|상태|최근주문|주문내역)(?:보여줘|알려줘|확인)?$/.test(text)
    || ["주문실행기상태보여줘", "주문실행기상태확인"].includes(text);
}

function liveActivationNotice(content) {
  const text = normalize(content).replace(/,/g, "");
  if (!/실계좌|실거래|실주문/.test(text) || !/시작|활성화|켜|전환|잠금해제/.test(text)
    || /중지|비활성|하지마|켜지마/.test(text)) return "";
  return [
    "이 Discord 메시지로는 실계좌를 활성화하지 않았습니다. AI 답변은 실행 확인이 아닙니다.",
    "`키움 실계좌 1000만원 시작`은 Discord 명령이 아니라 **터미널의 최초 가동 확인 질문**에 입력하는 문구입니다.",
    "프로젝트 폴더의 터미널에서 `sh start-kiwoom-live-first.sh`를 실행한 뒤, 점검이 끝나고 나오는 질문에 입력하세요. 실행 중인 신호·모의 탭 대신 별도 탭을 사용하세요.",
    "선택형 전략은 총 운용 상한 1,000만원·최대 2종목입니다. 계좌자산 1,000만원의 10%를 운용한다는 뜻이 아닙니다.",
    "현재 활성 여부는 이 안내로 판단할 수 없습니다. 실계좌 전용 시스템 채널의 실행기 상태로 확인해야 합니다. 기존 기록이 있으면 최초 가동 스크립트를 다시 실행하거나 기록을 지우지 마세요. 재시작은 사용자가 터미널에서 `sh start-executor.sh .env.account.live`를 실행합니다. 별도 재개 문구 없이 기존 상태 점검 후 시작하며 종료는 Ctrl+C입니다.",
  ].join("\n");
}

function naturalTradeCommand(content) {
  const text = normalize(content);
  if (["매매상태", "자동매매상태", "매매상태보여줘", "매매상태알려줘", "자동매매상태보여줘"].includes(text)) return "!trade status";
  if (["최근주문", "최근주문보여줘", "주문내역", "주문내역보여줘"].includes(text)) return "!trade orders";
  if (["매매도움말", "매매명령어", "매매명령어보여줘", "매매사용법"].includes(text)) return "!trade help";
  return "";
}

function sessionKey(personaId, channelId = "global") {
  return `${personaId}:${channelId}`;
}

function pickResponder({ content, fixedPersonaId = "", lastPersonaId = "", personas = [] }) {
  const available = new Set(personas.map((persona) => persona.id));
  if (fixedPersonaId && available.has(fixedPersonaId)) return fixedPersonaId;

  const text = normalize(content);
  let selected = "";
  let selectedScore = 0;
  for (const [personaId, keywords] of Object.entries(TOPIC_KEYWORDS)) {
    if (!available.has(personaId)) continue;
    const score = keywords.reduce((total, keyword) => total + Number(text.includes(keyword)), 0);
    if (score > selectedScore) {
      selected = personaId;
      selectedScore = score;
    }
  }
  if (selected) return selected;
  if (lastPersonaId && available.has(lastPersonaId)) return lastPersonaId;
  return available.has("druckenmiller") ? "druckenmiller" : personas[0]?.id || "";
}

module.exports = {
  extractGroupDiscussionTopic,
  isAccountExecutorRequest,
  liveActivationNotice,
  isHelpRequest,
  isResetRequest,
  isGroupDiscussionRequest,
  isRemainingGroupRequest,
  isStopRequest,
  naturalTradeCommand,
  pickResponder,
  resolveGroupDiscussionTopic,
  sessionKey,
};
